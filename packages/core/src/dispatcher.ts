import { adapterOf, type AgentAdapter, type AgentConfig } from "./adapters/index.js";
import { renderBrief } from "./brief.js";
import type { Argv, WorkspaceProvider } from "@tjorch/plugin-api";
import type { ClaimedTurn, Engine } from "./engine.js";
import { turnOutputFile, type OutputHub } from "./output.js";
import { killLeftovers, runTurn, type RunningTurn } from "./runner.js";
import type { Task } from "./types.js";

export interface Limits {
  /** Turns that may run at the same time per agent account. Accounts not named have no limit of their own. */
  accounts?: Record<string, number>;
  /** Turns that may run at the same time in one workspace (one lease key). Default 1. */
  perWorkspace?: number;
}

export interface DispatcherOptions {
  agents: Record<string, AgentConfig>;
  /** Looked up at every start, so providers that plugins register later are found. */
  providers: WorkspaceProvider[];
  /** How many turns may run at the same time. Default 2. */
  maxParallel?: number;
  limits?: Limits;
  /** Turn output is written to `<dataDir>/turns/<turnId>.jsonl`. */
  dataDir: string;
  url: string;
  binDir?: string;
  env?: Record<string, string>;
  hub?: OutputHub;
  tickMs?: number;
  killGraceMs?: number;
  /** Called on every tick before tasks are started: checks, automations. */
  onTick?: () => void;
  log?: (message: string) => void;
}

interface Slot {
  account: string;
  lockKey: string | null;
  run?: RunningTurn;
  started: Promise<void>;
}

/**
 * Starts queued tasks: urgent first, then first in, first out, within the limits. The limits are
 * counted from the turns this process is actually running, never from the database.
 */
export class Dispatcher {
  private slots = new Map<number, Slot>();
  private releasing = new Set<number>();
  private timer: NodeJS.Timeout | undefined;
  private soon: NodeJS.Immediate | undefined;
  private stopping = false;

  constructor(private readonly engine: Engine, private readonly options: DispatcherOptions) {
    engine.onEvent((event) => {
      if (event.taskId === null) return;
      if (event.kind === "turn.stop_requested") this.slots.get(event.taskId)?.run?.interrupt("stopped", "stopped on request");
      if (event.kind === "task.done") void this.release(event.taskId);
      // New work does not wait for the next tick.
      if ((event.kind === "task.created" || event.kind === "task.woken" || event.kind === "task.reopened") && !this.soon) {
        this.soon = setImmediate(() => {
          this.soon = undefined;
          if (this.timer) this.tick();
        });
      }
    });
  }

  /** Cleans up after a previous process, then starts ticking. No turn starts before recovery is through. */
  start(): void {
    try {
      const killed = killLeftovers(this.engine.leftoverProcesses());
      const recovered = this.engine.recover();
      if (killed || recovered) this.options.log?.(`recovered ${recovered} interrupted turns and ended ${killed} leftover processes`);
    } catch (err) {
      // A failed recovery must not keep the server down; the open turns are tried again at the next start.
      this.options.log?.(`recovery failed: ${err instanceof Error ? err.message : err}`);
    }
    this.timer = setInterval(() => this.tick(), this.options.tickMs ?? 1000);
    this.tick();
  }

  tick(): void {
    if (this.stopping) return;
    try {
      this.engine.tick();
      try {
        this.options.onTick?.();
      } catch (err) {
        // Checks and automations are extras; a broken one must not keep tasks from starting.
        this.options.log?.(`tick hook failed: ${err instanceof Error ? err.message : err}`);
      }
      for (const task of this.engine.queue()) {
        if (this.slots.size >= (this.options.maxParallel ?? 2)) return;
        if (this.slots.has(task.id) || this.releasing.has(task.id)) continue;
        // A task that cannot start goes to a person and leaves the queue; it never blocks the tasks behind it.
        const config = this.options.agents[task.agent];
        const adapter = config ? adapterOf(config) : null;
        const provider = this.provider(task.provider);
        if (!config || !adapter) this.engine.failStart(task.id, config ? `agent "${task.agent}" names an unknown adapter "${config.adapter}"` : `no agent named "${task.agent}" is configured`);
        else if (!provider) this.engine.failStart(task.id, `no workspace provider named "${task.provider}" is available`);
        else {
          const account = config.account ?? task.agent;
          const lease = this.engine.getLease(task.id);
          if (this.count((s) => s.account === account) >= (this.options.limits?.accounts?.[account] ?? Infinity)) continue;
          if (lease && this.workspaceFull(lease.lockKey)) continue;
          // The slot is taken here, before anything asynchronous, so no other tick can start the task as well.
          const slot: Slot = { account, lockKey: lease?.lockKey ?? null, started: Promise.resolve() };
          this.slots.set(task.id, slot);
          slot.started = this.begin(task, slot, config, adapter, provider);
        }
      }
    } catch (err) {
      this.options.log?.(`dispatcher tick failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  private provider(id: string): WorkspaceProvider | undefined {
    return this.options.providers.find((p) => p.id === id);
  }

  private count(match: (slot: Slot) => boolean): number {
    return [...this.slots.values()].filter(match).length;
  }

  /** A person working in a taken-over session occupies the workspace like a turn does. */
  private workspaceFull(lockKey: string, self?: Slot): boolean {
    const people = this.engine.takenOverLocks().filter((key) => key === lockKey).length;
    return this.count((s) => s !== self && s.lockKey === lockKey) + people >= (this.options.limits?.perWorkspace ?? 1);
  }

  private async begin(task: Task, slot: Slot, config: AgentConfig, adapter: AgentAdapter, provider: WorkspaceProvider): Promise<void> {
    let claim: ClaimedTurn | null = null;
    try {
      let lease = this.engine.getLease(task.id);
      if (!lease) {
        lease = await provider.acquire(task.workspace, task);
        this.engine.setLease(task.id, lease);
        // Only now is it known where the task runs. If that place is taken, it waits for a later tick.
        if (this.workspaceFull(lease.lockKey, slot)) return void this.slots.delete(task.id);
        slot.lockKey = lease.lockKey;
      }
      claim = this.engine.claim(task.id, { adapter: adapter.id, cwd: lease.cwd });
      if (!claim) return void this.slots.delete(task.id);
      const resume = claim.turn.mode === "resume" ? claim.session.nativeId : null;
      const headless = adapter.headless(config, renderBrief(this.engine.briefData(claim.turn.id)), resume);
      const argv = await provider.command(lease, { agent: adapter.id, command: config.command, args: headless.args, mode: "headless", taskId: task.id, sessionId: claim.session.id });
      // A stop or take-over that came while the command was being prepared found no process to stop.
      // The turn is settled here, without ever starting the agent.
      if (this.stopping || this.engine.getTurn(claim.turn.id).stopRequested) {
        this.slots.delete(task.id);
        this.engine.endTurn(claim.turn.id, this.stopping ? { exit: "interrupted", failure: { kind: "restart" }, diagnostic: "the server stopped before the agent was started" } : { exit: "stopped", diagnostic: "stopped before the agent was started" });
        return;
      }
      slot.run = runTurn(
        this.engine,
        claim,
        { ...argv, env: { ...config.env, ...argv.env }, stdin: headless.stdin, parser: adapter.parser(claim.nativeTotals), timeoutMinutes: config.timeoutMinutes },
        { url: this.options.url, binDir: this.options.binDir, env: this.options.env, hub: this.options.hub, killGraceMs: this.options.killGraceMs, outputFile: turnOutputFile(this.options.dataDir, claim.turn.id) },
      );
      void slot.run.done.finally(() => {
        this.slots.delete(task.id); // the slot is freed whatever happened to the turn
        this.tick();
      });
    } catch (err) {
      this.slots.delete(task.id);
      const message = err instanceof Error ? err.message : String(err);
      try {
        if (claim) this.engine.endTurn(claim.turn.id, { exit: "failed", diagnostic: `could not start: ${message}` });
        else this.engine.failStart(task.id, message);
      } catch (inner) {
        this.options.log?.(`task ${task.id} could not be started or parked: ${inner instanceof Error ? inner.message : inner}`);
      }
    }
  }

  /** Gives the workspace of a finished task back to its provider. */
  private async release(taskId: number): Promise<void> {
    const lease = this.engine.getLease(taskId);
    const provider = this.provider(this.engine.getTask(taskId).provider);
    if (!lease || !provider || this.releasing.has(taskId)) return;
    this.releasing.add(taskId);
    try {
      await provider.release(lease);
      this.engine.setLease(taskId, null);
    } catch (err) {
      this.options.log?.(`workspace of task ${taskId} was not released: ${err instanceof Error ? err.message.trim() : err}`);
    } finally {
      this.releasing.delete(taskId);
    }
  }

  /**
   * The command line that opens a task's session in a terminal. It comes from the same adapter and
   * the same provider as a turn, so a person works under the same rules as the agent.
   */
  async terminal(taskId: number): Promise<Argv & { sessionId: number }> {
    const task = this.engine.getTask(taskId);
    const session = this.engine.currentSession(taskId);
    const config = this.options.agents[task.agent];
    const adapter = config ? adapterOf(config) : null;
    const provider = this.provider(task.provider);
    const lease = this.engine.getLease(taskId);
    if (!session?.nativeId || !config || !adapter?.terminal || !provider || !lease) throw new Error(`the session of task ${taskId} cannot be opened in a terminal`);
    const argv = await provider.command(lease, { agent: adapter.id, command: config.command, args: adapter.terminal(config, session.nativeId), mode: "terminal", taskId, sessionId: session.id });
    return { ...argv, env: { ...this.options.env, ...config.env, ...argv.env, TJORCH_URL: this.options.url, TJORCH_TASK: String(taskId) }, sessionId: session.id };
  }

  /** Whether the agent of a task has a CLI session a person could open. */
  canTakeOver(task: Task): boolean {
    const config = this.options.agents[task.agent];
    return !!config && !!adapterOf(config)?.terminal;
  }

  /**
   * Stops claiming new work and ends every running turn as interrupted by a restart, which lets the
   * tasks continue by themselves at the next start. Resolves when all agent processes are gone.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.all([...this.slots.values()].map((s) => s.started));
    const runs = [...this.slots.values()].flatMap((s) => (s.run ? [s.run] : []));
    for (const run of runs) run.interrupt("interrupted", "the server stopped during the turn", { kind: "restart" });
    await Promise.all(runs.map((run) => run.done));
  }

  get activeTurns(): number {
    return this.slots.size;
  }
}
