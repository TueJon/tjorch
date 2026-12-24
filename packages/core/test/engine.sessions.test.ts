import { describe, expect, it } from "vitest";
import { protocol, renderBrief, TEXT_LIMITS } from "@tjorch/core";
import { tokensLeft } from "../src/budgets.js";
import { endWith, jo, kim, setup, usage } from "./helpers.js";

const fresh = { kind: "fresh", notes: "more to do" } as const;

describe("sessions", () => {
  it("records adapter, native id, directory, owner, last use and context size", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id, null);
    expect(c.session).toMatchObject({ adapter: "fake", nativeId: null, cwd: task.dock, heldBy: null, contextTokens: null });
    engine.noteProgress(c.turn.id, { nativeId: "abc-123", usage: null }); // stored at once, long before the turn ends
    expect(engine.currentSession(task.id)!.nativeId).toBe("abc-123");
    endWith(engine, c.turn.id, fresh);
    engine.endTurn(c.turn.id, { exit: "ok", usage: usage(12_000, 300) });
    expect(engine.currentSession(task.id)).toMatchObject({ contextTokens: 12_000, lastUsedAt: engine.getTurn(c.turn.id).endedAt });
  });

  it("stores no id that a program would take for an option", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id, null);
    engine.noteProgress(c.turn.id, { nativeId: "--config=x", usage: null });
    expect(engine.currentSession(c.task.id)!.nativeId).toBeNull();
  });

  it("starts fresh by default and resumes when the last turn is recent and the context small", () => {
    const { create, again, claim } = setup();
    const task = create();
    const first = again(task.id, { exit: "ok", usage: usage(20_000) });
    expect(first.turn.mode).toBe("fresh");
    const second = claim(task.id);
    expect(second.turn.mode).toBe("resume");
    expect(second.session.id).toBe(first.session.id);
  });

  it("starts fresh after 30 minutes", () => {
    const { create, again, claim, clock } = setup();
    const task = create();
    const first = again(task.id, { exit: "ok", usage: usage(20_000) });
    clock.advance(31 * 60_000);
    const second = claim(task.id);
    expect(second.turn.mode).toBe("fresh");
    expect(second.session.id).not.toBe(first.session.id);
  });

  it("starts fresh at 60,000 tokens of context, and when the size is unknown", () => {
    const { create, again, claim } = setup();
    const big = create("big", { directory: "a" });
    again(big.id, { exit: "ok", usage: usage(60_000) });
    expect(claim(big.id).turn.mode).toBe("fresh");
    const unknown = create("unknown", { directory: "b" });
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
    endWith(engine, c.turn.id, { notes: "n", kind: "stuck", reason: "r" });
    engine.endTurn(c.turn.id, { exit: "ok", usage: usage(100) });
    engine.resume(task.id, jo);
    expect(claim(task.id, null).turn.mode).toBe("fresh");
    const other = create("other", { directory: "o" });
    const o = claim(other.id);
    endWith(engine, o.turn.id, { notes: "n", kind: "stuck", reason: "r" });
    engine.endTurn(o.turn.id, { exit: "ok", usage: usage(100) });
    engine.resume(other.id, jo);
    expect(engine.claim(other.id, { adapter: "another", account: "acc", cwd: other.dock })!.turn.mode).toBe("fresh");
  });
});

describe("a session the CLI replaced", () => {
  it("is the one that is continued and taken over from then on", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id, "first");
    engine.noteProgress(c.turn.id, { nativeId: "second", usage: null }); // resumed, but the CLI began a new session without saying so
    expect(engine.currentSession(task.id)!.nativeId).toBe("second");
  });
});

const PROTOCOL = protocol(TEXT_LIMITS);

describe("brief", () => {
  it("keeps the core instructions below 2 KB", () => {
    expect(Buffer.byteLength(PROTOCOL)).toBeLessThanOrEqual(2048);
    for (const command of ["done", "ask", "wait", "stuck", "fresh", "checkpoint"]) expect(PROTOCOL).toContain(`tjorch turn ${command}`);
  });

  it("gives a fresh agent goal, notes and instructions", () => {
    const { engine, create, claim } = setup();
    const c = claim(create("Fix the flaky login test").id);
    const brief = renderBrief(engine.briefs.of(c.turn.id));
    expect(brief).toContain("## Goal\nFix the flaky login test");
    expect(brief).toContain("Nothing has been done yet.");
    expect(brief).toContain(PROTOCOL);
    expect(brief).toMatch(/Turn 1\. It is 2026-01-01T/);
    expect(brief).not.toContain("## Why you are running");
  });

  it("gives a resumed agent only the delta: why it runs, what changed, how to end", () => {
    const { engine, create, turn, claim } = setup();
    const task = create("Fix the flaky login test");
    turn(task.id, { kind: "stuck", reason: "need the staging password" }, { exit: "ok", usage: usage(9000) });
    engine.message(task.id, "it is in the vault under staging/login", jo);
    const c = claim(task.id);
    expect(c.turn.mode).toBe("resume");
    const brief = renderBrief(engine.briefs.of(c.turn.id));
    expect(brief).toContain("## Why you are running\nSomebody replied; see the messages below.");
    expect(brief).toContain("it is in the vault under staging/login");
    expect(brief).not.toContain("## Goal");
    expect(brief).not.toContain(PROTOCOL);
    expect(brief).toContain("tjorch turn --help");
    expect(Buffer.byteLength(brief)).toBeLessThan(700);
  });

  it("repeats goal and notes for a fresh agent on a later turn", () => {
    const { engine, create, turn, claim, clock } = setup();
    const task = create("Fix the flaky login test");
    turn(task.id, { kind: "fresh", notes: "root cause: clock skew in the fixture" });
    clock.advance(3_600_000);
    const brief = renderBrief(engine.briefs.of(claim(task.id).turn.id));
    expect(brief).toContain("## Goal\nFix the flaky login test");
    expect(brief).toContain("root cause: clock skew in the fixture");
  });
});

describe("budgets", () => {
  it("hands a task to a person when its turns are used up, and never completes it", () => {
    const { engine, create, turn } = setup({ turnBudget: 2 });
    const task = create();
    turn(task.id, fresh);
    turn(task.id, fresh);
    expect(engine.claim(task.id, { adapter: "fake", account: "acc", cwd: task.dock })).toBeNull();
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "person", reason: "the budget of 2 turns is used up" });
  });

  it("counts the turns and tokens of tasks created from the task", () => {
    const { engine, create, claim, turn } = setup({ turnBudget: null });
    const parent = create("parent", { budget: { tokens: 10_000 } });
    const c = claim(parent.id);
    const child = engine.createChildTask(c.turn.id, { goal: "child" });
    const grandchildHolder = engine.createChildTask(c.turn.id, { goal: "second child" });
    endWith(engine, c.turn.id, { notes: "n", kind: "wait", reason: "children", forChildren: true });
    engine.endTurn(c.turn.id, { exit: "ok", usage: usage(3000, 500) });
    expect(engine.getTask(child.id).budget).toEqual({ turns: null, tokens: null });
    turn(child.id, { kind: "done", result: "ok" }, { exit: "ok", usage: usage(6000, 600) });
    expect(engine.subtreeUsage(parent.id)).toEqual({ turns: 2, tokens: 10_100 });
    // The second child cannot start: the budget of the task it was created from is spent.
    expect(engine.claim(grandchildHolder.id, { adapter: "fake", account: "acc", cwd: parent.dock })).toBeNull();
    expect(engine.activeWait(parent.id)).toMatchObject({ kind: "person", reason: "the budget of 10000 tokens is used up" });
  });

  it("asks a person once for a spent budget, however many tasks hang on it, and goes on where it was", () => {
    const { engine, create, claim } = setup({ turnBudget: 1 });
    const parent = create("parent");
    const c = claim(parent.id);
    const children = [1, 2, 3, 4].map((n) => engine.createChildTask(c.turn.id, { goal: `part ${n}` }));
    endWith(engine, c.turn.id, { notes: "n", kind: "wait", reason: "the parts", forChildren: true });
    engine.endTurn(c.turn.id, { exit: "ok" });
    const start = (id: number) => engine.claim(id, { adapter: "fake", account: "acc", cwd: parent.dock });
    for (const child of children) expect(start(child.id)).toBeNull();
    expect(engine.listTasks({ state: "waiting" }).map((t) => t.id)).toEqual([parent.id]);
    expect(engine.getTask(children[0]!.id)).toMatchObject({ state: "queued", blocked: `the budget of task ${parent.id} is used up` });
    engine.resume(parent.id, jo);
    expect(engine.activeWait(parent.id)).toMatchObject({ kind: "children", reason: "the parts" });
    expect(start(children[0]!.id)).not.toBeNull();
    expect(engine.getTask(children[0]!.id).blocked).toBeNull();
  });

  it("is refilled by a person's reply and by reopening, too", () => {
    const { engine, create, turn, claim } = setup({ turnBudget: 1 });
    const task = create();
    turn(task.id, fresh);
    expect(engine.claim(task.id, { adapter: "fake", account: "acc", cwd: task.dock })).toBeNull();
    engine.message(task.id, "yes, go on", jo);
    const c = claim(task.id);
    endWith(engine, c.turn.id, { kind: "done", result: "r" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    engine.reopen(task.id, "one more thing", jo);
    expect(claim(task.id).turn.seq).toBe(3);
  });

  it("stops a turn whose tokens run out in the middle, unless it has already chosen its ending", () => {
    const { engine, create, claim } = setup();
    const task = create("t", { budget: { tokens: 1000 } });
    const c = claim(task.id);
    const progress = (tokens: number) => engine.noteProgress(c.turn.id, { nativeId: "n", usage: usage(tokens) }).overBudget;
    expect(progress(900)).toBeNull();
    expect(progress(1200)).toBe("the budget of 1000 tokens is used up");
    engine.endTurn(c.turn.id, { exit: "failed", diagnostic: "the budget of 1000 tokens is used up", failure: { kind: "budget" } });
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "person", reason: "the budget of 1000 tokens is used up" });
    engine.resume(task.id, jo);
    const next = claim(task.id);
    endWith(engine, next.turn.id, { kind: "done", result: "r" });
    expect(engine.noteProgress(next.turn.id, { nativeId: "n", usage: usage(5000) }).overBudget).toBeNull();
  });

  it("lets a task go on by itself whose turn was ended for one that a person has let count anew meanwhile", () => {
    const { engine, create, claim } = setup();
    const parent = create("parent", { budget: { tokens: 1000 } });
    const first = claim(parent.id);
    const [away, here] = ["away", "here"].map((goal) => engine.createChildTask(first.turn.id, { goal, writes: [] }));
    endWith(engine, first.turn.id, { notes: "n", kind: "wait", reason: "children", forChildren: true });
    engine.endTurn(first.turn.id, { exit: "ok" });
    const [{ turn }, other] = [claim(away!.id), claim(here!.id)];
    engine.endTurn(other.turn.id, { exit: "failed", usage: usage(1100), failure: { kind: "budget" } });
    expect(engine.activeWait(parent.id)).toMatchObject({ kind: "person", reason: "the budget of 1000 tokens is used up" });
    engine.resume(parent.id, jo);
    engine.noteProgress(turn.id, { nativeId: "n", usage: usage(200) });
    engine.endTurn(turn.id, { exit: "failed", usage: usage(200), diagnostic: "the token budget is used up", failure: { kind: "budget" } });
    expect(engine.getTask(away!.id)).toMatchObject({ state: "queued", blocked: null });
    expect(claim(away!.id).turn).toMatchObject({ seq: 2, mode: "resume" });
  });

  it("leaves a turn what the smallest of the budgets above it has left", () => {
    const { engine, create, claim } = setup({ tokenBudget: null });
    const parent = create("parent", { budget: { tokens: 10_000 } });
    const c = claim(parent.id);
    const [small, open] = ["small", "open"].map((goal) => engine.createChildTask(c.turn.id, { goal }));
    engine.run("update tasks set budget_tokens = 500 where id = ?", small!.id);
    const free = create("free");
    const left = () => [parent, small!, open!, free].map(({ id }) => tokensLeft(engine as never, id));
    expect(left()).toEqual([10_000, 500, 10_000, null]);
    endWith(engine, c.turn.id, { notes: "n", kind: "wait", reason: "children", forChildren: true });
    engine.endTurn(c.turn.id, { exit: "ok", usage: usage(9_000, 700) });
    expect(left()).toEqual([300, 300, 300, null]);
    engine.endTurn(claim(open!.id).turn.id, { exit: "failed", usage: usage(9_000) });
    expect(left()).toEqual([0, 0, 0, null]);
  });

  it("is refilled only by a person sending the stopped task back to work", () => {
    const { engine, create, turn, claim } = setup({ turnBudget: 1 });
    const task = create();
    turn(task.id, { kind: "ask", decision: { title: "go on?", background: "Why now." } });
    engine.decisions.answer([{ decision: engine.activeDecision(task.id)!.id, revision: 1, text: "yes" }], jo);
    // An answer is no refill: the next start still stops at the budget.
    expect(engine.claim(task.id, { adapter: "fake", account: "acc", cwd: task.dock })).toBeNull();
    engine.resume(task.id, jo);
    expect(claim(task.id).turn.seq).toBe(2);
  });

  it("records a turn without a usage report as unknown, not as zero", () => {
    const { engine, create, turn } = setup();
    const task = create();
    const unknown = turn(task.id, { kind: "stuck", reason: "r" });
    expect(engine.getTurn(unknown.turn.id).usage).toBeNull();
    engine.resume(task.id, jo);
    const known = turn(task.id, { kind: "stuck", reason: "r" }, { exit: "ok", usage: usage(0, 0) });
    expect(engine.getTurn(known.turn.id).usage).toEqual({ inputTokens: 0, cachedTokens: 0, outputTokens: 0, contextTokens: 0 });
    expect(engine.subtreeUsage(task.id)).toEqual({ turns: 2, tokens: 0 });
  });

  it("has no limit when none is set", () => {
    const { create, turn, engine } = setup({ turnBudget: null });
    const task = create();
    for (let i = 0; i < 60; i++) turn(task.id, fresh);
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
    engine.setUrgent(c!.id, true, jo);
    expect(engine.queue().map((t) => t.id)).toEqual([b!.id, c!.id, a!.id]);
    engine.setUrgent(b!.id, false, jo);
    expect(engine.queue().map((t) => t.id)).toEqual([c!.id, a!.id, b!.id]);
  });
});

describe("failures that are not the task's fault", () => {
  const interrupted = { exit: "interrupted", failure: { kind: "restart", planned: false }, diagnostic: "tjorch crashed during the turn" } as const;

  it("resume by themselves once after a server restart, in the same session", () => {
    const { engine, create, claim, clock } = setup();
    const task = create();
    const first = claim(task.id);
    expect(engine.endTurn(first.turn.id, interrupted).state).toBe("queued");
    expect(engine.getTurn(first.turn.id).autoResumed).toBe(true);
    clock.advance(3 * 3_600_000); // long after the 30 minutes: a fresh agent would repeat unknown work
    const second = claim(task.id);
    expect(second.turn.mode).toBe("resume");
    expect(renderBrief(engine.briefs.of(second.turn.id))).toContain("Your previous turn was interrupted: tjorch crashed during the turn");
    // The second time in a row is a person's call.
    expect(engine.endTurn(second.turn.id, interrupted).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.kind).toBe("person");
  });

  it("may resume alone again after a clean turn", () => {
    const { engine, create, claim, turn } = setup();
    const task = create();
    engine.endTurn(claim(task.id).turn.id, interrupted);
    turn(task.id, fresh);
    expect(engine.endTurn(claim(task.id).turn.id, interrupted).state).toBe("queued");
  });

  it("go on with their session after the server was stopped before their agent had begun, however old the session is", () => {
    const { engine, create, claim, turn, clock } = setup();
    const task = create();
    const { session } = turn(task.id, { kind: "stuck", reason: "look at it" });
    engine.takeOver(task.id, "now", jo);
    engine.handBack(task.id, "done", jo);
    clock.advance(5 * 3_600_000);
    const cut = claim(task.id);
    expect(cut.turn.mode).toBe("resume");
    engine.endTurn(cut.turn.id, { exit: "interrupted", failure: { kind: "restart", planned: true }, unstarted: true });
    expect(claim(task.id)).toMatchObject({ turn: { mode: "resume" }, session: { id: session.id } });
  });

  it("do not count a planned stop of the server: two deployments in one long turn are nobody's fault", () => {
    const { engine, create, claim } = setup();
    const task = create();
    for (let i = 0; i < 4; i++) {
      expect(engine.endTurn(claim(task.id).turn.id, { exit: "interrupted", failure: { kind: "restart", planned: true } }).state).toBe("queued");
    }
    expect(engine.endTurn(claim(task.id).turn.id, interrupted).state).toBe("queued"); // the one crash is still free
    expect(engine.endTurn(claim(task.id).turn.id, interrupted).state).toBe("waiting");
  });

  it("try again after trouble at the provider: after 1, 5 and 15 minutes, then a person decides", () => {
    const { engine, create, claim, clock, turn } = setup();
    const task = create();
    for (const minutes of [1, 5, 15]) {
      // The provider answers others, or the account would be held and nobody asked.
      turn(create("another", { writes: [] }).id, { kind: "done", result: "Fine." });
      engine.endTurn(claim(task.id).turn.id, { exit: "failed", failure: { kind: "transient" }, diagnostic: "overloaded" });
      const wait = engine.activeWait(task.id)!;
      expect(wait.kind).toBe("time");
      expect(Math.round((Date.parse(wait.until!) - Date.parse(wait.createdAt)) / 60_000)).toBe(minutes);
      clock.advance(minutes * 60_000);
      engine.tick();
    }
    turn(create("another", { writes: [] }).id, { kind: "done", result: "Fine." });
    engine.endTurn(claim(task.id).turn.id, { exit: "failed", failure: { kind: "transient" }, diagnostic: "overloaded" });
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "person", reason: "the turn failed: overloaded" });
  });

  it("go on by themselves when a quota is used up, however often, and the account is held until it starts anew", () => {
    const { engine, create, claim, later } = setup();
    const task = create();
    const held = () => engine.one("select held_until from accounts where account = 'acc'")!.held_until as string;
    const spend = (resetAt: string | null) => engine.endTurn(claim(task.id).turn.id, { exit: "failed", failure: { kind: "quota", resetAt }, diagnostic: "usage limit reached" });
    const resetAt = later(2 * 3_600_000);
    expect(spend(null)).toMatchObject({ state: "queued" }); // nobody is asked
    const half = Date.parse(held()) - Date.parse(later(0));
    expect(half).toBeGreaterThan(29 * 60_000);
    expect(half).toBeLessThanOrEqual(30 * 60_000);
    for (let i = 0; i < 5; i++) spend(resetAt);
    expect(held()).toBe(resetAt);
    spend(later(-1000)); // a time that has passed says nothing, and does not shorten what is known
    expect(held()).toBe(resetAt);
    expect(engine.activeWait(task.id)).toBeNull();
    expect(claim(task.id).turn.mode).toBe("resume");
  });

  it("resume after a kill from outside, but not after a stop a person asked for", () => {
    const { engine, create, claim } = setup();
    const killed = create("killed", { directory: "a" });
    expect(engine.endTurn(claim(killed.id).turn.id, { exit: "failed", failure: { kind: "killed", signal: "SIGKILL" }, diagnostic: "killed by SIGKILL" }).state).toBe("queued");
    const stopped = create("stopped", { directory: "b" });
    const c = claim(stopped.id);
    engine.stop(stopped.id, jo);
    engine.endTurn(c.turn.id, { exit: "failed", failure: { kind: "killed", signal: "SIGTERM" } });
    expect(engine.activeWait(stopped.id)).toMatchObject({ kind: "person" });
    expect(engine.getTurn(c.turn.id)).toMatchObject({ exit: "stopped", failure: null });
  });

  it("say why a person is needed in a word a client can translate", () => {
    const { engine, create, claim, turn, later } = setup({ turnBudget: 1 });
    const cause = (id: number) => engine.activeWait(id)!.cause;
    const ended = (goal: string, how: (id: number) => void) => {
      const task = create(goal, { directory: goal });
      how(task.id);
      return cause(task.id);
    };
    expect(ended("stuck", (id) => turn(id, { kind: "stuck", reason: "no access" }))).toBe("stuck");
    expect(ended("failed", (id) => turn(id, null, { exit: "failed", failure: { kind: "error" } }))).toBe("failed");
    expect(ended("queued", (id) => engine.stop(id, jo))).toBe("stopped");
    expect(ended("running", (id) => { const c = claim(id); engine.stop(id, jo); engine.endTurn(c.turn.id, { exit: "failed" }); })).toBe("stopped");
    expect(ended("budget", (id) => { turn(id, { kind: "fresh" }); engine.claim(id, { adapter: "fake", account: "acc", cwd: "/" }); })).toBe("budget");
    expect(ended("start", (id) => engine.failStart(id, "no such agent"))).toBe("failed");
    const waiting = create("waiting", { directory: "waiting" });
    turn(waiting.id, { kind: "wait", reason: "later", until: later(3_600_000) });
    expect(cause(waiting.id)).toBeNull();
  });

  it("go to a person without a session that can be resumed", () => {
    const { engine, create, claim } = setup();
    const task = create();
    engine.endTurn(claim(task.id, null).turn.id, interrupted);
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "person", reason: "the turn was interrupted: tjorch crashed during the turn" });
  });

  it("leave everything else to a person: errors and timeouts", () => {
    const { engine, create, claim } = setup();
    for (const [i, failure] of ([{ kind: "error" }, { kind: "timeout" }] as const).entries()) {
      const task = create(`t${i}`, { directory: `w${i}` });
      engine.endTurn(claim(task.id).turn.id, { exit: "failed", failure });
      expect(engine.activeWait(task.id)!.kind).toBe("person");
    }
  });

  it("goes on after a restart if the agent can: with its session at once, without one a person looks at it", () => {
    const { engine, create, claim } = setup();
    const [a, b] = [create("a", { directory: "a" }), create("b", { directory: "b" })];
    const turns = [claim(a.id), claim(b.id, null)];
    for (const { turn } of turns) engine.endTurn(turn.id, { exit: "interrupted", failure: { kind: "restart", planned: false } });
    expect(engine.getTask(a.id).state).toBe("queued");
    expect(engine.getTask(b.id).state).toBe("waiting");
    expect(engine.listTurns(a.id)[0]).toMatchObject({ exit: "interrupted", failure: { kind: "restart", planned: false } });
  });
});

describe("take over and hand back", () => {
  it("takes over after the turn: the turn ends as it likes, then nothing starts", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id);
    engine.takeOver(task.id, "after_turn", jo);
    expect(engine.getTurn(c.turn.id).stopRequested).toBe(false);
    endWith(engine, c.turn.id, fresh);
    engine.endTurn(c.turn.id, { exit: "ok", usage: usage(1000) });
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "takeover", reason: "session taken over by jo" });
    expect(engine.currentSession(task.id)!.heldBy).toBe("jo");
    expect(engine.queue()).toEqual([]);
  });

  it("keeps the first pending take-over: a second person is told who asked", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id);
    engine.takeOver(task.id, "after_turn", jo);
    expect(() => engine.takeOver(task.id, "now", kim)).toThrow(/jo has already asked to take this session over/);
    engine.takeOver(task.id, "now", jo); // the same person may make it urgent
    expect(engine.getTurn(c.turn.id).stopRequested).toBe(true);
    engine.endTurn(c.turn.id, { exit: "stopped" });
    expect(engine.currentSession(task.id)!.heldBy).toBe("jo");
  });

  it("takes over now: the running turn is asked to stop", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id);
    engine.takeOver(task.id, "now", jo);
    expect(engine.getTurn(c.turn.id).stopRequested).toBe(true);
    engine.endTurn(c.turn.id, { exit: "stopped" });
    expect(engine.activeWait(task.id)!.kind).toBe("takeover");
  });

  it("takes over a waiting task at once and withdraws its open decision", () => {
    const { engine, create, turn } = setup();
    const task = create();
    turn(task.id, { kind: "ask", decision: { title: "which?", background: "Why now." } });
    const decision = engine.activeWait(task.id)!;
    engine.takeOver(task.id, "after_turn", jo);
    expect(engine.activeWait(task.id)!.kind).toBe("takeover");
    expect(engine.decisions.answer([{ decision: decision.id, revision: 1, text: "late" }], jo)[0]!.result).toBe("changed");
  });

  it("lets nothing but a hand-back continue the agent", () => {
    const { engine, create, turn } = setup();
    const task = create();
    turn(task.id, fresh);
    engine.takeOver(task.id, "now", jo);
    expect(() => engine.resume(task.id, jo)).toThrow(/hand it back/);
    engine.message(task.id, "note to self", jo);
    engine.tick();
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(() => engine.takeOver(task.id, "now", kim)).toThrow(/jo holds the session/);
  });

  it("hands back with a note that goes into the next brief, and continues the same session", () => {
    const { engine, create, turn, claim, clock } = setup();
    const task = create();
    const first = turn(task.id, fresh, { exit: "ok", usage: usage(1000, 0, null) });
    engine.takeOver(task.id, "now", jo);
    clock.advance(2 * 3_600_000);
    expect(() => engine.handBack(task.id, " ", jo)).toThrow(/with a note/);
    engine.handBack(task.id, "I fixed the merge conflict by hand; run the tests again", jo);
    expect(engine.currentSession(task.id)!.heldBy).toBeNull();
    const c = claim(task.id);
    expect(c.turn.mode).toBe("resume");
    expect(c.session.id).toBe(first.session.id);
    expect(renderBrief(engine.briefs.of(c.turn.id))).toContain("handed it back with this note:\nI fixed the merge conflict by hand; run the tests again");
  });

  it("does not send the reminder for a missing ending after a person has worked on the task", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id);
    engine.takeOver(task.id, "after_turn", jo);
    engine.endTurn(c.turn.id, { exit: "ok" }); // without an ending
    engine.handBack(task.id, "rebased; now implement step 2", jo);
    const next = claim(task.id);
    expect(next.turn.reminder).toBe(false);
    expect(renderBrief(engine.briefs.of(next.turn.id))).not.toContain("Do not redo the work");
  });

  it("needs a session the agent CLI has named", () => {
    const { engine, create, claim } = setup();
    const never = create("never ran", { directory: "a" });
    expect(() => engine.takeOver(never.id, "now", jo)).toThrow(/no agent session/);
    const generic = create("generic", { directory: "b" });
    claim(generic.id, null);
    expect(() => engine.takeOver(generic.id, "now", jo)).toThrow(/no agent session/);
    expect(() => engine.handBack(generic.id, "x", jo)).toThrow(/not taken over/);
  });
});
