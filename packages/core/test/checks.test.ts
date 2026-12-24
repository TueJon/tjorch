import { dockedAt, createTask, move } from "./docks.js";
import { describe, expect, it } from "vitest";
import { Checks, person, renderBrief } from "@tjorch/core";
import { endWith, jo, setup } from "./helpers.js";

function harness() {
  const s = setup();
  let now = 0;
  const c = new Checks(s.engine, { now: () => now, intervalSeconds: 30 });
  const park = (name: string, args: Record<string, unknown>, check = "ci:run") => {
    const task = s.create(name, { directory: name });
    s.turn(task.id, { kind: "wait", reason: `wait for ${check}`, check: { name: check, args }, until: s.later(3_600_000) });
    return task;
  };
  return { ...s, checks: c, park, time: (ms: number) => (now += ms) };
}

describe("checks", () => {
  it("lets a task wait only on a check some plugin provides", () => {
    const { engine, checks, create, claim, later } = harness();
    checks.register("ci:run", { spaces: "*", poll: async () => ({ done: false }) });
    const c = claim(create().id);
    expect(() => endWith(engine, c.turn.id, { notes: "n", kind: "wait", reason: "r", check: { name: "ci:other" }, until: later(60_000) })).toThrow(/no plugin provides a check named "ci:other"/);
    endWith(engine, c.turn.id, { notes: "n", kind: "wait", reason: "r", check: { name: "ci:run" }, until: later(60_000) });
    expect(() => checks.register("ci:run", { spaces: "*", poll: async () => ({ done: true }) })).toThrow(/already provided/);
    expect(checks.names()).toEqual(["ci:run"]);
  });

  it("polls once per condition and interval, without starting an agent, and wakes on true with the evidence", async () => {
    const { engine, checks, park, time, claim } = harness();
    const calls: unknown[] = [];
    let state = "pending";
    checks.register("ci:run", { spaces: "*", poll: async (args) => (calls.push(args), { done: state === "success", evidence: { state } }) });
    const [a, b] = [park("a", { pr: 12 }), park("b", { pr: 12 })];
    checks.poll();
    checks.poll(); // while the first poll is still running
    await checks.idle();
    checks.poll(); // before the interval is over
    await checks.idle();
    expect(calls).toEqual([{ pr: 12 }]);
    expect(engine.activeWait(a.id)!.evidence).toMatchObject({ polls: 1, done: false, evidence: { state: "pending" } });
    state = "success";
    time(30_000);
    checks.poll();
    await checks.idle();
    expect(calls).toHaveLength(2);
    expect([a, b].map((t) => engine.getTask(t.id).state)).toEqual(["queued", "queued"]);
    expect(engine.listTurns(a.id)).toHaveLength(1);
    expect(renderBrief(engine.briefs.of(claim(a.id).turn.id))).toContain('Evidence: {"state":"success"}');
  });

  it("polls at once when the plugin signals a change", async () => {
    const { engine, checks, park } = harness();
    let done = false;
    checks.register("ci:run", { spaces: "*", poll: async () => ({ done }), intervalSeconds: 3600 });
    const task = park("a", { pr: 1 });
    checks.poll();
    await checks.idle();
    done = true;
    checks.poll();
    await checks.idle();
    expect(engine.getTask(task.id).state).toBe("waiting"); // the interval is an hour
    checks.signal("ci:run");
    await checks.idle();
    expect(engine.getTask(task.id).state).toBe("queued");
  });

  it("stores a failing poll as evidence and keeps waiting", async () => {
    const { engine, checks, park, time } = harness();
    let fail = true;
    checks.register("ci:run", {
      spaces: "*",
      poll: async () => {
        if (fail) throw new Error("api.example.com timed out");
        return { done: true };
      },
    });
    const task = park("a", {});
    checks.poll();
    await checks.idle();
    expect(engine.activeWait(task.id)).toMatchObject({ evidence: { error: "api.example.com timed out", done: false } });
    expect(engine.activeWait(task.id)!.sentence).toContain("api.example.com timed out");
    fail = false;
    time(30_000);
    checks.poll();
    await checks.idle();
    expect(engine.getTask(task.id).state).toBe("queued");
  });

  it("records a check whose plugin is gone and lets the deadline bring the task back", async () => {
    const { engine, checks, park, clock } = harness();
    checks.register("ci:run", { spaces: "*", poll: async () => ({ done: false }) });
    const task = park("a", {});
    const restarted = new Checks(engine); // the server came back without the plugin
    restarted.poll();
    await restarted.idle();
    expect(engine.activeWait(task.id)!.evidence!.error).toBe('no plugin provides a check named "ci:run"');
    clock.advance(3_600_000);
    engine.tick();
    expect(engine.getWait(1).closedCause).toBe("deadline");
  });

  it("does not lose a signal that arrives while the check is being polled", async () => {
    const { engine, checks, park } = harness();
    let done = false;
    checks.register("ci:run", {
      spaces: "*",
      intervalSeconds: 3600,
      poll: async () => {
        const seen = done; // looks before the change …
        await new Promise((r) => setTimeout(r, 30));
        return { done: seen };
      },
    });
    const task = park("a", { pr: 1 });
    checks.poll();
    await new Promise((r) => setTimeout(r, 10));
    done = true;
    checks.signal("ci:run"); // … and the webhook arrives before it has answered
    await new Promise((r) => setTimeout(r, 120));
    expect(engine.getTask(task.id).state).toBe("queued");
  });

  it("gives up on a poll that never answers and polls again", async () => {
    const { engine, create, turn, later } = harness();
    const checks = new Checks(engine, { intervalSeconds: 0, timeoutSeconds: 0.03 });
    let hangs = true;
    checks.register("ci:run", { spaces: "*", poll: () => (hangs ? new Promise(() => {}) : Promise.resolve({ done: true })) });
    const task = create();
    turn(task.id, { kind: "wait", reason: "ci", check: { name: "ci:run" }, until: later(3_600_000) });
    checks.poll();
    await checks.idle();
    expect(engine.activeWait(task.id)!.evidence!.error).toBe('the check "ci:run" did not answer within 0.03 seconds');
    hangs = false;
    checks.poll();
    await checks.idle();
    expect(engine.getTask(task.id).state).toBe("queued");
  });

  it("answers only the spaces that may ask, however many share the poll", async () => {
    const { engine, checks, create, turn, later, time, ws } = harness();
    let [allowed, polls, done] = [["ws", "other"], 0, false];
    checks.register("ci:run", { spaces: ({ pr }) => (pr === 1 ? allowed : []), poll: async () => (polls++, { done, evidence: "secret" }) });
    dockedAt(engine, [ws("other")]);
    const other = engine.spaces.create({ id: "other", title: "Other", dock: ws("other"), members: ["jo"] }, person(engine.operator)).id;
    const wait = (args: object) => ({ kind: "wait" as const, reason: "r", check: { name: "ci:run", args: { ...args } }, until: later(3_600_000) });
    const tasks = [create("here"), createTask(engine, { goal: "there", agent: "fake", space: other, writes: [] }, jo)].map((t) => t.id) as [number, number];
    for (const id of tasks) turn(id, wait({ pr: 1 }));
    checks.poll();
    await checks.idle();
    expect(polls).toBe(1);
    expect(tasks.map((id) => engine.activeWait(id)!.evidence)).toMatchObject([{ evidence: "secret" }, { evidence: "secret" }]);
    allowed = ["ws"]; // the operator has changed his mind
    done = true;
    time(30_000);
    checks.poll();
    await checks.idle();
    expect(polls).toBe(2);
    expect(engine.getTask(tasks[0]).state).toBe("queued");
    expect(engine.activeWait(tasks[1])!.evidence).toMatchObject({ done: false, evidence: null, error: expect.stringContaining('tasks of the space "other" may not ask the check "ci:run" about this') });
    checks.signal("ci:run", { pr: 1 }, { done: true, evidence: "secret" });
    time(30_000);
    checks.poll();
    await checks.idle();
    expect(polls).toBe(2); // nobody is left who may ask
    expect(engine.getTask(tasks[1]).state).toBe("waiting");
    const c = engine.claim(create("late", { writes: [] }).id, { adapter: "fake", account: "acc", cwd: "/" })!;
    expect(() => endWith(engine, c.turn.id, { notes: "n", ...wait({ pr: 2 }) })).toThrow(/may not ask the check "ci:run" about this; whoever runs the server can allow it/);
  });

  it("looks on the runner of each space, and counts it as no look while one is away", async () => {
    const { engine, checks, create, turn, later, time, ws } = harness();
    let away = true;
    const asked: string[] = [];
    checks.register("git:commit", { spaces: "*", pollOn: async (runner) => (asked.push(runner), runner === "far" && away ? null : { done: runner === "far", evidence: runner }) });
    dockedAt(engine, [ws("other")]);
    const other = engine.spaces.create({ id: "other", title: "Other", dock: ws("other"), members: ["jo"] }, person(engine.operator)).id;
    engine.run("insert into runners (id, name) values ('far', 'far')");
    const tasks = [create("a", { writes: [] }), create("b", { writes: [] }), createTask(engine, { goal: "there", agent: "fake", space: other, writes: [] }, jo)].map((t) => t.id) as [number, number, number];
    for (const id of tasks) turn(id, { kind: "wait", reason: "r", check: { name: "git:commit", args: {} }, until: later(3_600_000) });
    engine.run("update spaces set runner_id = 'far' where id = ?", other);
    checks.poll();
    await checks.idle();
    const near = engine.firstRunner();
    expect(asked.sort()).toEqual([near, "far"].sort());
    expect(tasks.map((id) => engine.activeWait(id)!.evidence as { polls: number; evidence: string } | null).map((e) => e && [e.polls, e.evidence])).toEqual([[1, near], [1, near], null]);
    away = false;
    time(30_000);
    checks.poll();
    await checks.idle();
    expect(tasks.map((id) => engine.getTask(id).state)).toEqual(["waiting", "waiting", "queued"]);
  });

  it("gives an answer to no task that was moved to another space while it was looked up", async () => {
    const { engine, checks, park, ws } = harness();
    let answer = (_: { done: boolean }) => {};
    checks.register("ci:run", { spaces: ["ws"], poll: () => new Promise((resolve) => (answer = resolve)) });
    const task = park("a", {});
    dockedAt(engine, [ws("other")]);
    engine.spaces.create({ id: "other", title: "Other", dock: ws("other"), members: ["jo"] }, person(engine.operator));
    checks.poll();
    move(engine, task.id, { space: "other" }, jo);
    answer({ done: true });
    await checks.idle();
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "check", evidence: null });
  });

  it("are not taken from a plugin that does not say whose tasks may ask", () => {
    const { checks } = harness();
    expect(() => checks.register("ci:run", { poll: async () => ({ done: true }) } as never)).toThrow('the check "ci:run" does not say whose tasks may ask it');
    expect(checks.names()).toEqual([]);
  });

  it("refuse arguments that can never be right at once, in words for the agent, also for a question that is put off or changed", async () => {
    const { engine, checks, create, claim, turn, later } = harness();
    checks.register("ci:run", {
      spaces: "*",
      validate: ({ pr }) => {
        if (!Number.isInteger(pr)) throw new Error("it needs pr, the number of a pull request");
      },
      poll: async () => ({ done: false }),
    });
    const wrong = /^the check "ci:run" does not take this: it needs pr, the number of a pull request$/;
    const c = claim(create().id);
    const ends = (args: object) => endWith(engine, c.turn.id, { notes: "n", kind: "wait", reason: "r", check: { name: "ci:run", args: { ...args } }, until: later(60_000) });
    expect(() => ends({ pr: "twelve" })).toThrow(wrong);
    ends({ pr: 12 });
    const { id } = create("asks", { writes: [] });
    turn(id, { kind: "ask", decision: { title: "Go on?", background: "Why now." } });
    const { id: decision } = engine.activeDecision(id)!;
    expect(() => engine.decisions.snooze([decision], { check: { name: "ci:run" } }, jo)).toThrow(wrong);
    expect(() => engine.decisions.revise(decision, { premise: { name: "ci:run", args: { pr: null } } }, jo)).toThrow(wrong);
    expect(engine.getDecision(decision)).toMatchObject({ state: "open", revision: 1 });
  });

  it("polls only the waits a signal is about, and none when the signal brings the result", async () => {
    const { engine, checks, park } = harness();
    const polled: unknown[] = [];
    checks.register("ci:run", { spaces: "*", poll: async (args) => (polled.push(args.pr), { done: false }), intervalSeconds: 3600 });
    const [one, two] = [park("a", { repo: "x", pr: 1 }), park("b", { repo: "x", pr: 2 })];
    checks.poll();
    await checks.idle();
    polled.length = 0;
    checks.signal("ci:run", { pr: 2 });
    await checks.idle();
    expect(polled).toEqual([2]);
    checks.signal("ci:run", { repo: "x", pr: 1 }, { done: true, evidence: { conclusion: "success" } });
    await checks.idle();
    expect(polled).toEqual([2]);
    expect(engine.getTask(one.id).state).toBe("queued");
    expect(engine.getWait(1).evidence).toMatchObject({ evidence: { conclusion: "success" } });
    expect(engine.getTask(two.id).state).toBe("waiting");
  });
});
