import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Automations, cronMatches, Engine, openDb, parseCron, renderBrief, type EndTurn, type TaskEvent } from "../src/index.js";
import { jo } from "./helpers.js";

describe("cron", () => {
  const at = (iso: string) => new Date(iso); // local time
  it("matches minutes, hours, steps, lists and ranges", () => {
    expect(cronMatches("0 8 * * *", at("2026-03-02T08:00:00"))).toBe(true);
    expect(cronMatches("0 8 * * *", at("2026-03-02T08:01:00"))).toBe(false);
    expect(cronMatches("*/15 * * * *", at("2026-03-02T10:45:00"))).toBe(true);
    expect(cronMatches("*/15 * * * *", at("2026-03-02T10:50:00"))).toBe(false);
    expect(cronMatches("30 9,17 * * 1-5", at("2026-03-02T17:30:00"))).toBe(true); // a Monday
    expect(cronMatches("30 9,17 * * 1-5", at("2026-03-01T17:30:00"))).toBe(false); // a Sunday
    expect(cronMatches("0 0 * * 7", at("2026-03-01T00:00:00"))).toBe(true); // 7 is Sunday too
  });
  it("explains what is wrong with a bad expression", () => {
    expect(() => parseCron("0 8 * *")).toThrow(/5 fields/);
    expect(() => parseCron("61 8 * * *")).toThrow(/out of range for the minute field/);
    expect(() => parseCron("a 8 * * *")).toThrow(/cannot read "a"/);
  });
  it("reads a schedule in the time zone it names, through daylight saving", () => {
    // 08:00 in Vienna is 07:00 UTC in winter and 06:00 UTC in summer.
    expect(cronMatches("0 8 * * *", new Date("2026-01-15T07:00:00Z"), "Europe/Vienna")).toBe(true);
    expect(cronMatches("0 8 * * *", new Date("2026-07-15T06:00:00Z"), "Europe/Vienna")).toBe(true);
    expect(cronMatches("0 8 * * *", new Date("2026-07-15T07:00:00Z"), "Europe/Vienna")).toBe(false);
    expect(cronMatches("0 0 * * 1", new Date("2026-03-01T23:00:00Z"), "Europe/Vienna")).toBe(true); // already Monday there
  });
});

function setup() {
  let now = new Date("2026-03-02T08:00:05");
  const dir = mkdtempSync(join(tmpdir(), "tjorch-auto-"));
  const engine = new Engine(openDb(":memory:"), { holdSeconds: 0, now: () => now });
  const automations = new Automations(engine, { now: () => now, probeTimeoutSeconds: 5 });
  const events: TaskEvent[] = [];
  engine.onEvent((e) => events.push(e));
  /** A probe script with the given body. */
  const probe = (name: string, body: string) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return [file];
  };
  const daily = { schedule: "0 8 * * *", goal: "Check the nightly build", agent: "fake", context: { ref: dir } };
  /** Lets the task run one turn that ends with `ending`. */
  const turn = (taskId: number, ending: EndTurn) => {
    const claim = engine.claim(taskId, { adapter: "fake", cwd: dir })!;
    engine.endWith(claim.turn.id, claim.token, { notes: "n", ...ending });
    engine.endTurn(claim.turn.id, { exit: "ok", usage: { inputTokens: 900, cachedTokens: 0, outputTokens: 100, contextTokens: 1000 } });
    return claim;
  };
  const due = async () => (automations.runDue(), await automations.idle());
  return { engine, automations, dir, daily, probe, turn, due, events, setNow: (iso: string) => (now = new Date(iso)) };
}

describe("automations", () => {
  it("create one ordinary task per scheduled minute, however often they are checked, also after a restart", async () => {
    const { engine, automations, daily, due, setNow } = setup();
    automations.create(daily, jo);
    await due();
    await due();
    setNow("2026-03-02T08:00:50");
    await due();
    expect(engine.listTasks()).toHaveLength(1);
    const restarted = new Automations(engine, { now: () => new Date("2026-03-02T08:00:55") });
    restarted.runDue();
    await restarted.idle();
    expect(engine.listTasks()).toHaveLength(1);
    expect(engine.listTasks()[0]).toMatchObject({ state: "queued", goal: daily.goal, createdBy: { kind: "tjorch" }, person: "jo", automationId: 1 });
    setNow("2026-03-02T09:00:00");
    await due();
    expect(engine.listTasks()).toHaveLength(1);
  });

  it("do nothing while disabled, can be run by hand, and name a run so that it happens once", async () => {
    const { engine, automations, daily, due } = setup();
    const a = automations.create(daily, jo);
    automations.setEnabled(a.id, false, jo);
    await due();
    expect(engine.listTasks()).toHaveLength(0);
    const run = await automations.run(a.id, jo, "manual:key-1");
    expect(run).toMatchObject({ outcome: "task", slot: "manual:key-1", task: { state: "queued" } });
    expect(await automations.run(a.id, jo, "manual:key-1")).toEqual(run);
    expect(engine.listTasks()).toHaveLength(1);
    automations.remove(a.id, jo);
    expect(automations.list()).toHaveLength(0);
    expect(engine.getTask(run.taskId!).automationId).toBeNull(); // the task outlives its automation
  });

  it("refuse a schedule, time zone, probe or workspace that cannot work", () => {
    const { automations, daily } = setup();
    expect(() => automations.create({ ...daily, schedule: "every day" }, jo)).toThrow(/5 fields/);
    expect(() => automations.create({ ...daily, timezone: "Europe/Vienne" }, jo)).toThrow(/is not a time zone/);
    expect(() => automations.create({ ...daily, probe: [] }, jo)).toThrow(/probe must be a program/);
    expect(() => automations.create({ ...daily, probe: "check.sh" as never }, jo)).toThrow(/probe must be a program/);
    expect(() => automations.create({ ...daily, context: { ref: "/does/not/exist" } }, jo)).toThrow(/not an existing directory/);
    expect(() => automations.create({ ...daily, questionsPerMonth: -1 }, jo)).toThrow(/questionsPerMonth/);
  });

  it("are edited on the revision the edit was based on, and keep what the edit does not name", () => {
    const { automations, daily } = setup();
    const a = automations.create({ ...daily, timezone: "Europe/Vienna", purpose: "catch a red build before the team starts", scope: "restart the build once", questionsPerMonth: 4 }, jo);
    expect(a).toMatchObject({ revision: 1, purpose: "catch a red build before the team starts", scope: "restart the build once", questionsPerMonth: 4 });
    const edited = automations.update(a.id, { schedule: "30 7 * * *", revision: 1 }, jo);
    expect(edited).toMatchObject({ schedule: "30 7 * * *", timezone: "Europe/Vienna", revision: 2, questionsPerMonth: 4 });
    expect(() => automations.update(a.id, { schedule: "0 9 * * *", revision: 1 }, jo)).toThrow(/changed meanwhile/);
    expect(() => automations.update(a.id, { timezone: "Mars/Base", revision: 2 }, jo)).toThrow(/is not a time zone/);
    expect(automations.get(a.id).schedule).toBe("30 7 * * *");
  });
});

describe("probes", () => {
  it("exit 0: quiet, no agent is started", async () => {
    const { engine, automations, daily, probe, due } = setup();
    const a = automations.create({ ...daily, probe: probe("ok.sh", "echo all green") }, jo);
    await due();
    expect(engine.listTasks()).toHaveLength(0);
    expect(automations.detail(a.id).runs).toMatchObject([{ outcome: "quiet", exitCode: 0, taskId: null, cost: { turns: 0, tokens: 0 } }]);
  });

  it("exit 10: a finding; what the probe printed goes into the goal of the task", async () => {
    const { engine, automations, daily, probe, due, dir } = setup();
    const a = automations.create({ ...daily, probe: [...probe("find.sh", 'echo "build 4711 is red: test_login failed in $PWD"; echo "debug noise" >&2; exit 10'), "--quick"] }, jo);
    await due();
    const [task] = engine.listTasks();
    expect(task!.goal).toBe(`Check the nightly build\n\n## Finding\nThe probe of this automation reported:\nbuild 4711 is red: test_login failed in ${dir}`);
    expect(automations.detail(a.id).runs[0]).toMatchObject({ outcome: "finding", exitCode: 10, taskId: task!.id });
  });

  it("anything else: recorded once, an error for a person after two in a row, cleared by a good run", async () => {
    const { engine, automations, daily, probe, due, events, setNow, dir } = setup();
    const a = automations.create({ ...daily, schedule: "* * * * *", probe: probe("flaky.sh", `[ -e ${dir}/fixed ] && exit 0; echo "curl: (6) could not resolve host" >&2; exit 6`) }, jo);
    await due();
    expect(automations.get(a.id).error).toBeNull();
    expect(events.filter((e) => e.kind === "automation.error")).toHaveLength(0);
    setNow("2026-03-02T08:01:05");
    await due();
    expect(automations.get(a.id).error).toMatchObject({ text: "curl: (6) could not resolve host" });
    expect(events.filter((e) => e.kind === "automation.error")).toMatchObject([{ taskId: null, payload: { automationId: a.id } }]);
    setNow("2026-03-02T08:02:05");
    await due(); // a third failure does not report again
    expect(events.filter((e) => e.kind === "automation.error")).toHaveLength(1);
    writeFileSync(join(dir, "fixed"), "");
    setNow("2026-03-02T08:03:05");
    await due();
    expect(automations.get(a.id).error).toBeNull();
    expect(automations.detail(a.id).runs.map((r) => r.outcome)).toEqual(["quiet", "error", "error", "error"]);
    expect(engine.listTasks()).toHaveLength(0);
  });

  it("a probe that cannot be started or runs too long is a failed run", async () => {
    const { automations, daily, probe } = setup();
    const missing = automations.create({ ...daily, probe: ["/nonexistent/probe"] }, jo);
    expect(await automations.run(missing.id, jo)).toMatchObject({ outcome: "error", exitCode: null, output: expect.stringContaining("ENOENT") });
    const slow = new Automations(setup().engine, { probeTimeoutSeconds: 0.2 });
    const b = slow.create({ ...daily, probe: probe("slow.sh", "sleep 5") }, jo);
    expect(await slow.run(b.id, jo)).toMatchObject({ outcome: "error", output: expect.stringContaining("ran too long") });
  });
});

describe("overlapping runs", () => {
  it("never look at the same time: a slow probe does not report one finding twice", async () => {
    const { engine, automations, daily, probe, setNow } = setup();
    const a = automations.create({ ...daily, schedule: "* * * * *", probe: probe("slow-find.sh", "sleep 0.2; echo red; exit 10") }, jo);
    automations.runDue();
    setNow("2026-03-02T08:01:05");
    automations.runDue();
    await automations.idle();
    expect(engine.listTasks()).toHaveLength(1);
    expect(automations.detail(a.id).runs).toMatchObject([{ outcome: "skipped", output: "the run before is still going on" }, { outcome: "finding" }]);
  });

  it("asked for twice at once under one name happen once", async () => {
    const { automations, daily, probe, dir } = setup();
    const a = automations.create({ ...daily, probe: probe("count.sh", `echo x >> ${dir}/count; sleep 0.1`) }, jo);
    const [one, two] = await Promise.all([automations.run(a.id, jo, "manual:k"), automations.run(a.id, jo, "manual:k")]);
    expect(two).toEqual(one);
    expect(one.outcome).toBe("quiet");
    expect(readFileSync(join(dir, "count"), "utf8")).toBe("x\n");
  });

  it("cut off by a stopping server are recorded as failed", () => {
    const { engine, automations, daily } = setup();
    const a = automations.create(daily, jo);
    engine.run("insert into automation_runs (automation_id, slot, at, outcome) values (?, 's', 'then', 'running')", a.id);
    automations.recover();
    expect(automations.detail(a.id).runs[0]).toMatchObject({ outcome: "error", output: "the server stopped during this run" });
  });
});

describe("automation runs", () => {
  it("are skipped while the task of the previous run is still at work", async () => {
    const { engine, automations, daily, due, setNow, turn } = setup();
    const a = automations.create({ ...daily, schedule: "* * * * *" }, jo);
    await due();
    setNow("2026-03-02T08:01:05");
    await due();
    expect(engine.listTasks()).toHaveLength(1);
    expect(automations.detail(a.id).runs[0]).toMatchObject({ outcome: "skipped", output: "task 1 of the previous run is not done yet" });
    turn(1, { kind: "done", result: "build is green again" });
    setNow("2026-03-02T08:02:05");
    await due();
    expect(engine.listTasks()).toHaveLength(2);
  });

  it("keep a history with outcome and cost, counting the tasks created from the run's task", async () => {
    const { engine, automations, daily, turn } = setup();
    const a = automations.create(daily, jo);
    const run = await automations.run(a.id, jo);
    const claim = engine.claim(run.taskId!, { adapter: "fake", cwd: daily.context.ref })!;
    const child = engine.createChildTask(claim.turn.id, claim.token, { goal: "bisect" });
    engine.endWith(claim.turn.id, claim.token, { notes: "n", kind: "wait", reason: "bisect", forChildren: true });
    engine.endTurn(claim.turn.id, { exit: "ok", usage: { inputTokens: 5000, cachedTokens: 4000, outputTokens: 200, contextTokens: 5200 } });
    turn(child.id, { kind: "done", result: "commit abc broke it" });
    turn(run.taskId!, { kind: "done", result: "reverted abc" });
    expect(automations.detail(a.id).runs).toMatchObject([{ outcome: "task", task: { state: "done", result: "reverted abc" }, cost: { turns: 3, tokens: 7200 } }]);
  });

  it("do not stop the others, or the caller, when one automation's workspace is gone", async () => {
    const { engine, automations, daily, due, setNow } = setup();
    const gone = mkdtempSync(join(tmpdir(), "tjorch-gone-"));
    const broken = automations.create({ ...daily, schedule: "* * * * *", context: { ref: gone } }, jo);
    automations.create({ ...daily, schedule: "* * * * *" }, jo);
    rmSync(gone, { recursive: true });
    await due();
    expect(engine.listTasks().map((t) => t.automationId)).toEqual([2]);
    expect(automations.detail(broken.id).runs[0]).toMatchObject({ outcome: "error", output: expect.stringContaining("the task could not be created") });
    setNow("2026-03-02T08:01:05");
    await due();
    expect(automations.get(broken.id).error).not.toBeNull();
  });

  it("tell their tasks, and the tasks created from them, what they may do without asking", async () => {
    const { engine, automations, daily } = setup();
    const a = automations.create({ ...daily, scope: "Restart the build once. Read anything." }, jo);
    const run = await automations.run(a.id, jo);
    const claim = engine.claim(run.taskId!, { adapter: "fake", cwd: daily.context.ref })!;
    expect(renderBrief(engine.briefData(claim.turn.id))).toContain("## What you may do without asking\nRestart the build once. Read anything.\nAsk before anything beyond that.");
    const child = engine.createChildTask(claim.turn.id, claim.token, { goal: "part" });
    expect(child.automationId).toBe(a.id);
  });
});

describe("questions of an automation", () => {
  const ask = (question: string): EndTurn => ({ kind: "ask", decision: { question } });

  it("come one by one within the budget, then grouped into one per day; nothing is answered or hidden", async () => {
    const { engine, automations, daily, turn, setNow } = setup();
    const a = automations.create({ ...daily, questionsPerMonth: 1 }, jo);
    // One run splits its work into four tasks, and each of them has a question.
    const run = await automations.run(a.id, jo);
    const parent = engine.claim(run.taskId!, { adapter: "fake", cwd: daily.context.ref })!;
    const parts = [1, 2, 3, 4].map((n) => engine.createChildTask(parent.turn.id, parent.token, { goal: `part ${n}` }));
    engine.endWith(parent.turn.id, parent.token, { notes: "n", kind: "wait", reason: "the parts", forChildren: true });
    engine.endTurn(parent.turn.id, { exit: "ok" });
    parts.forEach((part, i) => {
      if (i === 3) setNow("2026-03-03T08:00:05"); // the fourth question is asked a day later
      turn(part.id, ask(`Question ${i + 1}?`));
    });
    const decisions = engine.openDecisions();
    expect(decisions.map((d) => d.group)).toEqual([null, "automation:1:2026-03-02", "automation:1:2026-03-02", "automation:1:2026-03-03"]);
    expect(decisions).toHaveLength(4); // all open, all listed
    expect(decisions.every((d) => d.answer === null)).toBe(true);
    expect(automations.detail(a.id).questionsThisMonth).toBe(4);
    // A new month starts a new budget.
    for (const d of decisions) engine.decisions.answer([{ decision: d.id, revision: 1, text: "ok" }], jo);
    setNow("2026-04-01T08:00:05");
    turn(parts[0]!.id, ask("Question in April?"));
    expect(engine.activeDecision(parts[0]!.id)!.group).toBeNull();
  });

  it("are never grouped for an urgent task, and not at all without a budget", async () => {
    const { engine, automations, daily, turn } = setup();
    const limited = automations.create({ ...daily, questionsPerMonth: 0 }, jo);
    const first = await automations.run(limited.id, jo, "manual:1");
    engine.setUrgent(first.taskId!, true, jo);
    turn(first.taskId!, ask("Production is down. Roll back?"));
    expect(engine.activeDecision(first.taskId!)!.group).toBeNull();
    const unlimited = automations.create(daily, jo);
    const second = await automations.run(unlimited.id, jo, "manual:1");
    turn(second.taskId!, ask("Anything?"));
    expect(engine.activeDecision(second.taskId!)!.group).toBeNull();
  });
});
