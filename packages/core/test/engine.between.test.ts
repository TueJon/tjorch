// What happens between commands: crashes after a claim, results that arrive late, input that
// crosses with the end of a turn.
import { describe, expect, it } from "vitest";
import { renderBrief, type EndTurn } from "../src/index.js";
import { ci, jo, setup } from "./helpers.js";

describe("between commands", () => {
  it("briefs an answer again when the turn that got it did not end cleanly", () => {
    const { engine, create, turn, claim } = setup();
    const task = create();
    turn(task.id, { kind: "ask", decision: { title: "Publish?", background: "Why now." } });
    engine.decisions.answer([{ decision: engine.activeDecision(task.id)!.id, revision: 1, text: "do not publish" }], jo);
    const crashed = claim(task.id); // the server dies before the agent has read anything
    engine.endTurn(crashed.turn.id, { exit: "interrupted", failure: { kind: "restart", planned: false }, diagnostic: "the server stopped during the turn" });
    const brief = renderBrief(engine.briefs.of(claim(task.id).turn.id));
    expect(brief).toContain("Answer: do not publish");
    expect(brief).toContain("Your previous turn was interrupted");
    // Once a turn ended cleanly with it, the answer is not repeated.
    const { turn: third } = (engine.endTurn(engine.activeTurn(task.id)!.id, { exit: "ok" }), claim(task.id));
    expect(renderBrief(engine.briefs.of(third.id))).not.toContain("do not publish");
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
    expect(() => engine.message(task.id, "lost", jo)).toThrow(/database is locked/);
    // The next compound command is still all or nothing.
    expect(() => engine.once(jo, "k", "op", () => (engine.message(task.id, "kept?", jo), engine.resume(task.id, jo)))).toThrow(/not waiting/);
    expect(engine.listMessages(task.id)).toEqual([]);
  });

  it("applies a check result only to the waits the poll was started for", () => {
    const s = setup();
    const task = s.create();
    const wait = () => s.turn(task.id, { kind: "wait", reason: "CI", check: { name: "test:ci", args: { pr: 1 } }, until: s.later(3_600_000) });
    wait();
    const [polled] = s.engine.openChecks(); // a poll starts …
    s.engine.resume(task.id, jo); // … the task is sent back to work, pushes a fix, and waits on the same check again
    wait();
    expect(s.engine.recordCheck(polled!, { done: true, evidence: "green, but for the old commit" })).toBe(0);
    expect(s.engine.getTask(task.id).state).toBe("waiting");
    expect(s.engine.activeWait(task.id)!.evidence).toBeNull();
  });

  it("gives a task another turn when a message crossed with its hand-back", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id);
    engine.message(task.id, "the password is in the vault", jo); // sent while the agent was about to give up
    engine.endWith(c.turn.id, c.token, { notes: "n", kind: "stuck", reason: "I need the password" });
    expect(engine.endTurn(c.turn.id, { exit: "ok" }).state).toBe("queued");
    const brief = renderBrief(engine.briefs.of(claim(task.id).turn.id));
    expect(brief).toContain('You handed back ("I need the password"), but a message arrived');
    expect(brief).toContain("the password is in the vault");
  });

  it("wakes nothing with a message that is taken back within its hold", () => {
    const { engine, create, turn, clock } = setup({ holdSeconds: 8 });
    const task = create();
    turn(task.id, { kind: "stuck", reason: "need input" });
    const message = engine.message(task.id, "wrong chat, sorry", jo);
    expect(engine.getTask(task.id).state).toBe("waiting");
    engine.cancelMessage(message.id, jo);
    clock.advance(10_000);
    engine.tick();
    expect(engine.getTask(task.id).state).toBe("waiting");
    engine.message(task.id, "the password is in the vault", jo);
    clock.advance(10_000);
    engine.tick();
    expect(engine.getTask(task.id).state).toBe("queued");
  });

  it("does not deliver a message before its hold is over", () => {
    const { engine, create, claim } = setup({ holdSeconds: 60 });
    const task = create();
    const message = engine.message(task.id, "maybe", jo);
    claim(task.id);
    expect(engine.getMessage(message.id).state).toBe("queued");
    expect(engine.cancelMessage(message.id, jo).state).toBe("cancelled");
  });

  it("answers the rest of a batch when one decision lost the chosen option", () => {
    const { engine, create, turn } = setup();
    const ask = (q: string): EndTurn => ({ kind: "ask", decision: { title: q, background: "Why now.", options: [{ label: "yes", effect: "It happens.", recommended: true }, { label: "no", effect: "It happens." }, { label: "later", effect: "It happens." }] } });
    const [a, b] = [create("a", { directory: "a" }), create("b", { directory: "b" })];
    turn(a.id, ask("A?"));
    turn(b.id, ask("B?"));
    const [wa, wb] = [engine.activeWait(a.id)!, engine.activeWait(b.id)!];
    engine.decisions.revise(wb.id, { options: [{ label: "yes", effect: "It happens.", recommended: true }, { label: "no", effect: "It happens." }] }, jo); // "later" is gone
    const results = engine.decisions.answer([{ decision: wa.id, revision: 1, option: "1" }, { decision: wb.id, revision: 1, option: "3" }], jo);
    expect(results.map((r) => r.result)).toEqual(["answered", "changed"]);
  });

  it("starts with an empty context after `next`, however recent and small the session is", () => {
    const { engine, create, turn, claim } = setup();
    const task = create();
    const first = turn(task.id, { kind: "fresh", notes: "the session went in circles; the cause is the cache key" }, { exit: "ok", usage: { inputTokens: 900, cachedTokens: 0, outputTokens: 10, contextTokens: 900 } });
    const second = claim(task.id);
    expect(second.turn.mode).toBe("fresh");
    expect(second.session.id).not.toBe(first.session.id);
    expect(renderBrief(engine.briefs.of(second.turn.id))).toContain("the cause is the cache key");
  });

  it("refuses a request key that is used again for something else", () => {
    const { engine, create } = setup();
    const task = create();
    const first = engine.once(jo, "k1", "message:hello", () => engine.message(task.id, "hello", jo));
    expect(engine.once(jo, "k1", "message:hello", () => engine.message(task.id, "hello", jo))).toEqual(first);
    expect(() => engine.once(jo, "k1", "message:something else", () => engine.message(task.id, "something else", jo))).toThrow(/request key "k1" was already used for another request/);
    expect(engine.listMessages(task.id)).toHaveLength(1);
  });
});
