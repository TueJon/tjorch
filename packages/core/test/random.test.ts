/**
 * Drives the engine, the dispatcher, checks, rules, automations and the clock through thousands of
 * random steps, with crashes, restarts and writes the database refuses, and looks after each step
 * whether what tjorch promises still holds. Only the agents and the outside world are pretended.
 *
 * A failure names its seed and the last steps. `TJORCH_SEEDS=17 TJORCH_STEPS=2000` repeats one,
 * `TJORCH_SEEDS=1-500` looks further than the suite has time for.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextProvider } from "@tjorch/plugin-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Accounts, Automations, Checkouts, Checks, CommandError, Dispatcher, Engine, isDue, openDb, parseCron, person, service, settle,
  type Actor, type Answer, type EndTurn, type EngineOptions, type RunningTurn, type Stop, type TaskEvent, type TurnOutcome,
} from "../src/index.js";

const SEEDS = ((text) => {
  const [from, to] = text.split("-").map(Number) as [number, number?];
  return Array.from({ length: (to ?? from) - from + 1 }, (_, i) => from + i);
})(process.env.TJORCH_SEEDS ?? "1-12");
const STEPS = Number(process.env.TJORCH_STEPS ?? 500);
const PEOPLE = { jo: person("jo"), kim: person("kim"), ann: person("ann") }; // ann is the operator
const SECOND = 1000;
const HOUR = 3600 * SECOND;

/** A small generator, so that a seed gives the same run again. */
function random(seed: number) {
  let a = seed * 0x9e3779b9;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const chance = (p: number) => next() < p;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  return { next, chance, pick, int: (from: number, to: number) => from + Math.floor(next() * (to - from + 1)) };
}

class Injected extends Error {}

/** An engine that can die, as a server does, and whose database sometimes refuses a write. */
class MortalEngine extends Engine {
  dead = false;
  constructor(db: ReturnType<typeof openDb>, options: EngineOptions, private readonly refuses: () => boolean) {
    super(db, options);
  }
  private alive(): void {
    if (this.dead) throw new Injected("the server is dead");
  }
  override run(...args: Parameters<Engine["run"]>) {
    this.alive();
    if (this.refuses()) throw new Injected("the database takes no writes");
    return super.run(...args);
  }
  override one(...args: Parameters<Engine["one"]>) {
    return this.alive(), super.one(...args);
  }
  override all(...args: Parameters<Engine["all"]>) {
    return this.alive(), super.all(...args);
  }
  override tx<T>(fn: () => T): T {
    return this.alive(), super.tx(fn);
  }
}

/** An agent process. It outlives a server that crashes. */
interface Agent {
  marker: string;
  taskId: number;
  turnId: number;
  token: string;
  paths: string[];
  brief: string;
  stop: Stop | null;
  alive: boolean;
  exit(outcome: TurnOutcome): void;
}

class World {
  readonly r;
  readonly db = openDb(":memory:");
  readonly root = mkdtempSync(join(tmpdir(), "tjorch-random-"));
  readonly dirs = ["a", "b", "b/inner", "c"].map((name) => (mkdirSync(join(this.root, name), { recursive: true }), join(this.root, name)));
  readonly log: string[] = [];
  engine!: MortalEngine;
  dispatcher!: Dispatcher;
  checks!: Checks;
  automations!: Automations;
  agents: Agent[] = [];
  /** What the outside world has not answered yet: context providers, checks, the plugin that chooses accounts. */
  open: Array<{ what: string; answer: (well: boolean) => void }> = [];
  chaos = 0.002;
  questions = 0;
  /** The answers that are held, as the events tell it. */
  held = new Map<number, Answer>();
  answered = new Map<number, string>();
  /** When the check of a question's premise last said yes. */
  premises = new Map<string, number>();
  messages = new Map<number, string>();
  readonly crons = ["*/20 * * * *", "0 */3 * * *", "30 2 * * *"];

  constructor(readonly seed: number) {
    this.r = random(seed);
  }

  note(text: string): void {
    this.log.push(`${new Date().toISOString().slice(5, 19)} ${text}`);
  }

  /** Lets everything happen that is under way, without the clock moving. */
  async settle(): Promise<void> {
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
  }

  async start(): Promise<void> {
    const { r } = this;
    const engine = (this.engine = new MortalEngine(this.db, { operator: "ann", holdSeconds: 8, waitHours: 12, personWaitHours: 72, neverByRule: ["deploy"] }, () => this.chaos > 0 && r.chance(this.chaos)));
    engine.onEvent((e) => this.heard(e));
    const accounts = new Accounts(engine, { fake: { parallel: 2 } });
    if (r.chance(0.5)) {
      accounts.register(() => {
        if (r.chance(0.3)) return { refuse: "not now", until: new Date(Date.now() + r.int(1, 3600) * SECOND).toISOString() };
        if (r.chance(0.3)) return new Promise((resolve) => this.open.push({ what: "account", answer: () => resolve(null) }));
        return r.chance(0.5) ? { account: "second" } : null;
      });
    }
    this.checks = new Checks(engine, { intervalSeconds: 60 });
    this.checks.register("test:it", {
      poll: (args) =>
        new Promise((resolve, reject) =>
          this.open.push({
            what: `check ${JSON.stringify(args)}`,
            answer: (well) => {
              const done = well || r.chance(0.3);
              if (!done && r.chance(0.3)) return reject(new Error("no network"));
              if (done) this.premises.set(String(args.q), Date.now());
              resolve({ done, evidence: { well } });
            },
          }),
        ),
    });
    this.automations = new Automations(engine);
    const contexts: ContextProvider[] = [
      {
        id: "test",
        list: async () => [],
        open: () => new Promise((resolve, reject) => this.open.push({ what: "context", answer: (well) => (well || r.chance(0.7) ? resolve({ directory: null }) : reject(new Error("no such context"))) })),
        command: async (_cwd, request) => ({ command: request.command, args: [], cwd: "/", env: {} }),
      },
    ];
    this.dispatcher = new Dispatcher(engine, {
      agents: { fake: { command: "fake" }, other: { command: "other" } }, contexts, accounts, checkouts: new Checkouts(join(this.root, "worktrees")), dataDir: this.root, url: "http://x", maxParallel: 3, tickMs: 2e9,
      onTick: () => (this.checks.poll(), this.automations.runDue()),
      runTurn: (_engine, claim, launch) => this.launch(engine, claim, launch.stdin ?? ""),
      endProcesses: async (markers) => {
        const left = markers.filter((marker) => this.agents.some((a) => a.alive && a.marker === marker) && r.chance(this.chaos ? 0.3 : 0));
        for (const agent of this.agents) if (markers.includes(agent.marker) && !left.includes(agent.marker)) agent.alive = false;
        return { killed: 0, left, ...(left.length ? { why: "they do not end" } : {}) };
      },
      log: (m) => this.note(`  log: ${m}`),
    });
    void this.dispatcher.start();
    await this.settle();
  }

  /** What `runTurn` does, with an agent that does what the dice say. */
  private launch(engine: MortalEngine, claim: { task: { id: number; writes: Array<{ directory: string }> }; turn: { id: number; sessionId: number | null }; token: string; marker: string }, brief: string): RunningTurn {
    const paths = claim.task.writes.map((w) => w.directory);
    const inside = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
    for (const other of this.agents) if (other.alive) for (const a of paths) for (const b of other.paths) if (inside(a, b)) throw new Error(`BROKEN: tasks ${claim.task.id} and ${other.taskId} both write in ${a}`);
    for (const { path, task_id } of engine.all("select l.path, l.task_id from locks l join waits w on w.task_id = l.task_id and w.closed_at is null and w.kind = 'takeover' where l.task_id != ?", claim.task.id)) {
      if (paths.some((p) => inside(p, path as string))) throw new Error(`BROKEN: task ${claim.task.id} starts where a person works in the session of task ${task_id}`);
    }
    let done!: () => void;
    const over = new Promise<void>((resolve) => (done = resolve));
    const agent: Agent = {
      marker: claim.marker, taskId: claim.task.id, turnId: claim.turn.id, token: claim.token, paths, brief, stop: null, alive: true,
      exit: (outcome) => {
        agent.alive = false;
        const { stop } = agent;
        if (!engine.dead) void settle(engine, agent.turnId, stop ? { exit: stop.exit, diagnostic: stop.why, failure: stop.failure } : outcome).then(done);
      },
    };
    this.agents.push(agent);
    if (this.r.chance(0.8)) this.tryTo("note the session", () => engine.noteProgress(agent.turnId, { nativeId: `s${claim.turn.sessionId}`, usage: { inputTokens: 1000, cachedTokens: 0, outputTokens: 10, contextTokens: this.r.int(1000, 90_000) } }));
    return { done: over, interrupt: (stop) => void (agent.stop ??= stop) };
  }

  /** Keeps the book on decisions from the events alone. */
  private heard(e: TaskEvent): void {
    if (process.env.TJORCH_EVENTS) this.note(`    ${e.kind} ${e.taskId ?? ""} ${JSON.stringify(e.payload).slice(0, 150)}`);
    const id = (e.payload.decisionId ?? (e.payload.decision as { id: number } | undefined)?.id) as number;
    if (e.kind === "decision.held") this.held.set(id, e.payload.answer as Answer);
    if (["decision.taken_back", "decision.changed", "decision.asked", "decision.withdrawn"].includes(e.kind)) this.held.delete(id);
    if (e.kind === "decision.answered") {
      this.trouble ??= this.unjustified(id, e.payload.answer as Answer);
      this.held.delete(id);
      if (!(e.payload.answer as Answer).reject) this.answered.set(id, this.engine.getDecision(id).question);
    }
  }
  trouble: string | null = null;

  /** Why an answer should not have taken effect, or null. Written without looking at how the engine decides. */
  private unjustified(id: number, answer: Answer): string | null {
    const d = this.engine.getDecision(id);
    if (JSON.stringify(this.held.get(id)) !== JSON.stringify(answer)) return `decision ${id} took an answer that was taken back or never given`;
    if (Date.now() < Date.parse(answer.effectiveAt)) return `the answer to decision ${id} took effect too early`;
    if (d.premise && !((this.premises.get(String(d.premise.args.q)) ?? 0) >= Date.parse(answer.effectiveAt))) return `the premise of decision ${id} was not checked`;
    if (answer.by.kind === "person") return answer.by.id === d.person ? null : `${answer.by.id} decided for ${d.person}`;
    if (answer.by.kind !== "rule") return `${answer.by.kind} ${answer.by.id} decided`;
    const rule = this.engine.rules.get(Number(answer.by.id));
    const task = this.engine.getTask(d.taskId);
    const { action } = d;
    const why = `rule ${rule.id} answered decision ${id}, `;
    if (rule.state !== "active" && rule.state !== "used_up") return `${why}which is ${rule.state}`;
    if (rule.maxUses !== null && rule.uses > rule.maxUses) return `${why}more often than allowed`;
    if (rule.person !== d.person) return `${why}which is not for ${rule.person}`;
    if (action!.class !== rule.class || action!.class === "deploy") return `${why}of another class`;
    if (!action!.targets.every((t) => rule.targets.some((p) => (p.endsWith("*") && !p.endsWith("\\*") ? t.startsWith(p.slice(0, -1)) : p.replaceAll("\\", "") === t)))) return `${why}with other targets`;
    const limit = (rule.conditions.lines as { atMost?: number } | number | undefined) ?? Infinity;
    if (typeof limit === "number" ? limit !== Infinity && action!.facts.lines !== limit : !((action!.facts.lines as number) <= (limit.atMost ?? Infinity))) return `${why}against its conditions`;
    if (rule.for.project !== null && rule.for.project !== task.project) return `${why}of another project`;
    if (rule.premise && d.premise?.name !== rule.premise.name) return `${why}without the premise it needs`;
    return null;
  }

  /** Does something a person or a program might do. A refusal is an answer; anything else is a mistake. */
  tryTo<T>(what: string, command: () => T): T | undefined {
    try {
      const result = command();
      this.note(what);
      return result;
    } catch (err) {
      if (!(err instanceof CommandError || err instanceof Injected)) throw err;
      this.note(`${what}: ${err.message.slice(0, 110)}`);
      return undefined;
    }
  }

  ids(sql: string): number[] {
    return this.engine.all(sql).map((row) => row.id as number);
  }

  question(): EndTurn {
    const { r } = this;
    const q = `Q${++this.questions}.`;
    const action = r.chance(0.85) ? { class: r.pick(["merge", "merge", "merge", "merge", "deploy"]), targets: r.pick([["web"], ["web"], ["docs/*"], ["docs/x"], ["web", "api"]]), facts: { lines: r.int(1, 20) } } : null;
    return { kind: "ask", decision: { question: q, options: [{ label: "Yes", recommended: true }, { label: "No" }], action, premise: r.chance(0.6) ? { name: "test:it", args: { q } } : null } };
  }

  /** One thing an agent does: usually it ends its turn. */
  agentActs(agent: Agent, easy = false): void {
    const { r, engine } = this;
    if (agent.stop) {
      if (easy || r.chance(0.7)) agent.exit({ exit: "ok" });
      return;
    }
    if (easy) {
      this.tryTo(`agent ${agent.taskId} done`, () => engine.endWith(agent.turnId, agent.token, { kind: "done", result: "r" }));
      return agent.exit({ exit: "ok" });
    }
    if (r.chance(0.25)) return void this.tryTo(`agent ${agent.taskId} creates a child`, () => engine.createChildTask(agent.turnId, agent.token, { goal: "part", ...(r.chance(0.4) ? { writes: [] } : {}) }));
    const task = () => r.pick(this.ids("select id from tasks"));
    const hasChildren = engine.one("select 1 from tasks where parent_id = ? and finished_at is null", agent.taskId) !== undefined;
    // A deadline that passes while the child is being started is worth more than most things that can happen.
    const forChildren = (): EndTurn => ({ kind: "wait", reason: "w", forChildren: true, ...(r.chance(0.7) ? { until: new Date(Date.now() + r.int(5, 60) * SECOND).toISOString() } : {}) });
    const ending = hasChildren && r.chance(0.6) ? forChildren() : r.pick<() => EndTurn | null>([
      () => this.question(),
      () => this.question(),
      () => this.question(),
      () => ({ kind: "done", result: "r" }),
      () => ({ kind: "wait", reason: "w", until: new Date(Date.now() + r.int(1, 300) * 60 * SECOND).toISOString() }),
      () => ({ kind: "wait", reason: "w", forTask: task() }),
      forChildren,
      () => ({ kind: "wait", reason: "w", check: { name: "test:it", args: { n: r.int(1, 3) } } }),
      () => ({ kind: "stuck", reason: "s" }),
      () => ({ kind: "fresh" }),
      () => null,
    ])();
    if (ending) this.tryTo(`agent ${agent.taskId} ends with ${ending.kind}`, () => engine.endWith(agent.turnId, agent.token, { notes: "n", ...ending }));
    if (r.chance(0.1)) return; // it goes on for a while
    const outcome = r.chance(0.75)
      ? { exit: "ok" as const }
      : { exit: "failed" as const, failure: r.pick([{ kind: "error" }, { kind: "transient" }, { kind: "killed", signal: "SIGKILL" }, { kind: "quota", resetAt: new Date(Date.now() + HOUR).toISOString() }, { kind: "quota", resetAt: null }] as const) };
    this.note(`agent ${agent.taskId} exits: ${outcome.exit} ${"failure" in outcome ? outcome.failure!.kind : ""}`);
    agent.exit(outcome);
  }

  async step(): Promise<void> {
    const { r, engine } = this;
    const { decisions, rules } = engine;
    const who = (): Actor => r.pick([PEOPLE.jo, PEOPLE.jo, PEOPLE.kim, PEOPLE.ann, service("bot")]);
    const one = (sql: string) => {
      const ids = this.ids(sql);
      if (!ids.length) throw new CommandError("not_found", "there is none");
      return r.pick(ids);
    };
    const task = () => one(r.chance(0.8) ? "select id from tasks where finished_at is null" : "select id from tasks");
    const living = this.agents.filter((a) => a.alive);
    const steps: Array<[weight: number, what: () => unknown]> = [
      [ // as many tasks as get done
        this.ids("select id from tasks where finished_at is null").length < 12 ? 8 : 0,
        () => this.tryTo("create", () => engine.createTask({ goal: "g", agent: r.pick(["fake", "fake", "other"]), context: { provider: "test", ref: "x" }, writes: r.chance(0.2) ? [] : [...new Set([r.pick(this.dirs), ...(r.chance(0.2) ? [r.pick(this.dirs)] : [])])].map((directory) => ({ directory })), project: r.pick(["p", "q", undefined]), urgent: r.chance(0.1), ...(r.chance(0.2) ? { budget: { turns: r.int(1, 4) } } : {}) }, r.pick([PEOPLE.jo, PEOPLE.jo, PEOPLE.kim]))),
      ],
      [14, () => vi.advanceTimersByTimeAsync(r.pick([1, 5, 20, 20, 60, 600, 3600, 3600 * 9]) * SECOND)],
      [20, () => this.dispatcher.tick()],
      [living.length ? 24 : 0, () => this.agentActs(r.pick(living))],
      [this.open.length ? 20 : 0, () => this.open.splice(r.int(0, this.open.length - 1), 1)[0]!.answer(r.chance(0.8))],
      [
        12,
        () => {
          const d = engine.getDecision(one("select id from decisions order by id desc limit 6"));
          const by = r.chance(0.8) ? person(d.person) : who();
          const revision = r.chance(0.9) ? d.revision : d.revision - 1;
          const answer = r.pick([{ option: "1" }, { option: "1" }, { option: "1" }, { option: "2" }, { reject: true }]);
          const results = this.tryTo(`${by.id} answers ${d.id}@${revision} ${JSON.stringify(answer)}`, () => decisions.answer([{ decision: d.id, revision, ...answer }], by, r.pick([0, 0, 8, 60])));
          if (results?.[0]!.result === "answered" && (by.kind !== "person" || by.id !== d.person)) throw new Error(`BROKEN: ${by.id} answered for ${d.person}`);
        },
      ],
      [4, () => { const d = engine.getDecision(one("select id from decisions where answer is not null order by id desc limit 3")); return this.tryTo(`take back ${d.id}`, () => decisions.takeBack([{ decision: d.id, revision: r.chance(0.8) ? d.revision : d.revision - 1 }], person(d.person))); }],
      [3, () => { const d = engine.getDecision(one("select id from decisions where closed_at is null")); return this.tryTo(`snooze ${d.id}`, () => decisions.snooze([d.id], r.pick([{ until: new Date(Date.now() + HOUR).toISOString() }, { forTask: task() }, { check: { name: "test:it", args: { n: 1 } } }]), person(d.person))); }],
      [2, () => { const id = one("select id from decisions where closed_at is null"); return this.tryTo(`revise ${id}`, () => decisions.revise(id, r.pick([{ effect: "e" }, { person: r.pick(["jo", "kim"]) }]), who())); }],
      [this.ids("select id from rules where state = 'active'").length < 4 ? 8 : 1, () => this.tryTo("new rule", () => rules.create({ for: r.pick([{}, { project: "p" }]), class: "merge", targets: [r.pick(["web", "web", "docs/*", "*"])], conditions: { lines: { atMost: r.int(12, 20) } }, ...(r.chance(0.3) ? { maxUses: r.int(1, 2) } : {}), ...(r.chance(0.3) ? { expiresAt: new Date(Date.now() + r.int(1, 48) * HOUR).toISOString() } : {}) }, r.pick([PEOPLE.jo, PEOPLE.kim])))],
      [2, () => { const d = engine.getDecision(one("select id from decisions where answer is not null order by id desc limit 5")); return this.tryTo(`rule from ${d.id}`, () => rules.create({ fromDecision: d.id }, d.answer!.by)); }],
      [4, () => { const rule = rules.get(one("select id from rules")); return this.tryTo(`rule ${rule.id}`, () => (r.chance(0.3) ? rules.update(rule.id, { revision: rule.revision, targets: [r.pick(["web", "api", "docs/*"])] }, person(rule.person)) : rules.setState(rule.id, r.pick(["pause", "activate", "revoke"]), person(rule.person), rule.revision))); }],
      [5, () => { const text = `M${this.messages.size + 1}.`; const id = task(); const m = this.tryTo(`message ${text} to ${id}`, () => engine.message(id, text, r.pick([PEOPLE.jo, service("bot")]), r.pick([0, 8, 60]))); if (m) this.messages.set(m.id, text); }],
      [1, () => { const m = engine.getMessage(one("select id from messages order by id desc limit 5")); return this.tryTo(`cancel ${m.id}`, () => engine.cancelMessage(m.id, m.from)) && this.messages.delete(m.id); }],
      [3, () => { const id = task(); return this.tryTo(`take over ${id}`, () => engine.takeOver(id, r.pick(["now", "after_turn"]), PEOPLE.jo)); }],
      [4, () => { const id = one("select task_id id from waits where kind = 'takeover' and closed_at is null"); return this.tryTo(`hand back ${id}`, () => engine.handBack(id, "n", PEOPLE.jo)); }],
      [6, () => { const id = one("select task_id id from waits where kind = 'person' and closed_at is null"); return this.tryTo(`resume ${id}`, () => engine.resume(id, who())); }],
      [1, () => { const id = task(); return this.tryTo(`resume ${id}`, () => engine.resume(id, who())); }],
      [2, () => { const id = task(); return this.tryTo(`stop ${id}`, () => engine.stop(id, who())); }],
      [2, () => { const id = task(); return this.tryTo(`restart ${id}`, () => engine.restart(id, who())); }],
      [1, () => { const id = task(); return this.tryTo(`close ${id}`, () => engine.close(id, null, who())); }],
      [1, () => { const id = one("select id from tasks where finished_at is not null"); return this.tryTo(`reopen ${id}`, () => { const text = `M${this.messages.size + 1}.`; engine.reopen(id, text, who()); this.messages.set(this.ids("select max(id) id from messages")[0]!, text); }); }],
      // What a rule has answered hangs on a check for a moment. That is when things have to go wrong.
      [
        this.ids("select id from decisions where closed_at is null and json_extract(answer, '$.by.kind') = 'rule'").length ? 25 : 0,
        () => {
          const d = engine.getDecision(one("select id from decisions where closed_at is null and json_extract(answer, '$.by.kind') = 'rule'"));
          const rule = rules.get(Number(d.answer!.by.id));
          return r.pick([
            () => this.tryTo(`rule ${rule.id} of ${d.id} ends`, () => rules.setState(rule.id, r.pick(["pause", "revoke"]), person(rule.person))),
            () => this.tryTo(`rule ${rule.id} of ${d.id} is narrowed`, () => rules.update(rule.id, { revision: rule.revision, conditions: { lines: { atMost: 1 } } }, person(rule.person))),
            () => this.tryTo(`restart ${d.taskId}`, () => engine.restart(d.taskId, PEOPLE.jo)),
            () => this.tryTo(`take over ${d.taskId}`, () => engine.takeOver(d.taskId, "now", PEOPLE.jo)),
            () => this.open.splice(0).forEach(({ answer }) => answer(true)),
            () => this.open.splice(0).forEach(({ answer }) => answer(true)),
          ])();
        },
      ],
      [1, () => { const id = task(); return this.tryTo(`assign ${id}`, () => engine.assign(id, { agent: r.pick(["fake", "other"]) }, who())); }],
      [1, () => (engine.getPause() ? this.tryTo("unpause", () => engine.unpause(PEOPLE.jo)) : r.chance(0.3) && this.tryTo("pause", () => engine.pause("p", PEOPLE.jo)))],
      [1, () => this.crash()],
      [1, () => this.restart()],
    ];
    let at = r.next() * steps.reduce((sum, [weight]) => sum + weight, 0);
    const [, what] = steps.find(([weight]) => (at -= weight) < 0)!;
    try {
      await what();
    } catch (err) {
      // There was nothing to do it to.
      if (!(err instanceof CommandError || err instanceof Injected)) throw err;
    }
    await this.settle();
  }

  private async crash(): Promise<void> {
    this.note("CRASH");
    this.engine.dead = true;
    (this.dispatcher as unknown as { stopping: boolean }).stopping = true;
    this.open = [];
    if (this.r.chance(0.3)) await vi.advanceTimersByTimeAsync(this.r.int(1, 400) * 60 * SECOND);
    // An agent the server left behind may still have its say before it is ended.
    await this.start();
  }

  private async restart(): Promise<void> {
    this.note("RESTART");
    const stopped = this.dispatcher.stop();
    for (const agent of this.agents) if (agent.alive && agent.stop) agent.exit({ exit: "ok" });
    for (const { answer } of this.open.splice(0)) answer(true);
    await vi.advanceTimersByTimeAsync(31 * SECOND);
    await stopped;
    this.engine.dead = true;
    await this.start();
  }

  /** What has to hold at any time. */
  check(): void {
    const { engine } = this;
    if (this.trouble) throw new Error(`BROKEN: ${this.trouble}`);
    const none = (what: string, sql: string) => {
      const row = engine.one(sql);
      if (row) throw new Error(`BROKEN: ${what}: ${JSON.stringify(row)}`);
    };
    none("a waiting task has not exactly one wait", "select id, state from tasks t where (state = 'waiting') != (select count(*) from waits w where w.task_id = t.id and closed_at is null)");
    none("a running task has not exactly one turn", "select id, state from tasks t where (state = 'running') != (select count(*) from turns where task_id = t.id and ended_at is null)");
    none("a decision and its wait are not both open", "select d.id from decisions d where (d.closed_at is null) != exists (select 1 from waits w where w.decision_id = d.id and w.closed_at is null)");
    none("a finished task holds a checkout", "select t.id from tasks t join locks l on l.task_id = t.id where finished_at is not null");
    none("a checkout is kept for a task that has never worked there", "select l.path, l.task_id from locks l where used = 0 and admitted = 0");
    none("an answer without a time, or the other way round", "select id from decisions where closed_at is null and (answer is null) != (effective_at is null)");
    none("a rule was used more often than allowed", "select r.id from rules r where max_uses < (select count(*) from rule_uses u where u.rule_id = r.id)");
    none("a use of a rule that gave no answer", "select u.id, u.decision_id from rule_uses u join decisions d on d.id = u.decision_id where d.answer is null or json_extract(d.answer, '$.by.kind') != 'rule'");
    none("a message was lost with its turn", "select m.id, m.task_id from messages m join turns t on t.id = m.turn_id where m.state = 'delivered' and t.exit != 'ok'");
    none("a task is done although nobody has read a message", "select m.id, m.task_id from messages m join tasks t on t.id = m.task_id where m.state = 'queued' and t.state = 'done'");
    for (const agent of this.agents) {
      const turn = engine.getTurn(agent.turnId);
      if (agent.alive && turn.endedAt !== null) throw new Error(`BROKEN: turn ${turn.id} of task ${turn.taskId} is over, but its agent is alive`);
      if (turn.exit !== "ok") continue;
      for (const { text } of engine.all("select text from messages where turn_id = ?", turn.id)) if (!agent.brief.includes(text as string)) throw new Error(`BROKEN: turn ${turn.id} was never told ${text}`);
    }
    this.agents = this.agents.filter((a) => a.alive || this.engine.getTurn(a.turnId).endedAt === null || a.brief.includes("Q"));
  }

  /** What has to hold once everything that can start has been looked at. */
  checkReasons(): void {
    const { engine } = this;
    if (engine.getPause()) return;
    const inside = this.dispatcher as unknown as { slots: Map<number, unknown>; releasing: Set<number>; accounts: Map<number, unknown> };
    if (inside.slots.size >= 3) return;
    for (const task of engine.queue()) {
      if (inside.slots.has(task.id) || inside.releasing.has(task.id) || inside.accounts.has(task.id)) continue;
      if (task.blocked === null) throw new Error(`BROKEN: task ${task.id} does not start and does not say why`);
      const [, holder] = /^task (\d+) is working in/.exec(task.blocked) ?? [];
      if (holder && !engine.one("select 1 from locks where task_id = ?", Number(holder))) throw new Error(`BROKEN: task ${task.id} waits for task ${holder}, which works nowhere`);
    }
    for (const wait of engine.all("select id, kind, until from waits w where closed_at is null and until <= ? and not exists (select 1 from decisions d where d.id = w.decision_id and d.answer is not null)", engine.stamp())) throw new Error(`BROKEN: a deadline passed unnoticed: ${JSON.stringify(wait)}`);
  }

  /** From here on everybody does their part. Then everything has to come to an end, or something is stuck for ever. */
  async drain(): Promise<void> {
    const { engine } = this;
    this.chaos = 0;
    engine.run("update automations set enabled = 0");
    this.tryTo("unpause", () => engine.unpause(PEOPLE.jo));
    for (let round = 0; this.ids("select id from tasks where finished_at is null").length; round++) {
      if (round > 600) throw new Error(`BROKEN: still not finished: ${JSON.stringify(engine.all("select t.id, t.state, t.blocked, w.kind, w.reason, w.until from tasks t left join waits w on w.task_id = t.id and w.closed_at is null where finished_at is null"))}`);
      for (const { answer } of this.open.splice(0)) answer(true);
      await this.settle();
      for (const agent of this.agents.filter((a) => a.alive)) this.agentActs(agent, true);
      for (const wait of engine.all("select task_id, kind, decision_id from waits where closed_at is null")) {
        const id = wait.task_id as number;
        if (wait.kind === "person") this.tryTo(`resume ${id}`, () => engine.resume(id, PEOPLE.jo));
        if (wait.kind === "takeover") this.tryTo(`hand back ${id}`, () => engine.handBack(id, "n", PEOPLE.jo));
        if (wait.kind === "decision") {
          const d = engine.getDecision(wait.decision_id as number);
          this.tryTo(`answer ${d.id}`, () => engine.decisions.answer([{ decision: d.id, revision: d.revision, option: "1" }], person(d.person), 0));
        }
      }
      await this.settle();
      for (const { answer } of this.open.splice(0)) answer(true);
      await this.settle();
      await vi.advanceTimersByTimeAsync(10 * 60 * SECOND);
      this.dispatcher.tick();
      await this.settle();
      this.check();
    }
  }

  /** What must not have been lost on the way. */
  checkNothingLost(servedUntil: number): void {
    const { engine } = this;
    const state = (taskId: number) => engine.getTask(taskId).state;
    const read = (taskId: number, text: string) => this.agents.some((a) => a.taskId === taskId && a.brief.includes(text) && engine.getTurn(a.turnId).exit === "ok");
    for (const [id, text] of this.messages) {
      const m = engine.getMessage(id);
      if (m.state !== "delivered" && state(m.taskId) !== "closed") throw new Error(`BROKEN: message ${text} is ${m.state}`);
    }
    for (const [id, question] of this.answered) {
      const { taskId } = engine.getDecision(id);
      if (state(taskId) !== "closed" && !read(taskId, `Question: ${question}`)) throw new Error(`BROKEN: no turn of task ${taskId} was told the answer to ${question}`);
    }
    for (const a of this.automations.list()) {
      const schedule = parseCron(a.schedule);
      let due = 0;
      for (let minute = Math.floor(Date.parse(a.createdAt) / 60_000) + 1; minute <= servedUntil; minute++) if (isDue(schedule, new Date(minute * 60_000), a.timezone)) due++;
      const runs = engine.all("select outcome, missed from automation_runs where automation_id = ?", a.id);
      const recorded = runs.reduce((sum, r) => sum + 1 + (r.missed as number), 0);
      if (recorded !== due) throw new Error(`BROKEN: automation ${a.id} was due ${due} times, ${recorded} are recorded`);
      if (runs.some((r) => r.outcome === "due" || r.outcome === "running")) throw new Error(`BROKEN: a run of automation ${a.id} never happened`);
    }
  }
}

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now: Date.parse("2026-03-27T12:00:00Z") }));
afterEach(() => void vi.useRealTimers());

describe("whatever happens, in whatever order", () => {
  it.each(SEEDS)("one writer per checkout, no effect without a permission, nothing lost, nothing stuck in silence (%i)", async (seed) => {
    const world = new World(seed);
    try {
      await world.start();
      world.crons.forEach((schedule, i) => {
        for (let made = false; !made; ) made = !!world.tryTo("new automation", () => world.automations.create({ schedule, timezone: "Europe/Vienna", goal: "look", agent: "fake", context: { provider: "test", ref: "x" }, writes: i ? [] : [{ directory: world.dirs[3]! }] }, PEOPLE.jo));
      });
      for (let i = 0; i < STEPS; i++) {
        await world.step();
        world.check();
        if (i % 10 === 0) {
          world.dispatcher.tick();
          await world.settle();
          world.dispatcher.tick();
          world.check();
          if (!world.log.at(-1)!.includes("the database takes no writes") && !world.log.at(-2)!.includes("the database takes no writes")) world.checkReasons();
        }
      }
      world.chaos = 0;
      world.dispatcher.tick();
      const servedUntil = Math.floor(Date.now() / 60_000);
      await world.settle();
      await world.drain();
      world.checkNothingLost(servedUntil);
    } catch (err) {
      throw new Error(`seed ${seed}: ${(err as Error).message}\n${world.log.slice(-40).join("\n")}`, { cause: err });
    }
    expect(world.engine.one("select count(*) n from turns")!.n).toBeGreaterThan(10); // it was not all refusals
  }, 60_000);
});
