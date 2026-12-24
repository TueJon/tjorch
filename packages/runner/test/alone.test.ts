// A runner by itself: its directory, its database, and who it is.
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, expect, it, onTestFinished } from "vitest";
import { hashedCode, openDb, type DatabaseKind } from "@tjorch/core";
import { RUNNER_DATABASE } from "../src/identity.js";
import { askToStop, checkRunnerHome, identityAt, isHeld, LOGIN_FILE, openRunnerHome, runAlone, RunnerRecords, serverOf, statusOf } from "../src/index.js";
import { RunnerState } from "../src/state.js";

const directory = () => mkdtempSync(join(tmpdir(), "tjorch-alone-"));
const agents = {};
const SERVER = "https://tjorch.example.com";

describe("the database of a runner by itself", () => {
  it("has the same tables for its records as that of a server", () => {
    const tables = (kind?: DatabaseKind) =>
      openDb(":memory:", undefined, kind)
        .prepare("select name, sql from sqlite_master where name like 'runner_records%' or name like 'runner_boots%' order by name")
        .all()
        .map(({ name, sql }) => [name, (sql as string | null)?.replace(/--.*$/gm, "").replace(/\s+/g, " ")]);
    expect(tables(RUNNER_DATABASE)).toHaveLength(3);
    expect(tables(RUNNER_DATABASE)).toEqual(tables());
  });

  it("is not taken for that of a server, nor the other way round", () => {
    const dir = directory();
    openDb(join(dir, "tjorch.db")).close();
    openDb(join(dir, "runner.db"), undefined, RUNNER_DATABASE).close();
    expect(() => openDb(join(dir, "runner.db"))).toThrow(/from another program/);
    expect(() => openDb(join(dir, "tjorch.db"), undefined, RUNNER_DATABASE)).toThrow(/from another program/);
  });
});

describe("the directory of a runner by itself", () => {
  it("is held by one runner at a time", () => {
    const dir = directory();
    const home = openRunnerHome(dir, { agents });
    expect(() => openRunnerHome(dir, { agents })).toThrow(/runs|running/);
    expect(() => checkRunnerHome(dir)).toThrow(/runs|running/);
    home.close();
    checkRunnerHome(dir);
    openRunnerHome(dir, { agents }).close();
  });

  it("can be looked at while a runner starts, without either being in the way of the other", async () => {
    const dir = directory();
    expect(isHeld(dir, "runner.lock")).toBe(false);
    openRunnerHome(dir, { agents }).close();
    const looking = new Worker(
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(require("node:worker_threads").workerData, { readOnly: true });
       db.exec("begin; select * from sqlite_schema");
       require("node:worker_threads").parentPort.postMessage("reads");
       setTimeout(() => db.close(), 500);`,
      { eval: true, workerData: join(dir, "runner.lock") },
    );
    await once(looking, "message");
    expect(isHeld(dir, "runner.lock")).toBe(false);
    const home = openRunnerHome(dir, { agents });
    expect(isHeld(dir, "runner.lock")).toBe(true);
    home.close();
    expect(isHeld(dir, "runner.lock")).toBe(false);
  });

  it("keeps what is in it from agents of another user, the login of a command line too", () => {
    const dir = directory();
    writeFileSync(join(dir, LOGIN_FILE), "{}", { mode: 0o644 });
    const { secrets, close } = openRunnerHome(dir, { agents: { fake: { adapter: "generic", command: "true", user: "somebody" } } });
    onTestFinished(close);
    expect(secrets).toEqual(["config.toml", LOGIN_FILE, "runner.db", "runner.lock", "turns"].map((name) => join(dir, name)));
    for (const secret of secrets.filter((path) => existsSync(path))) expect(statSync(secret).mode & 0o077, secret).toBe(0);
  });

  it("is not that of a server, and looking whether it is changes nothing", async () => {
    const dir = directory();
    checkRunnerHome(dir);
    expect(readdirSync(dir)).toEqual([]);
    await expect(runAlone({ dataDir: dir, agents, log: () => {} })).rejects.toThrow("no server has let this machine in yet; `tjorch runner invite` at the server prints the command for it");
    expect(readdirSync(dir)).toEqual([]);
    openDb(join(dir, "tjorch.db")).close();
    expect(() => openRunnerHome(dir, { agents })).toThrow(`${dir} is the data directory of a server. \`tjorch server export\` moves that to another machine and leaves the agents here`);
  });
});

describe("who a runner is", () => {
  it("stays the same, and is known to a server only once that has let it in", () => {
    const dir = directory();
    const before = openRunnerHome(dir, { agents });
    const { id } = before.identity;
    before.close();
    const { db, identity } = openRunnerHome(dir, { agents });
    expect(identity.id).toBe(id);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(identity.paired).toBeNull();

    const key = identity.ask();
    expect(identity.ask()).toEqual(key); // the answer to the first attempt may have been lost, and the server knows this one
    expect(identity.paired).toBeNull();
    identity.letIn({ server: SERVER, id: "as-the-server-says", code: "AAAA-BBBB" });
    expect(identity.id).toBe("as-the-server-says");
    expect(identity.paired).toEqual({ server: SERVER, key });
    expect(identity.isPairedWith(SERVER, "aaaa bbbb")).toBe(true);
    expect(identity.isPairedWith(SERVER, "AAAA-CCCC")).toBe(false);
    expect(identity.isPairedWith("https://other.example.com", "AAAA-BBBB")).toBe(false);
    expect(JSON.stringify(db.prepare("select * from identity").all())).toContain(hashedCode("AAAA-BBBB"));

    // Let in anew it gets a new key, and works with the old one until then.
    const next = identity.ask();
    expect(next).not.toEqual(key);
    expect(identity.paired).toEqual({ server: SERVER, key });
    identity.letIn({ server: SERVER, id: "as-the-server-says", code: "AAAA-CCCC" });
    expect(identity.paired).toEqual({ server: SERVER, key: next });
  });

  it("can be read while it runs, and where there is none", () => {
    const dir = directory();
    expect(serverOf(dir)).toBeNull();
    expect(serverOf(join(dir, "nothing"))).toBeNull();
    writeFileSync(join(dir, "runner.db"), ""); // a first start that was cut off at once
    expect(serverOf(dir)).toBeNull();
    const { identity, close } = openRunnerHome(dir, { agents });
    expect(serverOf(dir)).toBeNull();
    identity.ask();
    identity.letIn({ server: SERVER, id: "one", code: "AAAA-BBBB" });
    expect(serverOf(dir)).toBe(SERVER);
    expect(identityAt(dir, ({ id }) => id)).toBe("one");
    close();
    expect(serverOf(dir)).toBe(SERVER);
  });
});

describe("a look at a runner by itself from another process", () => {
  const paired = (dir: string) => {
    const home = openRunnerHome(dir, { agents });
    home.identity.ask();
    home.identity.letIn({ server: SERVER, id: "one", code: "AAAA-BBBB" });
    return home;
  };

  it("shows what runs, what the server does not have, and why there is no connection", () => {
    const dir = directory();
    expect(statusOf(dir)).toEqual({ server: null, running: false, startedAt: null, connection: null, stopsBy: null, runs: [], undelivered: null });
    expect(readdirSync(dir)).toEqual([]);

    const { db, close } = paired(dir);
    const state = new RunnerState(db);
    const records = new RunnerRecords(db);
    const run = (name: string, purpose: string, id: number | null, phase: string) => records.write("run", name, { purpose, task: id && { key: name, id }, phase });
    expect(statusOf(dir)).toMatchObject({ running: true, connection: { why: "it has only just been started" }, undelivered: { ended: [], others: 0 } });
    run("a", "turn", 12, "ended");
    state.connected(null);
    state.exchange(1);
    expect(statusOf(dir)).toEqual({ server: SERVER, running: true, startedAt: expect.any(String), connection: { since: expect.any(String), why: null }, stopsBy: null, runs: [], undelivered: null });

    run("b", "turn", 13, "begun");
    run("c", "probe", null, "ended");
    run("d", "turn", 14, "ended");
    records.write("machine", "", {});
    state.connected("nobody answers");
    state.exchange(null); // it is as far as it was
    const undelivered = { ended: [{ purpose: "probe", task: null }, { purpose: "turn", task: 14 }], others: 2 };
    expect(statusOf(dir)).toMatchObject({ connection: { why: "nobody answers" }, runs: [{ purpose: "turn", task: 13 }], undelivered });
    close();
    expect(statusOf(dir)).toMatchObject({ server: SERVER, running: false, connection: null, runs: [{ purpose: "turn", task: 13 }], undelivered });
    expect(state.exchange(5)).toBeNull(); // the database takes nothing: no reason to end anything
  });

  it("asks this start of it to stop, and none after it", () => {
    const dir = directory();
    const { db, close } = paired(dir);
    const state = new RunnerState(db);
    state.exchange(7);
    const { startedAt } = statusOf(dir);
    const by = new Date(Date.now() + 60_000);
    expect(askToStop(dir, "another start", by)).toBe(false);
    expect(state.exchange(7)).toBeNull();
    expect(askToStop(dir, startedAt!, by)).toBe(true);
    expect(statusOf(dir).stopsBy).toBeNull(); // it does not know yet, and may still begin something
    expect(state.exchange(7)).toBe(by.getTime());
    expect(statusOf(dir).stopsBy).toBe(by.toISOString());
    expect(new RunnerState(db).exchange(null)).toBeNull();
    expect(statusOf(dir).stopsBy).toBeNull();
    expect(db.prepare("select have from state").get()).toEqual({ have: 7 });
    close();
  });
});
