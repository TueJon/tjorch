import { join } from "node:path";
import type { Accounts, Refusal } from "./accounts.js";
import { adapterOf, opensTerminal, type AgentAdapter, type AgentConfig } from "./adapters/index.js";
import { renderBrief } from "./brief.js";
import type { Argv, ContextProvider } from "@tjorch/plugin-api";
import { overlap, startDirectory, type Checkouts } from "./checkouts.js";
import { lockedPaths, type ClaimedTurn, type Engine } from "./engine.js";
import { turnOutputFile, type OutputHub } from "./output.js";
import { agentEnvironment } from "./environment.js";
import { endMarked } from "./process.js";
import { finished } from "./records.js";
import { runTurn, settle, type RunningTurn } from "./runner.js";
import type { Task } from "./types.js";
import { insist, within } from "./patience.js";
import { checkUser } from "./user.js";

export interface DispatcherOptions {
  agents: Record<string, AgentConfig>;
  /** Looked up at every start, so providers that plugins register later are found. */
  contexts: ContextProvider[];
  checkouts: Checkouts;
  /** How many turns may run at the same time. Default 2. */
  maxParallel?: number;
  accounts: Accounts;
  /** Turn output is written to `<dataDir>/turns/<turnId>.jsonl`. */
  dataDir: string;
  url: string;
  /** Directory that contains the `tjorch` executable; first on the PATH of turns and terminals. */
  binDir?: string;
  /** Files an agent that runs as another user must not be able to read; nothing is started if it can. */
  secrets?: string[];
  /** Names of further environment variables of the server that agents get. */
  passEnv?: string[];
  hub?: OutputHub;
  tickMs?: number;
  killGraceMs?: number;
  /** For tests. */
  endProcesses?: typeof endMarked;
  /** For tests. */
  runTurn?: typeof runTurn;
  /** How long a context provider, or git, may take to answer. Default 60 seconds. */
  providerTimeoutMs?: number;
  /** Called on every tick before tasks are started: checks, automations. */
  onTick?: () => void;
  log?: (message: string) => void;
}

type Account = { account: string; env: Record<string, string> };

/** After this long in the queue a task's checkouts are kept for it as soon as only running turns are in its way. */
const PATIENCE_MS = 3_600_000;

const isRefusal = (choice: Account | Refusal): choice is Refusal => "reason" in choice;

const describeRefusal = ({ reason, until }: Refusal): string => (until ? `${reason}, until ${until}` : reason);

interface Slot {
  account: string;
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
  /** What the plugin that chooses accounts said about a queued task; without `choice` while it is being asked. */
  private accounts = new Map<number, { choice?: Account | Refusal; until: number }>();
  private users = new Map<string, Promise<{ home: string }>>();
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
    let left: string[] = [];
    // Read before anything new is started, or a turn of this server would be taken for a leftover.
    await insist("the turns of the server before cannot be read", () => (this.engine.forgetStarts(), (left = this.engine.leftoverMarkers())), this.options.log);
    try {
      left = await this.cleanUp(left);
    } catch (err) {
      // A failed recovery must not keep the server down; it goes on in the background.
      this.options.log?.(`recovery failed: ${err instanceof Error ? err.message : err}`);
    }
    if (left.length) void this.keepCleaning(left);
    if (this.stopping) return;
    this.timer = setInterval(() => this.tick(), this.options.tickMs ?? 1000);
    this.tick();
  }

  /**
   * Ends what a previous server left running and recovers the turns of which nothing is left. The
   * others stay open, and their checkouts locked: a new turn beside an old agent would be two writers.
   */
  private async cleanUp(markers: string[]): Promise<string[]> {
    const { killed, left, why } = await (this.options.endProcesses ?? endMarked)(markers);
    if (this.stopping) return [];
    const recovered = this.engine.recover(markers.filter((marker) => !left.includes(marker)));
    if (killed || recovered) this.options.log?.(`recovered ${recovered} interrupted turns and ended ${killed} leftover processes`);
    if (left.length) {
      this.engine.notRecovered(left, why!);
      this.options.log?.(`${left.length} interrupted turns or terminals cannot be recovered yet: ${why}`);
    }
    return left;
  }

  private async keepCleaning(left: string[]): Promise<void> {
    for (let wait = Math.min(this.options.tickMs ?? 1000, 30_000); left.length && !this.stopping; wait = Math.min(wait * 2, 30_000)) {
      await new Promise((r) => setTimeout(r, wait).unref());
      if (!this.stopping) left = await this.cleanUp(left).catch((err: Error) => (this.options.log?.(`recovery failed: ${err.message}`), left));
    }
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
      if (this.engine.getPause()) return;
      const queue = this.engine.queue();
      for (const id of this.accounts.keys()) if (!queue.some((t) => t.id === id)) this.accounts.delete(id);
      const promised: Array<{ task: number; path: string }> = [];
      for (const task of queue) {
        if (this.slots.size >= (this.options.maxParallel ?? 2)) return;
        if (this.slots.has(task.id) || this.releasing.has(task.id)) continue;
        // A task that cannot start goes to a person and leaves the queue; it never blocks the tasks behind it.
        const config = this.options.agents[task.agent];
        const adapter = config ? adapterOf(config) : null;
        const provider = this.provider(task.context.provider);
        if (!config || !adapter) this.engine.failStart(task.id, config ? `agent "${task.agent}" names an unknown adapter "${config.adapter}"` : `no agent named "${task.agent}" is configured`);
        else if (!provider) this.engine.failStart(task.id, `no plugin provides contexts of the kind "${task.context.provider}"`);
        else {
          // Whatever keeps the task from starting is found out before it takes a place or a checkout from others.
          if (!this.engine.withinBudget(task.id)) continue;
          const mine = lockedPaths(task);
          const promise = promised.find((p) => mine.some((path) => overlap(path, p.path)));
          const obstacle = promise ? { reason: `task ${promise.task} has waited longer for ${promise.path}`, soon: false } : this.engine.inTheWay(task);
          if (obstacle) {
            this.engine.setBlocked(task.id, obstacle.reason);
            // A task that needs several checkouts would wait for ever if others always took one of them meanwhile.
            if (obstacle.soon && this.engine.now().getTime() - Date.parse(this.engine.queuedSince(task.id)) > PATIENCE_MS) promised.push(...mine.map((path) => ({ task: task.id, path })));
            continue;
          }
          const account = this.account(task, config, adapter);
          if (!account || !this.engine.lockCheckouts(task)) continue;
          // The slot is taken here, before anything asynchronous, so no other tick can start the task as well.
          const slot: Slot = { account: account.account, started: Promise.resolve() };
          this.slots.set(task.id, slot);
          slot.started = this.begin(task, slot, account, config, adapter, provider);
        }
      }
    } catch (err) {
      this.options.log?.(`dispatcher tick failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  private provider(id: string): ContextProvider | undefined {
    return this.options.contexts.find((c) => c.id === id);
  }

  /** Turns running on an account. */
  running(account: string): number {
    return [...this.slots.values()].filter((slot) => slot.account === account).length;
  }

  /**
   * The account for a task's next turn, or null when there is none now; the reason is on the task
   * then. A plugin that chooses is asked first, which takes a moment; the task takes no place meanwhile.
   */
  private account(task: Task, config: AgentConfig, adapter: AgentAdapter): Account | null {
    const { accounts } = this.options;
    const configured = config.account ?? task.agent;
    let choice: Account | Refusal = { account: configured, env: accounts.env(configured) };
    if (accounts.chosenByPlugin) {
      const said = this.accounts.get(task.id);
      if (said && (!said.choice || this.engine.now().getTime() < said.until)) {
        if (!said.choice || isRefusal(said.choice)) return null;
        choice = said.choice;
      } else return this.askForAccount(task, configured, adapter), null;
    }
    const refusal = isRefusal(choice) ? choice : accounts.refusal(choice.account, this.running(choice.account));
    if (!refusal) return this.accounts.delete(task.id), choice as Account;
    this.engine.setBlocked(task.id, describeRefusal(refusal));
    if (accounts.chosenByPlugin) this.accounts.set(task.id, { choice: refusal, until: this.askAgain(refusal) });
    return null;
  }

  /** When to ask the plugin that chooses accounts again. */
  private askAgain({ until }: Refusal): number {
    return until ? Date.parse(until) : this.engine.now().getTime() + 30_000;
  }

  private askForAccount(task: Task, account: string, adapter: AgentAdapter): void {
    const question = { until: 0 };
    this.accounts.set(task.id, question);
    const answered = (then: () => void) => {
      // The task may have left the queue meanwhile, or been given to another agent.
      if (this.stopping || this.accounts.get(task.id) !== question) return;
      this.accounts.delete(task.id);
      try {
        const now = this.engine.getTask(task.id);
        if (now.state === "queued" && now.agent === task.agent && now.model === task.model) then();
      } catch (err) {
        this.options.log?.(`task ${task.id}: the choice of its account is lost: ${err instanceof Error ? err.message : err}`); // the next tick asks again
      }
      this.tick();
    };
    this.options.accounts.pick({ task, adapter: adapter.id, account, session: this.engine.currentSession(task.id)?.account ?? null }, (name) => this.running(name)).then(
      (choice) =>
        answered(() => {
          if (isRefusal(choice)) this.engine.setBlocked(task.id, describeRefusal(choice));
          this.accounts.set(task.id, { choice, until: isRefusal(choice) ? this.askAgain(choice) : this.engine.now().getTime() + 10_000 });
        }),
      (err: unknown) => answered(() => this.engine.failStart(task.id, err instanceof Error ? err.message : String(err))),
    );
  }

  /** The home directory of the user an agent runs as, once it is certain that the user cannot read the server's secrets. Null for the server's own user. */
  private async homeOf(user: string | null): Promise<string | null> {
    if (user === null) return null;
    let checked = this.users.get(user);
    if (!checked) {
      const { binDir, secrets = [] } = this.options;
      this.users.set(user, (checked = checkUser(user, secrets, binDir ? join(binDir, "tjorch") : null)));
      checked.catch(() => this.users.delete(user)); // looked at again with the next start
    }
    return (await checked).home;
  }

  /** Where the agent of a task starts, with the task's worktrees there. */
  private async place(task: Task, provider: ContextProvider, user: string | null): Promise<string | null> {
    const { directory } = await this.ask(provider, "open", provider.open(task.context));
    await within(this.options.checkouts.prepare(task, user), this.options.providerTimeoutMs ?? 60_000, "git");
    return startDirectory(directory, this.options.checkouts.of(task));
  }

  private async begin(task: Task, slot: Slot, account: Account, config: AgentConfig, adapter: AgentAdapter, provider: ContextProvider): Promise<void> {
    let claim: ClaimedTurn | null = null;
    try {
      const user = config.user ?? null;
      const home = await this.homeOf(user);
      const cwd = await this.place(task, provider, user);
      const model = task.model ?? config.model ?? null;
      claim = this.engine.claim(task.id, { adapter: adapter.id, account: account.account, model, cwd, user });
      if (!claim) {
        // It was stopped or closed while its start was being prepared.
        this.engine.leaveCheckouts(task.id);
        if (finished(this.engine.getTask(task.id))) void this.release(task.id);
        return void this.slots.delete(task.id);
      }
      const resume = claim.turn.mode === "resume" ? claim.session.nativeId : null;
      const brief = renderBrief(this.engine.briefData(claim.turn.id), this.options.checkouts.of(task), { binDir: this.options.binDir, user });
      const headless = adapter.headless(config, { brief, resume, model });
      const argv = await this.ask(provider, "command", provider.command(cwd, { agent: adapter.id, command: config.command, args: headless.args, mode: "headless", context: task.context, taskId: task.id, sessionId: claim.session.id }));
      // A stop or take-over that came while the command was being prepared found no process to stop.
      // The turn is settled here, without ever starting the agent.
      if (this.stopping || this.engine.getTurn(claim.turn.id).stopRequested) {
        await settle(this.engine, claim.turn.id, this.stopping ? { exit: "interrupted", failure: { kind: "restart", planned: true }, diagnostic: "the server stopped before the agent was started" } : { exit: "stopped", diagnostic: "stopped before the agent was started" }, this.options.log);
        return void this.slots.delete(task.id);
      }
      // The identity of the turn comes last: it replaces whatever the layers before it carried.
      const env = agentEnvironment({ ...this.options, user }, config.env, account.env, argv.env, { TJORCH_URL: this.options.url, TJORCH_TASK: String(task.id), TJORCH_TURN: String(claim.turn.id), TJORCH_TOKEN: claim.token });
      slot.run = (this.options.runTurn ?? runTurn)(
        this.engine,
        claim,
        { ...argv, env, stdin: headless.stdin, parser: adapter.parser({ resume, env: home === null ? env : { HOME: home, ...env }, config, brief, model, cwd }), limits: config },
        { hub: this.options.hub, onQuotas: (quotas) => this.options.accounts.noteQuotas(account.account, quotas), killGraceMs: this.options.killGraceMs, endProcesses: this.options.endProcesses, outputFile: turnOutputFile(this.options.dataDir, claim.turn.id), log: this.options.log },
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
  private ask<T>(provider: ContextProvider, what: string, answer: Promise<T>): Promise<T> {
    return within(answer, this.options.providerTimeoutMs ?? 60_000, `the context provider "${provider.id}" (${what})`);
  }

  /** Takes the worktrees of a finished task back. */
  private async release(taskId: number): Promise<void> {
    const task = this.engine.getTask(taskId);
    if (this.releasing.has(taskId)) return;
    this.releasing.add(taskId);
    try {
      await within(this.options.checkouts.release(task, this.options.agents[task.agent]?.user ?? null), this.options.providerTimeoutMs ?? 60_000, "git");
    } catch (err) {
      this.options.log?.(`the worktrees of task ${taskId} stay: ${err instanceof Error ? err.message.trim() : err}`);
    } finally {
      this.releasing.delete(taskId);
    }
  }

  /**
   * The command line that opens a task's session in a terminal. It comes from the same adapter and
   * the same provider as a turn, so a person works under the same rules as the agent.
   */
  async terminal(taskId: number): Promise<Argv & { sessionId: number; user: string | null }> {
    const task = this.engine.getTask(taskId);
    const session = this.engine.currentSession(taskId);
    const config = this.options.agents[task.agent];
    const adapter = config ? adapterOf(config) : null;
    const provider = this.provider(task.context.provider);
    const args = session?.nativeId && config ? adapter?.terminal?.(config, { nativeId: session.nativeId, model: session.model }) : null;
    if (!session || !config || !adapter || !args || !provider) throw new Error(`the session of task ${taskId} cannot be opened in a terminal`);
    // The person may work where another task holds the lock: they see what they are doing.
    const user = config.user ?? null;
    await this.homeOf(user);
    const cwd = await this.place(task, provider, user);
    const argv = await this.ask(provider, "command", provider.command(cwd, { agent: adapter.id, command: config.command, args, mode: "terminal", context: task.context, taskId, sessionId: session.id }));
    // A person at the terminal is not a turn: there is no turn token.
    return { ...argv, user, env: agentEnvironment({ ...this.options, user }, config.env, this.options.accounts.env(session.account), argv.env, { TJORCH_URL: this.options.url, TJORCH_TASK: String(taskId) }), sessionId: session.id };
  }

  /** Whether the agent of a task has a CLI session a person could open. */
  canTakeOver(task: Task): boolean {
    const config = this.options.agents[task.agent];
    return !!config && opensTerminal(config);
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
