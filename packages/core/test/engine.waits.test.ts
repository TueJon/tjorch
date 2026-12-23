import { createTask } from "./docks.js";
import { describe, expect, it } from "vitest";
import { renderBrief, type EndTurn } from "../src/index.js";
import { ci, jo, kim, setup } from "./helpers.js";

describe("waits the server checks", () => {
  it("wakes a time wait when the time has come, not before", () => {
    const { engine, create, turn, clock, later } = setup();
    const task = create();
    turn(task.id, { kind: "wait", reason: "deploy window", until: later(3_600_000) });
    expect(engine.tick()).toBe(0);
    clock.advance(3_600_000);
    expect(engine.tick()).toBe(1);
    expect(engine.getTask(task.id).state).toBe("queued");
  });

  it("refuses a wait in the past, without a target, or with two", () => {
    const { engine, create, claim, later } = setup();
    const c = claim(create().id);
    const set = (d: object) => () => engine.endWith(c.turn.id, c.token, { notes: "n", kind: "wait", reason: "r", ...d } as EndTurn);
    expect(set({ until: "2020-01-01T00:00:00Z" })).toThrow(/in the past/);
    expect(set({})).toThrow(/exactly one of/);
    expect(set({ forTask: 1, forChildren: true })).toThrow(/exactly one of/);
    expect(set({ until: "soon" })).toThrow(/not an ISO time/);
    expect(set({ forChildren: true })).toThrow(/no unfinished child tasks/);
    expect(set({ forTask: c.task.id })).toThrow(/cannot wait for itself/);
    expect(set({ forTask: 999 })).toThrow(/does not exist/);
    expect(set({ check: { name: "nobody:has-this" }, until: later(60_000) })).toThrow(/no plugin provides a check/);
  });

  it("wakes a parent when its children are done and names their results", () => {
    const { engine, create, claim, turn } = setup();
    const parent = create("parent");
    const c = claim(parent.id);
    const one = engine.createChildTask(c.turn.id, c.token, { goal: "one" });
    const two = engine.createChildTask(c.turn.id, c.token, { goal: "two" });
    engine.endWith(c.turn.id, c.token, { notes: "n", kind: "wait", reason: "both parts", forChildren: true });
    engine.endTurn(c.turn.id, { exit: "ok" });
    turn(one.id, { kind: "done", result: "one ok" });
    expect(engine.getTask(parent.id).state).toBe("waiting");
    turn(two.id, { kind: "done", result: "two ok" }); // waits are settled the moment a turn ends
    expect(engine.getTask(parent.id).state).toBe("queued");
    const brief = renderBrief(engine.briefs.of(claim(parent.id).turn.id));
    expect(brief).toContain(`Task ${one.id} "one" is done: one ok`);
    expect(brief).toContain(`Task ${two.id} "two" is done: two ok`);
  });

  it("refuses a wait that would close a circle", () => {
    const { engine, create, claim, turn } = setup();
    const a = create("a", { directory: "a" });
    const b = create("b", { directory: "b" });
    turn(a.id, { kind: "wait", reason: "needs b", forTask: b.id });
    const c = claim(b.id);
    expect(() => engine.endWith(c.turn.id, c.token, { notes: "n", kind: "wait", reason: "needs a", forTask: a.id })).toThrow(/itself waiting for this task/);
  });

  it("says in one sentence what each wait hangs on, since when, and which tasks hang on it", () => {
    const { engine, create, turn, later } = setup();
    const target = create("target", { directory: "t" });
    const until = later(3_600_000);
    const [a, b, c] = [create("a", { directory: "a" }), create("b", { directory: "b" }), create("c", { directory: "c" })];
    turn(a!.id, { kind: "wait", reason: "ci", check: { name: "test:ci", args: { pr: 12, repo: "x/y" } }, until });
    turn(b!.id, { kind: "wait", reason: "ci too", check: { name: "test:ci", args: { repo: "x/y", pr: 12 } }, until });
    turn(c!.id, { kind: "wait", reason: "needs target", forTask: target.id });
    const groups = engine.waitGroups();
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ key: 'check:test:ci:{"pr":12,"repo":"x/y"}', tasks: [a!.id, b!.id], since: engine.activeWait(a!.id)!.createdAt });
    expect(groups[0]!.sentence).toBe(`the check test:ci (pr=12, repo=x/y), at the latest until ${until} (not checked yet)`);
    expect(groups[1]).toMatchObject({ key: `task:${target.id}`, sentence: `task ${target.id} to be done, at the latest until ${engine.activeWait(c!.id)!.until}`, tasks: [c!.id] });
  });
});

describe("waiting for a task that is stuck", () => {
  /** `a` waits for `b`. */
  function pair() {
    const s = setup({ waitHours: 24 });
    const [a, b] = [s.create("a", { directory: "a" }), s.create("b", { directory: "b" })];
    s.turn(a.id, { kind: "wait", reason: "needs b", forTask: b.id });
    const state = () => s.engine.getTask(a.id).state;
    const brief = () => renderBrief(s.engine.briefs.of(s.claim(a.id).turn.id));
    return { ...s, a, b, state, brief };
  }

  it("ends when the task needs a person, and says so", () => {
    const { turn, b, state, brief } = pair();
    turn(b.id, { kind: "ask", decision: { title: "Which colour?", background: "Why now." } });
    expect(state()).toBe("queued");
    expect(brief()).toContain(`- task ${b.id} needs a person: Which colour?`);
  });

  it("ends when the task fails or is closed without a result", () => {
    const failed = pair();
    failed.engine.endTurn(failed.claim(failed.b.id).turn.id, { exit: "failed", diagnostic: "exit code 1" });
    expect(failed.brief()).toContain(`- task ${failed.b.id} needs a person: the turn failed: exit code 1`);
    const closed = pair();
    closed.engine.close(closed.b.id, "no longer wanted", jo);
    expect(closed.brief()).toContain(`- task ${closed.b.id} was closed without a result: no longer wanted`);
  });

  it("does not end for what the waiter already knew: it may choose to wait on", () => {
    const { engine, turn, a, b, state } = pair();
    turn(b.id, { kind: "stuck", reason: "no access" });
    turn(a.id, { kind: "wait", reason: "still needs b", forTask: b.id });
    engine.tick();
    expect(state()).toBe("waiting");
    engine.message(b.id, "access granted", jo);
    turn(b.id, { kind: "done", result: "ok" });
    expect(state()).toBe("queued");
  });

  it("ends for children as well, one stuck child among many being enough", () => {
    const { engine, create, claim, turn } = setup();
    const parent = create("parent");
    const c = claim(parent.id);
    const [one, two] = ["one", "two"].map((goal) => engine.createChildTask(c.turn.id, c.token, { goal }));
    engine.endWith(c.turn.id, c.token, { notes: "n", kind: "wait", reason: "both", forChildren: true });
    engine.endTurn(c.turn.id, { exit: "ok" });
    turn(two!.id, { kind: "stuck", reason: "disk full" });
    expect(engine.getTask(parent.id).state).toBe("queued");
    expect(engine.getTask(one!.id).state).toBe("queued");
    const brief = renderBrief(engine.briefs.of(claim(parent.id).turn.id));
    expect(brief).toContain(`- task ${two!.id} needs a person: disk full`);
  });

  it("ends as well for what happens between the choice to wait and the end of the agent's process, and is told once", () => {
    const { engine, create, claim, turn } = setup();
    const [waiter, target] = [create("w", { directory: "w" }), create("t", { directory: "t" })];
    const [w, t] = [claim(waiter.id), claim(target.id)];
    engine.endWith(w.turn.id, w.token, { kind: "wait", reason: "needs it", forTask: target.id, notes: "n" });
    engine.endWith(t.turn.id, t.token, { kind: "stuck", reason: "no key", notes: "n" });
    engine.endTurn(t.turn.id, { exit: "ok" });
    engine.endTurn(w.turn.id, { exit: "ok" }); // its process took a moment longer
    expect(engine.getTask(waiter.id).state).toBe("queued");
    turn(waiter.id, { kind: "wait", reason: "all the same", forTask: target.id });
    engine.tick();
    expect(engine.getTask(waiter.id).state).toBe("waiting");
    engine.close(target.id, "not needed", jo);
    expect(renderBrief(engine.briefs.of(claim(waiter.id).turn.id))).toContain(`task ${target.id} was closed without a result: not needed`);
  });

  it("is told of a child that ended without a result once, however the clock is set", () => {
    const { engine, create, turn, clock } = setup();
    const parent = create();
    const children = [create("one", { parentId: parent.id, writes: [] }), create("two", { parentId: parent.id, writes: [] }), create("three", { parentId: parent.id, writes: [] })];
    turn(parent.id, { kind: "wait", reason: "the parts", forChildren: true });
    clock.advance(-600_000);
    engine.close(children[0]!.id, null, jo);
    expect(engine.getTask(parent.id).state).toBe("queued");
    turn(parent.id, { kind: "wait", reason: "the others", forChildren: true });
    engine.tick();
    expect(engine.getTask(parent.id).state).toBe("waiting");
    engine.close(children[1]!.id, null, jo);
    expect(engine.getTask(parent.id).state).toBe("queued");
  });

  it("cannot begin for a task that was closed", () => {
    const { engine, a, b, claim } = pair();
    engine.close(b.id, null, jo);
    const c = claim(a.id);
    expect(() => engine.endWith(c.turn.id, c.token, { notes: "n", kind: "wait", reason: "again", forTask: b.id })).toThrow(/closed without a result/);
  });
});

describe("deadlines", () => {
  it("every wait has one: the configured default when the agent names none", () => {
    const { engine, create, turn, clock } = setup({ waitHours: 6 });
    const [a, b] = [create("a", { directory: "a" }), create("b", { directory: "b" })];
    turn(a.id, { kind: "wait", reason: "needs b", forTask: b.id });
    const c = create("c", { directory: "c" });
    turn(c.id, { kind: "wait", reason: "ci", check: { name: "test:ci" } });
    for (const t of [a, c]) {
      const wait = engine.activeWait(t.id)!;
      expect(Math.round((Date.parse(wait.until) - Date.parse(wait.createdAt)) / 3_600_000)).toBe(6);
    }
    clock.advance(6 * 3_600_000);
    engine.tick();
    expect([a, c].map((t) => engine.getTask(t.id).state)).toEqual(["queued", "queued"]);
  });

  it("where only a person can go on, the person is reminded, again and again, and the agent is not started", () => {
    const { engine, create, turn, clock } = setup({ personWaitHours: 24 });
    const task = create();
    turn(task.id, { kind: "stuck", reason: "no access" });
    const reminders = () => engine.events({ limit: 100 }).filter((e) => e.kind === "wait.overdue");
    for (const days of [1, 2]) {
      clock.advance(24 * 3_600_000 + 60_000);
      engine.tick(), engine.tick();
      expect(reminders()).toHaveLength(days);
    }
    expect(reminders()[0]!.payload).toMatchObject({ person: "jo" });
    expect(engine.getTask(task.id).state).toBe("waiting");
  });
});

describe("check waits", () => {
  const polled = (s: ReturnType<typeof setup>) => s.engine.openChecks().find((c) => c.check.args.pr === 12)!;
  const park = (s: ReturnType<typeof setup>, name = "a") => {
    const task = s.create(name, { directory: name });
    s.turn(task.id, { kind: "wait", reason: "CI of PR 12", check: { name: "test:ci", args: { pr: 12 } }, until: s.later(3_600_000) });
    return task;
  };

  it("keeps the task waiting and stores the evidence while the check is false", () => {
    const s = setup();
    const task = park(s);
    expect(s.engine.openChecks()).toEqual([{ key: 'check:test:ci:{"pr":12}', check: { name: "test:ci", args: { pr: 12 } }, space: "ws", waits: [1], decisions: [] }]);
    expect(s.engine.recordCheck(polled(s), { done: false, evidence: { state: "pending" } })).toBe(0);
    s.engine.recordCheck(polled(s), { done: false, error: "network down" });
    expect(s.engine.getTask(task.id).state).toBe("waiting");
    expect(s.engine.activeWait(task.id)!.evidence).toMatchObject({ polls: 2, done: false, error: "network down" });
    expect(s.engine.listTurns(task.id)).toHaveLength(1); // no agent turn was spent on waiting
  });

  it("wakes every task hanging on the check when it is true, with the evidence in the brief", () => {
    const s = setup();
    const [a, b] = [park(s, "a"), park(s, "b")];
    const other = s.create("other", { directory: "o" });
    s.turn(other.id, { kind: "wait", reason: "CI of PR 13", check: { name: "test:ci", args: { pr: 13 } }, until: s.later(3_600_000) });
    expect(s.engine.recordCheck(polled(s), { done: true, evidence: { conclusion: "success", sha: "abc" } })).toBe(2);
    expect([a, b, other].map((t) => s.engine.getTask(t.id).state)).toEqual(["queued", "queued", "waiting"]);
    const brief = renderBrief(s.engine.briefs.of(s.claim(a.id).turn.id));
    expect(brief).toContain("The check test:ci is true. You waited: CI of PR 12");
    expect(brief).toContain('Evidence: {"conclusion":"success","sha":"abc"}');
  });

  it('wakes at the deadline saying "check again", never "succeeded"', () => {
    const s = setup();
    const task = park(s);
    s.engine.recordCheck(polled(s), { done: false, evidence: { state: "pending" } });
    s.clock.advance(3_600_000);
    expect(s.engine.tick()).toBe(1);
    expect(s.engine.getWait(1)).toMatchObject({ closedCause: "deadline" });
    const brief = renderBrief(s.engine.briefs.of(s.claim(task.id).turn.id));
    expect(brief).toContain("has not become true. That is not a success: look yourself");
    expect(brief).toContain('Last evidence: {"state":"pending"}');
    expect(brief).not.toContain("is true");
  });

  it("leaves a wait alone that was closed while the check ran", () => {
    const s = setup();
    const task = park(s);
    const poll = polled(s);
    s.engine.resume(task.id, jo);
    expect(s.engine.recordCheck(poll, { done: true })).toBe(0);
    expect(s.engine.getWait(1)).toMatchObject({ closedCause: "resumed", evidence: null });
  });
});

describe("messages", () => {
  it("have an id and a delivery state, and go into exactly one brief", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const message = engine.message(task.id, "use the staging database", jo);
    expect(message).toMatchObject({ id: 1, state: "queued", turnId: null, from: jo });
    const first = claim(task.id);
    expect(engine.getMessage(message.id)).toMatchObject({ state: "delivered", turnId: first.turn.id });
    expect(renderBrief(engine.briefs.of(first.turn.id))).toContain("use the staging database");
    engine.endWith(first.turn.id, first.token, { kind: "fresh", notes: "h" });
    engine.endTurn(first.turn.id, { exit: "ok" });
    expect(renderBrief(engine.briefs.of(claim(task.id).turn.id))).not.toContain("use the staging database");
  });

  it("can be cancelled before delivery, not after", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const a = engine.message(task.id, "alpha note", jo);
    const b = engine.message(task.id, "beta note", jo);
    expect(engine.cancelMessage(a.id, jo).state).toBe("cancelled");
    expect(engine.cancelMessage(a.id, jo).state).toBe("cancelled"); // idempotent
    const brief = renderBrief(engine.briefs.of(claim(task.id).turn.id));
    expect(brief).toContain("beta note");
    expect(brief).not.toContain("alpha note");
    expect(() => engine.cancelMessage(b.id, jo)).toThrow(/already delivered/);
  });

  it("are never lost when a turn ends with done: the task gets another turn", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id);
    engine.message(task.id, "wait, also update the changelog", jo); // arrives while the turn runs
    engine.endWith(c.turn.id, c.token, { kind: "done", result: "feature shipped" });
    expect(engine.endTurn(c.turn.id, { exit: "ok" }).state).toBe("queued");
    const next = claim(task.id);
    const brief = renderBrief(engine.briefs.of(next.turn.id));
    expect(brief).toContain('You reported done ("feature shipped"), but a message arrived');
    expect(brief).toContain("wait, also update the changelog");
    engine.endWith(next.turn.id, next.token, { kind: "done", result: "with changelog" });
    expect(engine.endTurn(next.turn.id, { exit: "ok" })).toMatchObject({ state: "done", result: "with changelog" });
  });

  it("do not wake a task that was stopped or has failed after they were said", () => {
    for (const exit of ["stopped", "failed"] as const) {
      const { engine, create, claim } = setup();
      const task = create();
      engine.message(task.id, "mind the tests", jo);
      const { turn } = claim(task.id);
      if (exit === "stopped") engine.stop(task.id, jo);
      engine.endTurn(turn.id, { exit });
      engine.tick();
      expect(engine.getTask(task.id).state).toBe("waiting");
      engine.message(task.id, "go on", jo);
      expect(engine.getTask(task.id).state).toBe("queued");
      const next = claim(task.id);
      expect(engine.briefs.of(next.turn.id).messages.map((m) => m.text)).toEqual(["mind the tests", "go on"]);
    }
  });

  it("are delivered again when the turn that got them did not end cleanly", () => {
    const { engine, create, claim } = setup();
    const task = create();
    engine.message(task.id, "important", jo);
    engine.endTurn(claim(task.id, null).turn.id, { exit: "failed", diagnostic: "could not start" });
    expect(engine.listMessages(task.id)[0]).toMatchObject({ state: "queued", turnId: null });
    engine.resume(task.id, jo);
    expect(renderBrief(engine.briefs.of(claim(task.id).turn.id))).toContain("important");
  });

  it("end a wait that began before them, whatever the clock says", () => {
    const { engine, create, turn, clock } = setup();
    const task = create();
    turn(task.id, { kind: "wait", reason: "r", check: { name: "test:x" } });
    clock.advance(-600_000);
    engine.message(task.id, "stop waiting, do this instead", jo);
    expect(engine.getTask(task.id).state).toBe("queued");
  });

  it("of a person end whatever the task waits for, unless they are only a note", () => {
    const { engine, create, turn, claim, later } = setup();
    const [handed, timed, checked, behind, noted] = ["a", "b", "c", "d", "e"].map((name) => create(name, { writes: [] }));
    turn(handed!.id, { kind: "stuck", reason: "need credentials" });
    turn(timed!.id, { kind: "wait", reason: "the night", until: later(86_400_000) });
    turn(checked!.id, { kind: "wait", reason: "CI", check: { name: "test:ci" }, until: later(86_400_000) });
    turn(behind!.id, { kind: "wait", reason: "the first part", forTask: noted!.id });
    turn(noted!.id, { kind: "wait", reason: "the night", until: later(86_400_000) });
    for (const task of [handed, timed, checked, behind]) {
      engine.message(task!.id, "leave out the export", ci);
      expect(engine.getTask(task!.id).state).toBe("waiting"); // what a program says is read later
      engine.message(task!.id, "leave out the export", jo);
      expect(engine.getTask(task!.id).state).toBe("queued");
    }
    const brief = renderBrief(engine.briefs.of(claim(timed!.id).turn.id));
    expect(brief).toContain("Somebody wrote to you while you waited; see the messages below. If there is none, it was taken back. You waited: the night");
    const note = engine.message(noted!.id, "for your information", jo, { wake: false });
    engine.tick();
    expect(engine.getTask(noted!.id).state).toBe("waiting");
    expect(engine.whenRead(note)).toMatch(/^the task goes on waiting for .*; the agent reads it after that$/);
  });

  it("of a task reach others of its tree or space, and end a wait only for that very task", () => {
    const { engine, create, turn, claim } = setup();
    const [speaker, waiting, busy] = ["a", "b", "c"].map((name) => create(name, { writes: [] }));
    turn(waiting!.id, { kind: "wait", reason: "the interface of a", forTask: speaker!.id });
    turn(busy!.id, { kind: "wait", reason: "the second part", forTask: waiting!.id });
    const c = claim(speaker!.id);
    const child = engine.createChildTask(c.turn.id, c.token, { goal: "part" });
    const tell = (id: number, text = "the interface is there") => engine.whenRead(engine.tell(c.turn.id, c.token, id, text));
    tell(busy!.id);
    expect(engine.getTask(busy!.id).state).toBe("waiting");
    tell(waiting!.id);
    expect(engine.getTask(waiting!.id).state).toBe("queued");
    expect(tell(child.id)).toBe("the agent reads it in the next turn");
    expect(renderBrief(engine.briefs.of(claim(waiting!.id).turn.id))).toContain(`- the agent of task ${speaker!.id}, `);
    expect(() => tell(speaker!.id)).toThrow(/that is this task itself/);
    expect(() => tell(99)).toThrow(/does not exist in this space/);
    const elsewhere = createTask(engine, { goal: "g", writes: [] }, kim);
    expect(() => tell(elsewhere.id)).toThrow(/does not exist in this space/);
    engine.close(child.id, null, jo);
    expect(() => tell(child.id)).toThrow(/is finished/);
  });

  it("say what happens to them when a question is open", () => {
    const { engine, create, turn } = setup();
    const task = create();
    turn(task.id, { kind: "ask", decision: { title: "Merge now?", background: "Why now." } });
    expect(engine.whenRead(engine.message(task.id, "merge it", jo))).toBe('the task waits for an answer to "Merge now?" (decision 1). The message is no answer; the agent reads it once somebody has answered');
    expect(engine.getTask(task.id).state).toBe("waiting");
  });

  it("that cross with a wait or a question come first, once they can no longer be taken back", () => {
    for (const ending of ["wait", "ask"] as const) {
      const { engine, create, claim, clock, later } = setup({ holdSeconds: 60 });
      const task = create();
      const c = claim(task.id);
      engine.message(task.id, "do not wait for the night", jo);
      engine.endWith(c.turn.id, c.token, ending === "wait" ? { notes: "n", kind: "wait", reason: "the night", until: later(86_400_000) } : { notes: "n", kind: "ask", decision: { title: "Now or at night?", background: "Why now." } });
      engine.endTurn(c.turn.id, { exit: "ok" });
      expect(engine.activeDecision(task.id)).toBeNull();
      expect(engine.getTask(task.id).state).toBe("waiting");
      clock.advance(60_000);
      engine.tick();
      const brief = renderBrief(engine.briefs.of(claim(task.id).turn.id));
      expect(brief).toContain(`You ${ending === "wait" ? 'chose to wait ("the night")' : 'asked "Now or at night?"'}, but a message arrived`);
      expect(brief).toContain("do not wait for the night");
    }
  });
});
