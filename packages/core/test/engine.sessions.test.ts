import { describe, expect, it } from "vitest";
import { PROTOCOL, renderBrief } from "../src/index.js";
import { setup, usage } from "./helpers.js";

const next = { kind: "next", handover: "more to do" } as const;

describe("sessions", () => {
  it("records adapter, native id, workspace, owner, last use and context size", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id, null);
    expect(c.session).toMatchObject({ adapter: "fake", nativeId: null, cwd: task.workspace, owner: "agent", contextTokens: null });
    engine.noteSession(c.turn.id, "abc-123"); // stored at once, long before the turn ends
    expect(engine.currentSession(task.id)!.nativeId).toBe("abc-123");
    engine.setDisposition(c.turn.id, c.token, next);
    engine.endTurn(c.turn.id, { exit: "ok", usage: usage(12_000, 300) });
    expect(engine.currentSession(task.id)).toMatchObject({ contextTokens: 12_000, lastUsedAt: engine.getTurn(c.turn.id).endedAt });
  });

  it("starts fresh by default and resumes when the last turn is recent and the context small", () => {
    const { engine, create, again, claim } = setup();
    const task = create();
    const first = again(task.id, { exit: "ok", usage: usage(20_000) });
    expect(first.turn.mode).toBe("fresh");
    const second = claim(task.id);
    expect(second.turn.mode).toBe("resume");
    expect(second.session.id).toBe(first.session.id);
  });

  it("starts fresh after 30 minutes", () => {
    const { engine, create, again, claim, clock } = setup();
    const task = create();
    const first = again(task.id, { exit: "ok", usage: usage(20_000) });
    clock.advance(31 * 60_000);
    const second = claim(task.id);
    expect(second.turn.mode).toBe("fresh");
    expect(second.session.id).not.toBe(first.session.id);
  });

  it("starts fresh at 60,000 tokens of context, and when the size is unknown", () => {
    const { create, again, claim } = setup();
    const big = create("big", { workspace: "a" });
    again(big.id, { exit: "ok", usage: usage(60_000) });
    expect(claim(big.id).turn.mode).toBe("fresh");
    const unknown = create("unknown", { workspace: "b" });
    again(unknown.id, { exit: "ok", usage: usage(500, 10, null) });
    expect(claim(unknown.id).turn.mode).toBe("fresh");
  });

  it("takes both limits from the configuration", () => {
    const { create, again, claim, clock } = setup({ resumeWithinMinutes: 120, resumeBelowTokens: 200_000 });
    const task = create();
    again(task.id, { exit: "ok", usage: usage(150_000) });
    clock.advance(90 * 60_000);
    expect(claim(task.id).turn.mode).toBe("resume");
  });

  it("never resumes without a native id or with another adapter", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id, null);
    engine.setDisposition(c.turn.id, c.token, { kind: "handback", reason: "r" });
    engine.endTurn(c.turn.id, { exit: "ok", usage: usage(100) });
    engine.resume(task.id);
    expect(claim(task.id, null).turn.mode).toBe("fresh");
    const other = create("other", { workspace: "o" });
    const o = claim(other.id);
    engine.setDisposition(o.turn.id, o.token, { kind: "handback", reason: "r" });
    engine.endTurn(o.turn.id, { exit: "ok", usage: usage(100) });
    engine.resume(other.id);
    expect(engine.claim(other.id, { adapter: "another", cwd: other.workspace })!.turn.mode).toBe("fresh");
  });

  it("hands the adapter's stored totals to a resumed turn only", () => {
    const { create, again, claim, clock } = setup();
    const task = create();
    again(task.id, { exit: "ok", usage: usage(1000), nativeTotals: { input: 1000 } });
    const resumed = claim(task.id);
    expect(resumed.nativeTotals).toEqual({ input: 1000 });
    const other = create("other", { workspace: "o" });
    again(other.id, { exit: "ok", usage: usage(1000), nativeTotals: { input: 1000 } });
    clock.advance(3_600_000);
    expect(claim(other.id).nativeTotals).toBeNull();
  });
});

describe("brief", () => {
  it("keeps the core instructions below 2 KB", () => {
    expect(Buffer.byteLength(PROTOCOL)).toBeLessThanOrEqual(2048);
    for (const command of ["done", "ask", "wait", "handback", "next", "checkpoint"]) expect(PROTOCOL).toContain(`tjorch turn ${command}`);
  });

  it("gives a fresh agent goal, notes and instructions", () => {
    const { engine, create, claim } = setup();
    const c = claim(create("Fix the flaky login test").id);
    const brief = renderBrief(engine.briefData(c.turn.id));
    expect(brief).toContain("## Goal\nFix the flaky login test");
    expect(brief).toContain("Nothing has been done yet.");
    expect(brief).toContain(PROTOCOL);
    expect(brief).toMatch(/Turn 1\. It is 2026-01-01T/);
    expect(brief).not.toContain("## Why you are running");
  });

  it("gives a resumed agent only the delta: why it runs, what changed, how to end", () => {
    const { engine, create, turn, claim } = setup();
    const task = create("Fix the flaky login test");
    turn(task.id, { kind: "handback", reason: "need the staging password" }, { exit: "ok", usage: usage(9000) });
    engine.message(task.id, "it is in the vault under staging/login", "jo");
    const c = claim(task.id);
    expect(c.turn.mode).toBe("resume");
    const brief = renderBrief(engine.briefData(c.turn.id));
    expect(brief).toContain("## Why you are running\nA person replied; see the messages below.");
    expect(brief).toContain("it is in the vault under staging/login");
    expect(brief).not.toContain("## Goal");
    expect(brief).not.toContain(PROTOCOL);
    expect(brief).toContain("tjorch turn --help");
    expect(Buffer.byteLength(brief)).toBeLessThan(700);
  });

  it("repeats goal and notes for a fresh agent on a later turn", () => {
    const { engine, create, turn, claim, clock } = setup();
    const task = create("Fix the flaky login test");
    turn(task.id, { kind: "next", handover: "root cause: clock skew in the fixture" });
    clock.advance(3_600_000);
    const brief = renderBrief(engine.briefData(claim(task.id).turn.id));
    expect(brief).toContain("## Goal\nFix the flaky login test");
    expect(brief).toContain("root cause: clock skew in the fixture");
  });
});

describe("budgets", () => {
  it("hands a task to a person when its turns are used up, and never completes it", () => {
    const { engine, create, turn } = setup({ turnBudget: 2 });
    const task = create();
    turn(task.id, next);
    turn(task.id, next);
    expect(engine.claim(task.id, { adapter: "fake", cwd: task.workspace })).toBeNull();
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "human", reason: "the budget of 2 turns of this task is used up" });
  });

  it("counts the turns and tokens of tasks created from the task", () => {
    const { engine, create, claim, turn } = setup({ turnBudget: null });
    const parent = create("parent", { budget: { tokens: 10_000 } });
    const c = claim(parent.id);
    const child = engine.createChildTask(c.turn.id, c.token, { goal: "child" });
    const grandchildHolder = engine.createChildTask(c.turn.id, c.token, { goal: "second child" });
    engine.setDisposition(c.turn.id, c.token, { kind: "wait", reason: "children", forChildren: true });
    engine.endTurn(c.turn.id, { exit: "ok", usage: usage(3000, 500) });
    expect(engine.getTask(child.id).budget).toEqual({ turns: null, tokens: null });
    turn(child.id, { kind: "done", result: "ok" }, { exit: "ok", usage: usage(6000, 600) });
    expect(engine.subtreeUsage(parent.id)).toEqual({ turns: 2, tokens: 10_100 });
    // The second child cannot start: the budget of the task it was created from is spent.
    expect(engine.claim(grandchildHolder.id, { adapter: "fake", cwd: parent.workspace })).toBeNull();
    expect(engine.activeWait(grandchildHolder.id)!.reason).toBe(`the budget of 10000 tokens of task ${parent.id}, which this task was created from, is used up`);
  });

  it("is refilled only by a person sending the stopped task back to work", () => {
    const { engine, create, turn, claim } = setup({ turnBudget: 1 });
    const task = create();
    turn(task.id, { kind: "ask", decision: { question: "go on?" } });
    engine.answer([{ decision: engine.activeWait(task.id)!.id, revision: 1, text: "yes" }], "jo");
    // An answer is no refill: the next start still stops at the budget.
    expect(engine.claim(task.id, { adapter: "fake", cwd: task.workspace })).toBeNull();
    engine.resume(task.id, "jo");
    expect(claim(task.id).turn.seq).toBe(2);
  });

  it("records a turn without a usage report as unknown, not as zero", () => {
    const { engine, create, turn } = setup();
    const task = create();
    const unknown = turn(task.id, { kind: "handback", reason: "r" });
    expect(engine.getTurn(unknown.turn.id).usage).toBeNull();
    engine.resume(task.id);
    const known = turn(task.id, { kind: "handback", reason: "r" }, { exit: "ok", usage: usage(0, 0) });
    expect(engine.getTurn(known.turn.id).usage).toEqual({ inputTokens: 0, cachedTokens: 0, outputTokens: 0, contextTokens: 0 });
    expect(engine.subtreeUsage(task.id)).toEqual({ turns: 2, tokens: 0 });
  });

  it("has no limit when none is set", () => {
    const { create, turn, engine } = setup({ turnBudget: null });
    const task = create();
    for (let i = 0; i < 60; i++) turn(task.id, next);
    expect(engine.getTask(task.id).state).toBe("queued");
  });

  it("refuses a budget that is not a positive whole number", () => {
    const { create } = setup();
    expect(() => create("x", { budget: { turns: 0 } })).toThrow(/positive whole number/);
  });
});

describe("urgent", () => {
  it("starts urgent tasks first, the rest first in, first out", () => {
    const { engine, create } = setup();
    const [a, b, c] = [create("a"), create("b", { urgent: true }), create("c")];
    expect(engine.queue().map((t) => t.id)).toEqual([b!.id, a!.id, c!.id]);
    engine.setUrgent(c!.id, true);
    expect(engine.queue().map((t) => t.id)).toEqual([b!.id, c!.id, a!.id]);
    engine.setUrgent(b!.id, false);
    expect(engine.queue().map((t) => t.id)).toEqual([c!.id, a!.id, b!.id]);
  });
});

describe("failures that are not the task's fault", () => {
  const interrupted = { exit: "interrupted", failure: { kind: "restart" }, diagnostic: "the server stopped during the turn" } as const;

  it("resume by themselves once after a server restart, in the same session", () => {
    const { engine, create, claim, clock } = setup();
    const task = create();
    const first = claim(task.id);
    expect(engine.endTurn(first.turn.id, interrupted).state).toBe("queued");
    expect(engine.getTurn(first.turn.id).autoResumed).toBe(true);
    clock.advance(3 * 3_600_000); // long after the 30 minutes: a fresh agent would repeat unknown work
    const second = claim(task.id);
    expect(second.turn.mode).toBe("resume");
    expect(renderBrief(engine.briefData(second.turn.id))).toContain("Your previous turn was interrupted: the server stopped during the turn");
    // The second time in a row is a person's call.
    expect(engine.endTurn(second.turn.id, interrupted).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.kind).toBe("human");
  });

  it("may resume alone again after a clean turn", () => {
    const { engine, create, claim, turn } = setup();
    const task = create();
    engine.endTurn(claim(task.id).turn.id, interrupted);
    turn(task.id, next);
    expect(engine.endTurn(claim(task.id).turn.id, interrupted).state).toBe("queued");
  });

  it("wait for the quota to reset when the reset time is known", () => {
    const { engine, create, claim, later, clock } = setup();
    const task = create();
    const resetAt = later(2 * 3_600_000);
    const c = claim(task.id);
    engine.endTurn(c.turn.id, { exit: "failed", failure: { kind: "quota", resetAt }, diagnostic: "usage limit reached" });
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "time", wakeAt: resetAt });
    expect(engine.tick()).toBe(0); // no retry against a spent quota
    clock.advance(2 * 3_600_000);
    engine.tick();
    expect(claim(task.id).turn.mode).toBe("resume");
  });

  it("go to a person when the quota reset is unknown", () => {
    const { engine, create, claim } = setup();
    const task = create();
    engine.endTurn(claim(task.id).turn.id, { exit: "failed", failure: { kind: "quota", resetAt: null }, diagnostic: "usage limit reached" });
    expect(engine.activeWait(task.id)!.kind).toBe("human");
  });

  it("resume after a kill from outside, but not after a stop a person asked for", () => {
    const { engine, create, claim } = setup();
    const killed = create("killed", { workspace: "a" });
    expect(engine.endTurn(claim(killed.id).turn.id, { exit: "failed", failure: { kind: "killed", signal: "SIGKILL" }, diagnostic: "killed by SIGKILL" }).state).toBe("queued");
    const stopped = create("stopped", { workspace: "b" });
    const c = claim(stopped.id);
    engine.stop(stopped.id, "jo");
    engine.endTurn(c.turn.id, { exit: "failed", failure: { kind: "killed", signal: "SIGTERM" } });
    expect(engine.activeWait(stopped.id)).toMatchObject({ kind: "human" });
    expect(engine.getTurn(c.turn.id)).toMatchObject({ exit: "stopped", failure: null });
  });

  it("go to a person without a session that can be resumed", () => {
    const { engine, create, claim } = setup();
    const task = create();
    engine.endTurn(claim(task.id, null).turn.id, interrupted);
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "human", reason: "the turn was interrupted: the server stopped during the turn" });
  });

  it("leave everything else to a person: errors and timeouts", () => {
    const { engine, create, claim } = setup();
    for (const [i, failure] of ([{ kind: "error" }, { kind: "timeout" }] as const).entries()) {
      const task = create(`t${i}`, { workspace: `w${i}` });
      engine.endTurn(claim(task.id).turn.id, { exit: "failed", failure });
      expect(engine.activeWait(task.id)!.kind).toBe("human");
    }
  });

  it("recover open turns at startup: interrupted, resumed once, repeatable", () => {
    const { engine, create, claim } = setup();
    const a = create("a", { workspace: "a" });
    const b = create("b", { workspace: "b" });
    const waiting = create("c", { workspace: "c" });
    claim(a.id);
    claim(b.id, null);
    engine.stop(waiting.id);
    expect(engine.recover()).toBe(2); // only turns still open, not every task
    expect(engine.recover()).toBe(0);
    expect(engine.getTask(a.id).state).toBe("queued");
    expect(engine.getTask(b.id).state).toBe("waiting");
    expect(engine.listTurns(a.id)[0]).toMatchObject({ exit: "interrupted", failure: { kind: "restart" } });
  });
});

describe("take over and hand back", () => {
  it("takes over after the turn: the turn ends as it likes, then nothing starts", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id);
    engine.takeOver(task.id, "after_turn", "jo");
    expect(engine.getTurn(c.turn.id).stopRequested).toBe(false);
    engine.setDisposition(c.turn.id, c.token, next);
    engine.endTurn(c.turn.id, { exit: "ok", usage: usage(1000) });
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "takeover", reason: "session taken over by jo" });
    expect(engine.currentSession(task.id)!.owner).toBe("person:jo");
    expect(engine.queue()).toEqual([]);
  });

  it("keeps the first pending take-over: a second person is told who asked", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id);
    engine.takeOver(task.id, "after_turn", "jo");
    expect(() => engine.takeOver(task.id, "now", "kim")).toThrow(/jo has already asked to take this session over/);
    engine.takeOver(task.id, "now", "jo"); // the same person may make it urgent
    expect(engine.getTurn(c.turn.id).stopRequested).toBe(true);
    engine.endTurn(c.turn.id, { exit: "stopped" });
    expect(engine.currentSession(task.id)!.owner).toBe("person:jo");
  });

  it("takes over now: the running turn is asked to stop", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id);
    engine.takeOver(task.id, "now", "jo");
    expect(engine.getTurn(c.turn.id).stopRequested).toBe(true);
    engine.endTurn(c.turn.id, { exit: "stopped" });
    expect(engine.activeWait(task.id)!.kind).toBe("takeover");
  });

  it("takes over a waiting task at once and withdraws its open decision", () => {
    const { engine, create, turn } = setup();
    const task = create();
    turn(task.id, { kind: "ask", decision: { question: "which?" } });
    const decision = engine.activeWait(task.id)!;
    engine.takeOver(task.id, "after_turn", "jo");
    expect(engine.activeWait(task.id)!.kind).toBe("takeover");
    expect(engine.answer([{ decision: decision.id, revision: 1, text: "late" }])[0]!.result).toBe("changed");
  });

  it("lets nothing but a hand-back continue the agent", () => {
    const { engine, create, turn } = setup();
    const task = create();
    turn(task.id, next);
    engine.takeOver(task.id, "now", "jo");
    expect(() => engine.resume(task.id)).toThrow(/hand it back/);
    engine.message(task.id, "note to self");
    engine.tick();
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(() => engine.takeOver(task.id, "now", "kim")).toThrow(/already taken over \(person:jo\)/);
  });

  it("hands back with a note that goes into the next brief, and continues the same session", () => {
    const { engine, create, turn, claim, clock } = setup();
    const task = create();
    const first = turn(task.id, next, { exit: "ok", usage: usage(1000, 0, null) });
    engine.takeOver(task.id, "now", "jo");
    clock.advance(2 * 3_600_000);
    expect(() => engine.handBack(task.id, " ", "jo")).toThrow(/with a note/);
    engine.handBack(task.id, "I fixed the merge conflict by hand; run the tests again", "jo");
    expect(engine.currentSession(task.id)!.owner).toBe("agent");
    const c = claim(task.id);
    expect(c.turn.mode).toBe("resume");
    expect(c.session.id).toBe(first.session.id);
    expect(renderBrief(engine.briefData(c.turn.id))).toContain("handed it back with this note:\nI fixed the merge conflict by hand; run the tests again");
  });

  it("survives a restart of the server: the task stays with the person, and the old terminal is forgotten", () => {
    const { engine, create, again } = setup();
    const task = create();
    again(task.id);
    engine.takeOver(task.id, "now", "jo");
    engine.setTerminal(engine.currentSession(task.id)!.id, { pid: 4242, startedAt: "x" });
    expect(engine.recover()).toBe(0);
    expect(engine.activeWait(task.id)!.kind).toBe("takeover");
    expect(engine.currentSession(task.id)).toMatchObject({ owner: "person:jo", terminal: false });
    expect(engine.handBack(task.id, "after the restart", "jo").state).toBe("queued");
  });

  it("refuses the hand-back while the terminal still runs", () => {
    const { engine, create, turn } = setup();
    const task = create();
    turn(task.id, next);
    engine.takeOver(task.id, "now", "jo");
    const session = engine.currentSession(task.id)!;
    engine.setTerminal(session.id, { pid: 4242, startedAt: "x" });
    expect(engine.leftoverProcesses()).toEqual([{ pid: 4242, startedAt: "x" }]);
    expect(() => engine.handBack(task.id, "done", "jo")).toThrow(/terminal is still running/);
    engine.setTerminal(session.id, null);
    expect(engine.handBack(task.id, "done", "jo").state).toBe("queued");
  });

  it("needs a session the agent CLI has named", () => {
    const { engine, create, claim } = setup();
    const never = create("never ran", { workspace: "a" });
    expect(() => engine.takeOver(never.id, "now")).toThrow(/no agent session/);
    const generic = create("generic", { workspace: "b" });
    claim(generic.id, null);
    expect(() => engine.takeOver(generic.id, "now")).toThrow(/no agent session/);
    expect(() => engine.handBack(generic.id, "x")).toThrow(/not taken over/);
  });
});
