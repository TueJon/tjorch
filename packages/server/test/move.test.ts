// A server goes from one data directory to another as a file. What a whole move looks like to somebody who types it is in packages/cli/test/move.test.ts.
import fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { copyDbFile, openDb } from "@tjorch/core";
import { checkRunnerHome, isServerHome, openRunnerHome, RUNNER_DATABASE } from "@tjorch/runner";
import { exportServer, importServer, undoExport, whyNoServer } from "../src/index.js";

const OWN = "a".repeat(32);
const split = (config: string) => ({ server: config.replace("agents\n", ""), machine: config.includes("agents\n") ? "agents\n" : null });
const joinConfig = (server: string, runner: boolean) => server + (runner ? "agents\n" : "");
const nothing = async () => {};

/** The data directory of a server that has ended, with agents beside it or without. */
function server({ agents = true } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "tjorch-move-"));
  const db = openDb(join(dir, "tjorch.db"));
  db.exec("delete from meta where key = 'runner'; delete from runners");
  if (agents) {
    db.prepare("insert into meta (key, value) values ('runner', ?)").run(OWN);
    db.prepare("insert into runners (id, name, rev, boot) values (?, 'here', 2, 'first')").run(OWN);
    db.exec("insert into runner_records (kind, name, rev, body) values ('tree', 'one', 1, '{}'), ('machine', '', 2, '{}'); insert into runner_boots (first, boot) values (1, 'first')");
  }
  db.close();
  writeFileSync(join(dir, "config.toml"), agents ? "port\nagents\n" : "port\n");
  for (const name of ["operator-token", "url", "push-key"]) writeFileSync(join(dir, name), name, { mode: 0o600 });
  for (const name of ["attachments/1", "plugins/one-abc", "plugin-data/one", "backups", "turns", "dock/.git"]) mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, "attachments/1/large"), Buffer.alloc(9 * 1024 * 1024, "0123456789"));
  writeFileSync(join(dir, "attachments/1/empty"), "");
  writeFileSync(join(dir, "plugins/one-abc/run"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync("run", join(dir, "plugins/one-abc/link"));
  chmodSync(join(dir, "plugins/one-abc"), 0o750);
  writeFileSync(join(dir, "turns/1.log"), "said");
  return dir;
}

/** The data directory of a machine with agents, which a server has let in. */
function machine({ id = OWN, rev = 2, boot = "first", config = "agents\n" }: { id?: string; rev?: number; boot?: string; config?: string | null } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "tjorch-move-"));
  const db = openDb(join(dir, "runner.db"), undefined, RUNNER_DATABASE);
  db.prepare("insert into identity (one, id, server) values (1, ?, 'https://one.example')").run(id);
  for (let i = 1; i <= rev; i++) db.prepare("insert into runner_records (kind, name, rev, body) values ('tree', ?, ?, '{}')").run(`${i}`, i);
  if (rev) db.prepare("insert into runner_boots (first, boot) values (1, ?)").run(boot);
  db.close();
  if (config) writeFileSync(join(dir, "config.toml"), config);
  mkdirSync(join(dir, "turns"));
  return dir;
}

const file = () => join(mkdtempSync(join(tmpdir(), "tjorch-move-file-")), "server");
const move = (dataDir: string, to: string, more = {}) => exportServer({ dataDir, file: to, split, stop: nothing, beforeMove: nothing, ...more });
const take = (dataDir: string, from: string, more = {}) => importServer({ dataDir, file: from, join: joinConfig, beforeMove: nothing, ...more });

function rows(path: string, sql: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

/** Everything in a data directory that matters: names, kinds, modes and contents. */
function contentsOf(dir: string): Record<string, string> {
  const all: Record<string, string> = {};
  const look = (path: string): void => {
    for (const name of readdirSync(join(dir, path)).sort()) {
      const [at, there] = [join(path, name), join(dir, path, name)];
      const stats = lstatSync(there);
      const as = at.replace(/^before-import-\d+/, "before-import");
      if (/\.lock$|-shm$|-wal$/.test(name)) continue;
      if (stats.isSymbolicLink()) all[as] = `-> ${readlinkSync(there)}`;
      else if (stats.isDirectory()) (all[`${as}/`] = (stats.mode & 0o777).toString(8)), look(at);
      else if (name === "tjorch.db") all[as] = JSON.stringify([rows(there, "select key, value from meta order by key"), rows(there, "select id, name, rev, key, paired_at, revoked_at from runners"), rows(there, "select kind, name, rev from runner_records order by rev")]);
      else if (name === "runner.db") all[as] = JSON.stringify([rows(there, "select id, server from identity"), rows(there, "select kind, name, rev from runner_records order by rev"), rows(there, "select * from runner_boots")]);
      else all[as] = `${(stats.mode & 0o777).toString(8)} ${stats.size} ${readFileSync(there, "latin1").slice(0, 40)}`;
    }
  };
  look("");
  return all;
}

const WRITES = ["appendFileSync", "chmodSync", "copyFileSync", "mkdirSync", "openSync", "renameSync", "rmSync", "rmdirSync", "symlinkSync", "writeFileSync"] as const;

/** Lets `work` change that many things on the disk, and then nothing more, as if its process had been killed. True if that has cut it off. */
async function cutAfter(changes: number, work: () => unknown): Promise<boolean> {
  const real = Object.fromEntries(WRITES.map((name) => [name, fs[name]]));
  let cut = false;
  for (const name of WRITES) {
    Object.assign(fs, {
      [name]: (...args: unknown[]) => {
        if ((cut ||= changes-- <= 0)) throw new Error("killed");
        return (real[name] as (...args: unknown[]) => unknown)(...args);
      },
    });
  }
  syncBuiltinESMExports();
  try {
    await work();
  } catch (err) {
    if (!cut) throw err;
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
  return cut;
}

describe("an export", () => {
  it("writes the whole server to one file, which only its user may read, and leaves a runner with everything it had", async () => {
    const [dir, to] = [server(), file()];
    const before = contentsOf(dir);
    expect(await move(dir, to)).toBe(true);
    expect(statSync(to).mode & 0o777).toBe(0o600);
    expect(rows(to, "select name, rev from runners")).toEqual([{ name: hostname(), rev: 2 }]);
    expect(rows(to, "select (select count(*) from runner_records) + (select count(*) from runner_boots) + (select count(*) from meta where key = 'runner') as n")).toEqual([{ n: 0 }]);
    expect(rows(to, "select distinct path from packed_files where path like 'turns%' or path like 'dock%' or path like 'backups%' or path like 'operator%'")).toEqual([]);

    const { "moved/": mode, ...after } = contentsOf(dir);
    expect(mode).toBe("700");
    expect(after).toEqual({
      ...Object.fromEntries(Object.entries(before).map(([name, value]) => [/^(turns|dock)/.test(name) ? name : `moved/${name}`, value])),
      "config.toml": "600 7 agents\n",
      "runner.db": JSON.stringify([[{ id: OWN, server: null }], [{ kind: "tree", name: "one", rev: 1 }, { kind: "machine", name: "", rev: 2 }], [{ first: 1, boot: "first" }]]),
    });
    expect(whyNoServer(dir)).toContain("has moved to another machine");
    expect(() => checkRunnerHome(dir)).not.toThrow();
    await expect(move(dir, file())).rejects.toThrow(`there is no server in ${dir} any more; it has moved to another machine`);
  });

  it("of a server without agents leaves nothing but what was set aside", async () => {
    const dir = server({ agents: false });
    await move(dir, file());
    expect(readdirSync(dir).filter((name) => !name.endsWith(".lock")).sort()).toEqual(["dock", "moved", "turns"]);
  });

  it("can be cut off anywhere: then nothing has changed, or the same command does the rest, or it is taken back", async () => {
    const reference = server();
    const before = contentsOf(reference);
    await move(reference, file());
    const after = contentsOf(reference);
    let [untouched, begun] = [0, 0];
    for (let changes = 0; ; changes++) {
      const [dir, to] = [server(), file()];
      if (!(await cutAfter(changes, () => move(dir, to)))) break;
      if (!existsSync(join(dir, "moved"))) {
        untouched++;
        expect(contentsOf(dir)).toEqual(before);
        expect(whyNoServer(dir)).toBeNull();
        continue;
      }
      begun++;
      expect(whyNoServer(dir)).toContain("has moved");
      expect(rows(to, "select count(*) as n from packed_files where path = 'config.toml'")).toEqual([{ n: 1 }]);
      // One of them is finished, the other taken back; both can be cut off once more.
      if (changes % 2) {
        if (isServerHome(dir)) {
          await cutAfter(begun % 3, () => move(dir, to));
          if (isServerHome(dir)) expect(await move(dir, to)).toBe(false);
        }
        expect(contentsOf(dir)).toEqual(after);
      } else {
        await cutAfter(begun % 5, () => undoExport(dir, split));
        if (existsSync(join(dir, "moved"))) undoExport(dir, split);
        expect(contentsOf(dir)).toEqual(before);
      }
    }
    expect(untouched).toBeGreaterThan(2);
    expect(begun).toBeGreaterThan(8);
  }, 60_000);

  it("is refused where it would lose something", async () => {
    const to = file();
    await expect(move(mkdtempSync(join(tmpdir(), "tjorch-move-")), to)).rejects.toThrow("there is no server in");
    const dir = server();
    writeFileSync(to, "mine");
    let stopped = false;
    const stop = async () => void (stopped = true);
    await expect(move(dir, to, { stop })).rejects.toThrow(`${to} exists already`);
    const db = new DatabaseSync(join(dir, "tjorch.db"));
    db.exec("pragma user_version = 1");
    db.close();
    await expect(move(dir, file(), { stop })).rejects.toThrow("start the server once with it");
    expect(stopped).toBe(false);
  });

  it("changes nothing if the service cannot be removed", async () => {
    const [dir, to] = [server(), file()];
    const before = contentsOf(dir);
    await expect(move(dir, to, { beforeMove: async () => Promise.reject(new Error("no bus")) })).rejects.toThrow("no bus");
    expect(contentsOf(dir)).toEqual(before);
    expect(existsSync(to)).toBe(false);
  });

  it("is taken back with everything, and the settings the machine has got meanwhile are kept beside it", async () => {
    const dir = server();
    const before = contentsOf(dir);
    await move(dir, file());
    writeFileSync(join(dir, "config.toml"), "agents\nmore\n");
    expect(undoExport(dir, split)).toBe(join(dir, "config.toml.machine"));
    expect(contentsOf(dir)).toEqual({ ...before, "config.toml.machine": "600 12 agents\nmore\n" });
    expect(() => undoExport(dir, split)).toThrow("no server has been moved away from");
  });

  it("is not taken back once this machine works for the server over there", async () => {
    const dir = server();
    await move(dir, file());
    const { identity, close } = openRunnerHome(dir, { agents: {} });
    expect(identity.id).toBe(OWN);
    identity.letIn({ server: "https://two.example", id: OWN, code: "AAAA" });
    close();
    expect(() => undoExport(dir, split)).toThrow("this machine works for https://two.example already");
    expect(whyNoServer(dir)).toContain("work for https://two.example");
  });
});

describe("an import", () => {
  it("is the server as it was, on a machine where nothing was", async () => {
    const [from, to, dir] = [server(), file(), join(mkdtempSync(join(tmpdir(), "tjorch-move-")), "new")];
    const before = contentsOf(from);
    await move(from, to);
    expect(await take(dir, to)).toEqual({ finished: false, runner: null, aside: null });
    const goes = (name: string) => /^(attachments|plugins|plugin-data|push-key)/.test(name);
    const after = contentsOf(dir);
    expect(Object.fromEntries(Object.entries(after).filter(([name]) => goes(name)))).toEqual(Object.fromEntries(Object.entries(before).filter(([name]) => goes(name))));
    expect(Object.keys(after).filter((name) => !goes(name))).toEqual(["config.toml", "tjorch.db"]);
    expect(after["config.toml"]).toBe("600 5 port\n");
    expect(rows(join(dir, "tjorch.db"), "select 1 from sqlite_master where name = 'packed_files'")).toEqual([]);
    expect(whyNoServer(dir)).toBeNull();
    await expect(take(dir, to)).rejects.toThrow(`there is a server in ${dir} already`);
  });

  it("makes the runner of the machine it comes to part of the server, with everything it has there", async () => {
    const [from, to, dir] = [server({ agents: false }), file(), machine({ rev: 3 })];
    const db = new DatabaseSync(join(from, "tjorch.db"));
    db.prepare("insert into runners (id, name, rev, boot, key, paired_at) values (?, 'laptop', 2, 'first', 'k', '2026')").run(OWN);
    db.close();
    writeFileSync(join(dir, "login.json"), "{}");
    await move(from, to);
    const { finished, runner, aside } = await take(dir, to);
    expect([finished, runner]).toEqual([false, "laptop"]);
    expect(readdirSync(aside!).filter((name) => !/-(wal|shm)$/.test(name)).sort()).toEqual(["config.toml", "login.json", "runner.db"]);
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe("port\nagents\n");
    const [meta, runners, records] = JSON.parse(contentsOf(dir)["tjorch.db"]!) as [Array<{ key: string }>, unknown, unknown[]];
    expect(meta).toContainEqual({ key: "runner", value: OWN });
    expect(runners).toEqual([{ id: OWN, name: "laptop", rev: 2, key: null, paired_at: null, revoked_at: null }]);
    expect(records).toHaveLength(3); // the third is what the server did not have yet
    expect(whyNoServer(dir)).toBeNull();
  });

  it("can be cut off anywhere: then nothing has changed, or the same command does the rest", async () => {
    const [from, to] = [server(), file()];
    await move(from, to);
    const reference = machine();
    const before = contentsOf(reference);
    await take(reference, to);
    const after = contentsOf(reference);
    let [untouched, begun] = [0, 0];
    for (let changes = 0; ; changes++) {
      const dir = machine();
      if (!(await cutAfter(changes, () => take(dir, to)))) break;
      if (existsSync(join(dir, "incoming"))) {
        begun++;
        expect(whyNoServer(dir)).toContain("a server was being moved into");
        expect(() => checkRunnerHome(dir)).toThrow("is the data directory of a server");
        await cutAfter(begun % 4, () => take(dir, to));
        if (existsSync(join(dir, "incoming"))) expect(await take(dir, to)).toMatchObject({ finished: true });
      } else if (!isServerHome(dir)) {
        untouched++;
        expect(Object.fromEntries(Object.entries(contentsOf(dir)).filter(([name]) => !name.startsWith("incoming.part")))).toEqual(before);
        expect(() => checkRunnerHome(dir)).not.toThrow();
        await take(dir, to);
      }
      expect(contentsOf(dir)).toEqual(after);
    }
    expect(untouched).toBeGreaterThan(8);
    expect(begun).toBeGreaterThan(8);
  }, 60_000);

  it("leaves the directory alone if the file cannot be used", async () => {
    const [from, to] = [server(), file()];
    copyDbFile(join(from, "tjorch.db"), join(from, "copy"));
    await move(from, to);
    const dir = machine();
    const before = contentsOf(dir);
    const refuses = async (name: string, why: string | RegExp) => {
      let asked = false;
      await expect(take(dir, name, { beforeMove: async () => void (asked = true) })).rejects.toThrow(why);
      expect(asked).toBe(false);
      expect(contentsOf(dir)).toEqual(before);
    };
    await refuses(join(from, "copy"), "docs/operation.md");
    writeFileSync(join(from, "text"), "not a database".repeat(100));
    await refuses(join(from, "text"), /cannot be used/);
    await refuses(join(from, "nowhere"), /ENOENT/);
    const half = join(from, "half");
    writeFileSync(half, readFileSync(to).subarray(0, 5 * 1024 * 1024));
    await refuses(half, /cannot be used/);
    for (const path of ["../outside", "/outside", "tjorch.db", "plugins/../../outside"]) {
      const bad = join(from, "bad");
      rmSync(bad, { force: true });
      fs.copyFileSync(to, bad);
      const db = new DatabaseSync(bad);
      db.prepare("insert into packed_files (path, kind, mode, data) values (?, 'file', 420, ?)").run(path, Buffer.from("x"));
      db.close();
      await refuses(bad, "it has a file that belongs somewhere else");
    }
  });

  it("refuses the directory of a runner the server does not know, or knows more of than it has itself", async () => {
    const [from, to] = [server(), file()];
    await move(from, to);
    await expect(take(machine({ id: "b".repeat(32) }), to)).rejects.toThrow("belongs to a runner of https://one.example, which the server in this file does not know");
    await expect(take(machine({ rev: 1 }), to)).rejects.toThrow("lacks records the server has of it");
    await expect(take(machine({ boot: "another" }), to)).rejects.toThrow("lacks records the server has of it");
  });

  it("comes back to where it was exported, and what was set aside then is out of the way", async () => {
    const [dir, to, back] = [server(), file(), file()];
    await move(dir, to);
    const other = join(mkdtempSync(join(tmpdir(), "tjorch-move-")), "new");
    await take(other, to);
    await move(other, back);
    const { runner, aside } = await take(dir, back);
    expect(runner).toBe(hostname());
    expect(readdirSync(aside!)).toContain("moved");
    expect(existsSync(join(dir, "moved"))).toBe(false);
    expect(whyNoServer(dir)).toBeNull();
    expect(JSON.parse(contentsOf(dir)["tjorch.db"]!)[2]).toHaveLength(2);
  });
});

it("agents that run as somebody else may read nothing of what a move has left", async () => {
  const dir = server();
  await move(dir, file());
  renameSync(join(dir, "moved"), join(dir, "before-import-1"));
  mkdirSync(join(dir, "moved"));
  const { secrets, close } = openRunnerHome(dir, { agents: { other: { user: "somebody" } } as never });
  close();
  expect(secrets).toEqual(expect.arrayContaining([join(dir, "moved"), join(dir, "before-import-1")]));
});
