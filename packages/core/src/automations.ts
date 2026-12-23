import { execFile } from "node:child_process";
import { assertTimeZone, isDue, parseCron } from "./cron.js";
import { TJORCH } from "./actors.js";
import { normalizeWrites } from "./checkouts.js";
import type { Engine } from "./engine.js";
import { Findings, parseReports, type Report } from "./findings.js";
import { inSpaces, page, type PageRequest } from "./lists.js";
import { rowToAutomation, rowToTask, type Row } from "./rows.js";
import { CommandError, type Actor, type Automation, type AutomationOutcome, type AutomationRun, type AutomationSummary, type Finding, type NewAutomation, type Page } from "./types.js";

export interface AutomationsOptions {
  now?: () => Date;
  /** A probe that runs longer than this counts as failed. Default 300. */
  probeTimeoutSeconds?: number;
  /** Tasks one run may create; further findings wait for the next run. Default 10. */
  tasksPerRun?: number;
}

const MAX_OUTPUT = 16_000;
/** How far back missed runs are looked for after a time without the server: far enough for a monthly one. */
const LOOK_BACK_MINUTES = 62 * 24 * 60;

/**
 * Schedules that create ordinary tasks. An automation may name a probe: a program that runs first
 * and decides whether an agent is needed at all. It prints one JSON line per finding, and each new
 * finding gets a task of its own; see `Findings`. An exit code other than 0 is a failed run: one is
 * only recorded, the second in a row marks the automation as broken.
 */
export class Automations {
  private readonly now: () => Date;
  /** The run in progress, per automation. */
  private active = new Map<number, { id: number; slot: string; done: Promise<void> }>();

  readonly findings: Findings;

  constructor(private readonly engine: Engine, private readonly options: AutomationsOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.findings = new Findings(engine);
  }

  /**
   * Automations are managed by people: a probe is a program that runs with the server's rights. What
   * one may do without asking, by its scope or by rules, has been allowed by the person it works for;
   * so nobody else but the operator changes what it does.
   */
  private change<T>(id: number | null, by: Actor, what: string, command: () => T): T {
    if (by.kind !== "person") throw new CommandError("forbidden", "only a person can change automations");
    return this.engine.tx(() => {
      const owner = id === null ? by.id : this.get(id).person;
      if (owner !== by.id && by.id !== this.engine.operator) throw new CommandError("forbidden", `automation ${id} works for ${owner}, who alone can change it, or the operator`);
      const result = command();
      const changed = id ?? (result as Automation).id;
      this.engine.emit(null, null, by, "automation.changed", { automationId: changed, space: this.spaceOf(changed), change: what });
      return result;
    });
  }

  create(input: NewAutomation, by: Actor): Automation {
    return this.change(null, by, "created", () => {
      const a = this.validate(input, by);
      const res = this.engine.run(
        `insert into automations (title, schedule, timezone, goal, agent, space_id, docks, writes, probe, purpose, scope, questions_per_month, remind_after_hours, catch_up_minutes, project, person, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        a.title, a.schedule, a.timezone, a.goal, a.agent, a.space, JSON.stringify(a.docks), JSON.stringify(a.writes), a.probe ? JSON.stringify(a.probe) : null, a.purpose, a.scope, a.questionsPerMonth, a.remindAfterHours, a.catchUpMinutes, a.project, a.person, this.engine.stamp(),
      );
      return this.get(Number(res.lastInsertRowid));
    });
  }

  /** Changes an automation. `revision` is the one the edit was based on; an edit of an older state is refused. */
  update(id: number, patch: Partial<NewAutomation> & { revision: number }, by: Actor): Automation {
    return this.change(id, by, "updated", () => {
      const current = this.get(id);
      if (patch.revision !== current.revision) throw new CommandError("conflict", `automation ${id} was changed meanwhile (it is at revision ${current.revision}); load it again`);
      // Fields the patch does not name keep their value, the time zone included.
      const a = this.validate({ ...current, ...Object.fromEntries(Object.entries(patch).filter(([key, value]) => key !== "revision" && value !== undefined)) }, by);
      this.engine.run(
        "update automations set title = ?, schedule = ?, timezone = ?, goal = ?, agent = ?, space_id = ?, docks = ?, writes = ?, probe = ?, purpose = ?, scope = ?, questions_per_month = ?, remind_after_hours = ?, catch_up_minutes = ?, project = ?, person = ?, revision = revision + 1 where id = ?",
        a.title, a.schedule, a.timezone, a.goal, a.agent, a.space, JSON.stringify(a.docks), JSON.stringify(a.writes), a.probe ? JSON.stringify(a.probe) : null, a.purpose, a.scope, a.questionsPerMonth, a.remindAfterHours, a.catchUpMinutes, a.project, a.person, id,
      );
      return this.get(id);
    });
  }

  private validate(input: NewAutomation, by: Actor) {
    const fail = (message: string): never => {
      throw new CommandError("invalid_input", message);
    };
    try {
      parseCron(input.schedule ?? "");
      if (input.timezone) assertTimeZone(input.timezone);
    } catch (err) {
      fail((err as Error).message);
    }
    if (!input.goal?.trim()) fail("goal must not be empty");
    const space = this.engine.spaceFor(input.space, by);
    this.engine.spaces.reach(space, input.docks);
    if (input.probe != null && (!Array.isArray(input.probe) || input.probe.length === 0 || input.probe.some((part) => typeof part !== "string" || !part))) {
      fail('probe must be a program and its arguments, e.g. ["./check.sh", "--quick"]');
    }
    if (input.questionsPerMonth != null && (!Number.isInteger(input.questionsPerMonth) || input.questionsPerMonth < 0)) fail("questionsPerMonth must be a whole number, 0 or more");
    for (const name of ["remindAfterHours", "catchUpMinutes"] as const) if (input[name] !== undefined && !(input[name] >= 0)) fail(`${name} must be a number, 0 or more`);
    const text = (value: string | null | undefined) => value?.trim() || null;
    return {
      title: input.title?.trim() || input.goal.trim().split("\n")[0]!.slice(0, 80),
      schedule: input.schedule.trim(),
      timezone: text(input.timezone),
      goal: input.goal,
      agent: this.engine.agentFor(space, input).agent,
      space: space.id,
      docks: input.docks ?? [],
      writes: normalizeWrites(input.writes, this.engine.spaces.directoryOf(space.dock)), // a directory that does not exist is refused now, not at three in the morning
      probe: input.probe ?? null,
      purpose: text(input.purpose),
      scope: text(input.scope),
      questionsPerMonth: input.questionsPerMonth ?? null,
      remindAfterHours: input.remindAfterHours ?? 168,
      catchUpMinutes: input.catchUpMinutes ?? 60,
      project: text(input.project),
      person: this.engine.spaces.member(space, input.person?.trim() || by.id),
    };
  }

  /** The space of an automation, or null when it is gone. */
  spaceOf(id: number): string | null {
    return (this.engine.one("select space_id from automations where id = ?", id)?.space_id as string | undefined) ?? null;
  }

  get(id: number): Automation {
    const row = this.engine.one("select * from automations where id = ?", id);
    if (!row) throw new CommandError("not_found", `automation ${id} does not exist`);
    return rowToAutomation(row);
  }

  list(): Automation[] {
    return this.engine.all("select * from automations order by id").map(rowToAutomation);
  }

  setEnabled(id: number, enabled: boolean, by: Actor): Automation {
    return this.change(id, by, enabled ? "enabled" : "disabled", () => {
      this.get(id);
      this.engine.run("update automations set enabled = ?, revision = revision + 1 where id = ?", enabled ? 1 : 0, id);
      return this.get(id);
    });
  }

  /** Its tasks go on without it. */
  remove(id: number, by: Actor): void {
    this.change(id, by, "removed", () => {
      this.get(id);
      this.engine.rules.revokeFor(id);
      this.engine.run("delete from automations where id = ?", id);
    });
  }

  /** The automation with its latest runs, its findings and the questions its tasks asked this month. */
  detail(id: number): { automation: Automation; runs: Page<AutomationRun>; findings: Finding[]; questionsThisMonth: number } {
    const automation = this.get(id);
    return { automation, runs: this.runs(id, { limit: 20 }), findings: this.findings.page(automation, { limit: 50 }).items, questionsThisMonth: this.engine.decisions.askedThisMonth(id) };
  }

  /** The runs, newest first. */
  runs(id: number, request: PageRequest = {}): Page<AutomationRun> {
    return page(this.engine, { select: "select * from automation_runs", where: [["automation_id = ?", id]], order: ["id"], row: (r) => this.rowToRun(r) }, request);
  }

  /** Automations as clients list them, each with its last run. */
  page(filter: { person?: string; spaces?: string[] }, request: PageRequest): Page<AutomationSummary> {
    return page(
      this.engine,
      {
        select: "select * from automations",
        where: [filter.person !== undefined && ["person = ?", filter.person], inSpaces("space_id", filter.spaces)],
        order: ["id"],
        row: (r) => ({ ...rowToAutomation(r), lastRun: this.runs(r.id as number, { limit: 1 }).items[0] ?? null, questionsThisMonth: this.engine.decisions.askedThisMonth(r.id as number) }),
      },
      request,
    );
  }

  private rowToRun(r: Row): AutomationRun {
    const tasks = this.engine.all("select * from tasks where run_id = ? order by id", r.id as number).map(rowToTask);
    // What the run cost: the tasks it created and everything created from those.
    const cost = tasks.map((t) => this.engine.subtreeUsage(t.id)).reduce((sum, c) => ({ turns: sum.turns + c.turns, tokens: sum.tokens + c.tokens }), { turns: 0, tokens: 0 });
    return {
      id: r.id as number,
      automationId: r.automation_id as number,
      slot: r.slot as string,
      at: r.at as string,
      outcome: r.outcome as AutomationOutcome,
      missedBefore: r.missed as number,
      reported: (r.reported as number | null) ?? null,
      output: (r.output as string | null) ?? null,
      tasks: tasks.map(({ id, title, state, result }) => ({ id, title, state, result })),
      cost,
    };
  }

  /**
   * Runs an automation now, outside its schedule. `slot` names the run; asking for the same slot
   * again returns the run that exists, and waits for it if it is still going on.
   */
  async run(id: number, by: Actor, slot = `manual:${this.engine.stamp()}`): Promise<AutomationRun> {
    const automation = this.get(id);
    const row = this.engine.one("select id from automation_runs where automation_id = ? and slot = ?", id, slot);
    // The row comes first. From here on the slot is taken, whatever happens to the probe or the server.
    if (!row) return this.start(automation, Number(this.engine.run("insert into automation_runs (automation_id, slot, at, outcome) values (?, ?, ?, 'due')", id, slot, this.engine.stamp()).lastInsertRowid), slot, by);
    const active = this.active.get(id);
    if (active?.slot === slot) await active.done;
    return this.getRun(row.id as number);
  }

  /**
   * Serves the schedules, each minute once, also across restarts: which runs are due is stored
   * together with how far the clock has been read, so that none can get lost between the two. Then
   * starts what is due. Of the runs an automation has missed only the last one counts; it is made up
   * for within `catchUpMinutes` and otherwise recorded as missed. Returns at once; probes run in the
   * background.
   */
  runDue(): void {
    const minute = Math.floor(this.now().getTime() / 60_000);
    const seen = this.engine.one("select value from meta where key = 'schedule'")?.value as number | undefined;
    if (seen !== minute) {
      this.engine.tx(() => {
        // Ahead of the clock means that it was set back. A minute that is read twice finds its run there already.
        const from = seen === undefined || seen > minute ? minute : seen + 1;
        for (const a of this.list()) if (a.enabled) this.noteDue(a, from, minute);
        this.engine.run("insert into meta (key, value) values ('schedule', ?) on conflict (key) do update set value = excluded.value", minute);
      });
    }
    this.startDue();
  }

  /** Records the last run of an automation that was due from one minute to another. */
  private noteDue(a: Automation, from: number, to: number): void {
    let schedule: ReturnType<typeof parseCron>;
    try {
      schedule = parseCron(a.schedule);
    } catch {
      return; // it was checked when it was stored; what cannot be read must not keep the others from their time
    }
    const created = Math.floor(Date.parse(a.createdAt) / 60_000);
    let last: number | null = null;
    let count = 0;
    for (let m = to; m >= Math.max(from, created + 1, to - LOOK_BACK_MINUTES); m--) {
      if (!isDue(schedule, new Date(m * 60_000), a.timezone)) continue;
      last ??= m;
      count++;
    }
    if (last === null) return;
    this.engine.run("insert or ignore into automation_runs (automation_id, slot, at, outcome, missed) values (?, ?, ?, 'due', ?)", a.id, new Date(last * 60_000).toISOString().slice(0, 16), this.engine.stamp(), count - 1);
  }

  /** Starts the runs that are due. One that was cut off, by the end of the server or a database that took no writes, happens once more. */
  private startDue(): void {
    const going = [...this.active.values()].map((a) => a.id);
    for (const r of this.engine.all("select id, automation_id, slot, attempts, outcome from automation_runs where outcome in ('due', 'running') order by id")) {
      const id = r.id as number;
      if (going.includes(id)) continue;
      const a = this.get(r.automation_id as number);
      const slot = r.slot as string;
      const late = this.now().getTime() - Date.parse(`${slot}Z`) > a.catchUpMinutes * 60_000 + 60_000;
      if (r.outcome === "running" && (slot.startsWith("manual:") || (r.attempts as number) > 1)) this.finish(a, id, TJORCH, "error", { output: "the server stopped during this run" });
      else if (late) this.missed(a, id, slot);
      else this.start(a, id, slot, TJORCH).catch(() => {}); // it is still there and is tried again
    }
  }

  private missed(a: Automation, runId: number, slot: string): void {
    this.engine.tx(() => {
      this.engine.run("update automation_runs set outcome = 'missed', output = 'the server was not running' where id = ?", runId);
      this.engine.emit(null, null, TJORCH, "automation.missed", { automationId: a.id, space: a.space, slot });
    });
  }

  /** Resolves when no run is in progress. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.active.size) await Promise.all([...this.active.values()].map((a) => a.done));
  }

  private getRun(id: number): AutomationRun {
    return this.rowToRun(this.engine.one("select * from automation_runs where id = ?", id)!);
  }

  /** One run per automation at a time: a slow probe that overlaps with the next run would report the same finding twice. */
  private async start(a: Automation, id: number, slot: string, by: Actor): Promise<AutomationRun> {
    if (this.active.has(a.id)) return this.finish(a, id, by, "skipped", { output: "the run before is still going on" });
    this.engine.run("update automation_runs set outcome = 'running', attempts = attempts + 1 where id = ?", id);
    const run = this.execute(a, id, by).finally(() => this.active.delete(a.id));
    this.active.set(a.id, { id, slot, done: run.then(() => {}, () => {}) });
    return run;
  }

  private async execute(a: Automation, runId: number, by: Actor): Promise<AutomationRun> {
    if (!a.probe) {
      // Without a probe nothing tells one run's work from the next one's. A run while the last task is still at work would only pile up.
      const last = this.engine.one("select id from tasks where automation_id = ? and run_id is not null and finished_at is null limit 1", a.id);
      if (last) return this.finish(a, runId, by, "skipped", { output: `task ${last.id} of an earlier run is not finished yet` });
      return this.finish(a, runId, by, "task", {});
    }
    const probe = await this.probe(a);
    if (probe.error !== null) return this.finish(a, runId, by, "error", { output: probe.error.slice(-MAX_OUTPUT) });
    let reports: Report[];
    try {
      reports = parseReports(probe.stdout);
    } catch (err) {
      return this.finish(a, runId, by, "error", { output: (err as Error).message });
    }
    return this.finish(a, runId, by, "quiet", { reports });
  }

  /** Runs the probe without a shell, in the entry dock. Never rejects. */
  private probe(a: Automation): Promise<{ stdout: string; error: string | null }> {
    return new Promise((resolve) => {
      const [command, ...args] = a.probe!;
      execFile(command!, args, { cwd: this.engine.docks.find(this.engine.spaces.get(a.space).dock)?.directory, timeout: (this.options.probeTimeoutSeconds ?? 300) * 1000, maxBuffer: 4_000_000 }, (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, error: null });
        const said = stderr.trim() || stdout.trim() || "the probe printed nothing";
        resolve({ stdout, error: typeof err.code === "number" ? `exit code ${err.code}: ${said}` : err.killed ? "the probe was stopped: it ran too long or printed too much" : err.message });
      });
    });
  }

  /** Closes the run, creates its tasks, and keeps the automation's error state, in one transaction. */
  private finish(a: Automation, runId: number, by: Actor, outcome: AutomationOutcome, r: { output?: string; reports?: Report[] }): AutomationRun {
    const { engine } = this;
    return engine.tx(() => {
      let output = r.output ?? null;
      const create = (title: string, goal: string) => engine.createTask({ title, goal, agent: a.agent, space: a.space, docks: a.docks, writes: a.writes, automationId: a.id, runId, project: a.project, person: a.person }, by).id;
      try {
        if (outcome === "task") create(a.title, a.goal);
        if (r.reports) {
          const due = this.findings.look(a, r.reports);
          const now = due.slice(0, this.options.tasksPerRun ?? 10);
          for (const finding of now) this.findings.handOver(finding, create(finding.title, `${a.goal}\n\n## Finding\n${finding.title}\n${finding.body}\n\nThe probe of this automation reports it under the key ${finding.key}, since ${finding.since}.`));
          if (now.length) outcome = "finding";
          if (due.length > now.length) output = `${due.length - now.length} more findings wait for the next run; one run creates at most ${now.length} tasks`;
        }
      } catch (err) {
        outcome = "error";
        output = `the task could not be created: ${(err as Error).message}`;
      }
      const previous = engine.one("select outcome from automation_runs where automation_id = ? and outcome not in ('skipped', 'missed', 'running', 'due') order by id desc limit 1", a.id);
      engine.run("update automation_runs set outcome = ?, reported = ?, output = ? where id = ?", outcome, r.reports?.length ?? null, output, runId);
      if (outcome === "error" && previous?.outcome === "error" && a.error === null) {
        // Once is a hiccup and stays in the history. Twice in a row is a broken automation, and a person hears of it.
        engine.run("update automations set error = ? where id = ?", JSON.stringify({ since: engine.stamp(), text: output ?? "" }), a.id);
        engine.emit(null, null, TJORCH, "automation.error", { automationId: a.id, space: a.space, title: a.title, text: output ?? "" });
      } else if (outcome !== "error" && outcome !== "skipped" && a.error !== null) {
        engine.run("update automations set error = null where id = ?", a.id);
      }
      engine.emit(null, null, by, "automation.run", { automationId: a.id, space: a.space, runId, outcome });
      return this.getRun(runId);
    });
  }
}
