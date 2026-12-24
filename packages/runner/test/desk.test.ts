/** What a runner does with what its agents say, and where they say it. What the server does with it, `packages/core` tests. */
import { request } from "node:http";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { API_PREFIX, type EndTurn } from "@tjorch/client";
import { setup } from "../../core/test/helpers.js";
import { deskFor } from "./helpers.js";

const SECOND = 1000;
const HOUR = 3_600_000;
const UNREACHABLE = "the server cannot be reached. Go on with what does not need it, or end the turn.";
const DONE: EndTurn = { kind: "done", result: "r" };

afterEach(() => void vi.useRealTimers());

/** A server, and an agent at the desk of its runner. */
async function atDesk(options: Parameters<typeof deskFor>[2] = {}, of = setup()) {
  const task = of.create();
  const { turn } = of.claim(task.id);
  const desk = await deskFor(of.engine, turn.id, options);
  onTestFinished(desk.close);
  return { ...of, ...desk, task, turn, ending: () => of.engine.getTurn(turn.id).ending, notes: () => of.engine.getTask(task.id).notes };
}

/** The same with a clock that stands still. Nothing goes through a socket then: `says` is the desk itself. */
async function withoutClock(options: Parameters<typeof deskFor>[2] = {}) {
  const it = await atDesk(options);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let keys = 0;
  const key = () => `k${++keys}`;
  const { desk, caller } = it;
  return {
    ...it,
    pass: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    says: {
      end: (ending: EndTurn) => outcome(desk.end(caller, key(), ending)),
      checkpoint: (notes: string) => outcome(desk.checkpoint(caller, key(), notes)),
      tell: (task: number, text: string) => outcome(desk.tell(caller, key(), { task, text })),
      task: (goal: string) => outcome(desk.task(caller, key(), { goal })),
    },
    children: () => it.engine.listTasks({ parentId: it.task.id }).length,
  };
}

/** What has become of an answer so far: null while there is none. */
function outcome<T>(answer: Promise<T>) {
  const it: { now: T | string | null; answer: Promise<T | string> } = { now: null, answer: answer.catch((err: Error) => err.message) };
  void it.answer.then((now) => (it.now = now));
  return it;
}

describe("the end of a turn", () => {
  it("is the first one: repeating it is fine, changing it is refused", async () => {
    const { agent, ending } = await atDesk();
    await agent.end(DONE);
    await agent.end(DONE);
    await expect(agent.end({ kind: "stuck", reason: "b", notes: "n" })).rejects.toThrow(/already ended with "done"/);
    expect(ending()).toMatchObject(DONE);
  });

  it("can be repeated for a wait that names no time, and then not be given one", async () => {
    const { agent, clock } = await atDesk({}, setup({ waitHours: 6 }));
    const wait = { kind: "wait" as const, reason: "the build is running", check: { name: "test:build" }, notes: "n" };
    await agent.end(wait);
    clock.advance(3 * HOUR);
    await agent.end(wait);
    await expect(agent.end({ ...wait, until: "2090-01-01T00:00:00Z" })).rejects.toThrow(/already ended with "wait"/);
  });

  it("needs notes for whoever continues, except when the task is done", async () => {
    for (const said of [
      { kind: "ask", decision: { title: "Merge?", background: "Why now." } },
      { kind: "wait", reason: "deploy window", until: "2090-01-01T00:00:00Z" },
      { kind: "stuck", reason: "no access" },
      { kind: "fresh" },
    ] as const) {
      const { agent, ending } = await atDesk();
      await expect(agent.end(said)).rejects.toThrow(/save your notes/);
      expect(ending()).toBeNull();
      await agent.checkpoint("tests are green, the merge is left");
      await agent.end(said);
      expect(ending()).toMatchObject({ kind: said.kind });
    }
    const { agent } = await atDesk();
    await agent.end(DONE);
  });

  it("can bring the notes with it: they are saved unless it is wrong in itself", async () => {
    const { agent, notes, ending } = await atDesk();
    const ask = (title: string, premise?: { name: string }) => agent.end({ kind: "ask", decision: { title, background: "Why now.", premise }, notes: `for ${title}` });
    await expect(ask(" ")).rejects.toThrow(/needs a title/);
    expect(notes()).toBeNull();
    // Only the server knows this, and it has the notes by then.
    await expect(ask("Merge?", { name: "nobody:has-this" })).rejects.toThrow(/no plugin provides a check/);
    expect([notes(), ending()]).toEqual(["for Merge?", null]);
    await ask("Merge now?");
    expect([notes(), ending()]).toEqual(["for Merge now?", expect.objectContaining({ kind: "ask" })]);
  });

  it("does not count the notes of an earlier turn: they say nothing about what this turn did", async () => {
    const s = setup();
    const first = s.create();
    s.turn(first.id, { kind: "fresh", notes: "turn 1" });
    const { agent, close } = await deskFor(s.engine, s.claim(first.id).turn.id);
    onTestFinished(close);
    await expect(agent.end({ kind: "stuck", reason: "stuck" })).rejects.toThrow(/save your notes/);
  });

  it("names no time that has passed", async () => {
    const { agent, ending } = await atDesk();
    const until = "2020-01-01T00:00:00Z";
    for (const said of [{ kind: "wait", reason: "r", until }, { kind: "ask", decision: { title: "q?", background: "Why now.", until } }] as const)
      await expect(agent.end({ ...said, notes: "n" })).rejects.toThrow(/2020-.* is in the past; it is now 20/);
    expect(ending()).toBeNull();
  });
});

describe("without an answer", () => {
  it("an ending and its notes are kept after 30 seconds, and the agent is told so", async () => {
    const { line, says, pass, kept, ending } = await withoutClock();
    line.calls = () => false;
    const said = says.end({ kind: "stuck", reason: "r", notes: "n" });
    await pass(29 * SECOND);
    expect([said.now, kept]).toEqual([null, { notes: null, ending: null }]);
    await pass(SECOND);
    expect([said.now, kept, ending()]).toEqual([{ kept: true }, { notes: { call: expect.any(String), text: "n" }, ending: { call: expect.any(String), body: { kind: "stuck", reason: "r" } } }, null]);
    expect(await says.end({ ...DONE }).answer).toMatch(/already ended with "stuck"/);
  });

  it("everything waits for a connection that is gone for seconds, and nothing for one that is gone for longer", async () => {
    const { desk, line, says, pass, again, ending, children } = await withoutClock();
    desk.connected(false);
    line.calls = () => false;
    const child = says.task("part");
    const notes = says.checkpoint("half done");
    await pass(29 * SECOND);
    expect([child.now, notes.now]).toEqual([null, null]);
    desk.connected(true);
    line.calls = () => true;
    again();
    await pass(0);
    expect([child.now, notes.now, children()]).toEqual([expect.objectContaining({ task: expect.objectContaining({ goal: "part" }) }), { kept: false }, 1]);
    desk.connected(false);
    await pass(30 * SECOND);
    const late = [says.task("another part"), says.tell(1, "hello"), says.end(DONE)];
    await pass(0);
    expect(late.map(({ now }) => now)).toEqual([UNREACHABLE, UNREACHABLE, { kept: true }]);
    expect([children(), ending()]).toEqual([1, null]);
  });

  it("a command is done once: sent again over the next connection, or by an agent that tries again", async () => {
    const { line, says, pass, again, children, engine, create } = await withoutClock();
    const other = create().id;
    line.answers = () => false;
    const told = says.tell(other, "hello");
    const first = says.task("part");
    await pass(SECOND);
    line.answers = ({ ok }) => !(ok as { task?: unknown } | undefined)?.task;
    again();
    await pass(30 * SECOND);
    expect([told.now, first.now, children()]).toEqual([expect.objectContaining({ message: expect.objectContaining({ text: "hello" }) }), UNREACHABLE, 1]);
    expect(engine.listMessages(other)).toHaveLength(1);
    line.answers = () => true;
    expect(await says.task("part").answer).toMatchObject({ task: { goal: "part" } });
    expect(children()).toBe(1);
    // It has its answer now. Who says the same once more wants another one.
    await says.task("part").answer;
    expect(children()).toBe(2);
  });

  it("an ending that was kept and is then refused leaves the choice to the agent, while it still works", async () => {
    const { line, says, pass, kept, ending } = await withoutClock();
    const ask = { kind: "ask" as const, decision: { title: "Merge?", background: "Why now.", premise: { name: "nobody:has-this" } }, notes: "n" };
    line.calls = () => false;
    const said = says.end(ask);
    await pass(30 * SECOND);
    expect([said.now, kept.ending?.body.kind]).toEqual([{ kept: true }, "ask"]);
    line.calls = () => true;
    expect(await says.end(ask).answer).toMatch(/no plugin provides a check/);
    expect(kept.ending).toBeNull();
    expect(await says.end(DONE).answer).toEqual({ kept: false });
    expect(ending()).toMatchObject(DONE);
  });

  it("a refusal of a kind that this runner does not know is an error, and ends nothing else", async () => {
    const { agent, line } = await atDesk();
    const { answers } = line;
    line.answers = (answer) => {
      Object.assign(answer, { ok: undefined, error: { code: "toString", message: "no" } });
      return true;
    };
    await expect(agent.checkpoint("n")).rejects.toThrow("no");
    line.answers = answers;
    await agent.checkpoint("n");
  });

  it("nothing counts as recorded that could not be written down", async () => {
    const { line, says, pass, caller, ending } = await withoutClock();
    caller.keep = () => {
      throw new Error("the disk is full");
    };
    line.calls = ({ name }) => name !== "end";
    expect(await says.checkpoint("n").answer).toEqual({ kept: false }); // the server has it
    const said = says.end(DONE);
    await pass(30 * SECOND);
    expect(said.now).toBe("the server cannot be reached, and this could not be recorded here: the disk is full. Try again.");
    line.calls = () => true;
    expect(await says.end(DONE).answer).toEqual({ kept: false });
    expect(ending()).toMatchObject(DONE);
  });

  it("an ending is kept at once when the agent is gone before the 30 seconds are over", async () => {
    const { line, says, desk, caller, kept } = await withoutClock();
    line.calls = () => false;
    void says.end(DONE);
    const child = says.task("part");
    await desk.close(caller.run);
    expect([kept.ending?.body, child.now]).toEqual([DONE, UNREACHABLE]);
    expect(() => desk.caller(caller.turn, caller.token)).toThrow(/wrong turn token/);
  });
});

describe("a child task", () => {
  it("is not created while nobody can say where its directory is", async () => {
    let gone = true;
    const { agent, engine, task, ws } = await atDesk({ look: async () => (gone ? Promise.reject(new Error("the file system does not answer")) : []) });
    const part = { goal: "part", writes: [{ directory: ws() }] };
    await expect(agent.createTask(part)).rejects.toThrow("the file system does not answer");
    expect(engine.listTasks({ parentId: task.id })).toEqual([]);
    gone = false;
    await expect(agent.createTask(part)).resolves.toMatchObject({ task: { parentId: task.id } });
  });
});

describe("a file", () => {
  const bytes = Buffer.from(Array.from({ length: 700_000 }, (_, i) => (i * 7) % 251));

  it("crosses in pieces, in both directions", async () => {
    const { agent, line, engine, create, claim } = await atDesk();
    const sizes: number[] = [];
    line.calls = (call) => (call.name === "attach" && sizes.push(Buffer.from(call.body.data, "base64").length), true);
    const { attachment } = await agent.attach({ name: "a b.bin", mediaType: "application/octet-stream", data: new Blob([bytes]) });
    expect([attachment.size, sizes]).toEqual([700_000, [262_144, 262_144, 175_712]]);
    const { name, data } = await agent.fetch(attachment.id);
    expect([name, Buffer.compare(Buffer.from(await new Response(data).arrayBuffer()), bytes)]).toEqual(["a b.bin", 0]);
    const others = await deskFor(engine, claim(create("another", { directory: "elsewhere" }).id).turn.id);
    onTestFinished(others.close);
    await expect(others.agent.fetch(attachment.id)).rejects.toMatchObject({ status: 403, message: expect.stringContaining("belongs to another task") });
  });

  it("begins from the start over another connection, and is there once", async () => {
    const { agent, line, again, engine, task } = await atDesk();
    const from: number[] = [];
    line.calls = (call) => {
      if (call.name !== "attach") return true;
      from.push(call.body.from);
      if (from.length !== 2) return true;
      setImmediate(again);
      return false;
    };
    const { attachment } = await agent.attach({ name: "a.bin", mediaType: "application/octet-stream", data: new Blob([bytes]) });
    expect([from, attachment.size]).toEqual([[0, 262_144, 262_144, 0, 262_144, 524_288], 700_000]);
    expect(engine.attachments.of(task.id)).toHaveLength(1);
  });
});

describe("the address for agents", () => {
  it("answers whoever shows the token of a turn that runs, and only what an agent may ask", async () => {
    const { url, token, turn, agent, desk, caller, engine } = await atDesk();
    const ask = async (method: string, path: string, { authorization = `Turn ${turn.id}.${token}`, key = "k", body }: { authorization?: string; key?: string; body?: unknown } = {}) => {
      const res = await fetch(`${url}${API_PREFIX}${path}`, { method, headers: { authorization, ...(key && { "idempotency-key": key }) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return [res.status, ((await res.json()) as { error?: string }).error];
    };
    expect(new URL(url).hostname).toBe("127.0.0.1");
    const notes = { notes: "n" };
    for (const authorization of ["", `Turn ${turn.id}.guess`, `Turn ${turn.id + 1}.${token}`, `Bearer ${token}`]) expect((await ask("POST", "/turn/checkpoint", { authorization, body: notes }))[0]).toBe(401);
    expect(await ask("GET", "/turn/attachments/1", { authorization: `Turn ${turn.id}.guess` })).toEqual([401, "wrong turn token"]);
    for (const [method, path] of [["GET", "/tasks"], ["POST", "/pause"], ["GET", "/turn/end"], ["POST", "/turn/anything"], ["POST", "/decisions/answers"]] as const)
      expect(await ask(method, path, { body: method === "POST" ? {} : undefined })).toEqual([404, "there is no such route"]);
    expect(await ask("POST", "/turn/checkpoint", { key: "", body: notes })).toEqual([400, "every write needs an Idempotency-Key header"]);
    expect(await ask("POST", "/turn/checkpoint", { body: { ...notes, more: 1 } })).toEqual([400, expect.stringContaining('there is no field "more"')]);
    expect(await ask("POST", "/turn/tell", { body: { task: turn.taskId, text: "x".repeat(1_100_000) } })).toEqual([400, "the request body is larger than 1000 kB"]);
    // Nobody without a turn gets to send a whole file first.
    const early = await new Promise((resolve) => {
      const headers = { authorization: `Turn ${turn.id}.guess`, "content-length": 30_000_000 };
      const req = request(`${url}${API_PREFIX}/turn/attachments`, { method: "POST", headers }, (res) => (resolve(res.statusCode), req.destroy()));
      req.on("error", () => {}).write("{");
    });
    expect(early).toBe(401);
    expect(engine.getTask(turn.taskId).notes).toBeNull();
    await agent.checkpoint("half done");
    await agent.end(DONE);
    await desk.close(caller.run);
    await expect(agent.checkpoint("more")).rejects.toMatchObject({ status: 401 });
  });
});
