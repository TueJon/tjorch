import { describe, expect, it } from "vitest";
import { Automations, Checks, renderBrief, type EndTurn, type NewRule } from "../src/index.js";
import { ci, jo, kim, setup } from "./helpers.js";

const options = [{ label: "Merge", effect: "It happens.", recommended: true }, { label: "Hold", effect: "It happens." }];
const merge = (facts: object = { ci: "green", files: 3 }, targets = ["acme/web#12"], extra: object = {}): EndTurn => ({
  kind: "ask",
  decision: { title: "Merge it?", background: "Why now.", options, action: { class: "merge", targets, facts: facts as Record<string, string | number> }, ...extra },
});
const RULE: NewRule = { space: "ws", for: {}, class: "merge", targets: ["acme/web#*"], conditions: { ci: "green", files: { atMost: 10 } } };

/** Asks from a new task and says what came of it. */
function harness(engineOptions: Parameters<typeof setup>[0] = {}) {
  const s = setup(engineOptions);
  let n = 0;
  const ask = (ending: EndTurn = merge(), extra: object = {}) => {
    const task = s.create("t", { directory: `w${n++}`, ...extra });
    s.turn(task.id, ending);
    const row = s.engine.one("select id from decisions where task_id = ?", task.id)!;
    return { task: s.engine.getTask(task.id), decision: s.engine.getDecision(row.id as number) };
  };
  return { ...s, ask };
}

describe("a rule", () => {
  it("answers in its own name what it allows: nobody is asked, the use is counted and the evidence kept", () => {
    const { engine, ask, claim } = harness();
    const rule = engine.rules.create(RULE, jo);
    expect(rule).toMatchObject({ person: "jo", state: "active", uses: 0, title: "merge: acme/web#*" });
    const { task, decision } = ask();
    expect(task.state).toBe("queued");
    expect(decision).toMatchObject({ state: "answered", answer: { option: "1", by: { kind: "rule", id: "1" } } });
    expect(engine.rules.get(rule.id)).toMatchObject({ uses: 1, lastUsedAt: expect.any(String) });
    expect(engine.rules.uses(rule.id).items).toMatchObject([{ decisionId: decision.id, taskId: task.id, action: { class: "merge", targets: ["acme/web#12"], facts: { ci: "green", files: 3 } } }]);
    const kinds = engine.events({ taskId: task.id }).map((e) => e.kind);
    expect(kinds).toContain("rule.used");
    expect(kinds).not.toContain("decision.asked"); // no notification for a person
    expect(renderBrief(engine.briefData(claim(task.id).turn.id))).toContain("rule 1 answered your question.\nQuestion: Merge it?\nAnswer: Merge");
  });

  it("does not apply to anything outside or unknown: the person is asked, and sees why", () => {
    const { engine, ask } = harness();
    engine.rules.create(RULE, jo);
    const note = (ending: EndTurn) => {
      const { task, decision } = ask(ending);
      expect(task.state).toBe("waiting");
      expect(decision.state).toBe("open");
      return decision.ruleNote;
    };
    expect(note(merge({ ci: "green", files: 30 }))).toBe('rule 1 (merge: acme/web#*) does not apply: "files" is 30, not at most 10');
    expect(note(merge({ files: 3 }))).toContain('the fact "ci" is unknown');
    expect(note(merge({ ci: "green", files: "3" }))).toContain('"files" is 3, not at most 10'); // a text is no number
    expect(note(merge({ ci: "green", files: 3 }, ["acme/web#12", "acme/api#1"]))).toContain("acme/api#1 is not among its targets");
    expect(note(merge(undefined, ["evil/acme/web#12"]))).toContain("is not among its targets");
    expect(note({ kind: "ask", decision: { title: "Deploy?", background: "Why now.", options, action: { class: "deploy", targets: ["acme/web#12"] } } })).toBeNull(); // another class is not even close
    expect(note({ kind: "ask", decision: { title: "Merge it?", background: "Why now.", options } })).toBeNull(); // no action, nothing to match
    expect(engine.rules.get(1).uses).toBe(0);
  });

  it("answers only questions to the person who gave it", () => {
    const { engine, ask } = harness();
    engine.rules.create(RULE, jo);
    expect(ask(merge(), { person: "kim" }).task.state).toBe("waiting");
    expect(ask(merge(), { person: "jo" }).task.state).toBe("queued");
  });

  it("can be limited to an automation, a project, or a task with those created from it", async () => {
    const { engine, ask, claim, turn, create } = harness();
    const automations = new Automations(engine);
    const [a, b] = [1, 2].map(() => automations.create({ schedule: "0 0 1 1 *", goal: "g", agent: "fake", space: "ws", writes: [] }, jo));
    engine.rules.create({ ...RULE, for: { automation: a!.id } }, jo);
    const stateAfter = async (id: number) => {
      const run = await automations.run(id, jo);
      turn(run.tasks[0]!.id, merge());
      return engine.getTask(run.tasks[0]!.id).state;
    };
    expect(await stateAfter(a!.id)).toBe("queued");
    expect(await stateAfter(b!.id)).toBe("waiting");
    engine.rules.create({ ...RULE, class: "restart", for: { project: "shop" } }, jo);
    const restart: EndTurn = { kind: "ask", decision: { title: "Restart?", background: "Why now.", options, action: { class: "restart", targets: ["acme/web#1"], facts: { ci: "green", files: 1 } } } };
    expect(ask(restart, { project: "shop" }).task.state).toBe("queued");
    expect(ask(restart, { project: "blog" }).task.state).toBe("waiting");
    const parent = create("parent", { directory: "parent" });
    const c = claim(parent.id);
    const child = engine.createChildTask(c.turn.id, c.token, { goal: "part", writes: [] });
    engine.rules.create({ ...RULE, class: "delete", for: { task: parent.id } }, jo);
    turn(child.id, { kind: "ask", decision: { title: "Delete?", background: "Why now.", options, action: { class: "delete", targets: ["acme/web#1"], facts: { ci: "green", files: 1 } } } });
    expect(engine.getTask(child.id).state).toBe("queued");
  });

  it("ends by its limits: a number of uses or a date", () => {
    const { engine, ask, clock, later } = harness();
    engine.rules.create({ ...RULE, maxUses: 1 }, jo);
    expect(ask().task.state).toBe("queued");
    expect(ask().decision).toMatchObject({ state: "open", ruleNote: expect.stringContaining("it is used up") });
    const timed = engine.rules.create({ ...RULE, targets: ["acme/api#*"], expiresAt: later(3_600_000) }, jo);
    clock.advance(3_600_000);
    expect(engine.rules.get(timed.id).state).toBe("expired");
    expect(ask(merge(undefined, ["acme/api#1"])).task.state).toBe("waiting");
  });

  it("can be paused, activated again, edited on the revision that was seen, and revoked for good, only by who gave it", () => {
    const { engine, ask } = harness();
    const { id } = engine.rules.create(RULE, jo);
    expect(() => engine.rules.setState(id, "pause", kim)).toThrow(/jo, who alone can change it/);
    engine.rules.setState(id, "pause", jo);
    expect(ask().decision.ruleNote).toContain("it is paused");
    expect(() => engine.rules.setState(id, "activate", jo, 1)).toThrow(/changed meanwhile/); // clicked before it was paused, arrived after
    engine.rules.setState(id, "activate", jo, 2);
    expect(ask().task.state).toBe("queued");
    expect(() => engine.rules.update(id, { targets: ["acme/*"], revision: 1 }, jo)).toThrow(/changed meanwhile/);
    expect(engine.rules.update(id, { targets: ["acme/api#*"], revision: 3 }, jo)).toMatchObject({ targets: ["acme/api#*"], conditions: RULE.conditions, revision: 4 });
    expect(ask().task.state).toBe("waiting");
    engine.rules.setState(id, "revoke", jo);
    expect(() => engine.rules.setState(id, "activate", jo, 5)).toThrow(/has been revoked/);
  });

  it("is given by a person, for something, and never for a class the configuration keeps for people", () => {
    const { engine, ask } = harness({ neverByRule: ["deploy"] });
    expect(() => engine.rules.create(RULE, ci)).toThrow(/only a person/);
    expect(() => engine.rules.create({ ...RULE, for: undefined }, jo)).toThrow(/say what the rule is for/);
    expect(() => engine.rules.create({ ...RULE, targets: [] }, jo)).toThrow(/at least one target/);
    expect(() => engine.rules.create({ ...RULE, conditions: { files: { lessThan: 3 } as never } }, jo)).toThrow(/atLeast, atMost or oneOf/);
    const wrong: Array<[object, RegExp]> = [
      [{ conditions: { files: { atMost: null } } }, /atMost must be a number/],
      [{ conditions: { files: { atMost: "10" } } }, /atMost must be a number/],
      [{ conditions: { files: { atLeast: 5, atMost: 3 } } }, /can never be/],
      [{ conditions: { ci: { oneOf: [] } } }, /oneOf must be a list/],
      [{ conditions: { ci: { oneOf: "green" } } }, /oneOf must be a list/],
      [{ conditions: { ci: null } }, /must be a value/],
      [{ conditions: ["ci"] }, /conditions must name facts/],
      [{ condition: { ci: "green" } }, /a rule has no "condition"/], // misspelt, it would allow more than was meant
      [{ for: { projekt: "shop" } }, /a rule is not for a "projekt"/],
      [{ for: { task: 0 } }, /does not exist/],
      [{ maxUses: Number.NaN }, /whole number/],
    ];
    for (const [part, why] of wrong) expect(() => engine.rules.create({ ...RULE, ...part }, jo), JSON.stringify(part)).toThrow(why);
    expect(() => engine.rules.update(engine.rules.create({ ...RULE, title: "x" }, jo).id, { revision: 1, condition: {} } as never, jo)).toThrow(/a rule has no "condition"/);
    engine.run("delete from rules");
    expect(() => engine.rules.create({ ...RULE, class: "deploy" }, jo)).toThrow(/never goes by rule/);
    engine.run("insert into rules (title, person, class, targets, conditions, created_at) values ('old', 'jo', 'deploy', '[\"*\"]', '{}', 'x')"); // from before the configuration said so
    const { decision } = ask({ kind: "ask", decision: { title: "Deploy?", background: "Why now.", options, action: { class: "deploy", targets: ["prod"] } } });
    expect(decision).toMatchObject({ state: "open", ruleNote: '"deploy" never goes by rule' });
  });
});

describe("a rule from an answered question", () => {
  it("allows exactly what was asked, for the same origin, unless the person widens it", () => {
    const { engine, ask } = harness();
    const asked = ask(merge(undefined, undefined, { rule: "merge green updates without asking" }), { project: "shop" });
    engine.decisions.answer([{ decision: asked.decision.id, revision: 1, option: "1" }], jo);
    const rule = engine.rules.create({ fromDecision: asked.decision.id }, jo);
    expect(rule).toMatchObject({ title: "merge green updates without asking", for: { project: "shop", automation: null, task: null }, class: "merge", targets: ["acme/web#12"], conditions: { ci: "green", files: 3 }, fromDecision: asked.decision.id });
    expect(engine.rules.create({ fromDecision: asked.decision.id, targets: ["acme/web#*"], conditions: { ci: "green" } }, jo)).toMatchObject({ targets: ["acme/web#*"], conditions: { ci: "green" }, for: { project: "shop" } });
  });

  it("allows no more than the answer did: an asterisk of the agent is an asterisk, and the premise stays a condition", () => {
    const { engine, ask } = harness();
    const premise = (args: object) => ({ premise: { name: "test:head", args } });
    const asked = ask(merge(undefined, ["releases/*", "a\\b"], premise({ branch: "main", commit: "abc" })), { project: "shop" });
    engine.decisions.answer([{ decision: asked.decision.id, revision: 1, option: "1" }], jo);
    engine.decisions.recordPremise(engine.decisions.duePremises()[0]!, { done: true });
    const draft = engine.rules.draft({ fromDecision: asked.decision.id }, jo);
    expect(draft).toMatchObject({ targets: ["releases/\\*", "a\\\\b"], premise: { name: "test:head", args: { branch: "main", commit: "abc" } } });
    expect(engine.one("select count(*) n from rules")!.n).toBe(0); // a draft is only looked at
    const rule = engine.rules.create({ fromDecision: asked.decision.id }, jo);
    const note = (targets: string[], extra = {}) => ask(merge(undefined, targets, extra), { project: "shop" }).decision;
    expect(note(["releases/new"], premise({ branch: "main", commit: "abc" })).ruleNote).toContain("releases/new is not among its targets");
    expect(note(["releases/*"]).ruleNote).toContain("the question has to name the premise test:head (branch=main, commit=abc)");
    expect(note(["releases/*"], premise({ branch: "main", commit: "def" })).ruleNote).toContain("has to name the premise");
    expect(note(["releases/*", "a\\b"], premise({ branch: "main", commit: "abc", more: 1 }))).toMatchObject({ state: "held", answer: { by: { kind: "rule" } } });
    // Wider only where the person says so.
    engine.rules.update(rule.id, { revision: 1, targets: ["releases/*"], premise: { name: "test:head", args: { branch: "main" } } }, jo);
    expect(note(["releases/new"], premise({ branch: "main", commit: "def" })).state).toBe("held");
    engine.rules.update(rule.id, { revision: 2, premise: null }, jo);
    expect(note(["releases/new"]).state).toBe("answered");
  });

  it("needs an answer that has taken effect, given by whoever makes the rule", () => {
    const { engine, ask, clock } = harness({ holdSeconds: 60 });
    const asked = ask();
    engine.decisions.answer([{ decision: asked.decision.id, revision: 1, option: "1" }], jo);
    expect(() => engine.rules.create({ fromDecision: asked.decision.id }, jo)).toThrow(/has not taken effect yet/);
    clock.advance(60_000), engine.tick();
    expect(() => engine.rules.create({ fromDecision: asked.decision.id }, kim)).toThrow(/you have not answered/);
    expect(engine.rules.create({ fromDecision: asked.decision.id }, jo).state).toBe("active");
  });

  it("needs an answer by a person that allowed the action", () => {
    const { engine, ask } = harness();
    const [held, plain] = [ask(), ask({ kind: "ask", decision: { title: "Which name?", background: "Why now.", options } })];
    engine.decisions.answer([{ decision: held.decision.id, revision: 1, option: "2" }, { decision: plain.decision.id, revision: 1, option: "1" }], jo);
    expect(() => engine.rules.create({ fromDecision: held.decision.id }, jo)).toThrow(/was not answered with the option that allows/);
    expect(() => engine.rules.create({ fromDecision: plain.decision.id }, jo)).toThrow(/names no action/);
  });
});

describe("a rule and a premise", () => {
  it("wait for the server's own check: if it fails, the person is asked and the use does not count", async () => {
    const { engine, ask } = harness();
    engine.rules.create(RULE, jo);
    const checks = new Checks(engine, { intervalSeconds: 0 });
    let holds = true;
    checks.register("test:head", { poll: async () => ({ done: holds, evidence: { head: "def" } }) });
    const premise = { premise: { name: "test:head" } };
    const good = ask(merge(undefined, undefined, premise));
    expect(good.decision.state).toBe("held");
    checks.poll(), await checks.idle();
    expect(engine.getTask(good.task.id).state).toBe("queued");
    holds = false;
    const bad = ask(merge(undefined, undefined, premise));
    checks.poll(), await checks.idle();
    expect(engine.getDecision(bad.decision.id)).toMatchObject({ state: "open", revision: 2, changed: { evidence: { head: "def" }, answer: { by: { kind: "rule" } } } });
    expect(engine.rules.get(1).uses).toBe(1);
  });
});

describe("a rule whose answer still waits for its premise", () => {
  const premise = { premise: { name: "test:head" } };
  /** A question a rule has answered; the check of its premise is still running. */
  const pending = (options: Parameters<typeof harness>[0] = {}, rule: Partial<NewRule> = {}) => {
    const s = harness(options);
    const { id } = s.engine.rules.create({ ...RULE, ...rule }, jo);
    const { task, decision } = s.ask(merge(undefined, undefined, premise));
    expect(decision).toMatchObject({ state: "held", answer: { by: { kind: "rule", id: String(id) } } });
    const [due] = s.engine.decisions.duePremises();
    return { ...s, id, task, decision, holds: () => (s.engine.decisions.recordPremise(due!, { done: true }), s.engine.getDecision(decision.id)) };
  };

  it("allows nothing any more once it is revoked, paused, expired, edited or forbidden: the person is asked", () => {
    const changes: Array<[string, (s: ReturnType<typeof pending>) => unknown]> = [
      ["it is revoked", (s) => s.engine.rules.setState(s.id, "revoke", jo)],
      ["it is paused", (s) => s.engine.rules.setState(s.id, "pause", jo)],
      ["it is expired", (s) => s.clock.advance(3_600_000)],
      ["acme/web#12 is not among its targets", (s) => s.engine.rules.update(s.id, { targets: ["acme/api#*"], revision: 1 }, jo)],
      ["it is for something else", (s) => s.engine.rules.update(s.id, { for: { project: "shop" }, revision: 1 }, jo)],
      ['"merge" never goes by rule', (s) => (s.engine.rules as unknown as { never: string[] }).never.push("merge")],
    ];
    for (const [why, change] of changes) {
      const s = pending({}, why.includes("expired") ? { expiresAt: "2026-01-01T00:30:00.000Z" } : {});
      change(s);
      expect(s.holds(), why).toMatchObject({ state: "open", revision: 2, answer: null, ruleNote: expect.stringContaining(why) });
      expect(s.engine.getTask(s.task.id).state).toBe("waiting");
      expect(s.engine.rules.get(s.id).uses).toBe(0);
      expect(s.engine.events({ taskId: s.task.id }).map((e) => e.kind)).toContain("decision.asked"); // the person hears of it for the first time
    }
  });

  it("counts itself only once: its single use is still good for it, and comes back when the question is withdrawn", () => {
    const good = pending({}, { maxUses: 1 });
    expect(good.holds().state).toBe("answered");
    expect(good.engine.rules.get(good.id)).toMatchObject({ uses: 1, state: "used_up" });
    for (const end of ["restart", "close", "takeOver"] as const) {
      const s = pending({}, { maxUses: 1 });
      if (end === "restart") s.engine.restart(s.task.id, jo);
      else if (end === "close") s.engine.close(s.task.id, null, jo);
      else s.engine.takeOver(s.task.id, "now", jo);
      expect(s.engine.rules.get(s.id), end).toMatchObject({ uses: 0, state: "active" });
    }
  });

  it("is taken back by the person it speaks for", () => {
    const { engine, decision, task, id } = pending();
    expect(() => engine.decisions.takeBack([{ decision: decision.id, revision: 1 }], kim)).toThrow(/who alone can take that back/);
    expect(engine.decisions.takeBack([{ decision: decision.id, revision: 1 }], jo)[0]).toMatchObject({ result: "taken_back", current: { state: "open", revision: 2, ruleNote: "jo took the answer of rule 1 back" } });
    expect(engine.rules.get(id).uses).toBe(0);
    expect(engine.getTask(task.id).state).toBe("waiting");
  });

  it("that went with its automation allows nothing, and its history stays", async () => {
    const s = harness();
    const automations = new Automations(s.engine);
    const a = automations.create({ schedule: "0 0 1 1 *", goal: "g", agent: "fake", space: "ws", writes: [] }, jo);
    const { id } = s.engine.rules.create({ ...RULE, for: { automation: a.id } }, jo);
    const first = await automations.run(a.id, jo);
    s.turn(first.tasks[0]!.id, merge());
    s.turn(first.tasks[0]!.id, merge(undefined, undefined, premise));
    const [due] = s.engine.decisions.duePremises();
    automations.remove(a.id, jo);
    s.engine.decisions.recordPremise(due!, { done: true });
    expect(s.engine.getDecision(due!.decision)).toMatchObject({ state: "open", ruleNote: expect.stringContaining("it is revoked") });
    expect(s.engine.rules.get(id)).toMatchObject({ state: "revoked", for: { automation: a.id }, uses: 1 });
  });
});
