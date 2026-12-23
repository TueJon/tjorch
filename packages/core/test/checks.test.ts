import { describe, expect, it } from "vitest";
import { Checks, renderBrief } from "../src/index.js";
import { jo, setup } from "./helpers.js";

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
    checks.register("ci:run", { poll: async () => ({ done: false }) });
    const c = claim(create().id);
    expect(() => engine.endWith(c.turn.id, c.token, { notes: "n", kind: "wait", reason: "r", check: { name: "ci:other" }, until: later(60_000) })).toThrow(/no plugin provides a check named "ci:other"/);
    engine.endWith(c.turn.id, c.token, { notes: "n", kind: "wait", reason: "r", check: { name: "ci:run" }, until: later(60_000) });
    expect(() => checks.register("ci:run", { poll: async () => ({ done: true }) })).toThrow(/already provided/);
    expect(checks.names()).toEqual(["ci:run"]);
  });

  it("polls once per condition and interval, without starting an agent, and wakes on true with the evidence", async () => {
    const { engine, checks, park, time, claim } = harness();
    const calls: unknown[] = [];
    let state = "pending";
    checks.register("ci:run", { poll: async (args) => (calls.push(args), { done: state === "success", evidence: { state } }) });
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
    expect(renderBrief(engine.briefData(claim(a.id).turn.id))).toContain('Evidence: {"state":"success"}');
  });

  it("polls at once when the plugin signals a change", async () => {
    const { engine, checks, park } = harness();
    let done = false;
    checks.register("ci:run", { poll: async () => ({ done }), intervalSeconds: 3600 });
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
    checks.register("ci:run", { poll: async () => ({ done: false }) });
    const task = park("a", {});
    const restarted = new Checks(engine); // the server came back without the plugin
    restarted.poll();
    await restarted.idle();
    expect(engine.activeWait(task.id)!.evidence!.error).toBe('no plugin provides the check "ci:run"');
    clock.advance(3_600_000);
    engine.tick();
    expect(engine.getWait(1).closedCause).toBe("deadline");
  });

  it("does not lose a signal that arrives while the check is being polled", async () => {
    const { engine, checks, park } = harness();
    let done = false;
    checks.register("ci:run", {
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
    checks.register("ci:run", { poll: () => (hangs ? new Promise(() => {}) : Promise.resolve({ done: true })) });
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

  it("polls only the waits a signal is about, and none when the signal brings the result", async () => {
    const { engine, checks, park } = harness();
    const polled: unknown[] = [];
    checks.register("ci:run", { poll: async (args) => (polled.push(args.pr), { done: false }), intervalSeconds: 3600 });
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
