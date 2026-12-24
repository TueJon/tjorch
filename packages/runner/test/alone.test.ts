// A runner by itself: its directory, its database, and who it is.
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hashedCode, openDb, type DatabaseKind } from "@tjorch/core";
import { RUNNER_DATABASE } from "../src/identity.js";
import { checkRunnerHome, identityAt, openRunnerHome, runAlone, serverOf } from "../src/index.js";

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

  it("is not that of a server, and looking whether it is changes nothing", async () => {
    const dir = directory();
    checkRunnerHome(dir);
    expect(readdirSync(dir)).toEqual([]);
    await expect(runAlone({ dataDir: dir, agents, log: () => {} })).rejects.toThrow("no server has let this machine in yet; `tjorch runner invite` at the server prints the command for it");
    expect(readdirSync(dir)).toEqual([]);
    openDb(join(dir, "tjorch.db")).close();
    expect(() => openRunnerHome(dir, { agents })).toThrow(`${dir} is the data directory of a server; a runner by itself needs one of its own, named by TJORCH_HOME`);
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
