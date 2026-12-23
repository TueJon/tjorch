import { adapterOf, type AgentAdapter, type AgentConfig } from "./adapters/index.js";
import { renderBrief } from "./brief.js";
import type { Argv, WorkspaceProvider } from "@tjorch/plugin-api";
import type { ClaimedTurn, Engine } from "./engine.js";
import { turnOutputFile, type OutputHub } from "./output.js";
import { agentEnvironment } from "./environment.js";
import { endMarked } from "./process.js";
import { runTurn, settle, type RunningTurn } from "./runner.js";
import type { Task } from "./types.js";
import { within } from "./patience.js";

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
  /** Directory that contains the `tjorch` executable; first on the PATH of turns and terminals. */
  binDir?: string;
  /** Names of further environment variables of the server that agents get. */
  passEnv?: string[];
  hub?: OutputHub;
  tickMs?: number;
  killGraceMs?: number;
  /** How long a workspace provider may take to answer. Default 60 seconds. */
  providerTimeoutMs?: number;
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
      if (event.kind === "turn.stop_requested") this.slots.get(event.taskId)?.run?.interrupt({ exit: "stopped", why: "stopped on request" });
      if (event.kind === "task.done" || event.kind === "task.closed") void this.release(event.taskId);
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
  async start(): Promise<void> {
    try {
      const killed = await endMarked(this.engine.leftoverMarkers());
      const recovered = this.engine.recover();
      if (killed || recovered) this.options.log?.(`recovered ${recovered} interrupted turns and ended ${killed} leftover processes`);
    } catch (err) {
      // A failed recovery must not keep the server down; the open turns are tried again at the next start.
      this.options.log?.(`recovery failed: ${err instanceof Error ? err.message : err}`);
    }
    if (this.stopping) return;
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
        lease = await this.ask(provider, "acquire", provider.acquire(task.workspace, task));
        this.engine.setLease(task.id, lease);
        // Only now is it known where the task runs. If that place is taken, it waits for a later tick.
        if (this.workspaceFull(lease.lockKey, slot)) return void this.slots.delete(task.id);
        slot.lockKey = lease.lockKey;
      }
      claim = this.engine.claim(task.id, { adapter: adapter.id, cwd: lease.cwd });
      if (!claim) return void this.slots.delete(task.id);
      const resume = claim.turn.mode === "resume" ? claim.session.nativeId : null;
      const headless = adapter.headless(config, renderBrief(this.engine.briefData(claim.turn.id)), resume);
      const argv = await this.ask(provider, "command", provider.command(lease, { agent: adapter.id, command: config.command, args: headless.args, mode: "headless", taskId: task.id, sessionId: claim.session.id }));
      // A stop or take-over that came while the command was being prepared found no process to stop.
      // The turn is settled here, without ever starting the agent.
      if (this.stopping || this.engine.getTurn(claim.turn.id).stopRequested) {
        await settle(this.engine, claim.turn.id, this.stopping ? { exit: "interrupted", failure: { kind: "restart", planned: true }, diagnostic: "the server stopped before the agent was started" } : { exit: "stopped", diagnostic: "stopped before the agent was started" }, this.options.log);
        return void this.slots.delete(task.id);
      }
      // The identity of the turn comes last: it replaces whatever the layers before it carried.
      const env = agentEnvironment(this.options, config.env, argv.env, { TJORCH_URL: this.options.url, TJORCH_TASK: String(task.id), TJORCH_TURN: String(claim.turn.id), TJORCH_TOKEN: claim.token });
      slot.run = runTurn(
        this.engine,
        claim,
        { ...argv, env, stdin: headless.stdin, parser: adapter.parser({ resume, env }), limits: config },
        { hub: this.options.hub, killGraceMs: this.options.killGraceMs, outputFile: turnOutputFile(this.options.dataDir, claim.turn.id), log: this.options.log },
      );
      void slot.run.done.finally(() => {
        this.slots.delete(task.id); // the slot is freed whatever happened to the turn
        this.tick();
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        if (claim) await settle(this.engine, claim.turn.id, { exit: "failed", diagnostic: `could not start: ${message}` }, this.options.log);
        else this.engine.failStart(task.id, message);
      } catch (inner) {
        this.options.log?.(`task ${task.id} could not be parked: ${inner instanceof Error ? inner.message : inner}`); // it is still queued; the next tick tries again
      }
      this.slots.delete(task.id);
    }
  }

  /** Waits for a provider's answer, for a limited time: one that hangs must not keep every other task from starting. */
  private ask<T>(provider: WorkspaceProvider, what: string, answer: Promise<T>): Promise<T> {
    return within(answer, this.options.providerTimeoutMs ?? 60_000, `the workspace provider "${provider.id}" (${what})`);
  }

  /** Gives the workspace of a finished task back to its provider. */
  private async release(taskId: number): Promise<void> {
    const lease = this.engine.getLease(taskId);
    const provider = this.provider(this.engine.getTask(taskId).provider);
    if (!lease || !provider || this.releasing.has(taskId)) return;
    this.releasing.add(taskId);
    try {
      await this.ask(provider, "release", provider.release(lease));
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
    if (!session?.nativeId || !config || !adapter?.terminal || !provider) throw new Error(`the session of task ${taskId} cannot be opened in a terminal`);
    let lease = this.engine.getLease(taskId);
    if (!lease) {
      // A task that was done and reopened has given its workspace back.
      lease = await this.ask(provider, "acquire", provider.acquire(task.workspace, task));
      this.engine.setLease(taskId, lease);
    }
    const argv = await this.ask(provider, "command", provider.command(lease, { agent: adapter.id, command: config.command, args: adapter.terminal(config, session.nativeId), mode: "terminal", taskId, sessionId: session.id }));
    // A person at the terminal is not a turn: there is no turn token.
    return { ...argv, env: agentEnvironment(this.options, config.env, argv.env, { TJORCH_URL: this.options.url, TJORCH_TASK: String(taskId) }), sessionId: session.id };
  }

  /** Whether the agent of a task has a CLI session a person could open. */
  canTakeOver(task: Task): boolean {
    const config = this.options.agents[task.agent];
    return !!config && !!adapterOf(config)?.terminal;
  }

  /**
   * Stops claiming new work and ends every running turn as interrupted by a restart, which lets the
   * tasks continue by themselves at the next start. Resolves when all agent processes are gone, or
   * after `limitMs`; what is still open then is found and recovered by the next start.
   */
  async stop(limitMs = 30_000): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
    const over = [...this.slots.values()].map(async (slot) => {
      const interrupt = () => slot.run?.interrupt({ exit: "interrupted", why: "the server stopped during the turn", failure: { kind: "restart", planned: true } });
      interrupt();
      await slot.started;
      interrupt(); // it started just now
      await slot.run?.done;
    });
    await within(Promise.all(over), limitMs, "stopping the running turns").catch((err: Error) => this.options.log?.(err.message));
  }

  get activeTurns(): number {
    return this.slots.size;
  }
}
