import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { person } from "@tjorch/core";
import { API_PREFIX, TjorchClient, TjorchError, type Entry, type TaskEvent } from "@tjorch/client";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";

const jo = person("jo");
let server: Running | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A server with one agent that prints two lines, waits for the file `go` in its directory and exits. */
async function start(options: Partial<ServeOptions> = {}) {
  const home = mkdtempSync(join(tmpdir(), "tjorch-api-home-"));
  const directory = mkdtempSync(join(tmpdir(), "tjorch-api-ws-"));
  const agent = join(home, "agent.sh");
  writeFileSync(agent, "#!/bin/sh\ncat >/dev/null\necho working\nwhile [ ! -e go ]; do sleep 0.02; done\necho finished\n");
  chmodSync(agent, 0o755);
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: directory }), agents: { slow: { command: agent } }, tickMs: 20, run: { killGraceMs: 100 }, log: () => {}, ...options });
  const api = new TjorchClient({ url: server.url, token: server.operatorToken });
  const raw = (method: string, path: string, init: { headers?: Record<string, string>; body?: unknown; token?: string } = {}) =>
    fetch(`${server!.url}/api/v1${path}`, { method, headers: { authorization: `Bearer ${init.token ?? server!.operatorToken}`, ...init.headers }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  const go = () => writeFileSync(join(directory, "go"), "");
  const create = async (goal = "do it") => (await api.createTask({ goal, agent: "slow", writes: [] })).task;
  /** Parks the task of a running turn on a decision, as the agent would through its CLI. */
  const ask = async (taskId: number, question: string) => {
    await until(() => server!.engine.activeTurn(taskId) !== null, "the turn");
    const turn = server!.engine.activeTurn(taskId)!;
    server!.engine.db.prepare("update turns set ending = ? where id = ?").run(JSON.stringify({ kind: "ask", decision: { title: question, background: "Why now.", options: [{ id: "1", label: "yes", effect: "It happens.", recommended: true }, { id: "2", label: "no", effect: "It happens.", recommended: false }] } }), turn.id);
  };
  return { server: server!, api, raw, go, create, ask, directory, home };
}

describe("API v1", () => {
  it("refuses requests without the operator token, with a foreign Host, and unknown routes", async () => {
    const { raw, server } = await start();
    expect((await raw("GET", "/tasks", { token: "wrong" })).status).toBe(401);
    // A page on another site that resolves its own name to 127.0.0.1 sends its own Host.
    const foreign = await new Promise<number>((resolve) => request(`${server.url}/api/v1/tasks`, { headers: { authorization: `Bearer ${server.operatorToken}`, host: "evil.example" } }, (res) => resolve(res.statusCode!)).end());
    expect(foreign).toBe(403);
    expect((await raw("GET", "/nope")).status).toBe(404);
    expect((await raw("GET", "/tasks/999")).status).toBe(404);
    expect((await raw("GET", "/status")).status).toBe(200);
  });

  it("refuses every write without a request key", async () => {
    const { raw, directory } = await start();
    const res = await raw("POST", "/tasks", { body: { goal: "g", agent: "slow" } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid_input", error: "every write needs an Idempotency-Key header" });
    expect((await raw("DELETE", "/messages/1")).status).toBe(400);
  });

  it("applies a repeated request once and answers it the same way; the same key for another request is a conflict", async () => {
    const { api, server, directory, go } = await start();
    const first = await api.createTask({ goal: "only once", agent: "slow" }, { requestKey: "create-1" });
    go();
    await until(() => server.engine.getTask(first.task.id).state !== "running" && server.engine.listTurns(first.task.id).length > 0, "some progress");
    const again = await api.createTask({ goal: "only once", agent: "slow" }, { requestKey: "create-1" });
    expect(again).toEqual(first); // the first answer, although the task has moved on since
    expect(server.engine.listTasks()).toHaveLength(1);
    await expect(api.createTask({ goal: "something else", agent: "slow" }, { requestKey: "create-1" })).rejects.toMatchObject({ status: 409, code: "conflict" });
  });

  it("accepts a message once, also after it has left the queue", async () => {
    const { api, server, create, go } = await start();
    const task = await create();
    await until(() => server.engine.activeTurn(task.id) !== null, "the turn");
    const { message } = await api.message(task.id, "also update the docs", { requestKey: "m-1" });
    go();
    await until(() => server.engine.getMessage(message.id).state === "delivered", "delivery in the reminder turn");
    expect((await api.message(task.id, "also update the docs", { requestKey: "m-1" })).message.id).toBe(message.id);
    expect(server.engine.listMessages(task.id)).toHaveLength(1);
  });

  it("names the configured agents and the docks when a task asks for one that does not exist", async () => {
    const { api, directory } = await start();
    await expect(api.createTask({ goal: "g", agent: "nope" })).rejects.toThrow('no agent named "nope"; configured: slow');
    expect((await api.tasks()).items).toEqual([]); // a refused one leaves nothing behind
    await expect(api.createTask({ goal: "g", agent: "slow", docks: ["x"] })).rejects.toThrow('tasks in the space "jo" cannot reach the dock "x"');
    await expect(api.createTask({ goal: "g", agent: "slow", writes: [{ directory: "/does/not/exist" }] })).rejects.toBeInstanceOf(TjorchError);
  });

  it("shows an account that does not work, and lets a person open it again", async () => {
    const { api, server, create, go } = await start();
    const task = await create();
    await until(() => server.engine.activeTurn(task.id) !== null, "the turn");
    const turn = server.engine.activeTurn(task.id)!;
    server.engine.endTurn(turn.id, { exit: "failed", failure: { kind: "account" }, diagnostic: "token revoked" });
    expect((await api.status()).accounts).toMatchObject([{ name: "slow", trouble: { text: "token revoked" } }]);
    go();
    await until(() => !!server.engine.getTask(task.id).blocked, "the reason why it does not start");
    expect((await api.releaseAccount("slow")).account).toMatchObject({ name: "slow", trouble: null, heldUntil: null });
    await until(() => server.engine.listTurns(task.id).length === 2, "the next turn");
    await expect(api.releaseAccount("slow")).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("shows the tasks again after one that cannot be read", async () => {
    const { api, server, raw, create } = await start();
    const [one, two] = [await create("one"), await create("two")];
    for (const { id } of [one, two]) await api.taskCommand(id, { command: "close", reason: "enough" });
    await until(async () => (await api.tasks({ state: "closed" })).items.length === 2, "both closed");
    server.engine.run("update tasks set closed = '{oops' where id = ?", one.id);
    expect((await raw("GET", "/tasks?state=closed")).status).toBe(500);
    expect((await api.tasks({ state: "closed" })).items.map((t) => t.id)).toEqual([two.id, one.id]);
    expect((await raw("POST", "/tasks", { body: undefined, headers: { "idempotency-key": "k" } })).status).toBe(400);
  });

  it("answers many decisions in one call with a result per item", async () => {
    const { api, server, create, ask, go } = await start({ maxParallel: 3 });
    const tasks = [await create("a"), await create("b"), await create("c")];
    for (const t of tasks) await ask(t.id, `Question ${t.title}?`);
    go();
    await until(async () => (await api.decisions()).items.length === 3, "three open decisions");
    const { items: decisions } = await api.decisions();
    const of = (title: string) => decisions.find((d) => d.task.title === title)!;
    expect(of("a")).toMatchObject({ task: { id: tasks[0]!.id }, title: "Question a?", revision: 1, person: "jo", state: "open", hasEvidence: false });
    const [a, b, c] = ["a", "b", "c"].map((title) => of(title).id);
    await api.reviseDecision(c!, { details: "changed meanwhile" });
    const { results } = await api.answer([{ decision: a!, revision: 1, option: "1" }, { decision: b!, revision: 1, text: "neither" }, { decision: c!, revision: 1, option: "1" }]);
    expect(results.map((r) => r.result)).toEqual(["answered", "answered", "changed"]);
    expect((await api.answer([{ decision: a!, revision: 1, option: "2" }])).results[0]!.result).toBe("already_answered");
    expect((await api.decisions()).items.map((d) => d.id)).toEqual([c]);
    await expect(api.answer([])).rejects.toThrow(/at least one answer/);
    void server;
  });

  it("lets a message be cancelled before delivery, and says what tasks wait for", async () => {
    const { api, server, create, go } = await start();
    const task = await create();
    await until(() => server.engine.activeTurn(task.id) !== null, "the turn");
    const { message } = await api.message(task.id, "never mind");
    expect((await api.cancelMessage(message.id)).message.state).toBe("cancelled");
    go();
    await until(() => server.engine.getTask(task.id).state === "waiting", "the task to come to a person");
    const { items: waits } = await api.waits();
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ tasks: [task.id], sentence: "a person: the agent ended twice without choosing how to end its turn" });
    const detail = await api.taskCommand(task.id, { command: "urgent", urgent: true });
    expect(detail.task.urgent).toBe(true);
    await expect(api.taskCommand(task.id, { command: "explode" } as never)).rejects.toMatchObject({ status: 404 });
  });

  it("serves one event log with a cursor, as a list and as a stream that resumes", async () => {
    const { api, server, create, go } = await start();
    const task = await create();
    const first = await api.events();
    expect(first.events.map((e) => e.kind)).toContain("task.created");
    expect(first.cursor).toBe(first.events.at(-1)!.id);
    // Follow from the cursor: only what comes after it arrives, in order, without gaps.
    const abort = new AbortController();
    const seen: TaskEvent[] = [];
    const following = (async () => {
      try {
        for await (const event of api.followEvents(first.cursor, abort.signal)) seen.push(event);
      } catch {
        // aborted below
      }
    })();
    go();
    await until(() => seen.some((e) => e.kind === "task.waiting"), "the stream to deliver the end of the task");
    abort.abort();
    await following;
    const rest = (await api.events({ after: first.cursor })).events;
    expect(seen.map((e) => e.id)).toEqual(rest.slice(0, seen.length).map((e) => e.id));
    expect(seen[0]!.id).toBeGreaterThan(first.cursor);
    expect((await api.events({ after: first.cursor, task: task.id, limit: 1 })).events).toHaveLength(1);
    void server;
  });

  it("streams the output of a turn while it runs: stored entries first, then live ones, then the end", async () => {
    const { api, server, create, go } = await start();
    const task = await create();
    await until(async () => (await api.task(task.id)).turns.items.length === 1 && (await api.output(1)).entries.length === 1, "the first line");
    expect(await api.output(1)).toMatchObject({ running: true, entries: [{ seq: 1, type: "text", text: "working" }] });
    const entries: Entry[] = [];
    const following = (async () => {
      for await (const entry of api.followOutput(1)) entries.push(entry);
    })();
    await until(() => entries.length === 1, "the replay");
    go();
    await following; // ends by itself when the turn does
    expect(entries.map((e) => ("text" in e ? e.text : e.type))).toEqual(["working", "finished"]);
    expect(await api.output(1, 1)).toMatchObject({ running: false, entries: [{ seq: 2, text: "finished" }] });
    void server;
  });

  it("lets a turn token work on its own task and do nothing else", async () => {
    const { api, raw, server, create, directory, go } = await start({ agents: { slow: { command: "sleep", args: ["30"] }, other: { command: "true" } }, maxParallel: 0 });
    const task = await create();
    const { turn, token } = server.engine.claim(task.id, { adapter: "generic", account: "slow", cwd: directory })!;
    const agent = new TjorchClient({ url: server.url }).turn({ turn: turn.id, token });
    // The real token opens no other route, neither as a login nor in the body.
    for (const [method, path] of [["GET", "/tasks"], ["GET", "/decisions"], ["POST", "/decisions/answers"], ["POST", `/tasks/${task.id}/stop`], ["POST", "/automations"]] as const) {
      expect((await raw(method, path, { token, headers: { "idempotency-key": path }, body: method === "POST" ? {} : undefined })).status).toBe(401);
    }
    expect((await raw("POST", "/turn/checkpoint", { body: { notes: "h" } })).status).toBe(401);
    expect((await raw("POST", "/turn/checkpoint", { headers: { authorization: `Turn ${turn.id}.${token}` }, body: { notes: "h" } })).status).toBe(400); // without a request key
    // Whoever has no turn is told so before the file they announce is read.
    const early = await new Promise((resolve) => {
      const req = request(`${server.url}${API_PREFIX}/turn/attachments`, { method: "POST", headers: { authorization: `Turn ${turn.id}.guess`, "content-length": 30_000_000 } }, (res) => (resolve(res.statusCode), req.destroy()));
      req.on("error", () => {}).write("{");
    });
    expect(early).toBe(403);
    await agent.checkpoint("half done");
    const { reference } = await agent.link({ kind: "pull_request", id: "acme/web#12", url: "https://example.com/12", state: "open" });
    expect(reference).toMatchObject({ id: "acme/web#12", state: "open" });
    const { attachment } = await agent.attach({ name: "../../shot.png", mediaType: "image/png", data: Buffer.from("png").toString("base64") });
    expect(attachment).toMatchObject({ taskId: task.id, name: "shot.png", by: { kind: "agent", id: String(task.id) } });
    const child = await agent.createTask({ goal: "part", runId: 7, automationId: 9 } as never);
    expect(child.task).toMatchObject({ parentId: task.id, automationId: null });
    await expect(agent.createTask({ goal: "part", agent: "nope" })).rejects.toThrow(/no agent named "nope"/);
    const wrong = new TjorchClient({ url: server.url }).turn({ turn: turn.id, token: "guess" });
    for (const attempt of [wrong.checkpoint("x"), wrong.end({ kind: "done", result: "x" }), wrong.createTask({ goal: "x" }), wrong.link({ kind: "k", id: "i" }), wrong.attach({ name: "a", data: "eA==" })]) await expect(attempt).rejects.toMatchObject({ status: 403 });
    const other = await api.createTask({ goal: "elsewhere", writes: [] });
    expect(await agent.tell(other.task.id, "the interface is there")).toMatchObject({ message: { from: { kind: "agent", id: String(task.id) } }, effect: "the agent reads it in the next turn" });
    await expect(api.taskCommand(task.id, { command: "close" })).rejects.toMatchObject({ code: "unfinished_children", status: 409 });
    await expect(agent.end({ kind: "done", result: "ok" })).rejects.toThrow(/a task created from this one is not finished/);
    await agent.end({ kind: "done", result: "ok", childrenGoOn: "it is not needed for this" });
    server.engine.endTurn(turn.id, { exit: "ok" });
    await expect(agent.checkpoint("too late")).rejects.toMatchObject({ status: 409 });
    void api, go();
  });

  it("shows a pending take-over on the task, so a client that reconnects knows of it", async () => {
    const { api, server, create, go } = await start();
    const task = await create();
    await until(() => server.engine.activeTurn(task.id) !== null, "the turn");
    expect((await api.task(task.id)).takeOverRequestedBy).toBeNull();
    server.engine.noteProgress(server.engine.activeTurn(task.id)!.id, { nativeId: "n-1", usage: null });
    server.engine.takeOver(task.id, "after_turn", jo);
    const { session, takeOverRequestedBy } = await api.task(task.id);
    expect(takeOverRequestedBy).toBe("jo");
    // Whoever asked can think better of it, and the task goes on as it would have.
    expect(() => server.engine.cancelTakeOver(task.id, person("kim"))).toThrow(/you have not asked/);
    await api.cancelTakeOver(session!.id);
    expect((await api.task(task.id)).takeOverRequestedBy).toBeNull();
    await expect(api.cancelTakeOver(session!.id)).rejects.toThrow(/you have not asked/);
    server.engine.takeOver(task.id, "now", jo);
    expect(() => server.engine.cancelTakeOver(task.id, jo)).toThrow(/being stopped for it already/);
    go();
  });

  it("reports what is configured", async () => {
    const { api } = await start();
    expect(await api.status()).toMatchObject({ apiVersion: 1, accounts: [{ name: "slow", running: 0, parallel: null, reserve: 0, quotas: [] }], pause: null, agents: [{ name: "slow", adapter: "generic", accounts: ["slow"], model: null, takeOver: false }], agentdock: "0.4.0", checks: ["git:commit"], plugins: [], activeTurns: 0 });

  });
});
