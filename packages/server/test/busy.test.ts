// Another program may write to the database of the server at any time: a backup, `sqlite3`, a look by hand. What somebody
// asks for is refused then and can be asked for again; what the server has to write down itself waits until it can.
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_PREFIX, TjorchClient } from "@tjorch/client";
import { person } from "@tjorch/core";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";

let server: Running | undefined;
let other: DatabaseSync | undefined;
afterEach(async () => {
  other?.close();
  await server?.close();
  server = other = undefined;
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = (check: () => boolean) => vi.waitUntil(check, { timeout: 15_000, interval: 20 });

async function start(options: Partial<ServeOptions> = {}, plugin?: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "tjorch-busy-"));
  if (plugin) writeFileSync(join(dataDir, "p.mjs"), `export default { name: "p", apiVersion: 2, register(api) { ${plugin} } };`);
  const logs: string[] = [];
  server = await serve({ dataDir, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: dataDir }), agents: { a: { command: "true" } }, maxParallel: 0, tickMs: 20, log: (m) => logs.push(m), run: { killGraceMs: 100 }, plugins: plugin ? ["./p.mjs"] : [], pluginRetryMs: 20, ...options });
  const db = (other = new DatabaseSync(join(dataDir, "tjorch.db")));
  const { url, engine, operatorToken: token } = server;
  return {
    url, engine, token, logs, dataDir,
    api: new TjorchClient({ url, token }),
    lock: () => db.exec("begin immediate"),
    unlock: () => db.exec("rollback"),
  };
}

describe("while another program writes to the database", () => {
  it("a request is refused in words after a moment, has changed nothing, and has its effect once when it is repeated with its key", async () => {
    const { url, engine, token, api, lock, unlock } = await start();
    const create = () => fetch(`${url}${API_PREFIX}/tasks`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "k" }, body: JSON.stringify({ goal: "g", writes: [] }) });
    lock();
    const began = performance.now();
    const refused = await create();
    expect(performance.now() - began).toBeLessThan(2000);
    expect([refused.status, await refused.json()]).toEqual([503, { code: "busy", error: "another program is writing to the database of tjorch, so nothing was changed; try again in a moment" }]);
    expect((await api.tasks()).items).toEqual([]); // whoever only reads is not held up
    unlock();
    const [first, second] = [await create(), await create()];
    expect([first.status, await first.json()]).toEqual([200, await second.json()]);
    expect(engine.listTasks()).toHaveLength(1);
  });

  it("the client asks again by itself, and gives up after some seconds", async () => {
    const { api, engine, lock, unlock } = await start();
    lock();
    const created = api.createTask({ goal: "g", writes: [] });
    await sleep(900);
    unlock();
    expect((await created).task.id).toBe(1);
    expect(engine.listTasks()).toHaveLength(1);
  });

  it("no turn that ends is lost, and no task whose start falls into that time goes to a person", async () => {
    const { api, engine, lock, unlock } = await start({ agents: { a: { command: "sh", args: ["-c", "echo working; sleep 0.4; echo finished; exit 3"] } }, maxParallel: 2 });
    const [one, two] = [(await api.createTask({ goal: "one", writes: [] })).task.id, (await api.createTask({ goal: "two", writes: [], agent: "a" })).task.id];
    await until(() => !!engine.activeTurn(one) || !!engine.activeTurn(two));
    lock();
    await sleep(1500);
    expect([one, two].map((id) => engine.getTask(id).state)).not.toContain("waiting"); // nothing could be written yet
    unlock();
    await until(() => [one, two].every((id) => engine.getTask(id).state === "waiting"));
    for (const id of [one, two]) {
      // A start that could not be written down was none.
      expect(engine.all("select exit, diagnostic from turns where task_id = ? and unstarted = 0", id)).toEqual([{ exit: "failed", diagnostic: "the agent ended with exit code 3: finished" }]);
      expect(engine.activeWait(id)!.reason).toContain("exit code 3");
    }
  });

  it("the probe of an automation has not looked in vain", async () => {
    const { api, engine, lock, unlock, dataDir } = await start();
    writeFileSync(join(dataDir, "look.sh"), `#!/bin/sh\necho x >> '${dataDir}/looked'\nsleep 0.3\necho '{"key":"red","title":"The build is red"}'\n`, { mode: 0o755 });
    const { automation } = await api.createAutomation({ goal: "g", writes: [], probe: [join(dataDir, "look.sh")] });
    const run = api.runAutomation(automation.id);
    await until(() => existsSync(join(dataDir, "looked")));
    lock();
    await sleep(900);
    unlock();
    expect((await run).run).toMatchObject({ outcome: "finding", tasks: [{ title: "The build is red" }] });
  });

  it("a plugin hears every event all the same, however long that takes", async () => {
    const done: number[] = ((globalThis as Record<string, unknown>).busyDone = []);
    const { api, engine, lock, unlock } = await start({}, `api.onEvent((e) => { if (e.kind !== "task.created") return; globalThis.busyTried = (globalThis.busyTried ?? 0) + 1; api.tasks.message(e.taskId, "seen", { wake: false }); globalThis.busyDone.push(e.taskId); });`);
    const tried = () => ((globalThis as Record<string, unknown>).busyTried as number | undefined) ?? 0;
    const task = engine.createTask({ goal: "g", agent: "a", writes: [] }, person("jo"));
    lock(); // before the plugin gets it, which happens a moment later
    await until(() => tried() > 6);
    expect(done).toEqual([]);
    unlock();
    await until(() => done.length > 0);
    await server!.plugins.idle();
    expect(done).toEqual([task.id]);
    expect((await api.task(task.id)).messages.items).toMatchObject([{ text: "seen" }]);
    expect(engine.events({ limit: 1000 }).filter((e) => e.kind === "plugin.failed")).toEqual([]);
  });

  it("an invitation is used up only by somebody who is logged in then", async () => {
    const { api, url, lock, unlock } = await start();
    const { link } = await api.invite("kim");
    const accept = () => fetch(`${url}${API_PREFIX}/login/invitation`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ token: link.split("=")[1], password: "correct horse battery" }) });
    lock();
    expect((await accept()).status).toBe(503);
    unlock();
    const accepted = await accept();
    expect([accepted.status, await accepted.json()]).toMatchObject([200, { person: "kim", you: { id: "kim" } }]);
    expect(accepted.headers.get("set-cookie")).toMatch(/^tjorch_login/);
  });
});

describe("while the disk is full", () => {
  it("a request is refused in the same way, and says why", async () => {
    const { url, token, engine } = await start();
    const create = () => fetch(`${url}${API_PREFIX}/tasks`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "k" }, body: JSON.stringify({ goal: "g".repeat(200_000), writes: [] }) });
    engine.db.exec("pragma max_page_count = 1"); // no smaller than what is there
    const refused = await create();
    expect([refused.status, await refused.json()]).toEqual([503, { code: "busy", error: "the disk with the database of tjorch is full, so nothing was changed; make room and try again" }]);
    engine.db.exec("pragma max_page_count = 1000000");
    expect((await create()).status).toBe(200);
  });

  it("the server can be stopped all the same", async () => {
    const { api, engine, logs } = await start();
    engine.emit = () => {
      throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
    };
    await api.stop(0);
    await server!.stopRequested;
    expect(logs.join("\n")).toContain("the server stops, which could not be written down");
  });
});
