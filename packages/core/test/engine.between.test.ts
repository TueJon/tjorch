// What happens between commands: crashes after a claim, results that arrive late, input that
// crosses with the end of a turn.
import { describe, expect, it } from "vitest";
import { renderBrief } from "../src/index.js";
import { setup } from "./helpers.js";

describe("between commands", () => {
  it("briefs an answer again when the turn that got it did not end cleanly", () => {
    const { engine, create, turn, claim } = setup();
    const task = create();
    turn(task.id, { kind: "ask", decision: { question: "Publish?" } });
    engine.answer([{ decision: engine.activeWait(task.id)!.id, revision: 1, text: "do not publish" }], "jo");
    const crashed = claim(task.id); // the server dies before the agent has read anything
    engine.endTurn(crashed.turn.id, { exit: "interrupted", failure: { kind: "restart", planned: false }, diagnostic: "the server stopped during the turn" });
    const brief = renderBrief(engine.briefData(claim(task.id).turn.id));
    expect(brief).toContain("Answer: do not publish");
    expect(brief).toContain("Your previous turn was interrupted");
    // Once a turn ended cleanly with it, the answer is not repeated.
    const { turn: third } = (engine.endTurn(engine.activeTurn(task.id)!.id, { exit: "ok" }), claim(task.id));
    expect(renderBrief(engine.briefData(third.id))).not.toContain("do not publish");
  });

  it("keeps working in transactions after one could not be started", () => {
    const { engine, create } = setup();
    const task = create();
    const exec = engine.db.exec.bind(engine.db);
    let failNext = true;
    engine.db.exec = (sql: string) => {
      if (sql === "begin immediate" && failNext) {
        failNext = false;
        throw new Error("database is locked");
      }
      return exec(sql);
    };
    expect(() => engine.message(task.id, "lost")).toThrow(/database is locked/);
    // The next compound command is still all or nothing.
    expect(() => engine.once("jo", "k", "op", () => (engine.message(task.id, "kept?"), engine.resume(task.id)))).toThrow(/not waiting/);
    expect(engine.listMessages(task.id)).toEqual([]);
  });

  it("applies a check result only to the waits the poll was started for", () => {
    const s = setup();
    const task = s.create();
    const wait = () => s.turn(task.id, { kind: "wait", reason: "CI", check: { name: "test:ci", args: { pr: 1 } }, until: s.later(3_600_000) });
    wait();
    const [polled] = s.engine.openChecks(); // a poll starts …
    s.engine.resume(task.id, "jo"); // … the task is sent back to work, pushes a fix, and waits on the same check again
    wait();
    expect(s.engine.recordCheck(polled!.check, polled!.waits, { done: true, evidence: "green, but for the old commit" })).toBe(0);
    expect(s.engine.getTask(task.id).state).toBe("waiting");
    expect(s.engine.activeWait(task.id)!.evidence).toBeNull();
  });

  it("gives a task another turn when a message crossed with its hand-back", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id);
    engine.message(task.id, "the password is in the vault", "jo"); // sent while the agent was about to give up
    engine.endWith(c.turn.id, c.token, { notes: "n", kind: "stuck", reason: "I need the password" });
    expect(engine.endTurn(c.turn.id, { exit: "ok" }).state).toBe("queued");
    const brief = renderBrief(engine.briefData(claim(task.id).turn.id));
    expect(brief).toContain('You handed back ("I need the password"), but a message arrived');
    expect(brief).toContain("the password is in the vault");
  });

  it("puts a task back to waiting when the message that woke it is cancelled", () => {
    const { engine, create, turn } = setup();
    const task = create();
    turn(task.id, { kind: "stuck", reason: "need input" });
    const waitId = engine.activeWait(task.id)!.id;
    const message = engine.message(task.id, "wrong chat, sorry");
    expect(engine.getTask(task.id).state).toBe("queued");
    engine.cancelMessage(message.id);
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)).toMatchObject({ id: waitId, kind: "person", closedAt: null });
    // With a second message still queued the task stays in the queue.
    const [a] = [engine.message(task.id, "one"), engine.message(task.id, "two")];
    engine.cancelMessage(a!.id);
    expect(engine.getTask(task.id).state).toBe("queued");
  });

  it("does not bring an old wait back when a later message is cancelled after the task has moved on", () => {
    const { engine, create, turn, again } = setup();
    const task = create();
    turn(task.id, { kind: "stuck", reason: "need input" });
    engine.message(task.id, "here it is"); // wakes the task
    turn(task.id, { kind: "fresh", notes: "got it, more to do" }); // the task has moved on
    const later = engine.message(task.id, "one more thing");
    engine.cancelMessage(later.id);
    expect(engine.getTask(task.id).state).toBe("queued");
    expect(engine.activeWait(task.id)).toBeNull();
    void again;
  });

  it("answers the rest of a batch when one decision lost the chosen option", () => {
    const { engine, create, turn } = setup();
    const ask = (q: string) => ({ kind: "ask", decision: { question: q, options: [{ label: "yes", recommended: true }, { label: "no" }, { label: "later" }] } }) as const;
    const [a, b] = [create("a", { workspace: "a" }), create("b", { workspace: "b" })];
    turn(a.id, ask("A?"));
    turn(b.id, ask("B?"));
    const [wa, wb] = [engine.activeWait(a.id)!, engine.activeWait(b.id)!];
    engine.reviseDecision(wb.id, { options: [{ label: "yes", recommended: true }, { label: "no" }] }); // "later" is gone
    const results = engine.answer([{ decision: wa.id, revision: 1, option: "1" }, { decision: wb.id, revision: 1, option: "3" }]);
    expect(results.map((r) => r.result)).toEqual(["answered", "changed"]);
  });

  it("starts with an empty context after `next`, however recent and small the session is", () => {
    const { engine, create, turn, claim } = setup();
    const task = create();
    const first = turn(task.id, { kind: "fresh", notes: "the session went in circles; the cause is the cache key" }, { exit: "ok", usage: { inputTokens: 900, cachedTokens: 0, outputTokens: 10, contextTokens: 900 } });
    const second = claim(task.id);
    expect(second.turn.mode).toBe("fresh");
    expect(second.session.id).not.toBe(first.session.id);
    expect(renderBrief(engine.briefData(second.turn.id))).toContain("the cause is the cache key");
  });

  it("refuses a request key that is used again for something else", () => {
    const { engine, create } = setup();
    const task = create();
    const first = engine.once("jo", "k1", "message:hello", () => engine.message(task.id, "hello", "jo"));
    expect(engine.once("jo", "k1", "message:hello", () => engine.message(task.id, "hello", "jo"))).toEqual(first);
    expect(() => engine.once("jo", "k1", "message:something else", () => engine.message(task.id, "something else", "jo"))).toThrow(/request key "k1" was already used for another request/);
    expect(engine.listMessages(task.id)).toHaveLength(1);
  });
});
