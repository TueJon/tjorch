import { describe, expect, it } from "vitest";
import { renderBrief, type Disposition } from "../src/index.js";
import { setup } from "./helpers.js";

const ask = (question = "Merge now?", extra: object = {}): Disposition => ({
  kind: "ask",
  decision: { question, options: [{ label: "Merge", recommended: true }, { label: "Wait for review" }], ...extra },
});

describe("decisions", () => {
  it("stores the question as structured data on the wait", () => {
    const { engine, create, turn } = setup();
    const task = create();
    turn(task.id, ask("Merge now?", { done: "CI is green", effect: "main is deployed", risk: { level: "medium", text: "no second reviewer" }, rule: "merge green dependency updates without asking", group: "pr-12" }));
    const wait = engine.activeWait(task.id)!;
    expect(wait.kind).toBe("decision");
    expect(wait.decision).toEqual({
      question: "Merge now?",
      done: "CI is green",
      effect: "main is deployed",
      risk: { level: "medium", text: "no second reviewer" },
      options: [{ id: "1", label: "Merge", recommended: true }, { id: "2", label: "Wait for review", recommended: false }],
      rule: "merge green dependency updates without asking",
      group: "pr-12",
      revision: 1,
    });
    expect(engine.openDecisions().map((w) => w.id)).toEqual([wait.id]);
  });

  it("refuses options without exactly one recommended, a single option and a risk without text", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    const set = (decision: object) => () => engine.setDisposition(c.turn.id, c.token, { kind: "ask", decision } as Disposition);
    expect(set({ question: "q", options: [{ label: "a" }, { label: "b" }] })).toThrow(/exactly one option as recommended/);
    expect(set({ question: "q", options: [{ label: "a", recommended: true }, { label: "b", recommended: true }] })).toThrow(/exactly one/);
    expect(set({ question: "q", options: [{ label: "a", recommended: true }] })).toThrow(/at least two/);
    expect(set({ question: "q", risk: { level: "huge", text: "x" } })).toThrow(/risk needs a level/);
    expect(set({ question: "q", options: [{ label: "Yes", recommended: true }, { label: "yes" }] })).toThrow(/must differ/);
    expect(set({ question: " " })).toThrow(/question must not be empty/);
    set({ question: "free text is fine" })();
  });

  it("answers many in one command with a result per item, and wakes each task in the same transaction", () => {
    const { engine, create, turn } = setup();
    const tasks = [create("a"), create("b"), create("c"), create("d")];
    for (const t of tasks) turn(t.id, ask(`Question of ${t.title}`));
    const [w1, w2, w3, w4] = tasks.map((t) => engine.activeWait(t.id)!);
    engine.answer([{ decision: w3!.id, revision: 1, option: "1" }], "jo"); // answered earlier
    engine.reviseDecision(w4!.id, { effect: "now deploys to staging only" }, "plugin:ci"); // changed after it was shown
    const results = engine.answer(
      [
        { decision: w1!.id, revision: 1, option: "2", text: "after lunch" },
        { decision: w2!.id, revision: 1, text: "do neither" },
        { decision: w3!.id, revision: 1, option: "2" },
        { decision: w4!.id, revision: 1, option: "1" },
      ],
      "jo",
    );
    expect(results.map((r) => r.result)).toEqual(["answered", "answered", "already_answered", "changed"]);
    expect(results[3]!.current).toMatchObject({ revision: 2, effect: "now deploys to staging only" });
    expect(tasks.map((t) => engine.getTask(t.id).state)).toEqual(["queued", "queued", "queued", "waiting"]);
    // The first answer stands, and answered decisions stay retrievable with their question.
    expect(engine.findWait(w3!.id)).toMatchObject({ answer: { option: "1", by: "jo" }, decision: { question: "Question of c" } });
    expect(engine.findWait(w1!.id)!.answer).toMatchObject({ option: "2", text: "after lunch", by: "jo" });
    // Answering the current revision works.
    expect(engine.answer([{ decision: w4!.id, revision: 2, option: "1" }])[0]!.result).toBe("answered");
  });

  it("refuses a malformed batch as a whole", () => {
    const { engine, create, turn } = setup();
    const a = create("a");
    turn(a.id, ask());
    const wait = engine.activeWait(a.id)!;
    expect(() => engine.answer([{ decision: wait.id, revision: 1, option: "1" }, { decision: wait.id + 99, revision: 1, text: "x" }])).toThrow(/does not exist/);
    expect(() => engine.answer([{ decision: wait.id, revision: 1, option: "1" }, { decision: wait.id, revision: 1, option: "nope" }])).toThrow(/no option "nope"/);
    expect(() => engine.answer([{ decision: wait.id, revision: 1 }])).toThrow(/needs an option or a text/);
    expect(engine.getTask(a.id).state).toBe("waiting");
  });

  it("puts question and answer into the next brief", () => {
    const { engine, create, turn, claim } = setup();
    const task = create();
    turn(task.id, ask());
    engine.answer([{ decision: engine.activeWait(task.id)!.id, revision: 1, option: "2", text: "ask Kim first" }], "jo");
    const brief = renderBrief(engine.briefData(claim(task.id).turn.id));
    expect(brief).toContain("jo answered your question.\nQuestion: Merge now?\nAnswer: Wait for review — ask Kim first");
  });

  it("is never answered by a plain message or a resume", () => {
    const { engine, create, turn } = setup();
    const task = create();
    turn(task.id, ask());
    const message = engine.message(task.id, "merge it");
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.answer).toBeNull();
    expect(message.state).toBe("queued");
    expect(() => engine.resume(task.id)).toThrow(/answer it/);
  });

  it("revises only an open decision", () => {
    const { engine, create, turn } = setup();
    const task = create();
    turn(task.id, ask());
    const wait = engine.activeWait(task.id)!;
    expect(engine.reviseDecision(wait.id, { question: "Merge after the freeze?" }).decision).toMatchObject({ question: "Merge after the freeze?", revision: 2, options: wait.decision!.options });
    engine.answer([{ decision: wait.id, revision: 2, option: "1" }]);
    expect(() => engine.reviseDecision(wait.id, { question: "again?" })).toThrow(/no longer open/);
  });
});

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
    const set = (d: object) => () => engine.setDisposition(c.turn.id, c.token, { kind: "wait", reason: "r", ...d } as Disposition);
    expect(set({ until: "2020-01-01T00:00:00Z" })).toThrow(/in the past/);
    expect(set({})).toThrow(/exactly one of/);
    expect(set({ forTask: 1, forChildren: true })).toThrow(/exactly one of/);
    expect(set({ until: "soon" })).toThrow(/ISO time/);
    expect(set({ forChildren: true })).toThrow(/no unfinished child tasks/);
    expect(set({ forTask: c.task.id })).toThrow(/cannot wait for itself/);
    expect(set({ forTask: 999 })).toThrow(/does not exist/);
    expect(set({ check: { name: "nobody:has-this" }, until: later(60_000) })).toThrow(/no plugin provides a check/);
    expect(set({ check: { name: "test:ci" } })).toThrow(/needs a deadline/);
  });

  it("wakes a parent when its children are done and names their results", () => {
    const { engine, create, claim, turn } = setup();
    const parent = create("parent");
    const c = claim(parent.id);
    const one = engine.createChildTask(c.turn.id, c.token, { goal: "one" });
    const two = engine.createChildTask(c.turn.id, c.token, { goal: "two" });
    engine.setDisposition(c.turn.id, c.token, { kind: "wait", reason: "both parts", forChildren: true });
    engine.endTurn(c.turn.id, { exit: "ok" });
    turn(one.id, { kind: "done", result: "one ok" });
    expect(engine.getTask(parent.id).state).toBe("waiting");
    turn(two.id, { kind: "done", result: "two ok" }); // waits are settled the moment a turn ends
    expect(engine.getTask(parent.id).state).toBe("queued");
    const brief = renderBrief(engine.briefData(claim(parent.id).turn.id));
    expect(brief).toContain(`Task ${one.id} "one" is done: one ok`);
    expect(brief).toContain(`Task ${two.id} "two" is done: two ok`);
  });

  it("refuses a wait that would close a circle", () => {
    const { engine, create, claim, turn } = setup();
    const a = create("a", { workspace: "a" });
    const b = create("b", { workspace: "b" });
    turn(a.id, { kind: "wait", reason: "needs b", forTask: b.id });
    const c = claim(b.id);
    expect(() => engine.setDisposition(c.turn.id, c.token, { kind: "wait", reason: "needs a", forTask: a.id })).toThrow(/itself waiting for this task/);
  });

  it("says in one sentence what each wait hangs on, since when, and which tasks hang on it", () => {
    const { engine, create, turn, later } = setup();
    const target = create("target", { workspace: "t" });
    const until = later(3_600_000);
    const [a, b, c] = [create("a", { workspace: "a" }), create("b", { workspace: "b" }), create("c", { workspace: "c" })];
    turn(a!.id, { kind: "wait", reason: "ci", check: { name: "test:ci", args: { pr: 12, repo: "x/y" } }, until });
    turn(b!.id, { kind: "wait", reason: "ci too", check: { name: "test:ci", args: { repo: "x/y", pr: 12 } }, until });
    turn(c!.id, { kind: "wait", reason: "needs target", forTask: target.id });
    const groups = engine.waitGroups();
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ key: 'check:test:ci:{"pr":12,"repo":"x/y"}', tasks: [a!.id, b!.id], since: engine.activeWait(a!.id)!.createdAt });
    expect(groups[0]!.sentence).toBe(`the check test:ci (pr=12, repo=x/y), at the latest until ${until} (not checked yet)`);
    expect(groups[1]).toMatchObject({ key: `task:${target.id}`, sentence: `task ${target.id} to be done`, tasks: [c!.id] });
  });
});

describe("check waits", () => {
  const park = (s: ReturnType<typeof setup>, name = "a") => {
    const task = s.create(name, { workspace: name });
    s.turn(task.id, { kind: "wait", reason: "CI of PR 12", check: { name: "test:ci", args: { pr: 12 } }, until: s.later(3_600_000) });
    return task;
  };

  it("keeps the task waiting and stores the evidence while the check is false", () => {
    const s = setup();
    const task = park(s);
    expect(s.engine.openChecks()).toEqual([{ key: 'check:test:ci:{"pr":12}', check: { name: "test:ci", args: { pr: 12 } }, waits: [1] }]);
    expect(s.engine.recordCheck({ name: "test:ci", args: { pr: 12 } }, s.engine.openChecks().find((c) => c.check.args.pr === 12)?.waits ?? [1], { done: false, evidence: { state: "pending" } })).toBe(0);
    s.engine.recordCheck({ name: "test:ci", args: { pr: 12 } }, s.engine.openChecks().find((c) => c.check.args.pr === 12)?.waits ?? [1], { done: false, error: "network down" });
    expect(s.engine.getTask(task.id).state).toBe("waiting");
    expect(s.engine.activeWait(task.id)!.evidence).toMatchObject({ polls: 2, done: false, error: "network down" });
    expect(s.engine.listTurns(task.id)).toHaveLength(1); // no agent turn was spent on waiting
  });

  it("wakes every task hanging on the check when it is true, with the evidence in the brief", () => {
    const s = setup();
    const [a, b] = [park(s, "a"), park(s, "b")];
    const other = s.create("other", { workspace: "o" });
    s.turn(other.id, { kind: "wait", reason: "CI of PR 13", check: { name: "test:ci", args: { pr: 13 } }, until: s.later(3_600_000) });
    expect(s.engine.recordCheck({ name: "test:ci", args: { pr: 12 } }, s.engine.openChecks().find((c) => c.check.args.pr === 12)?.waits ?? [1], { done: true, evidence: { conclusion: "success", sha: "abc" } })).toBe(2);
    expect([a, b, other].map((t) => s.engine.getTask(t.id).state)).toEqual(["queued", "queued", "waiting"]);
    const brief = renderBrief(s.engine.briefData(s.claim(a.id).turn.id));
    expect(brief).toContain("The check test:ci is true. You waited: CI of PR 12");
    expect(brief).toContain('Evidence: {"conclusion":"success","sha":"abc"}');
  });

  it('wakes at the deadline saying "check again", never "succeeded"', () => {
    const s = setup();
    const task = park(s);
    s.engine.recordCheck({ name: "test:ci", args: { pr: 12 } }, s.engine.openChecks().find((c) => c.check.args.pr === 12)?.waits ?? [1], { done: false, evidence: { state: "pending" } });
    s.clock.advance(3_600_000);
    expect(s.engine.tick()).toBe(1);
    expect(s.engine.findWait(1)).toMatchObject({ closedCause: "deadline" });
    const brief = renderBrief(s.engine.briefData(s.claim(task.id).turn.id));
    expect(brief).toContain("has not become true. That is not a success: look yourself");
    expect(brief).toContain('Last evidence: {"state":"pending"}');
    expect(brief).not.toContain("is true");
  });

  it("leaves a wait alone that was closed while the check ran", () => {
    const s = setup();
    const task = park(s);
    s.engine.resume(task.id, "jo");
    expect(s.engine.recordCheck({ name: "test:ci", args: { pr: 12 } }, [1], { done: true })).toBe(0);
    expect(s.engine.findWait(1)).toMatchObject({ closedCause: "resumed", evidence: null });
  });
});

describe("messages", () => {
  it("have an id and a delivery state, and go into exactly one brief", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const message = engine.message(task.id, "use the staging database", "jo");
    expect(message).toMatchObject({ id: 1, state: "queued", turnId: null, actor: "jo" });
    const first = claim(task.id);
    expect(engine.getMessage(message.id)).toMatchObject({ state: "delivered", turnId: first.turn.id });
    expect(renderBrief(engine.briefData(first.turn.id))).toContain("use the staging database");
    engine.setDisposition(first.turn.id, first.token, { kind: "next", handover: "h" });
    engine.endTurn(first.turn.id, { exit: "ok" });
    expect(renderBrief(engine.briefData(claim(task.id).turn.id))).not.toContain("use the staging database");
  });

  it("can be cancelled before delivery, not after", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const a = engine.message(task.id, "alpha note");
    const b = engine.message(task.id, "beta note");
    expect(engine.cancelMessage(a.id).state).toBe("cancelled");
    expect(engine.cancelMessage(a.id).state).toBe("cancelled"); // idempotent
    const brief = renderBrief(engine.briefData(claim(task.id).turn.id));
    expect(brief).toContain("beta note");
    expect(brief).not.toContain("alpha note");
    expect(() => engine.cancelMessage(b.id)).toThrow(/already delivered/);
  });

  it("are never lost when a turn ends with done: the task gets another turn", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id);
    engine.message(task.id, "wait, also update the changelog", "jo"); // arrives while the turn runs
    engine.setDisposition(c.turn.id, c.token, { kind: "done", result: "feature shipped" });
    expect(engine.endTurn(c.turn.id, { exit: "ok" }).state).toBe("queued");
    const next = claim(task.id);
    const brief = renderBrief(engine.briefData(next.turn.id));
    expect(brief).toContain('You reported done ("feature shipped"), but a message arrived');
    expect(brief).toContain("wait, also update the changelog");
    engine.setDisposition(next.turn.id, next.token, { kind: "done", result: "with changelog" });
    expect(engine.endTurn(next.turn.id, { exit: "ok" })).toMatchObject({ state: "done", result: "with changelog" });
  });

  it("are delivered again when the turn that got them did not end cleanly", () => {
    const { engine, create, claim } = setup();
    const task = create();
    engine.message(task.id, "important");
    engine.endTurn(claim(task.id, null).turn.id, { exit: "failed", diagnostic: "could not start" });
    expect(engine.listMessages(task.id)[0]).toMatchObject({ state: "queued", turnId: null });
    engine.resume(task.id);
    expect(renderBrief(engine.briefData(claim(task.id).turn.id))).toContain("important");
  });

  it("wake a task that waits for a person, and only that", () => {
    const { engine, create, turn, later } = setup();
    const handed = create("handed", { workspace: "a" });
    const timed = create("timed", { workspace: "b" });
    turn(handed.id, { kind: "handback", reason: "need credentials" });
    turn(timed.id, { kind: "wait", reason: "later", until: later(60_000) });
    engine.message(handed.id, "they are in the vault");
    engine.message(timed.id, "fyi");
    expect(engine.getTask(handed.id).state).toBe("queued");
    expect(engine.getTask(timed.id).state).toBe("waiting");
  });
});
