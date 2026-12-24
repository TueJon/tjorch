// What the server does with a connection that a runner opens: it says who it is, lets the runner in or says why not, and believes no frame it has not checked.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Accounts, AgentCalls, CommandError, PROTOCOL, Runners, userOf, type End, type ToRunner } from "@tjorch/core";
import { setup } from "./helpers.js";
import { server } from "./pairing.js";

/** A connection whose other side is the test. */
function connected() {
  const world = setup();
  const { engine } = world;
  const logs: string[] = [];
  const runners = new Runners(engine, new Accounts(engine), new AgentCalls(engine, { full: () => null, log: (line) => logs.push(line) }), (line) => logs.push(line));
  const dial = (hosts: string[] | null = null) => {
    const sent: ToRunner[] = [];
    const closed: string[] = [];
    let on: Parameters<End<ToRunner>["open"]>[0];
    runners.accept({ send: (message) => void sent.push(message), close: (why) => void (closed.push(why), on.closed(why)), open: (listeners) => void (on = listeners) }, hosts);
    const say = async (frame: unknown) => {
      on.message(typeof frame === "string" ? frame : JSON.stringify(frame));
      await new Promise(setImmediate);
    };
    return { sent, closed, say, last: () => sent.at(-1) };
  };
  const hello = { type: "hello", protocol: PROTOCOL, build: "1.2.3", runner: engine.firstRunner(), signature: null, boot: "boot", now: engine.now().getTime(), rev: 0, boots: [], tasks: [] };
  /** One that has been let in. */
  const greeted = async (more: object = {}) => {
    const line = dial();
    await line.say({ ...hello, ...more });
    expect(line.last()).toMatchObject({ type: "welcome" });
    return line;
  };
  const { run: _, ...rest } = { run: "", kind: "run", task: null, nativeId: null, usage: null, contextTokens: null, silentForMs: null, left: null, notes: null, ending: null };
  const record = (rev: number, record: object) => ({ type: "record", rev, ageMs: 0, record: { ...rest, ...record } });
  return { ...world, runners, logs, dial, hello, greeted, record };
}

afterEach(() => void vi.useRealTimers());

describe("a connection of a runner", () => {
  it("begins with who the server is, and lets the runner in once it has said who it is", async () => {
    const { dial, hello, runners, engine } = connected();
    const [one, other] = [dial(), dial()];
    expect(one.sent).toEqual([{ type: "challenge", protocol: PROTOCOL, build: expect.any(String), nonce: expect.stringMatching(/^[\w-]{43}$/) }]);
    expect(other.sent[0]).not.toEqual(one.sent[0]);
    await one.say(hello);
    expect(one.sent[1]).toMatchObject({ type: "welcome", have: 0, open: [], stop: [] });
    await one.say({ type: "current" });
    expect([...runners.ready().keys()]).toEqual([engine.firstRunner()]);
  });

  it("with another version is refused in words that name the older side, whatever else such a version says of itself", async () => {
    const { dial, hello } = connected();
    const { type, build, runner, signature } = hello;
    for (const [protocol, side] of [[PROTOCOL - 1, "runner"], [PROTOCOL + 1, "server"]] as const) {
      const line = dial();
      await line.say({ type, protocol, build, runner, signature, somethingNew: true });
      expect(line.last()).toEqual({ type: "refused", why: "protocol", text: expect.stringMatching(new RegExp(`^the tjorch of the runner \\(1\\.2\\.3\\) and that of the server \\(.+\\) do not understand each other; bring the ${side} up to date$`)) });
    }
  });

  it("ends with the reason when a frame cannot be understood", async () => {
    const { greeted, runners, logs } = connected();
    const cases: Array<[unknown, string | RegExp]> = [
      ["{", "a frame is not JSON"],
      ["null", "a frame is of no known type"],
      [{ type: "toString" }, "a frame is of no known type"],
      [{ type: "record", ageMs: 0, record: { kind: "run" } }, /^record\.rev /],
      [{ type: "call", id: "1", run: "r", name: "shutdown", body: null }, /^call\.name /],
    ];
    for (const [frame, why] of cases) {
      const line = await greeted();
      await line.say({ type: "current" });
      expect(runners.ready().size).toBe(1);
      await line.say(frame);
      expect(line.closed).toEqual([typeof why === "string" ? why : expect.stringMatching(why)]);
      expect(runners.ready().size).toBe(0);
      expect(logs.at(-1)).toBe(`the connection to a runner is closed: ${line.closed[0]}`);
    }
  });

  it("hears nothing before the greeting, and one greeting only", async () => {
    const { dial, greeted, hello, record, engine } = connected();
    const [early, twice] = [dial(), await greeted()];
    await early.say(record(1, { run: "r", phase: "begun" }));
    await twice.say(hello);
    expect([early.closed, twice.closed]).toEqual([["the runner speaks before it is let in"], ["the runner speaks before it is let in"]]);
    expect(engine.one("select rev from runners")!.rev).toBe(0);
    const half = dial();
    await half.say({ ...hello, boots: "none" });
    expect(half.closed).toEqual([expect.stringMatching(/^hello\.boots /)]);
  });

  it("is closed when nobody greets, also after a refusal, and stays open for one that was let in", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { dial, greeted, hello } = connected();
    const [silent, refused, well] = [dial(), dial(), await greeted()];
    await refused.say({ ...hello, runner: "nobody" });
    expect(refused.last()).toMatchObject({ type: "refused", why: "unknown" });
    vi.advanceTimersByTime(9_000);
    expect(silent.closed).toEqual([]);
    vi.advanceTimersByTime(2_000);
    expect([silent.closed, refused.closed, well.closed]).toEqual([["the greeting takes too long"], ["the greeting takes too long"], []]);
  });
});

describe("what a runner says", () => {
  it("and makes no sense is lost alone, and an end that makes none ends its turn all the same", async () => {
    const { greeted, record, create, claim, engine, logs } = connected();
    const { run, turn } = claim(create().id);
    const line = await greeted();
    await line.say(record(1, { run, phase: "begun", usage: "much" }));
    expect(line.last()).toEqual({ type: "ack", rev: 1 });
    expect(logs.at(-1)).toMatch(/^a record of a runner is lost, because it cannot be stored: the record\.usage /);
    expect(engine.getTurn(turn.id).endedAt).toBeNull();
    await line.say(record(2, { run, phase: "ended", outcome: { exit: "very well" } }));
    expect(line.last()).toEqual({ type: "ack", rev: 2 });
    expect(engine.getTurn(turn.id)).toMatchObject({ endedAt: expect.any(String), diagnostic: expect.stringMatching(/^the end of the turn cannot be stored: the record\.outcome/) });
    expect(line.closed).toEqual([]);
  });

  it("in an answer that makes no sense fails the question, and nothing else", async () => {
    const { greeted, runners, engine } = connected();
    const line = await greeted();
    const ask = async (ok: unknown) => {
      const asked = runners.ask(engine.firstRunner(), "models", { agent: "a" });
      asked.catch(() => {});
      await line.say({ type: "answer", id: (line.last() as { id: number }).id, ok });
      return asked;
    };
    await expect(ask({ all: true })).rejects.toThrow(/^the answer of the runner/);
    await expect(ask([])).resolves.toEqual([]);
  });

  it("is an error of a kind that this server knows, or just an error", async () => {
    const { greeted, runners, engine } = connected();
    const line = await greeted();
    const fails = async (code: string | null) => {
      const failed = runners.ask(engine.firstRunner(), "models", { agent: "a" }).catch((err: unknown) => err);
      await line.say({ type: "answer", id: (line.last() as { id: number }).id, error: { code, message: "no" } });
      return failed;
    };
    expect(await fails("conflict")).toMatchObject({ code: "conflict", message: "no" });
    for (const code of ["nonsense", "toString", null]) {
      const err = await fails(code);
      expect([err instanceof CommandError, (err as Error).message]).toEqual([false, "no"]);
    }
  });

  it("for an agent is checked like what comes over HTTP", async () => {
    const { greeted, create, claim } = connected();
    const { run } = claim(create().id);
    const line = await greeted();
    await line.say({ type: "call", id: "1", run, name: "checkpoint", body: { notes: 7 } });
    expect(line.last()).toMatchObject({ type: "answer", id: "1", error: { code: "invalid_input", message: expect.stringContaining("notes") } });
  });

  it("names a run and never a user of its machine with it", async () => {
    expect(["turn/one", "turn/one@agent", "turn/one@agent@example.com"].map(userOf)).toEqual([null, "agent", "agent@example.com"]);
    const { greeted, record, engine, create } = connected();
    const task = engine.refOf(create().id);
    const line = await greeted();
    for (const [rev, run] of ["r@root", "r/one", "", "r"].entries()) await line.say(record(rev + 1, { run, phase: "begun", outcome: null, task }));
    expect(engine.all("select payload ->> '$.run' run from events where kind = 'turn.stray'")).toEqual([{ run: "r" }]);
    await line.say({ type: "call", id: "1", run: "r@root", name: "checkpoint", body: { notes: "n" } });
    expect(line.closed).toEqual([expect.stringContaining("run")]);
  });

  it("of a task that has moved to another machine is kept, and does not stop it there", async () => {
    const { greeted, record, create, claim, engine } = connected();
    const [moved, copied] = [create(), create()];
    engine.endTurn(claim(moved.id).turn.id, { exit: "failed" });
    engine.run("insert into runners (id, name) values ('far', 'studio')");
    engine.run("update spaces set runner_id = 'far'");
    const line = await greeted();
    await line.say({ type: "current" });
    for (const [rev, { id }] of [moved, copied].entries()) await line.say(record(rev + 1, { run: `more-${id}`, phase: "begun", outcome: null, task: engine.refOf(id) }));
    expect(engine.all("select task_id from events where kind = 'turn.stray' order by id").map(({ task_id }) => task_id)).toEqual([moved.id, copied.id]);
    expect([moved, copied].map(({ id }) => engine.all("select 1 from waits where task_id = ? and reason like '%knows nothing of%'", id).length)).toEqual([0, 1]);
  });
});

describe("what somebody sees of a terminal", () => {
  /** A server with two machines that are connected, and somebody who looks at a terminal of the first one. */
  async function watched() {
    const world = server();
    const [first, second] = [world.machine("one"), world.machine("other")];
    const ids = { one: first.pair().id, other: second.pair().id };
    const lines = { one: await first.connect({ runner: ids.one }), other: await second.connect({ runner: ids.other }) };
    const seen: string[] = [];
    const watcher = { data: (text: string) => void seen.push(text), ended: () => {}, gone: () => void seen.push("gone") };
    const screen = world.runners.watch(ids.one, "t", watcher);
    const { id } = lines.one.sent.at(-1) as { id: number };
    await lines.one.say({ type: "answer", id, ok: { cols: 80, rows: 24 } });
    await screen;
    return { ...world, ids, lines, seen, id, watcher };
  }

  it("comes from the machine it is on, and from no other", async () => {
    const { lines, seen, id } = await watched();
    await lines.other.say({ type: "chunk", id, data: "type your password" });
    await lines.one.say({ type: "chunk", id, data: "hello" });
    expect(seen).toEqual(["hello"]);
  });

  it("goes on when somebody else asks for a machine that is away", async () => {
    const { ids, lines, seen, id, runners, watcher } = await watched();
    lines.other.cut();
    await expect(runners.watch(ids.other, "u", watcher)).rejects.toMatchObject({ code: "away" });
    await lines.one.say({ type: "chunk", id, data: "hello" });
    expect(seen).toEqual(["hello"]);
  });

  it("ends when its machine is turned away, with every question that is open there", async () => {
    const { ids, lines, seen, runners } = await watched();
    const asked = runners.ask(ids.one, "models", { agent: "a" }).catch((err: unknown) => err);
    runners.turnAway(ids.one);
    expect(await asked).toMatchObject({ code: "away" });
    expect(seen).toEqual(["gone"]);
    expect(lines.one.sent.at(-1)).toMatchObject({ type: "refused", why: "revoked" });
    expect(lines.one.closed).toHaveLength(1);
  });
});
