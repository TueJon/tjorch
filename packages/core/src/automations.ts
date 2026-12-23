import { execFile } from "node:child_process";
import { assertTimeZone, cronMatches, parseCron } from "./cron.js";
import { TJORCH } from "./actors.js";
import { canonicalDirectory, type Engine } from "./engine.js";
import { rowToAutomation, type Row } from "./rows.js";
import { CommandError, type Actor, type Automation, type AutomationOutcome, type AutomationRun, type NewAutomation } from "./types.js";

export interface AutomationsOptions {
  now?: () => Date;
  /** A probe that runs longer than this counts as failed. Default 300. */
  probeTimeoutSeconds?: number;
}

/** Exit code with which a probe says "I found something; start an agent". */
const FINDING = 10;
const MAX_OUTPUT = 16_000;

interface ProbeResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Schedules that create ordinary tasks. An automation may name a probe: a program that runs first
 * and decides whether an agent is needed at all. Exit 0 means nothing to do, exit 10 means a
 * finding (what the probe printed becomes part of the task's goal), anything else is a failed run.
 * One failed run is only recorded; the second in a row marks the automation as broken.
 */
export class Automations {
  private readonly now: () => Date;
  /** The run in progress, per automation. */
  private active = new Map<number, { slot: string; done: Promise<void> }>();

  constructor(private readonly engine: Engine, private readonly options: AutomationsOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /** Automations are managed by people: a probe is a program that runs with the server's rights. */
  private change<T>(id: number | null, by: Actor, what: string, command: () => T): T {
    if (by.kind !== "person") throw new CommandError("forbidden", "only a person can change automations");
    return this.engine.tx(() => {
      const result = command();
      this.engine.emit(null, null, by, "automation.changed", { automationId: id ?? (result as Automation).id, change: what });
      return result;
    });
  }

  create(input: NewAutomation, by: Actor): Automation {
    return this.change(null, by, "created", () => {
      const a = this.validate(input);
      const res = this.engine.run(
        `insert into automations (title, schedule, timezone, goal, agent, provider, workspace, probe, purpose, scope, questions_per_month, person, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        a.title, a.schedule, a.timezone, a.goal, a.agent, a.provider, a.workspace, a.probe ? JSON.stringify(a.probe) : null, a.purpose, a.scope, a.questionsPerMonth, a.person || by.id, this.engine.stamp(),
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
      const a = this.validate({ ...current, ...Object.fromEntries(Object.entries(patch).filter(([key, value]) => key !== "revision" && value !== undefined)) });
      this.engine.run(
        "update automations set title = ?, schedule = ?, timezone = ?, goal = ?, agent = ?, provider = ?, workspace = ?, probe = ?, purpose = ?, scope = ?, questions_per_month = ?, person = ?, revision = revision + 1 where id = ?",
        a.title, a.schedule, a.timezone, a.goal, a.agent, a.provider, a.workspace, a.probe ? JSON.stringify(a.probe) : null, a.purpose, a.scope, a.questionsPerMonth, a.person, id,
      );
      return this.get(id);
    });
  }

  private validate(input: NewAutomation): Required<NewAutomation> {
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
    if (!input.agent?.trim()) fail("agent must not be empty");
    if (input.probe != null && (!Array.isArray(input.probe) || input.probe.length === 0 || input.probe.some((part) => typeof part !== "string" || !part))) {
      fail('probe must be a program and its arguments, e.g. ["./check.sh", "--quick"]');
    }
    if (input.questionsPerMonth != null && (!Number.isInteger(input.questionsPerMonth) || input.questionsPerMonth < 0)) fail("questionsPerMonth must be a whole number, 0 or more");
    const provider = input.provider ?? "directory";
    const text = (value: string | null | undefined) => value?.trim() || null;
    return {
      title: input.title?.trim() || input.goal.trim().split("\n")[0]!.slice(0, 80),
      schedule: input.schedule.trim(),
      timezone: text(input.timezone),
      goal: input.goal,
      agent: input.agent,
      provider,
      // A directory that does not exist is refused now, not at three in the morning.
      workspace: provider === "directory" ? canonicalDirectory(input.workspace) : input.workspace,
      probe: input.probe ?? null,
      purpose: text(input.purpose),
      scope: text(input.scope),
      questionsPerMonth: input.questionsPerMonth ?? null,
      person: input.person?.trim() ?? "",
    };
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
      this.engine.run("delete from automations where id = ?", id);
    });
  }

  /** The automation with its run history (newest first) and the questions its tasks asked this month. */
  detail(id: number, limit = 50): { automation: Automation; runs: AutomationRun[]; questionsThisMonth: number } {
    const automation = this.get(id);
    const runs = this.engine.all("select * from automation_runs where automation_id = ? order by id desc limit ?", id, limit).map((r) => this.rowToRun(r));
    return { automation, runs, questionsThisMonth: this.engine.decisions.askedThisMonth(id) };
  }

  private rowToRun(r: Row): AutomationRun {
    const taskId = (r.task_id as number | null) ?? null;
    const task = taskId === null ? null : this.engine.getTask(taskId);
    return {
      id: r.id as number,
      automationId: r.automation_id as number,
      slot: r.slot as string,
      at: r.at as string,
      outcome: r.outcome as AutomationOutcome,
      exitCode: (r.exit_code as number | null) ?? null,
      output: (r.output as string | null) ?? null,
      taskId,
      task: task && { state: task.state, result: task.result },
      // What the run cost: the task it created and everything created from that.
      cost: taskId === null ? { turns: 0, tokens: 0 } : this.engine.subtreeUsage(taskId),
    };
  }

  /**
   * Runs an automation now, outside its schedule. `slot` names the run; asking for the same slot
   * again returns the run that exists, and waits for it if it is still going on.
   */
  async run(id: number, by: Actor, slot = `manual:${this.engine.stamp()}`): Promise<AutomationRun> {
    const automation = this.get(id);
    const row = this.engine.one("select id from automation_runs where automation_id = ? and slot = ?", id, slot);
    if (!row) return this.start(automation, slot, by);
    const active = this.active.get(id);
    if (active?.slot === slot) await active.done;
    return this.getRun(row.id as number);
  }

  /**
   * Starts a run for every enabled automation whose schedule matches the current minute. The minute
   * is claimed before anything else happens, so it is served once, also across restarts. Minutes the
   * server was not running are skipped. Returns at once; probes run in the background.
   */
  runDue(): void {
    const now = this.now();
    const slot = now.toISOString().slice(0, 16);
    for (const automation of this.list()) {
      try {
        if (!automation.enabled || automation.lastSlot === slot || !cronMatches(automation.schedule, now, automation.timezone)) continue;
        this.engine.run("update automations set last_slot = ? where id = ?", slot, automation.id);
        this.start(automation, slot, TJORCH).catch(() => {});
      } catch {
        // One automation that cannot be read or claimed must not keep the others, or the dispatcher, from working.
      }
    }
  }

  /** Runs that a stopped server left unfinished did not happen. Called once before the first tick. */
  recover(): void {
    this.engine.run("update automation_runs set outcome = 'error', output = 'the server stopped during this run' where outcome = 'running'");
  }

  /** Resolves when no run is in progress. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.active.size) await Promise.all([...this.active.values()].map((a) => a.done));
  }

  private getRun(id: number): AutomationRun {
    return this.rowToRun(this.engine.one("select * from automation_runs where id = ?", id)!);
  }

  /** One run per automation at a time: a slow probe that overlaps with the next run would report the same finding twice. */
  private async start(a: Automation, slot: string, by: Actor): Promise<AutomationRun> {
    const busy = this.active.get(a.id);
    // The row comes first. From here on the slot is taken, whatever happens to the probe or the server.
    const id = Number(this.engine.run("insert into automation_runs (automation_id, slot, at, outcome) values (?, ?, ?, 'running')", a.id, slot, this.engine.stamp()).lastInsertRowid);
    if (busy) return this.finish(a, id, by, "skipped", { output: "the run before is still going on" });
    const run = this.execute(a, id, by).finally(() => this.active.delete(a.id));
    this.active.set(a.id, { slot, done: run.then(() => {}, () => {}) });
    return run;
  }

  private async execute(a: Automation, runId: number, by: Actor): Promise<AutomationRun> {
    // A run while the previous one's task is still at work would only pile up the same finding.
    const last = this.engine.one("select task_id from automation_runs where automation_id = ? and task_id is not null order by id desc limit 1", a.id);
    if (last && this.engine.getTask(last.task_id as number).finishedAt === null) return this.finish(a, runId, by, "skipped", { output: `task ${last.task_id} of the previous run is not done yet` });
    let finding = "";
    let probe: ProbeResult | null = null;
    if (a.probe) {
      probe = await this.probe(a);
      if (probe.code === 0) return this.finish(a, runId, by, "quiet", { exitCode: 0 });
      if (probe.code !== FINDING) return this.finish(a, runId, by, "error", { exitCode: probe.code, output: (probe.stderr.trim() || probe.stdout.trim() || "the probe printed nothing").slice(-MAX_OUTPUT) });
      finding = probe.stdout.trim().slice(0, MAX_OUTPUT);
    }
    return this.finish(a, runId, by, probe ? "finding" : "task", { exitCode: probe?.code ?? null, output: finding || null, goal: finding ? `${a.goal}\n\n## Finding\nThe probe of this automation reported:\n${finding}` : a.goal });
  }

  /** Runs the probe without a shell, in the workspace when that is a directory. Never rejects. */
  private probe(a: Automation): Promise<ProbeResult> {
    return new Promise((resolve) => {
      const [command, ...args] = a.probe!;
      execFile(command!, args, { cwd: a.provider === "directory" ? a.workspace : undefined, timeout: (this.options.probeTimeoutSeconds ?? 300) * 1000, maxBuffer: 4_000_000 }, (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr });
        const code = typeof err.code === "number" ? err.code : null;
        resolve({ code, stdout, stderr: code === null ? `${stderr}\n${err.killed ? "the probe was stopped: it ran too long or printed too much" : err.message}` : stderr });
      });
    });
  }

  /** Closes the run, creates its task if it has one, and keeps the automation's error state, in one transaction. */
  private finish(a: Automation, runId: number, by: Actor, outcome: AutomationOutcome, r: { exitCode?: number | null; output?: string | null; goal?: string }): AutomationRun {
    const { engine } = this;
    return engine.tx(() => {
      let taskId: number | null = null;
      let output = r.output ?? null;
      if (r.goal !== undefined) {
        try {
          taskId = engine.createTask({ title: a.title, goal: r.goal, agent: a.agent, provider: a.provider, workspace: a.workspace, automationId: a.id, person: a.person }, by).id;
        } catch (err) {
          outcome = "error";
          output = `the task could not be created: ${(err as Error).message}`;
        }
      }
      const previous = engine.one("select outcome from automation_runs where automation_id = ? and outcome not in ('skipped', 'running') order by id desc limit 1", a.id);
      engine.run("update automation_runs set outcome = ?, exit_code = ?, output = ?, task_id = ? where id = ?", outcome, r.exitCode ?? null, output, taskId, runId);
      if (outcome === "error" && previous?.outcome === "error" && a.error === null) {
        // Once is a hiccup and stays in the history. Twice in a row is a broken automation, and a person hears of it.
        engine.run("update automations set error = ? where id = ?", JSON.stringify({ since: engine.stamp(), text: output ?? "" }), a.id);
        engine.emit(null, null, TJORCH, "automation.error", { automationId: a.id, title: a.title, text: output ?? "" });
      } else if (outcome !== "error" && outcome !== "skipped" && a.error !== null) {
        engine.run("update automations set error = null where id = ?", a.id);
      }
      engine.emit(taskId, null, by, "automation.run", { automationId: a.id, runId, outcome });
      return this.getRun(runId);
    });
  }
}
