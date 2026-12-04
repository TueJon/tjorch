import { describe, expect, it } from "vitest";
import { CommandError, Engine, openDb } from "../src/index.js";

function setup(options: { turnBudget?: number } = {}) {
  let t = Date.parse("2026-01-01T00:00:00Z");
  const clock = { advance: (ms: number) => (t += ms) };
  const engine = new Engine(openDb(":memory:"), { ...options, now: () => new Date((t += 1000)) });
  const create = (goal = "do the thing", extra: object = {}) => engine.createTask({ goal, workspace: "/tmp/ws", agent: "fake", ...extra });
  return { engine, create, clock };
}

describe("task lifecycle", () => {
  it("runs a task to done through an explicit disposition", () => {
    const { engine, create } = setup();
    const task = create();
    expect(task.state).toBe("queued");
    const claim = engine.claimNext()!;
    expect(claim.task.state).toBe("running");
    engine.setDisposition(claim.turn.id, claim.token, { kind: "done", result: "shipped" });
    expect(engine.getTask(task.id).state).toBe("running"); // takes effect when the process is gone
    const after = engine.endTurn(claim.turn.id, { exit: "ok" });
    expect(after.state).toBe("done");
    expect(after.result).toBe("shipped");
    expect(engine.claimNext()).toBeNull();
  });

  it("queues another turn on `next` and carries the handover into the brief", () => {
    const { engine, create } = setup();
    create();
    const first = engine.claimNext()!;
    engine.setDisposition(first.turn.id, first.token, { kind: "next", handover: "half done, tests missing" });
    engine.endTurn(first.turn.id, { exit: "ok" });
    const second = engine.claimNext()!;
    expect(second.turn.seq).toBe(2);
    expect(engine.buildBrief(second.turn.id)).toContain("half done, tests missing");
  });

  it("never runs two turns of one task at once", () => {
    const { engine, create } = setup();
    create();
    expect(engine.claimNext()).not.toBeNull();
    expect(engine.claimNext()).toBeNull();
  });

  it("serves queued tasks first in, first out", () => {
    const { engine, create } = setup();
    const a = create("a", { workspace: "/tmp/a" });
    const b = create("b", { workspace: "/tmp/b" });
    expect(engine.claimNext()!.task.id).toBe(a.id);
    expect(engine.claimNext()!.task.id).toBe(b.id);
  });
});

describe("the stop hook", () => {
  it("gives one reminder turn when the agent ends without a disposition, then hands back", () => {
    const { engine, create } = setup();
    const task = create();
    const first = engine.claimNext()!;
    expect(engine.endTurn(first.turn.id, { exit: "ok" }).state).toBe("queued");
    const reminder = engine.claimNext()!;
    expect(reminder.turn.reminder).toBe(true);
    expect(engine.buildBrief(reminder.turn.id)).toContain("ended without a next action");
    expect(engine.endTurn(reminder.turn.id, { exit: "ok" }).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.kind).toBe("human");
  });

  it("hands a failed turn to the human with the diagnostic and does not retry", () => {
    const { engine, create } = setup();
    const task = create();
    const claim = engine.claimNext()!;
    engine.endTurn(claim.turn.id, { exit: "failed", diagnostic: "spawn ENOENT" });
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.reason).toContain("spawn ENOENT");
    expect(engine.claimNext()).toBeNull();
  });

  it("hands a turn that failed after choosing `done` to the human, naming what the agent wanted", () => {
    const { engine, create } = setup();
    const task = create();
    const claim = engine.claimNext()!;
    engine.setDisposition(claim.turn.id, claim.token, { kind: "done", result: "ok" });
    engine.endTurn(claim.turn.id, { exit: "failed", diagnostic: "exit 1" });
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.reason).toBe('the turn failed: exit 1 (the agent had chosen "done")');
  });

  it("lets the first disposition stand: a repeat is fine, a change is refused", () => {
    const { engine, create } = setup();
    create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "done", result: "ok" });
    engine.setDisposition(c.turn.id, c.token, { kind: "done", result: "ok" });
    expect(() => engine.setDisposition(c.turn.id, c.token, { kind: "next", handover: "wait, more" })).toThrow(/cannot be changed/);
  });

  it("is idempotent", () => {
    const { engine, create } = setup();
    create();
    const claim = engine.claimNext()!;
    engine.setDisposition(claim.turn.id, claim.token, { kind: "next", handover: "more" });
    engine.endTurn(claim.turn.id, { exit: "ok" });
    const again = engine.endTurn(claim.turn.id, { exit: "failed" });
    expect(again.state).toBe("queued");
  });

  it("rejects a disposition with the wrong token or after the turn ended", () => {
    const { engine, create } = setup();
    create();
    const claim = engine.claimNext()!;
    expect(() => engine.setDisposition(claim.turn.id, "nope", { kind: "done", result: "x" })).toThrow(CommandError);
    engine.endTurn(claim.turn.id, { exit: "ok" });
    expect(() => engine.setDisposition(claim.turn.id, claim.token, { kind: "done", result: "x" })).toThrow(/already ended/);
  });

  it("recovers turns left open by a restart", () => {
    const { engine, create } = setup();
    const a = create("a", { workspace: "/tmp/a" });
    const b = create("b", { workspace: "/tmp/b" });
    const ca = engine.claimNext()!;
    engine.claimNext();
    engine.setDisposition(ca.turn.id, ca.token, { kind: "done", result: "finished before the crash" });
    expect(engine.recover()).toBe(2);
    expect(engine.getTask(a.id).state).toBe("waiting");
    expect(engine.activeWait(a.id)!.reason).toContain('the agent had chosen "done"');
    expect(engine.getTask(b.id).state).toBe("waiting");
    expect(engine.activeWait(b.id)!.reason).toContain("interrupted");
  });

  it("hands back when the turn budget is used up, and never marks the task done", () => {
    const { engine, create } = setup({ turnBudget: 2 });
    const task = create();
    for (let i = 0; i < 2; i++) {
      const c = engine.claimNext()!;
      engine.setDisposition(c.turn.id, c.token, { kind: "next", handover: "more" });
      engine.endTurn(c.turn.id, { exit: "ok" });
    }
    expect(engine.claimNext()).toBeNull();
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.reason).toContain("turn budget");
    engine.resume(task.id);
    expect(engine.claimNext()).not.toBeNull(); // a human resume gives a fresh budget
  });

  it("runs only one agent per workspace at a time", () => {
    const { engine, create } = setup();
    create("a");
    create("b");
    const other = create("c", { workspace: "/tmp/other" });
    const first = engine.claimNext()!;
    expect(engine.claimNext()!.task.id).toBe(other.id);
    expect(engine.claimNext()).toBeNull();
    engine.setDisposition(first.turn.id, first.token, { kind: "done", result: "ok" });
    engine.endTurn(first.turn.id, { exit: "ok" });
    expect(engine.claimNext()).not.toBeNull();
  });
});

describe("decisions and messages", () => {
  it("asks, accepts one answer for the current question, and shows it in the next brief", () => {
    const { engine, create } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "ask", question: "Deploy now?", options: ["yes", "no"] });
    engine.endTurn(c.turn.id, { exit: "ok" });
    const wait = engine.activeWait(task.id)!;
    expect(wait.kind).toBe("decision");
    expect(wait.options).toEqual(["yes", "no"]);
    expect(() => engine.answer(task.id, wait.id + 1, "yes")).toThrow(/no longer open/);
    expect(engine.answer(task.id, wait.id, "yes").state).toBe("queued");
    expect(() => engine.answer(task.id, wait.id, "no")).toThrow(/no longer open/);
    const next = engine.claimNext()!;
    const brief = engine.buildBrief(next.turn.id);
    expect(brief).toContain("Deploy now?");
    expect(brief).toContain("Answer: yes");
  });

  it("delivers a message sent during a run to the next turn without starting a second one", () => {
    const { engine, create } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.message(task.id, "also update the README");
    expect(engine.getTask(task.id).state).toBe("running");
    engine.setDisposition(c.turn.id, c.token, { kind: "next", handover: "h" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.buildBrief(engine.claimNext()!.turn.id)).toContain("also update the README");
  });

  it("resumes a task that waits for the human when they send a message", () => {
    const { engine, create } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "handback", reason: "need credentials" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.message(task.id, "they are in .env now").state).toBe("queued");
  });

  it("stops a running turn into the human's hands even if the agent chose something else", () => {
    const { engine, create } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "next", handover: "keep going" });
    engine.stop(task.id);
    expect(engine.getTurn(c.turn.id).stopRequested).toBe(true);
    engine.endTurn(c.turn.id, { exit: "stopped" });
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.reason).toBe('the turn was stopped (the agent had chosen "next")');
  });

  it("reopens a finished task with new instructions", () => {
    const { engine, create } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "done", result: "v1" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.reopen(task.id, "add dark mode").state).toBe("queued");
    expect(engine.buildBrief(engine.claimNext()!.turn.id)).toContain("add dark mode");
  });
});

describe("waits and hierarchy", () => {
  const finish = (engine: Engine) => {
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "done", result: "ok" });
    engine.endTurn(c.turn.id, { exit: "ok" });
  };

  it("wakes a timed wait only once the time has come", () => {
    const { engine, create, clock } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "wait", reason: "CI is running", until: "2026-01-01T01:00:00Z" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.tick()).toBe(0);
    clock.advance(2 * 3600_000);
    expect(engine.tick()).toBe(1);
    expect(engine.getTask(task.id).state).toBe("queued");
  });

  it("wakes a parent when all its children are done", () => {
    const { engine, create } = setup();
    const parent = create("parent");
    const c = engine.claimNext()!;
    create("child 1", { parentId: parent.id });
    create("child 2", { parentId: parent.id });
    engine.setDisposition(c.turn.id, c.token, { kind: "wait", reason: "children work", forChildren: true });
    engine.endTurn(c.turn.id, { exit: "ok" });
    finish(engine);
    expect(engine.getTask(parent.id).state).toBe("waiting");
    finish(engine);
    expect(engine.getTask(parent.id).state).toBe("queued");
  });

  it("wakes a task waiting for another task when that one is done", () => {
    const { engine, create } = setup();
    const a = create("a");
    const b = create("b");
    const ca = engine.claimNext()!;
    engine.setDisposition(ca.turn.id, ca.token, { kind: "wait", reason: "needs b", forTask: b.id });
    engine.endTurn(ca.turn.id, { exit: "ok" });
    const cb = engine.claimNext()!;
    expect(() => engine.setDisposition(cb.turn.id, cb.token, { kind: "wait", reason: "x", forTask: a.id })).toThrow(/itself waiting/);
    engine.setDisposition(cb.turn.id, cb.token, { kind: "done", result: "ok" });
    engine.endTurn(cb.turn.id, { exit: "ok" }); // settles a's wait in the same step
    expect(engine.getTask(a.id).state).toBe("queued");
  });

  it("rejects a wait without exactly one target", () => {
    const { engine, create } = setup();
    create();
    const c = engine.claimNext()!;
    expect(() => engine.setDisposition(c.turn.id, c.token, { kind: "wait", reason: "hm" })).toThrow(/exactly one/);
  });
});

describe("idempotency and events", () => {
  it("creates a task once per request id", () => {
    const { engine, create } = setup();
    const a = create("same", { requestId: "r1" });
    const b = create("same", { requestId: "r1" });
    expect(b.id).toBe(a.id);
    expect(engine.listTasks()).toHaveLength(1);
  });

  it("delivers committed events to listeners and by cursor", () => {
    const { engine, create } = setup();
    const seen: string[] = [];
    engine.onEvent((e) => seen.push(e.kind));
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "done", result: "ok" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(seen).toEqual(["task.created", "turn.started", "turn.disposition", "turn.ended", "task.done"]);
    const firstTwo = engine.events({ taskId: task.id, limit: 2 });
    expect(engine.events({ after: firstTwo[1]!.id }).map((e) => e.kind)).toEqual(["turn.disposition", "turn.ended", "task.done"]);
  });
});
