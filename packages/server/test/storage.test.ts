// What the server stores: files as they arrive and go, how much there is, what it does when it gets tight, and what it says about it.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TjorchClient, type Attachment } from "@tjorch/client";
import { Accounts, AgentCalls, Engine, openDb, Pairing, person, Runners } from "@tjorch/core";
import { directoryDocks, beginAt } from "../../core/test/docks.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";
import { Storage } from "../src/storage.js";

/** The disk in GB, as the server sees it. */
const disk = vi.hoisted(() => ({ size: 1000, free: 900 }));
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), statfsSync: () => ({ blocks: disk.size * 1e6, bfree: disk.free * 1e6, bavail: disk.free * 1e6, bsize: 1000 }) }));

const jo = person("jo");
let server: Running | undefined;
afterEach(async () => {
  vi.useRealTimers();
  Object.assign(disk, { size: 1000, free: 900 });
  await server?.close();
  server = undefined;
});

async function until(check: () => unknown, what: string) {
  for (const end = Date.now() + 10_000; !(await check()); ) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A server that starts no agents. */
async function start(options: Partial<ServeOptions> = {}) {
  const home = options.dataDir ?? mkdtempSync(join(tmpdir(), "tjorch-storage-"));
  const logs: string[] = [];
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: home }), maxParallel: 0, agents: { a: { command: "true" } }, tickMs: 20, log: (m) => logs.push(m), ...options });
  const { engine } = server;
  const api = new TjorchClient({ url: server.url, token: server.operatorToken });
  return { home, logs, engine, api, create: (goal: string) => engine.createTask({ goal, agent: "a", writes: [] }, jo) };
}

describe("attachments on the disk", () => {
  it("are one file on the disk if they are equal, which is there until the last of them has gone", async () => {
    const { api, engine, create } = await start();
    const [one, other] = [create("one"), create("other")];
    const data = new Blob(["the same"]);
    const attach = async (task: number, name: string) => (await api.attach(task, { name, data })).attachment;
    const [first, second] = [await attach(one.id, "a.txt"), await attach(other.id, "b.txt")];
    const of = (a: Attachment) => statSync(engine.attachments.path(a));
    expect(of(first)).toMatchObject({ ino: of(second).ino, nlink: 2 });
    expect(of(first).mode & 0o777).toBe(0o400);
    expect(engine.attachments.bytes()).toBe(8);
    engine.close(one.id, null, jo);
    engine.run("update tasks set finished_at = '2020-01-01T00:00:00.000Z' where id = ?", one.id);
    engine.attachments.forget(30);
    expect([engine.attachments.exists(first), engine.attachments.bytes()]).toEqual([false, 8]);
    expect(await (await api.attachment(second.id)).text()).toBe("the same");
    // One that somebody has written into is not taken for a new one.
    chmodSync(engine.attachments.path(second), 0o600);
    writeFileSync(engine.attachments.path(second), "changed!");
    const third = await attach(other.id, "c.txt");
    expect(readFileSync(engine.attachments.path(third), "utf8")).toBe("the same");
    await api.attach(other.id, { name: "d.txt", data }, { requestKey: "k" });
    await api.attach(other.id, { name: "d.txt", data }, { requestKey: "k" });
    expect(engine.attachments.of(other.id).map((a) => a.name)).toEqual(["b.txt", "c.txt", "d.txt"]);
  });

  it("leave nothing behind if they do not arrive as a whole, are too large or are refused", async () => {
    const { api, engine, home, create } = await start();
    const task = create("t").id;
    const waiting = join(home, "attachments", "incoming");
    const [host, port] = new URL(server!.url).host.split(":");
    const cut = request({ host, port, path: `/api/v1/tasks/${task}/attachments?name=a`, method: "POST", headers: { authorization: `Bearer ${server!.operatorToken}`, "idempotency-key": "cut", "content-length": 1000 } });
    cut.on("error", () => {});
    cut.write("only the beginning");
    await until(() => existsSync(waiting) && readdirSync(waiting).length === 1, "the beginning of the file");
    cut.destroy();
    await until(() => readdirSync(waiting).length === 0, "the end of it");
    await expect(api.attach(task, { name: "large.bin", data: new Blob([new Uint8Array(25_000_001)]) })).rejects.toThrow(/larger than 25 MB/);
    await expect(api.attach(999, { name: "a", data: new Blob(["x"]) })).rejects.toMatchObject({ status: 404 });
    await until(() => readdirSync(waiting).length === 0, "nothing left behind");
    expect(engine.attachments.of(task)).toEqual([]);
    // What a server that was killed had begun is gone with the next start, and a file that is lost is not counted.
    writeFileSync(join(waiting, "half"), "x");
    const { attachment } = await api.attach(task, { name: "a", data: new Blob(["x"]) });
    rmSync(engine.attachments.path(attachment));
    expect(engine.attachments.bytes()).toBe(1);
    await server!.close();
    const again = await start({ dataDir: home });
    expect([existsSync(waiting), again.engine.attachments.bytes()]).toEqual([false, 0]);
    await expect(again.api.attachment(attachment.id)).rejects.toThrow(/is gone/);
  });
});

describe("what may be stored", () => {
  /** Without a server. `look(gb)` is a minute later, when the copies take so many GB, and returns what is said then. */
  function storage({ maxGb = 20 } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "tjorch-storage-"));
    const engine = new Engine(openDb(join(dir, "tjorch.db")), { attachmentsDir: join(dir, "attachments") });
    beginAt(engine, dir);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-03-01T12:00:00Z") });
    const runners = new Runners(engine, new Accounts(engine), new AgentCalls(engine, { full: () => null, log: () => {} }));
    const pairing = new Pairing(engine, runners, true);
    let taken = 0;
    const open = () => new Storage({ engine, pairing, runners, dataDir: dir, maxGb, copies: () => taken * 1e9, log: () => {} });
    let current = open();
    const look = (gb: number) => {
      taken = gb;
      vi.setSystemTime(Date.now() + 60_000);
      current.look();
      return current.warnings.map(({ kind, text }) => `${kind}: ${text}`);
    };
    const told = () => engine.events({ after: 0, limit: 1000 }).map((e) => e.kind).filter((kind) => kind.startsWith("server."));
    return { look, told, restart: () => void (current = open()), full: () => current.full, growth: async () => (await current.report(jo)).growth };
  }

  it("is told once at 80 percent, and again only after there was less than 75, also over a restart", () => {
    const { look, told, restart } = storage();
    expect(look(15.9)).toEqual([]);
    const said = "storage: The storage of this server is filling up: 16.1 of 20 GB are taken. From 19.0 GB on it takes no new files. `tjorch storage` says what takes the room; the limit is maxStorageGb in config.toml.";
    expect(look(16.1)).toEqual([said]);
    restart();
    expect(look(15.1)).toEqual([said.replace("16.1", "15.1")]);
    expect(look(16.1)).toHaveLength(1);
    expect(told()).toEqual(["server.storage_high"]);
    expect(look(14.9)).toEqual([]);
    expect(look(15.9)).toEqual([]);
    expect(look(16.1)).toHaveLength(1);
    expect(told()).toEqual(["server.storage_high", "server.storage_ok", "server.storage_high"]);
  });

  it("is as much as there is without a limit, and a disk counts only if it has less room than the server may take", () => {
    const { look, full } = storage();
    disk.free = 21; // of 1000, and most of it is of others
    expect([look(1), full()]).toEqual([[], null]);
    Object.assign(disk, { size: 100, free: 19 });
    expect(look(1)).toEqual(["disk: The disk of this server is filling up: 19.0 of 100.0 GB are free. Below 5.0 GB it takes no new files."]);
    expect(full()).toBe(null);
    disk.free = 4;
    expect(full()).toBe("The disk of this server is nearly full (4.0 of 100.0 GB are free), so it takes no new files. An operator has to make room on it.");
    vi.useRealTimers();
    Object.assign(disk, { size: 1000, free: 900 });
    const unlimited = storage({ maxGb: 0 });
    expect([unlimited.look(500), unlimited.full()]).toEqual([[], null]);
  });

  it("says how fast it grows, and when the limit is reached if it goes on like that", async () => {
    const { look, growth } = storage();
    const days = (n: number) => vi.setSystemTime(Date.now() + n * 86_400_000);
    look(1);
    expect(await growth()).toBe(null);
    days(10);
    look(3);
    // 17 GB are left, and 2 took 10.5 days. The database has grown by a little as well.
    expect(await growth()).toEqual({ since: "2026-03-01", bytes: expect.closeTo(2e9, -6), limitOn: "2026-06-08" });
    look(0.5);
    expect(await growth()).toEqual({ since: "2026-03-01", bytes: expect.closeTo(-0.5e9, -6), limitOn: null });
    days(29);
    look(4);
    expect(await growth()).toMatchObject({ since: "2026-03-11" }); // no more than 30 days
  });
});

describe("a server with little room", () => {
  it("takes no new files, says why and goes on with everything else", async () => {
    const { api, engine, create, logs } = await start({ maxStorageGb: 0.0001 });
    const { id } = create("t");
    await expect(api.attach(id, { name: "a", data: new Blob(["x"]) })).rejects.toMatchObject({ status: 507, code: "storage_full", message: expect.stringMatching(/^The storage of this server is nearly full \(0\.\d of 0\.0001 GB\), so it takes no new files\. An operator can make room or raise maxStorageGb\.$/) });
    expect([engine.attachments.of(id), engine.attachments.bytes()]).toEqual([[], 0]);
    await api.message(id, "Go on without it.");
    await until(async () => (await api.status()).warnings.length, "the warning");
    expect((await api.status()).warnings).toEqual([{ kind: "storage", text: expect.stringContaining("nearly full"), since: expect.any(String) }]);
    expect(logs.filter((line) => line.includes("nearly full"))).toHaveLength(1);
  });

  it("tells that nobody but its operators", async () => {
    const { api } = await start({ maxStorageGb: 0.0001 });
    await until(async () => (await api.status()).warnings.length, "the warning");
    const { link } = await api.invite("kim");
    const res = await fetch(`${server!.url}/api/v1/login/invitation`, { method: "POST", headers: { "idempotency-key": "k" }, body: JSON.stringify({ token: link.split("=")[1], password: "a long enough password" }) });
    const cookie = res.headers.getSetCookie().map((set) => set.split(";")[0]).join("; ");
    const get = (path: string) => fetch(`${server!.url}/api/v1${path}`, { headers: { cookie } });
    expect(await (await get("/status")).json()).toMatchObject({ warnings: [] });
    expect((await get("/storage")).status).toBe(403);
  });
});

describe("GET /storage", () => {
  it("says what takes the room, for which space and task, and what would make some", async () => {
    const { api, engine, home, create } = await start({ maxStorageGb: 20 });
    const [old, open] = [create("Old"), create("Open")];
    const kims = engine.createTask({ goal: "Nobody else's business", agent: "a", writes: [] }, person("kim"));
    const data = new Blob([new Uint8Array(2_000_000)]);
    for (const { id } of [old, open]) await api.attach(id, { name: "same.bin", data });
    await api.attach(old.id, { name: "old.bin", data: new Blob([new Uint8Array(1_000_000)]) });
    // What a turn has written, and a worktree.
    const { turn } = engine.claim(old.id, { adapter: "generic", account: "a", cwd: "/" })!;
    mkdirSync(join(home, "turns"), { recursive: true });
    writeFileSync(join(home, "turns", `${turn.id}.jsonl`), "x".repeat(50_000));
    engine.endTurn(turn.id, { exit: "ok" });
    mkdirSync(join(home, "worktrees", `task-${kims.id}`, "api"), { recursive: true });
    writeFileSync(join(home, "worktrees", `task-${kims.id}`, "api", "file"), "x".repeat(200_000));
    engine.close(old.id, null, jo);
    engine.run("update tasks set finished_at = '2020-01-01T00:00:00.000Z' where id = ?", old.id);

    const s = await api.storage();
    expect(s).toMatchObject({ attachments: 3_000_000, copies: expect.any(Number), limit: 20e9, disk: { bytes: 1000e9, free: 900e9 }, growth: null });
    expect(s.total).toBe(s.database.bytes - s.database.free + s.attachments + s.copies);
    expect(s.runners).toEqual([{ name: "here", output: 50_000, worktrees: expect.any(Number) }]);
    expect(s.runners[0]!.worktrees).toBeGreaterThanOrEqual(200_000);
    expect(s.tasks).toEqual([
      { id: old.id, space: "jo", title: "Old", database: expect.any(Number), attachments: 3_000_000, output: 50_000, worktrees: 0 },
      { id: open.id, space: "jo", title: "Open", database: expect.any(Number), attachments: 2_000_000, output: 0, worktrees: 0 },
      { id: kims.id, space: "kim", title: null, database: expect.any(Number), attachments: 0, output: 0, worktrees: s.runners[0]!.worktrees },
    ]);
    expect(s.spaces.map(({ space, attachments }) => [space, attachments])).toEqual([["jo", 5_000_000], ["kim", 0]]);
    // The file that the open task has as well would stay.
    expect(s.room).toEqual([{ setting: "keepFilesDays", days: 30, stored: 1_000_000, output: 50_000 }]);
  });
});

describe("GET /metrics", () => {
  const get = (token?: string) => fetch(`${server!.url}/metrics`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

  it("answers monitoring that has the token for it, in the format of Prometheus and with numbers only", async () => {
    const { api, create } = await start({ metricsToken: "for-monitoring-and-nobody-else", maxStorageGb: 20 });
    create("A secret goal");
    for (const token of [undefined, "wrong", server!.operatorToken]) expect((await get(token)).status).toBe(401);
    const res = await get("for-monitoring-and-nobody-else");
    expect([res.status, res.headers.get("content-type")]).toEqual([200, "text/plain; version=0.0.4; charset=utf-8"]);
    const text = await res.text();
    for (const line of text.trimEnd().split("\n")) expect(line).toMatch(/^(# (HELP|TYPE) tjorch_\w+ .+|tjorch_\w+(\{\w+="\w+"\})? \d+)$/);
    for (const line of ["tjorch_ready 1", 'tjorch_runners{connected="true"} 1', 'tjorch_runners{connected="false"} 0', 'tjorch_tasks{state="queued"} 1', "tjorch_turns_running 0", "tjorch_storage_limit_bytes 20000000000", "tjorch_disk_free_bytes 900000000000"]) expect(text).toContain(`\n${line}\n`);
    expect(text).not.toContain("secret");
    // What counts for the limit is everything but `database_free`.
    const stored = [...text.matchAll(/^tjorch_storage_bytes\{kind="(\w+)"\} (\d+)$/gm)].filter(([, kind]) => kind !== "database_free").reduce((sum, [, , bytes]) => sum + Number(bytes), 0);
    expect(stored).toBe((await api.storage()).total);
  });

  it("is no address at all without that token in the configuration", async () => {
    await start();
    expect((await get(server!.operatorToken)).status).toBe(404);
  });
});
