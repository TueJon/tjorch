// Running a server for months: what a watchdog sees, a full disk, a planned stop, and the way back after an update.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TjorchClient } from "@tjorch/client";
import { copyDbFile, MIGRATIONS, packDbAside, person } from "@tjorch/core";
import { directoryDocks } from "../../core/test/docks.js";
import { checkSetup, serve, type Running, type ServeOptions } from "../src/index.js";

/** Free space in GB, as the server sees it. */
const disk = vi.hoisted(() => ({ free: 100 }));
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), statfsSync: () => ({ bavail: disk.free * 1e6, bsize: 1000 }) }));

const jo = person("jo");
let server: Running | undefined;
afterEach(async () => {
  vi.useRealTimers();
  disk.free = 100;
  await server?.close();
  server = undefined;
});

/** Unpacks a copy, as docs/operation.md says. */
const unpack = (copy: string, target: string) => execFileSync("sh", ["-c", 'gunzip -c "$1" > "$2"', "sh", copy, target]);
const folder = () => mkdtempSync(join(tmpdir(), "tjorch-operation-"));
async function until(check: () => unknown, what: string) {
  for (const end = Date.now() + 10_000; !(await check()); ) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
/** An agent that makes the file `began` and works until the file `go` is there. */
function agent(home: string) {
  const command = join(home, "agent.sh");
  writeFileSync(command, `#!/bin/sh\n: > "${join(home, "began")}"\nwhile [ ! -e "${join(home, "go")}" ]; do sleep 0.05; done\n`, { mode: 0o755 });
  return { a: { command } };
}
async function start(options: Partial<ServeOptions> = {}) {
  const home = options.dataDir ?? folder();
  const logs: string[] = [];
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: home }), agents: agent(home), tickMs: 20, run: { killGraceMs: 100 }, stopWithinMs: 200, log: (m) => logs.push(m), ...options });
  const { engine, url } = server;
  return { home, logs, engine, url, api: new TjorchClient({ url, token: server.operatorToken }), create: () => engine.createTask({ goal: "g", agent: "a", writes: [] }, jo).id };
}
const health = async (url: string) => {
  const res = await fetch(`${url}/health`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const kinds = (engine: Running["engine"]) => engine.events({ after: 0, limit: 1000 }).map((e) => e.kind).filter((k) => k.startsWith("server."));

describe("GET /health", () => {
  it("answers without a login, with the build and nothing that is anybody's business", async () => {
    const { url, api } = await start();
    const { status, body } = await health(url);
    expect(status).toBe(200);
    expect(body).toEqual({ ready: true, reason: null, build: (await api.status()).build, startedAt: (await api.status()).startedAt, tickAgeSeconds: 0, memory: { usedMb: expect.any(Number), limitMb: expect.toSatisfy((limit) => limit === null || limit > 0) } });
  });

  it("says 503 and why while the disk has too little room for turns or takes nothing, and /alive says 200 all the same", async () => {
    const { url, home, create, engine, api, logs } = await start({ minFreeGb: 2 });
    const not = async (reason: string) => {
      await until(async () => (await health(url)).status === 503, reason);
      expect((await health(url)).body).toMatchObject({ ready: false, reason });
      expect((await health(url)).body.reason).not.toContain(home);
      const alive = await fetch(`${url}/alive`);
      expect([alive.status, await alive.json()]).toMatchObject([200, { ready: false, reason }]);
    };
    disk.free = 1;
    await not("the disk is nearly full, so no turn starts");
    disk.free = 100;
    await until(async () => (await health(url)).status === 200, "room");

    mkdirSync(join(home, "write-test")); // whatever the reason is, the file that is tried cannot be written
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11_000 });
    await not("nothing can be written to the disk: EISDIR: illegal operation on a directory");
    expect((await api.status()).blocked).toContain(`nothing can be written to ${home}`);
    const task = create();
    await new Promise((r) => setTimeout(r, 100));
    expect(engine.getTask(task).state).toBe("queued");
    rmSync(join(home, "write-test"), { recursive: true });
    await until(() => engine.getTask(task).state === "running", "the turn");
    expect((await health(url)).status).toBe(200);
    expect(readdirSync(home)).not.toContain("write-test");
    expect(logs.filter((l) => l.includes("nothing can be written"))).toHaveLength(1);
  });

  it("says 503 once the tasks have not been looked through for a minute, and 200 when they are again", async () => {
    const { url, engine, logs } = await start();
    const tick = engine.tick;
    engine.tick = () => {
      throw new Error("a record cannot be read");
    };
    await until(() => logs.some((l) => l.includes("a record cannot be read")), "a failed tick");
    expect((await health(url)).status).toBe(200); // that may pass
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
    const { status, body } = await health(url);
    expect(status).toBe(503);
    expect(body).toMatchObject({ ready: false, tickAgeSeconds: expect.any(Number) });
    engine.tick = tick;
    await until(async () => (await health(url)).status === 200, "health");
  });

  it("says 503 while the server is starting", async () => {
    const home = folder();
    writeFileSync(join(home, "slow.mjs"), 'export default { name: "slow", apiVersion: 2, register: () => new Promise((go) => { globalThis.goOn = go; }) };');
    const starting = start({ dataDir: home, plugins: ["./slow.mjs"] });
    const goOn = () => (globalThis as { goOn?: () => void }).goOn;
    await until(goOn, "the plugin");
    const { readFileSync } = await import("node:fs");
    expect(await health(readFileSync(join(home, "url"), "utf8").trim())).toMatchObject({ status: 503, body: { ready: false, tickAgeSeconds: null } });
    goOn()!();
    await starting;
  });
});

describe("a disk that is nearly full", () => {
  it("lets no turn start, says so, and lets them start when there is room again", async () => {
    disk.free = 1.5;
    const { engine, api, logs, create, home } = await start({ minFreeGb: 2 });
    const task = create();
    await until(async () => (await api.status()).blocked, "the reason");
    expect((await api.status()).blocked).toBe(`only 1.5 GB are free on the disk of ${home}; turns start again above 2 GB (minFreeGb in config.toml)`);
    expect(engine.getTask(task).state).toBe("queued");
    disk.free = 2.1; // so little more is no reason to go back and forth
    await new Promise((r) => setTimeout(r, 100));
    expect(engine.getTask(task).state).toBe("queued");
    disk.free = 3;
    await until(() => engine.getTask(task).state === "running", "the turn");
    expect((await api.status()).blocked).toBeNull();
    disk.free = 1; // whatever runs goes on
    await until(async () => (await api.status()).blocked, "the reason again");
    expect(engine.getTask(task).state).toBe("running");
    expect(kinds(engine)).toEqual(["server.disk_low", "server.disk_ok", "server.disk_low"]);
    expect(logs.filter((l) => l.includes("1.5 GB"))).toHaveLength(1); // not with every tick
  });
});

describe("whatever keeps turns from starting", () => {
  it("is told apart: a pause, the disk, a planned stop and an account", async () => {
    disk.free = 1.5;
    const { api, engine, create } = await start({ minFreeGb: 2 });
    engine.tx(() => engine.run("insert into accounts (runner_id, account, held_until, trouble) values (?, 'a', ?, ?)", engine.firstRunner(), engine.hoursFromNow(1), JSON.stringify({ text: "please log in again", since: engine.stamp() })));
    create();
    await api.pause("we move");
    await until(async () => (await api.status()).blocked, "the disk");
    expect(await api.status()).toMatchObject({ pause: { reason: "we move" }, blocked: expect.stringMatching(/^only 1\.5 GB are free/), accounts: [{ name: "a", trouble: { text: "please log in again" } }] });
    disk.free = 100;
    await until(async () => (await api.status()).blocked === null, "room on the disk");
    expect(await api.status()).toMatchObject({ pause: { reason: "we move" }, accounts: [{ trouble: { text: "please log in again" } }] });
    disk.free = 1.5;
    await until(async () => (await api.status()).blocked, "the disk again");
    await api.stop(5);
    expect((await api.status()).blocked).toMatch(/^the server stops as soon as .* at the latest; only 1\.5 GB are free/);
  });
});

describe("a planned stop", () => {
  it("starts nothing any more and waits for the running turns", async () => {
    const { engine, api, create, home } = await start();
    const running = create();
    await until(() => engine.getTask(running).state === "running", "the turn");
    expect(await api.stop(5)).toEqual({ activeTurns: 1 });
    const later = create();
    let stopped = false;
    void server!.stopRequested.then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 400));
    expect(stopped).toBe(false);
    expect(engine.getTask(later).state).toBe("queued");
    expect((await api.status()).blocked).toMatch(/^the server stops as soon as the running turns have ended, at /);
    writeFileSync(join(home, "go"), "");
    await server!.stopRequested;
    expect(engine.getTask(later).state).toBe("queued");
    expect(engine.listTurns(running)[0]!.exit).toBe("ok");
  });

  it("waits no longer than it was told, and only an operator can ask for it", async () => {
    const { engine, api, create, home, url } = await start();
    const task = create();
    await until(() => engine.getTask(task).state === "running", "the turn");
    await expect(api.stop(-1)).rejects.toMatchObject({ status: 400 });
    await expect(new TjorchClient({ url, token: "wrong" }).stop(0)).rejects.toMatchObject({ status: 401 });
    await api.stop(5);
    await api.stop(0); // whoever cannot wait after all
    await server!.stopRequested;
    await server!.close();
    expect((await start({ dataDir: home })).engine.listTurns(task)).toMatchObject([{ exit: "interrupted", failure: { kind: "restart", planned: true } }]);
  });
});

describe("the end of a server", () => {
  it("is an end of its connections too, and says of its own machine when that was", async () => {
    const { home, logs } = await start({ agents: {} });
    await server!.close();
    server = undefined;
    expect(logs.join("\n")).not.toContain("cannot be stored");
    const db = new DatabaseSync(join(home, "tjorch.db"), { readOnly: true });
    expect(db.prepare("select seen_at from runners").all()).toEqual([{ seen_at: expect.stringMatching(/^\d{4}-/) }]);
    db.close();
  });
});

describe("the machine an agent works on", () => {
  it("is kept awake from the start of the first turn, and no longer than the server runs", async () => {
    const home = folder();
    const held = join(home, "held");
    const path = process.env.PATH;
    mkdirSync(join(home, "bin"));
    for (const name of ["systemd-inhibit", "caffeinate"]) writeFileSync(join(home, "bin", name), `#!/bin/sh\necho held >> "${held}"\ncat\necho let go >> "${held}"\n`, { mode: 0o755 });
    process.env.PATH = `${join(home, "bin")}:${path}`;
    try {
      const { create } = await start({ dataDir: home });
      expect(existsSync(held)).toBe(false);
      create();
      await until(() => existsSync(held), "the hold");
      await until(() => existsSync(join(home, "began")), "the turn");
      expect(readFileSync(held, "utf8")).toBe("held\n");
      await server!.close();
      server = undefined;
      await until(() => readFileSync(held, "utf8") === "held\nlet go\n", "its end");
    } finally {
      process.env.PATH = path;
    }
  });
});

describe("copies of the database", () => {
  it("are whole, however much is written meanwhile, and closed to others", async () => {
    const { engine, home } = await start();
    const packed = join(home, "copy.db.gz");
    let copied = false;
    const copying = packDbAside(join(home, "tjorch.db"), packed, new AbortController().signal).finally(() => (copied = true));
    // Two rows that only exist together, written again and again.
    for (let i = 0; !copied; i++) {
      engine.tx(() => {
        engine.run("insert into meta (key, value) values (?, 1)", `a${i}`);
        engine.run("insert into meta (key, value) values (?, 1)", `b${i}`);
      });
      if (i % 20 === 0) await new Promise((r) => setImmediate(r));
    }
    await copying;
    expect(statSync(packed).mode & 0o777).toBe(0o600);
    const target = join(home, "copy.db");
    unpack(packed, target);
    const copy = new DatabaseSync(target, { readOnly: true });
    const count = (letter: string) => copy.prepare("select count(*) n from meta where key glob ?").get(`${letter}[0-9]*`)!.n;
    expect(count("a")).toBe(count("b"));
    expect(copy.prepare("pragma integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    copy.close();
    expect(readdirSync(home).filter((name) => name.startsWith("copy"))).toEqual(["copy.db", "copy.db.gz"]);
  });

  it("are made once a day; the latest are kept, and of the four weeks before the first of each", async () => {
    const home = folder();
    const backups = join(home, "backups");
    mkdirSync(backups);
    const daily = (day: string) => `daily-${day}.db.gz`;
    // Six weeks of January and February 2026, which has a Monday on the 5th. The server was off from the 19th to the 21st.
    for (let day = 0; day < 42; day++) if (day < 18 || day > 20) writeFileSync(join(backups, daily(new Date(Date.UTC(2026, 0, 1 + day)).toISOString().slice(0, 10))), "");
    writeFileSync(join(backups, "daily-2026-02-12.db.gz.part"), ""); // of a server that was killed
    const { api } = await start({ dataDir: home, keepBackups: 2 });
    const today = daily(new Date().toISOString().slice(0, 10));
    await until(() => readdirSync(backups).length === 6, "today's copy");
    expect(readdirSync(backups).sort()).toEqual([...["2026-01-22", "2026-01-26", "2026-02-02", "2026-02-09", "2026-02-11"].map(daily), today]);
    expect((await api.status()).lastBackup).toBe(statSync(join(backups, today)).mtime.toISOString());
    expect(statSync(backups).mode & 0o077).toBe(0);
    await server!.close();
    utimesSync(join(backups, today), 1, 1);
    await start({ dataDir: home, keepBackups: 2 });
    await new Promise((r) => setTimeout(r, 200));
    expect(statSync(join(backups, today)).mtimeMs).toBe(1000); // a restart makes no second one
  });

  it("begin when there is something to copy", async () => {
    const { home, create, api } = await start({ keepBackups: 2 });
    await new Promise((r) => setTimeout(r, 150));
    expect((await api.status()).lastBackup).toBeNull();
    const task = create();
    await until(async () => (await api.status()).lastBackup, "the first copy");
    const [name] = readdirSync(join(home, "backups")).filter((file) => file.endsWith(".db.gz"));
    unpack(join(home, "backups", name!), join(home, "copy.db"));
    const copy = new DatabaseSync(join(home, "copy.db"), { readOnly: true });
    expect(copy.prepare("select id from tasks").all()).toEqual([{ id: task }]);
    copy.close();
  });

  it("do not fill the disk: a copy that has no room is reported", async () => {
    disk.free = 0.5;
    const { engine, home, logs } = await start({ keepBackups: 2, minFreeGb: 1 });
    await until(() => kinds(engine).includes("server.backup_failed"), "the report");
    expect(readdirSync(join(home, "backups"))).toEqual([]);
    expect(logs.filter((l) => l.includes("today's copy of the database could not be made"))).toHaveLength(1);
  });

  it("take a quarter of what the server may store at most: the oldest go first, the latest never", async () => {
    const home = folder();
    const backups = join(home, "backups");
    mkdirSync(backups);
    const days = ["2026-01-05", "2026-01-06", "2026-01-07"].map((day) => join(backups, `daily-${day}.db.gz`));
    const before = join(backups, "before-schema-2.db.gz");
    for (const [i, file] of [before, ...days].entries()) (writeFileSync(file, Buffer.alloc(100_000)), utimesSync(file, i + 1, i + 1));
    const { api } = await start({ dataDir: home, keepBackups: 7, maxStorageGb: 0.001 }); // 250 kB for the copies
    await until(async () => Date.parse((await api.status()).lastBackup ?? "") > 10_000, "today's copy");
    const today = join(backups, `daily-${new Date().toISOString().slice(0, 10)}.db.gz`);
    await until(() => readdirSync(backups).length === 3, "room");
    expect(readdirSync(backups).sort()).toEqual([before, days[2]!, today].map((file) => basename(file)));
    await server!.close();
    rmSync(today);
    await start({ dataDir: home, keepBackups: 7, maxStorageGb: 0.000001 });
    await until(() => existsSync(today) && !existsSync(days[2]!), "less room");
    expect(existsSync(today)).toBe(true);
  });

  it("bring a server back to what it was, as docs/operation.md says", async () => {
    const { home, create, engine, logs } = await start();
    const kept = create();
    await until(() => existsSync(join(home, "began")), "the agent");
    engine.run("insert into runners (id, name, key, paired_at) values ('far', 'laptop', 'k', '2026-01-01T00:00:00.000Z')");
    const copy = join(home, "backups", "daily-2026-01-31.db.gz");
    await packDbAside(join(home, "tjorch.db"), copy, new AbortController().signal);
    const lost = create();
    // A server that crashed leaves its log of writes, which must not get into the restored database.
    const wal = join(folder(), "wal");
    copyFileSync(join(home, "tjorch.db-wal"), wal);
    await server!.close();
    copyFileSync(wal, join(home, "tjorch.db-wal"));

    for (const name of ["tjorch.db", "tjorch.db-wal", "tjorch.db-shm"]) rmSync(join(home, name), { force: true });
    unpack(copy, join(home, "tjorch.db"));

    writeFileSync(join(home, "go"), "");
    const again = await start({ dataDir: home });
    expect(again.engine.db.prepare("pragma integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(() => again.engine.getTask(lost)).toThrow();
    // It says once that whoever was revoked since then is let in again.
    const said = (lines: string[]) => lines.filter((line) => line.startsWith("this database is a copy from "));
    expect(said(logs)).toEqual([]);
    expect(said(again.logs)).toEqual([expect.stringMatching(/^this database is a copy from \d{4}-\d\d-\d\dT.*: laptop$/)]);
    // The turn that ran while the copy was made was cut off, as after a crash.
    await until(() => again.engine.lastTurn(kept)?.endedAt, "what the runner knows of it");
    expect(again.engine.listTurns(kept).at(-1)).toMatchObject({ exit: "interrupted" });
    expect(statSync(join(home, "tjorch.db")).mode & 0o077).toBe(0);
    await server!.close();
    expect(said((await start({ dataDir: home })).logs)).toEqual([]);
  });

  it("do not give the number of a task or turn again whose files are still there", async () => {
    const { engine, home, create } = await start();
    writeFileSync(join(home, "go"), "");
    const copy = join(folder(), "copy.db");
    copyDbFile(join(home, "tjorch.db"), copy);
    const lost = create();
    await until(() => engine.listTurns(lost).at(-1)?.exit, "the turn");
    const lostTurn = engine.listTurns(lost).at(-1)!.id;
    writeFileSync(join(home, "turns", `${lostTurn}.jsonl`), "what the lost turn said\n");
    mkdirSync(join(home, "worktrees", `task-${lost + 3}`), { recursive: true }); // of a task the copy does not know either
    await server!.close();
    copyFileSync(copy, join(home, "tjorch.db"));

    const again = await start({ dataDir: home });
    const next = again.create();
    expect(next).toBe(lost + 4);
    await until(() => again.engine.listTurns(next).at(-1)?.exit, "the turn");
    expect(again.engine.listTurns(next).at(-1)!.id).toBeGreaterThan(lostTurn);
    expect(readFileSync(join(home, "turns", `${lostTurn}.jsonl`), "utf8")).toBe("what the lost turn said\n");
  });
});

describe("a database that is lost", () => {
  const problems = async (dataDir: string) => (await checkSetup({ dataDir, agents: {} })).problems.filter((p) => p.about === "the database");
  /** A data directory in which a turn has run. */
  const used = async () => {
    const { engine, home, create } = await start();
    writeFileSync(join(home, "go"), "");
    const task = create();
    await until(() => engine.listTurns(task).at(-1)?.exit, "the turn");
    await server!.close();
    server = undefined;
    return home;
  };

  it("is not replaced by an empty one while the output of turns is there: that would look as if there had never been anything", async () => {
    const home = await used();
    expect(await problems(home)).toEqual([]);
    rmSync(join(home, "tjorch.db"));
    const said = /^there is nothing in .*tjorch\.db, but turns have left their output in .*turns, so the database that knew them is lost\. Bring back a copy from .*backups/;
    await expect(start({ dataDir: home })).rejects.toThrow(said);
    await expect(start({ dataDir: home })).rejects.toThrow(said); // what the first try left behind changes nothing
    expect(await problems(home)).toMatchObject([{ stops: true, problem: expect.stringMatching(said) }]);
    renameSync(join(home, "turns"), join(home, "turns.before"));
    expect(await problems(home)).toEqual([]);
    expect((await start({ dataDir: home })).engine.listTasks()).toEqual([]);
  });

  it("is said to be damaged, and what to do", async () => {
    const home = await used();
    const file = join(home, "tjorch.db");
    const whole = readFileSync(file);
    for (const damaged of [Buffer.concat([Buffer.alloc(100, "x"), whole.subarray(100)]), Buffer.concat([whole.subarray(0, 4096 * 2), Buffer.alloc(whole.length - 4096 * 2, "x")])]) {
      writeFileSync(file, damaged);
      const said = /tjorch\.db is damaged \(.*\)\. Bring back a copy from .*backups, as docs\/operation\.md says/;
      await expect(start({ dataDir: home })).rejects.toThrow(said);
      expect(await problems(home)).toMatchObject([{ stops: true, problem: expect.stringMatching(said) }]);
    }
  });
});

describe("a port that is taken", () => {
  it("is named, with what to do", async () => {
    const { url } = await start();
    await expect(start({ port: Number(new URL(url).port) })).rejects.toThrow(/^another program listens on 127\.0\.0\.1:\d+; end it, or name another `port` in config\.toml$/);
  });
});

describe("an update that changes the schema", () => {
  const old = () => {
    const home = folder();
    const db = new DatabaseSync(join(home, "tjorch.db"));
    db.exec(`${MIGRATIONS[0]}; pragma application_id = 1953132402; pragma user_version = 1`);
    db.close();
    return home;
  };
  const schema = (file: string) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare("pragma user_version").get()!.user_version;
    } finally {
      db.close();
    }
  };
  const copy = `before-schema-${MIGRATIONS.length}.db.gz`;

  it("leaves a copy from before", async () => {
    const home = old();
    const { logs } = await start({ dataDir: home });
    expect(schema(join(home, "tjorch.db"))).toBe(MIGRATIONS.length);
    unpack(join(home, "backups", copy), join(home, "before.db"));
    expect(schema(join(home, "before.db"))).toBe(1);
    expect(logs[0]).toContain(join(home, "backups", copy));
    await server!.close();
    rmSync(join(home, "backups", copy));
    await start({ dataDir: home });
    expect(existsSync(join(home, "backups", copy))).toBe(false); // nothing changes any more
  });

  it("does not happen without that copy", async () => {
    const home = old();
    mkdirSync(join(home, "backups", copy, "in the way"), { recursive: true });
    await expect(start({ dataDir: home })).rejects.toThrow(/cannot be copied to .*, so it is not changed to the new schema/);
    expect(schema(join(home, "tjorch.db"))).toBe(1);
    rmSync(join(home, "backups", copy), { recursive: true });
    await start({ dataDir: home }); // the lock on the directory is not left behind
  });
});
