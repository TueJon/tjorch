import { execFile } from "node:child_process";
import { assertTimeZone, cronMatches, parseCron } from "./cron.js";
import { canonicalDirectory, type Engine } from "./engine.js";
import { rowToAutomation, type Row } from "./rows.js";
import { CommandError, type Automation, type AutomationOutcome, type AutomationRun, type NewAutomation } from "./types.js";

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

  create(input: NewAutomation): Automation {
    const a = this.validate(input);
    const res = this.engine.db
      .prepare(
        `insert into automations (title, schedule, timezone, goal, agent, provider, workspace, probe, purpose, scope, questions_per_month, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(a.title, a.schedule, a.timezone, a.goal, a.agent, a.provider, a.workspace, a.probe ? JSON.stringify(a.probe) : null, a.purpose, a.scope, a.questionsPerMonth, this.engine.stamp());
    return this.get(Number(res.lastInsertRowid));
  }

  /** Changes an automation. `revision` is the one the edit was based on; an edit of an older state is refused. */
  update(id: number, patch: Partial<NewAutomation> & { revision: number }): Automation {
    return this.engine.tx(() => {
      const current = this.get(id);
      if (patch.revision !== current.revision) throw new CommandError("conflict", `automation ${id} was changed meanwhile (it is at revision ${current.revision}); load it again`);
      // Fields the patch does not name keep their value, the time zone included.
      const a = this.validate({ ...current, ...Object.fromEntries(Object.entries(patch).filter(([key, value]) => key !== "revision" && value !== undefined)) });
      this.engine.db
        .prepare("update automations set title = ?, schedule = ?, timezone = ?, goal = ?, agent = ?, provider = ?, workspace = ?, probe = ?, purpose = ?, scope = ?, questions_per_month = ?, revision = revision + 1 where id = ?")
        .run(a.title, a.schedule, a.timezone, a.goal, a.agent, a.provider, a.workspace, a.probe ? JSON.stringify(a.probe) : null, a.purpose, a.scope, a.questionsPerMonth, id);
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
    };
  }

  get(id: number): Automation {
    const row = this.engine.db.prepare("select * from automations where id = ?").get(id) as Row | undefined;
    if (!row) throw new CommandError("not_found", `automation ${id} does not exist`);
    return rowToAutomation(row);
  }

  list(): Automation[] {
    return (this.engine.db.prepare("select * from automations order by id").all() as Row[]).map(rowToAutomation);
  }

  setEnabled(id: number, enabled: boolean): Automation {
    this.get(id);
    this.engine.db.prepare("update automations set enabled = ?, revision = revision + 1 where id = ?").run(enabled ? 1 : 0, id);
    return this.get(id);
  }

  remove(id: number): void {
    this.get(id);
    this.engine.db.prepare("delete from automations where id = ?").run(id);
  }

  /** The automation with its run history (newest first) and the questions its tasks asked this month. */
  detail(id: number, limit = 50): { automation: Automation; runs: AutomationRun[]; questionsThisMonth: number } {
    const automation = this.get(id);
    const runs = (this.engine.db.prepare("select * from automation_runs where automation_id = ? order by id desc limit ?").all(id, limit) as Row[]).map((r) => this.rowToRun(r));
    const { n } = this.engine.db
      .prepare("select count(*) n from waits w join tasks t on t.id = w.task_id where t.automation_id = ? and w.decision is not null and substr(w.created_at, 1, 7) = ?")
      .get(id, this.engine.stamp().slice(0, 7)) as { n: number };
    return { automation, runs, questionsThisMonth: n };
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
  async run(id: number, actor = "local", slot = `manual:${this.engine.stamp()}`): Promise<AutomationRun> {
    const automation = this.get(id);
    const row = this.engine.one("select id from automation_runs where automation_id = ? and slot = ?", id, slot);
    if (!row) return this.start(automation, slot, `${actor} via automation ${id}`);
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
        this.start(automation, slot, `automation ${automation.id}`).catch(() => {});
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
  private async start(a: Automation, slot: string, actor: string): Promise<AutomationRun> {
    const busy = this.active.get(a.id);
    // The row comes first. From here on the slot is taken, whatever happens to the probe or the server.
    const id = Number(this.engine.run("insert into automation_runs (automation_id, slot, at, outcome) values (?, ?, ?, 'running')", a.id, slot, this.engine.stamp()).lastInsertRowid);
    if (busy) return this.finish(a, id, actor, "skipped", { output: "the run before is still going on" });
    const run = this.execute(a, id, actor).finally(() => this.active.delete(a.id));
    this.active.set(a.id, { slot, done: run.then(() => {}, () => {}) });
    return run;
  }

  private async execute(a: Automation, runId: number, actor: string): Promise<AutomationRun> {
    // A run while the previous one's task is still at work would only pile up the same finding.
    const last = this.engine.one("select task_id from automation_runs where automation_id = ? and task_id is not null order by id desc limit 1", a.id);
    if (last && this.engine.getTask(last.task_id as number).state !== "done") return this.finish(a, runId, actor, "skipped", { output: `task ${last.task_id} of the previous run is not done yet` });
    let finding = "";
    let probe: ProbeResult | null = null;
    if (a.probe) {
      probe = await this.probe(a);
      if (probe.code === 0) return this.finish(a, runId, actor, "quiet", { exitCode: 0 });
      if (probe.code !== FINDING) return this.finish(a, runId, actor, "error", { exitCode: probe.code, output: (probe.stderr.trim() || probe.stdout.trim() || "the probe printed nothing").slice(-MAX_OUTPUT) });
      finding = probe.stdout.trim().slice(0, MAX_OUTPUT);
    }
    return this.finish(a, runId, actor, probe ? "finding" : "task", { exitCode: probe?.code ?? null, output: finding || null, goal: finding ? `${a.goal}\n\n## Finding\nThe probe of this automation reported:\n${finding}` : a.goal });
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
  private finish(a: Automation, runId: number, actor: string, outcome: AutomationOutcome, r: { exitCode?: number | null; output?: string | null; goal?: string }): AutomationRun {
    const { engine } = this;
    return engine.tx(() => {
      let taskId: number | null = null;
      let output = r.output ?? null;
      if (r.goal !== undefined) {
        try {
          taskId = engine.createTask({ title: a.title, goal: r.goal, agent: a.agent, provider: a.provider, workspace: a.workspace, automationId: a.id, createdBy: actor }).id;
        } catch (err) {
          outcome = "error";
          output = `the task could not be created: ${(err as Error).message}`;
        }
      }
      const previous = engine.db.prepare("select outcome from automation_runs where automation_id = ? and outcome not in ('skipped', 'running') order by id desc limit 1").get(a.id) as { outcome: string } | undefined;
      engine.run("update automation_runs set outcome = ?, exit_code = ?, output = ?, task_id = ? where id = ?", outcome, r.exitCode ?? null, output, taskId, runId);
      if (outcome === "error" && previous?.outcome === "error" && a.error === null) {
        // Once is a hiccup and stays in the history. Twice in a row is a broken automation, and a person hears of it.
        engine.db.prepare("update automations set error = ? where id = ?").run(JSON.stringify({ since: engine.stamp(), text: output ?? "" }), a.id);
        engine.emit(null, null, "tjorch", "automation.error", { automationId: a.id, title: a.title, text: output ?? "" });
      } else if (outcome !== "error" && outcome !== "skipped" && a.error !== null) {
        engine.db.prepare("update automations set error = null where id = ?").run(a.id);
      }
      engine.emit(taskId, null, actor, "automation.run", { automationId: a.id, runId, outcome });
      return this.getRun(runId);
    });
  }
}
