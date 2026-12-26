import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Agent, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENTDOCK_VERSION } from "@tjorch/agentdock";
import { person, Runners } from "@tjorch/core";
import { API_PREFIX, BODIES, FILE, TjorchClient, TjorchError, type Entry, type TaskEvent } from "@tjorch/client";
import { directoryDocks } from "../../core/test/docks.js";
import { deskFor } from "../../runner/test/helpers.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";

const jo = person("jo");
let server: Running | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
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

  it("answers HEAD like GET, without the body and without a stream that never ends", async () => {
    const { server, raw } = await start();
    const head = async (path: string, headers = {}) => {
      const res = await fetch(server.url + path, { method: "HEAD", headers: { authorization: `Bearer ${server.operatorToken}`, ...headers } });
      return [res.status, res.headers.get("content-type"), await res.text()];
    };
    expect(await head("/")).toEqual([200, "text/html; charset=utf-8", ""]);
    expect(await head("/health")).toEqual([200, "application/json", ""]);
    expect(await head("/api/v1/tasks")).toEqual([200, "application/json", ""]);
    expect(await head("/api/v1/events", { accept: "text/event-stream" })).toEqual([200, "application/json", ""]);
    expect((await head("/api/v1/tasks/999"))[0]).toBe(404);
    expect((await raw("HEAD", "/tasks", { token: "wrong" })).status).toBe(401);
  });

  it("refuses every write without a request key", async () => {
    const { raw } = await start();
    const res = await raw("POST", "/tasks", { body: { goal: "g", agent: "slow" } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid_input", error: "every write needs an Idempotency-Key header" });
    expect((await raw("DELETE", "/messages/1")).status).toBe(400);
  });

  it("applies a repeated request once and answers it the same way; the same key for another request is a conflict", async () => {
    const { api, server, go } = await start();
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
    const { api } = await start();
    await expect(api.createTask({ goal: "g", agent: "nope" })).rejects.toThrow('no agent named "nope"; configured: slow');
    expect((await api.tasks()).items).toEqual([]); // a refused one leaves nothing behind
    await expect(api.createTask({ goal: "g", agent: "slow", docks: ["x"] })).rejects.toThrow('tasks in the space "jo" cannot reach the dock "x"');
    await expect(api.createTask({ goal: "g", agent: "slow", writes: [{ directory: "/does/not/exist" }] })).rejects.toBeInstanceOf(TjorchError);
    await expect(api.createAutomation({ goal: "g", agent: "slow", writes: [{ directory: "/does/not/exist" }] })).rejects.toThrow("not an existing directory"); // and not at three in the morning
  });

  it("says of the agents of a machine whether they can work, and for one that is away that nobody can say it now", async () => {
    const { api, server } = await start({ agents: { slow: { command: "sh", listModels: ["-c", "echo large"] } } });
    await until(() => server.engine.machines.of(server.engine.firstRunner()) !== null, "the runner");
    server.engine.db.prepare("insert into quotas (runner_id, account, window, used, reset_at, seen_at) values (?, 'slow', '5h', 1, ?, ?)").run(server.engine.firstRunner(), new Date(Date.now() + 60_000).toISOString(), server.engine.stamp());
    expect((await api.agents()).agents).toMatchObject([{ name: "slow", usable: false, problem: expect.stringContaining('the quota of the account "slow" (5h) is used up') }]);
    expect((await api.agentModels("slow")).models).toEqual(["large"]);
    await expect(api.agents(false, "far")).rejects.toMatchObject({ code: "not_found", message: 'there is no runner "far"; there is: here' });
    server.engine.run("insert into runners (id, name, key) values ('f', 'far', 'k')");
    const away = { code: "away", status: 409, message: 'the machine "far" has not connected so far' };
    await expect(api.agents(false, "far")).rejects.toMatchObject(away);
    await expect(api.agentModels("slow", "far")).rejects.toMatchObject(away);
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
    await until(() => server.engine.listTurns(task.id).length >= 2, "the next turn");
    await expect(api.releaseAccount("slow")).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("shows the tasks again after one that cannot be read", async () => {
    const { api, server, raw, create } = await start({ maxParallel: 0 });
    const [one, two] = [await create("one"), await create("two")];
    for (const { id } of [one, two]) await api.taskCommand(id, { command: "close", reason: "enough" });
    await until(async () => (await api.tasks({ state: "closed" })).items.length === 2, "both closed");
    server.engine.run("update tasks set closed = '{oops' where id = ?", one.id);
    expect((await raw("GET", "/tasks?state=closed")).status).toBe(500);
    expect((await api.tasks({ state: "closed" })).items.map((t) => t.id)).toEqual([two.id, one.id]);
    expect((await raw("POST", "/tasks", { body: undefined, headers: { "idempotency-key": "k" } })).status).toBe(400);
  });

  it("refuses what it does not understand and names it, on every route and in every field", async () => {
    const { api, raw, server, create } = await start({ maxParallel: 0 });
    const task = await create();
    await api.createAutomation({ goal: "g", writes: [] });
    /** Something that fits a schema, as far as its shape goes. */
    const right = (says: string): unknown => (/^\[/.test(says) ? [] : /^\{/.test(says) ? {} : /^"/.test(says) ? says.split('"')[1] : /number/.test(says) ? 1 : /^true/.test(says) ? true : "x");
    const stay = ["POST /stop", "POST /logout", "POST /plugins/add"];
    for (const [route, schema] of Object.entries(BODIES).filter(([name, schema]) => schema !== FILE && !name.startsWith("POST /turn/") && !stay.includes(name))) {
      const [method, path] = route.split(" ") as [string, string];
      const fields = Object.entries((schema as { fields: Record<string, { says: string; optional?: true }> }).fields);
      const body = { ...Object.fromEntries(fields.filter(([, f]) => !f.optional).map(([name, f]) => [name, right(f.says)])), ...(path.startsWith("/decisions/answers") ? { answers: [{ decision: 1, revision: 1 }] } : {}) };
      const post = async (changed: object) => {
        const res = await raw(method, path.replace(":id", "1").replace(":name", "space"), { headers: { "idempotency-key": randomUUID() }, body: { ...body, ...changed } });
        return { status: res.status, error: ((await res.json()) as { error?: string }).error };
      };
      expect([route, await post({ nonsense: 1 })]).toEqual([route, { status: 400, error: expect.stringContaining('there is no field "nonsense"') }]);
      for (const [name, { says }] of fields) {
        for (const wrong of [null, 7, -1, "x", "a\0b", true, [], [null], {}, [{}], [[1]]]) {
          const { status, error } = await post({ [name]: wrong });
          expect([route, name, wrong, status < 500]).toEqual([route, name, wrong, true]);
          if (typeof wrong !== typeof right(says)) expect([route, name, wrong, status, error]).toEqual([route, name, wrong, wrong === null && says.includes("null") ? expect.any(Number) : 400, wrong === null && says.includes("null") ? error : expect.stringContaining(name)]);
        }
      }
    }
    const { agent, close } = await deskFor(server.engine, server.engine.claim((await create()).id, { adapter: "generic", account: "slow", cwd: "/" })!.turn.id);
    const ask = (more: object) => ({ kind: "ask", notes: "n", decision: { title: "Now?", background: "b", ...more } });
    for (const [ending, said] of [
      [null, "ending must be a JSON object"],
      [{ kind: "perhaps" }, 'ending.kind must be "fresh" or "ask" or "wait" or "stuck" or "done"'],
      [{ kind: "wait", reason: 7 }, "ending.reason must be a text"],
      [{ kind: "done", result: ["x"] }, "ending.result must be a text"],
      [{ kind: "stuck", reason: "r", result: "x" }, 'there is no field "result" in ending'],
      [ask({ options: [{ label: 1, effect: "e" }] }), "ending.decision.options[0].label must be a text"],
      [ask({ evidence: { checks: [{ name: "a", state: "fine" }] } }), 'ending.decision.evidence.checks[0].state must be "ok"'],
    ] as const) await expect(agent.end(ending as never)).rejects.toMatchObject({ status: 400, message: expect.stringContaining(said) });
    await close();
    for (const query of ["/tasks?state=finished", "/tasks?limit=many", "/tasks?parent=x", "/tasks?needs=me", "/search?q=x&kind=dog", "/decisions?state=done", "/references?finished=yes"]) expect([query, (await raw("GET", query)).status]).toEqual([query, 400]);
    expect(server.engine.getTask(task.id).state).toBe("queued");
  });

  it("answers a body that is too large while it is still being sent", async () => {
    const { raw, server } = await start({ maxParallel: 0 });
    const began = Date.now();
    const res = await raw("POST", "/pause", { headers: { "idempotency-key": "k" }, body: { reason: "x".repeat(30_000_000) } });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, "the request body is larger than 1000 kB"]);
    expect(Date.now() - began).toBeLessThan(4000);
    // The connection is as good as before, for whoever goes on using it.
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const send = (body: string) => new Promise<number>((resolve, reject) => request(`${server.url}${API_PREFIX}/pause`, { method: "POST", agent, headers: { authorization: `Bearer ${server.operatorToken}`, "content-type": "application/json", "idempotency-key": randomUUID() } }, (res) => res.resume().once("end", () => resolve(res.statusCode!))).once("error", reject).end(body));
    expect([await send(`{"reason": "${"x".repeat(1_100_000)}"}`), await send('{"reason": "r"}')]).toEqual([400, 200]);
    agent.destroy();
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
    await expect(api.answer([])).rejects.toThrow("answers must not be empty");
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

  it("says so when a client has seen more than there is, instead of leaving it to wait", async () => {
    const { api, create, raw } = await start({ maxParallel: 0 });
    await create();
    const { cursor } = await api.events();
    expect(await api.events({ after: cursor })).toEqual({ events: [], cursor });
    // As after a restore: the client remembers events that never happened here.
    const refused = { status: 409, code: "cursor_ahead", message: expect.stringContaining(`the last event is ${cursor}`) };
    await expect(api.events({ after: cursor + 20 })).rejects.toMatchObject(refused);
    await expect(api.followEvents(cursor + 20).next()).rejects.toMatchObject(refused);
    for (const after of ["abc", "-5", "1.5"]) expect((await raw("GET", `/events?after=${after}`)).status).toBe(400);
  });

  it("ends a list of events where it becomes too long, with the cursor for the rest", async () => {
    const { api, server } = await start({ maxParallel: 0 });
    const { cursor } = await api.events();
    server.engine.tx(() => {
      for (let i = 0; i < 12; i++) server.engine.emit(null, null, jo, "big", { text: "x".repeat(900_000), i });
    });
    const seen: unknown[] = [];
    for (let after = cursor; ; ) {
      const page = await api.events({ after, limit: 2000 });
      if (!page.events.length) break;
      expect(page.events.length).toBeLessThan(6);
      seen.push(...page.events.map((e) => e.payload.i));
      after = page.cursor;
    }
    expect(seen).toEqual(Array.from({ length: 12 }, (_, i) => i));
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

  it("says why the output of a turn cannot be had while its runner is away, and goes on with it once the runner is back", async () => {
    const accept = vi.spyOn(Runners.prototype, "accept");
    const { api, create, go } = await start();
    await create();
    await until(async () => (await api.task(1)).turns.items.length === 1 && (await api.output(1)).entries.length === 1, "the first line");
    const entries: Entry[] = [];
    const following = (async () => {
      for await (const entry of api.followOutput(1)) entries.push(entry);
    })();
    await until(() => entries.length === 1, "the replay");
    const line = accept.mock.lastCall![0];
    accept.mockImplementation((end) => end.close("cut"));
    line.close("cut");
    await until(() => api.output(1).then(() => false, (err) => err.code === "away" && err.message.startsWith('the machine "here" has not been connected since ')), "the refusal");
    await expect(api.followOutput(1).next()).rejects.toMatchObject({ code: "away" });
    go();
    accept.mockRestore();
    await following;
    expect(entries.map((e) => ("text" in e ? e.text : e.type))).toEqual(["working", "finished"]);
  }, 20_000);

  it("lists a long output in parts, which make up the whole", async () => {
    const { api, server, create, directory, home } = await start({ maxParallel: 0 });
    const { turn } = server.engine.claim((await create()).id, { adapter: "generic", account: "slow", cwd: directory })!;
    mkdirSync(join(home, "turns"), { recursive: true });
    writeFileSync(join(home, "turns", `${turn.id}.jsonl`), Array.from({ length: 30 }, (_, i) => `${JSON.stringify({ seq: i + 1, at: "2026-01-01T00:00:00Z", type: "text", text: "x".repeat(300_000), stream: "stdout" })}\n`).join(""));
    const seen: number[] = [];
    let parts = 0;
    for (let more = true; more; parts++) {
      const part = await api.output(turn.id, seen.at(-1));
      expect(part.entries.length).toBeLessThan(16);
      seen.push(...part.entries.map((e) => e.seq));
      more = part.more;
    }
    expect([parts, seen]).toEqual([3, Array.from({ length: 30 }, (_, i) => i + 1)]);
  });

  it("lets a turn token work on its own task and do nothing else", async () => {
    const env = join(mkdtempSync(join(tmpdir(), "tjorch-api-env-")), "env");
    const script = `echo "$TJORCH_RUNNER $TJORCH_TURN $TJORCH_TOKEN" > ${env}; while [ ! -e go ]; do sleep 0.02; done`;
    const { api, raw, server, create, go } = await start({ agents: { slow: { command: "sh", args: ["-c", script] }, other: { command: "true" } }, maxParallel: 1 });
    const task = await create();
    await until(() => existsSync(env) && readFileSync(env, "utf8").endsWith("\n"), "the agent");
    const [runner, turn, token] = readFileSync(env, "utf8").trim().split(" ") as [string, string, string];
    const agent = new TjorchClient({ url: runner }).turn({ turn: Number(turn), token });
    // The real token opens nothing at the server, whose address others can reach.
    for (const [method, path] of [["GET", "/tasks"], ["GET", "/decisions"], ["POST", "/decisions/answers"], ["POST", `/tasks/${task.id}/stop`], ["POST", "/automations"]] as const) {
      for (const authorization of [`Bearer ${token}`, `Turn ${turn}.${token}`]) {
        expect([path, (await raw(method, path, { headers: { authorization, "idempotency-key": path }, body: method === "POST" ? {} : undefined })).status]).toEqual([path, 401]);
      }
    }
    expect((await raw("POST", "/turn/checkpoint", { headers: { "idempotency-key": "k" }, body: { notes: "h" } })).status).toBe(404);
    await agent.checkpoint("half done");
    const { reference } = await agent.link({ kind: "pull_request", id: "acme/web#12", url: "https://example.com/12", state: "open" });
    expect(reference).toMatchObject({ id: "acme/web#12", state: "open" });
    const { attachment } = await agent.attach({ name: "../../shot.png", mediaType: "image/png", data: new Blob(["png"]) });
    expect(attachment).toMatchObject({ taskId: task.id, name: "shot.png", by: { kind: "agent", id: String(task.id) } });
    await expect(agent.createTask({ goal: "part", runId: 7 } as never)).rejects.toMatchObject({ status: 400 }); // nor does it say what it is part of
    const child = await agent.createTask({ goal: "part" });
    expect(child.task).toMatchObject({ parentId: task.id, automationId: null });
    await expect(agent.createTask({ goal: "part", agent: "nope" })).rejects.toThrow(/no agent named "nope"/);
    const wrong = new TjorchClient({ url: runner }).turn({ turn: Number(turn), token: "guess" });
    for (const attempt of [wrong.checkpoint("x"), wrong.end({ kind: "done", result: "x" }), wrong.createTask({ goal: "x" }), wrong.link({ kind: "k", id: "i" }), wrong.attach({ name: "a", data: new Blob(["x"]) })]) await expect(attempt).rejects.toMatchObject({ status: 401 });
    const other = await api.createTask({ goal: "elsewhere", writes: [] });
    expect(await agent.tell(other.task.id, "the interface is there")).toMatchObject({ message: { from: { kind: "agent", id: String(task.id) } }, effect: "the agent reads it in the next turn" });
    await expect(api.taskCommand(task.id, { command: "close" })).rejects.toMatchObject({ code: "unfinished_children", status: 409 });
    await expect(agent.end({ kind: "done", result: "ok" })).rejects.toThrow(/a task created from this one is not finished/);
    await agent.end({ kind: "done", result: "ok", childrenGoOn: "it is not needed for this" });
    go();
    await until(() => server.engine.getTask(task.id).state === "done", "the end of the turn");
    await expect(agent.checkpoint("too late")).rejects.toMatchObject({ status: 401 });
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
    expect(await api.status()).toMatchObject({ apiVersion: 1, accounts: [{ name: "slow", running: 0, parallel: null, reserve: 0, quotas: [] }], pause: null, agents: [{ name: "slow", adapter: "generic", accounts: ["slow"], model: null, takeOver: false }], agentdock: AGENTDOCK_VERSION, checks: ["git:commit"], plugins: [], activeTurns: 0 });

  });
});
