// What a person leaves behind does not go on by itself, and somebody sees it.
import { describe, expect, it } from "vitest";
import { Automations } from "@tjorch/core";
import { createTask, spaceAt, nobodyThere } from "./docks.js";
import { jo, kim, setup } from "./helpers.js";

/** jo runs the server; kim has a space of her own and one together with lee, whom jo does not see. */
function start(holdSeconds = 0) {
  const s = setup({ operator: "jo", holdSeconds });
  const { engine } = s;
  const own = engine.spaces.own("kim").id;
  const shared = engine.spaces.create({ id: "both", title: "Both", dock: s.root, members: ["lee"] }, kim).id;
  const task = (goal: string, extra: object = {}) => createTask(engine, { goal, agent: "fake", space: own, writes: [], ...extra }, kim);
  const state = (id: number) => ({ state: engine.getTask(id).state, person: engine.getTask(id).person, wait: engine.activeWait(id)?.kind });
  return { ...s, own, shared, task, state };
}

describe("the tasks of a person who is removed", () => {
  it("stop, whether they run, are queued or wait, and wait for the operator with the reason", () => {
    const { engine, task, turn, claim, state, later, clock } = start();
    const [running, queued, timed] = [task("running"), task("queued"), task("timed")];
    engine.message(running.id, "and mind the tests", kim);
    turn(timed.id, { kind: "wait", reason: "the night", until: later(3_600_000) });
    const { turn: open } = claim(running.id);
    expect(engine.handOver("kim", jo)).toEqual({ tasks: [running.id, queued.id, timed.id], automations: [] });
    expect(engine.getTurn(open.id).stopRequested).toBe(true);
    engine.endTurn(open.id, { exit: "ok" });
    engine.tick();
    clock.advance(24 * 3_600_000);
    engine.tick();
    for (const { id } of [running, queued, timed]) {
      expect(state(id)).toEqual({ state: "waiting", person: "jo", wait: "person" });
      expect(engine.activeWait(id)!.reason).toBe("kim, whom this worked for, was removed");
    }
    expect(engine.spaces.get(engine.getTask(running.id).space)).toMatchObject({ members: ["jo"], owner: null });
    engine.resume(running.id, jo);
    expect(state(running.id).state).toBe("queued");
  });

  it("wait on for what they had been waiting for once the operator lets them", () => {
    const { engine, task, turn, state, later } = start();
    const { id } = task("timed");
    turn(id, { kind: "wait", reason: "the night", until: later(3_600_000) });
    engine.handOver("kim", jo);
    engine.resume(id, jo);
    expect(state(id)).toEqual({ state: "waiting", person: "jo", wait: "time" });
  });

  it("are closed if she had asked for that, and not taken over by her any more", () => {
    const { engine, create, task, claim, state } = start();
    const [closing, others] = [task("closing"), create("of jo", { writes: [] })];
    const [a, b] = [claim(closing.id), claim(others.id)];
    engine.close(closing.id, null, kim);
    engine.takeOver(others.id, "after_turn", kim);
    engine.handOver("kim", jo);
    engine.endTurn(a.turn.id, { exit: "stopped" });
    engine.endTurn(b.turn.id, { exit: "failed" });
    expect([state(closing.id).state, state(others.id).wait]).toEqual(["closed", "person"]);
  });

  it("keep their questions, without an answer or a message she could still have taken back", () => {
    const { engine, task, turn, clock } = start(8);
    const { id } = task("asks");
    turn(id, { kind: "ask", decision: { title: "Go on?", background: "Why now." } });
    const { id: decision } = engine.activeDecision(id)!;
    engine.decisions.answer([{ decision, revision: 1, text: "yes" }], kim);
    const message = engine.message(id, "hurry", kim);
    expect(engine.handOver("kim", jo).tasks).toEqual([]);
    clock.advance(60_000);
    engine.tick();
    expect(engine.getDecision(decision)).toMatchObject({ state: "open", person: "jo", answer: null, revision: 2 });
    expect(engine.getMessage(message.id).state).toBe("cancelled");
  });

  it("can be reopened by whoever sees them", () => {
    const { engine, task, turn, shared } = start();
    const { id } = task("done", { space: shared });
    turn(id, { kind: "done", result: "ok" });
    engine.handOver("kim", jo);
    expect(engine.reopen(id, "once more", { kind: "person", id: "lee" }).person).toBe("lee");
  });
});

describe("the rest", () => {
  it("automations are switched off and the operator's", () => {
    const { engine, own } = start();
    const automations = new Automations(engine, nobodyThere(engine));
    const [on, off] = ["on", "off"].map((goal) => automations.create({ goal, schedule: "* * * * *", agent: "fake", space: own }, kim));
    automations.setEnabled(off!.id, false, kim);
    expect(engine.handOver("kim", jo).automations).toEqual([on!.id]);
    expect(automations.list()).toMatchObject([{ person: "jo", enabled: false }, { person: "jo", enabled: false }]);
    expect(engine.spaces.get(own).members).toEqual(["jo"]);
    expect(automations.setEnabled(on!.id, true, jo).enabled).toBe(true);
  });

  it("spaces go to the operator only where something of hers is open or nobody would be left", () => {
    const { engine, own, shared, ws, task } = start();
    const third = spaceAt(engine, ws());
    task("open", { space: third });
    engine.handOver("kim", jo);
    expect([own, shared, third].map((id) => engine.spaces.get(id).members)).toEqual([["jo"], ["lee"], ["jo"]]);
    // Somebody else of that name begins with nothing.
    expect(engine.spaces.own("kim").id).toBe("kim-2");
  });
});
