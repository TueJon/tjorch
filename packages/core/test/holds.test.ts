// Accounts that do not work: what a turn on them teaches, and what opens them again.
import { describe, expect, it } from "vitest";
import { Accounts, type TurnOutcome } from "../src/index.js";
import { ci, jo, setup as engineSetup, usage } from "./helpers.js";

const MINUTE = 60_000;
const refused: TurnOutcome = { exit: "failed", failure: { kind: "account" }, diagnostic: "the provider refused the login or the bill: token revoked" };
const down: TurnOutcome = { exit: "failed", failure: { kind: "transient" }, diagnostic: "the provider had trouble: overloaded" };

function setup() {
  const s = engineSetup();
  const accounts = new Accounts(s.engine);
  const refusal = (running = 0) => accounts.refusal("acc", running);
  const news = () => s.engine.events({ after: 0 }).filter((e) => e.kind.startsWith("account.")).map((e) => `${e.kind} by ${e.actor.id || e.actor.kind}: ${e.payload.trouble ?? ""}`);
  const fail = (taskId: number, outcome: TurnOutcome) => s.engine.endTurn(s.claim(taskId).turn.id, outcome);
  /** Lets a wait for a time pass. */
  const pass = (minutes: number) => (s.clock.advance(minutes * MINUTE), s.engine.tick());
  return { ...s, accounts, refusal, news, fail, pass };
}

describe("an account whose login or bill is refused", () => {
  it("is held with one entry for a person, and its tasks stay in the queue", () => {
    const { engine, create, claim, refusal, news, accounts } = setup();
    const tasks = ["a", "b", "c"].map((name) => create(name, { writes: [] }));
    const turns = tasks.map((t) => claim(t.id));
    for (const { turn } of turns) expect(engine.endTurn(turn.id, refused)).toMatchObject({ state: "queued" });
    expect(news()).toEqual(["account.held by tjorch: the provider refused the login or the bill: token revoked"]);
    expect(refusal()!.reason).toBe('the account "acc" is held, because the provider refused the login or the bill: token revoked');
    expect(accounts.list(() => 0)).toMatchObject([{ name: "acc", trouble: { text: refused.diagnostic } }]);
    expect(engine.subtreeUsage(tasks[0]!.id).turns).toBe(0); // no turn of its budget
  });

  it("is tried by one turn an hour, which opens it as soon as the provider answers", () => {
    const { engine, create, claim, fail, refusal, news, clock } = setup();
    const [a, b] = [create("a", { writes: [] }), create("b", { writes: [] })];
    const old = claim(b.id);
    fail(a.id, refused);
    // What had begun before says nothing about it.
    engine.noteProgress(old.turn.id, { nativeId: null, usage: usage(10, 5) });
    expect(refusal()).not.toBeNull();
    clock.advance(59 * MINUTE);
    expect(refusal()).not.toBeNull();
    clock.advance(2 * MINUTE);
    expect(refusal()).toBeNull();
    expect(refusal(1)!.reason).toBe('one turn tries whether the account "acc" works again');
    fail(a.id, refused);
    expect(refusal()).not.toBeNull();
    clock.advance(61 * MINUTE);
    const trial = claim(a.id);
    engine.noteProgress(trial.turn.id, { nativeId: null, usage: usage(10, 0) });
    expect(refusal(1)).not.toBeNull();
    engine.noteProgress(trial.turn.id, { nativeId: null, usage: usage(10, 5) });
    expect(refusal(1)).toBeNull();
    expect(news()).toEqual([expect.stringContaining("account.held"), "account.released by tjorch: "]);
  });

  it("is opened at once by a person who has seen to it, and by nobody else", () => {
    const { engine, create, fail, refusal, news } = setup();
    fail(create().id, refused);
    expect(() => engine.holds.release("acc", ci)).toThrow(/only a person/);
    engine.holds.release("acc", jo);
    expect(refusal(1)).toBeNull();
    expect(news().at(-1)).toBe("account.released by jo: ");
    expect(() => engine.holds.release("acc", jo)).toThrow('nothing holds the account "acc"');
  });
});

describe("an outage of the provider", () => {
  it("holds the account after the third failure in a row, and no task goes to a person", () => {
    const { engine, create, claim, fail, refusal, news, pass } = setup();
    const [a, b] = [create("a", { writes: [] }), create("b", { writes: [] })];
    // Two turns side by side meet the same trouble. That is one failure, not two.
    const [x, y] = [claim(a.id), claim(b.id)];
    for (const { turn } of [x, y]) expect(engine.endTurn(turn.id, down)).toMatchObject({ state: "waiting" });
    pass(1);
    fail(a.id, down);
    expect(refusal()).toBeNull();
    pass(5);
    expect(fail(a.id, down)).toMatchObject({ state: "queued" });
    expect(refusal()!.reason).toContain("overloaded");
    for (let hour = 0; hour < 4; hour++) {
      pass(61);
      expect(fail(a.id, down)).toMatchObject({ state: "queued" });
    }
    expect(news()).toHaveLength(1);
  });

  it("is over with a turn that ends well", () => {
    const { create, fail, turn, refusal, pass } = setup();
    const [a, b] = [create("a", { writes: [] }), create("b", { writes: [] })];
    fail(a.id, down);
    pass(1);
    fail(a.id, down);
    turn(b.id, { kind: "done", result: "Fine." });
    pass(5);
    fail(a.id, down);
    expect(refusal()).toBeNull();
  });
});

describe("a used-up quota", () => {
  it("is lifted by a person who has bought more, with what was known of it", () => {
    const { engine, create, fail, refusal, accounts, later, news } = setup();
    const resetAt = later(48 * 60 * MINUTE);
    accounts.note("acc", { quotas: [{ window: "5h", used: 0.4, resetAt, seenAt: later(0) }, { window: "7d", used: 1, resetAt, seenAt: later(0) }] });
    fail(create().id, { exit: "failed", failure: { kind: "quota", resetAt } });
    expect(refusal()).toMatchObject({ until: resetAt });
    engine.holds.release("acc", jo);
    expect(refusal()).toBeNull();
    expect(accounts.list(() => 0)).toMatchObject([{ heldUntil: null, quotas: [{ window: "5h", used: 0.4 }] }]);
    expect(news()).toEqual(["account.held by tjorch: ", "account.released by jo: "]);
  });
});
