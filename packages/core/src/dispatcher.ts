import { existsSync } from "node:fs";
import { join } from "node:path";
import { accountsOf, describeRefusal, isRefusal, type AccountRequest, type Accounts, type ChosenAccount, type KnownAccounts, type Refusal } from "./accounts.js";
import { adapterOf, opensTerminal, type AccountReading, type AgentAdapter, type AgentConfig } from "./adapters/index.js";
import { renderBrief } from "./brief.js";
import type { Argv } from "@tjorch/plugin-api";
import { overlap, startDirectory, type Checkouts } from "./checkouts.js";
import { lockedPaths, type ClaimedTurn, type Engine } from "./engine.js";
import { turnOutputFile, type OutputHub } from "./output.js";
import type { DockRequest } from "./docks.js";
import { agentEnvironment, type EnvironmentOptions } from "./environment.js";
import { endMarked } from "./process.js";
import { finished } from "./records.js";
import { runTurn, settle, type RunningTurn } from "./runner.js";
import type { LeftWorktree, Task } from "./types.js";
import { insist, within } from "./patience.js";
import { checkUser } from "./user.js";

export interface DispatcherOptions {
  agents: Record<string, AgentConfig>;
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
  /** How long agentdock, or git, may take to answer. Default 60 seconds. */
  answerTimeoutMs?: number;
  /** Called on every tick before tasks are started: checks, automations. */
  onTick?: () => void;
  /** Why no turn may start now, whatever the tasks are; null if they may. */
  hold?: () => string | null;
  log?: (message: string) => void;
}

/** After this long in the queue a task's checkouts are kept for it as soon as only running turns are in its way. */
const PATIENCE_MS = 3_600_000;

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
  private accounts = new Map<number, { choice?: ChosenAccount | Refusal; until: number }>();
  private users = new Map<string, Promise<{ home: string }>>();
  private timer: NodeJS.Timeout | undefined;
  private soon: NodeJS.Immediate | undefined;
  private stopping = false;
  /** When a tick last went through without an error; null before the first one. */
  tickedAt: number | null = null;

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
    let broken = false;
    try {
      this.engine.tick();
      try {
        this.options.onTick?.();
      } catch (err) {
        // Checks and automations are extras; a broken one must not keep tasks from starting.
        this.failed("tick hook", err);
      }
      if (this.engine.getPause() || this.options.hold?.()) return;
      const queue = this.engine.queue();
      for (const id of this.accounts.keys()) if (!queue.some((t) => t.id === id)) this.accounts.delete(id);
      const known: KnownAccounts = new Map();
      const promised: Array<{ task: number; path: string }> = [];
      for (const task of queue) {
        if (this.slots.size >= (this.options.maxParallel ?? 2)) return;
        if (this.slots.has(task.id) || this.releasing.has(task.id)) continue;
        try {
          this.consider(task, known, promised);
        } catch (err) {
          this.engine.failed(task.id, err);
        }
      }
    } catch (err) {
      broken = true;
      this.failed("dispatcher tick", err);
    } finally {
      if (!broken) this.tickedAt = Date.now();
    }
  }

  /** Starts a queued task, or says why it does not start. One that cannot goes to a person and leaves the queue; it never blocks the tasks behind it. */
  private consider(task: Task, known: KnownAccounts, promised: Array<{ task: number; path: string }>): void {
    const config = this.options.agents[task.agent];
    const adapter = config ? adapterOf(config) : null;
    if (!config || !adapter) return this.engine.failStart(task.id, config ? `agent "${task.agent}" names an unknown adapter "${config.adapter}"` : `no agent named "${task.agent}" is configured`);
    // Whatever keeps the task from starting is found out before it takes a place or a checkout from others.
    if (!this.engine.withinBudget(task.id)) return;
    const mine = lockedPaths(task);
    // Whoever is in a checkout already is who the others wait for.
    const promise = this.engine.isAdmitted(task.id) ? undefined : promised.find((p) => mine.some((path) => overlap(path, p.path)));
    const obstacle = promise ? { reason: `task ${promise.task} has waited longer for ${promise.path}`, soon: false } : this.engine.inTheWay(task);
    if (obstacle) {
      this.engine.setBlocked(task.id, obstacle.reason);
      // A task that needs several checkouts would wait for ever if others always took one of them meanwhile.
      if (obstacle.soon && this.engine.now().getTime() - Date.parse(this.engine.queuedSince(task.id)) > PATIENCE_MS) promised.push(...mine.map((path) => ({ task: task.id, path })));
      return;
    }
    const account = this.account(task, config, adapter, known);
    if (!account || !this.engine.lockCheckouts(task)) return;
    // The slot is taken here, before anything asynchronous, so no other tick can start the task as well.
    const slot: Slot = { account: account.account, started: Promise.resolve() };
    this.slots.set(task.id, slot);
    this.options.accounts.begins(account.account);
    slot.started = this.begin(task, slot, account, config, adapter);
  }

  /** Logs what never should have happened, and mends records if they are to blame, so that it does not happen with every tick. */
  private failed(what: string, err: unknown): void {
    this.options.log?.(`${what} failed: ${err instanceof Error ? err.message : err}`);
    try {
      this.engine.mend(err);
    } catch {
      // the database does not answer now
    }
  }

  /** Turns running on an account. */
  running(account: string): number {
    return [...this.slots.values()].filter((slot) => slot.account === account).length;
  }

  /**
   * The account for a task's next turn, or null when there is none now; the reason is on the task
   * then. A plugin that chooses is asked first, which takes a moment; the task takes no place meanwhile.
   */
  private account(task: Task, config: AgentConfig, adapter: AgentAdapter, known: KnownAccounts): ChosenAccount | null {
    const { accounts } = this.options;
    const request: AccountRequest = { agent: task.agent, candidates: accountsOf(task.agent, config), session: this.engine.currentSession(task.id)?.account ?? null, bound: !config.sharedSessions && this.engine.mustContinue(task.id) };
    const running = (name: string) => this.running(name);
    let choice: ChosenAccount | Refusal;
    if (accounts.chosenByPlugin) {
      const said = this.accounts.get(task.id);
      if (!said || (said.choice && this.engine.now().getTime() >= said.until)) return this.askForAccount(task, request, adapter), null;
      if (!said.choice || isRefusal(said.choice)) return null;
      choice = accounts.refusal(said.choice.account, this.running(said.choice.account)) ?? said.choice;
    } else choice = accounts.choose(request, running, known);
    if (!isRefusal(choice)) return this.accounts.delete(task.id), choice;
    this.engine.setBlocked(task.id, describeRefusal(choice));
    // The plugin may know another account by then.
    if (accounts.chosenByPlugin) this.accounts.set(task.id, { choice, until: this.engine.now().getTime() + 30_000 });
    return null;
  }

  private askForAccount(task: Task, request: AccountRequest, adapter: AgentAdapter): void {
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
    this.options.accounts.ask({ task, adapter: adapter.id, candidates: request.candidates, session: request.session }, request, (name) => this.running(name)).then(
      (choice) =>
        answered(() => {
          if (isRefusal(choice)) this.engine.setBlocked(task.id, describeRefusal(choice));
          const now = this.engine.now().getTime();
          this.accounts.set(task.id, { choice, until: isRefusal(choice) ? (choice.until ? Date.parse(choice.until) : now + 30_000) : now + 10_000 });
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
  private async place(task: Task, user: string | null): Promise<string> {
    this.engine.spaces.check(task);
    const { directory } = await this.answer(this.engine.docks.open(task.dock, task.docks), "agentdock (open)");
    await this.answer(this.options.checkouts.prepare(task, user), "git");
    return startDirectory(directory, this.options.checkouts.of(task));
  }

  private async begin(task: Task, slot: Slot, account: ChosenAccount, config: AgentConfig, adapter: AgentAdapter): Promise<void> {
    let claim: ClaimedTurn | null = null;
    try {
      const user = config.user ?? null;
      const home = await this.homeOf(user);
      const cwd = await this.place(task, user);
      const model = task.model ?? config.model ?? null;
      const own = accountsOf(task.agent, config);
      const sharedWith = config.sharedSessions && own.includes(account.account) ? own : [];
      claim = this.engine.claim(task.id, { adapter: adapter.id, account: account.account, sharedWith, model, cwd, user });
      if (!claim) {
        // It was stopped or closed while its start was being prepared.
        this.engine.leaveCheckouts(task.id);
        if (finished(this.engine.getTask(task.id))) void this.release(task.id);
        return void this.slots.delete(task.id);
      }
      const resume = claim.turn.mode === "resume" ? claim.session.nativeId : null;
      const brief = renderBrief(this.engine.briefData(claim.turn.id), this.options.checkouts.of(task), { binDir: this.options.binDir, user });
      const headless = adapter.headless(config, { brief, resume, model });
      const argv = await this.command(task, cwd, { command: config.command, args: headless.args, mode: "headless", sessionId: claim.session.id });
      // A stop or take-over that came while the command was being prepared found no process to stop.
      // The turn is settled here, without ever starting the agent.
      if (this.stopping || this.engine.getTurn(claim.turn.id).stopRequested) {
        await settle(this.engine, claim.turn.id, this.stopping ? { exit: "interrupted", failure: { kind: "restart", planned: true }, diagnostic: "the server stopped before the agent was started" } : { exit: "stopped", diagnostic: "stopped before the agent was started" }, this.options.log);
        return void this.slots.delete(task.id);
      }
      const turnId = claim.turn.id;
      // The identity of the turn comes last: it replaces whatever the layers before it carried.
      const env = agentEnvironment(this.environment(user), config.env, account.env, argv.env, { TJORCH_URL: this.options.url, TJORCH_TASK: String(task.id), TJORCH_TURN: String(claim.turn.id), TJORCH_TOKEN: claim.token });
      slot.run = (this.options.runTurn ?? runTurn)(
        this.engine,
        claim,
        { ...argv, env, stdin: headless.stdin, parser: adapter.parser({ resume, env: home === null ? env : { HOME: home, ...env }, config, brief, model, cwd }), limits: config },
        { hub: this.options.hub, onAccount: (said) => this.noteAccount(slot, turnId, said), killGraceMs: this.options.killGraceMs, endProcesses: this.options.endProcesses, outputFile: turnOutputFile(this.options.dataDir, claim.turn.id), log: this.options.log },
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

  /** What a turn says about its account. One that goes on with credits nobody allowed is ended, unless it has already chosen how to end. */
  private noteAccount(slot: Slot, turnId: number, said: AccountReading): void {
    const { accounts } = this.options;
    accounts.note(slot.account, said);
    const over = accounts.overspends(slot.account);
    if (over && this.engine.getTurn(turnId).ending === null) slot.run?.interrupt({ exit: "failed", why: "the account's quota is used up, and its credits are not to be spent", failure: { kind: "quota", resetAt: over.until } });
  }

  private command(task: Task, cwd: string, start: Omit<DockRequest, "dock" | "docks">): Promise<Argv> {
    return this.answer(this.engine.docks.command(cwd, { ...start, dock: task.dock, docks: task.docks }), "agentdock (command)");
  }

  private environment(user: string | null): EnvironmentOptions {
    return { passEnv: this.options.passEnv, binDirs: [this.options.binDir, this.engine.docks.binDir].filter((dir) => dir !== undefined), user };
  }

  /** Waits for a limited time: a program that hangs must not keep every other task from starting. */
  private answer<T>(answer: Promise<T>, whose: string): Promise<T> {
    return within(answer, this.options.answerTimeoutMs ?? 60_000, whose);
  }

  /** Takes the worktrees of a finished task back. */
  private async release(taskId: number): Promise<void> {
    const task = this.engine.getTask(taskId);
    if (this.releasing.has(taskId)) return;
    this.releasing.add(taskId);
    const user = this.userOf(task);
    try {
      await this.answer(this.options.checkouts.release(task, user), "git");
      for (const { directory, worktree } of task.writes) if (worktree) await this.forgetMerged(directory, user);
    } catch (err) {
      this.options.log?.(`the worktrees of task ${taskId} stay: ${err instanceof Error ? err.message.trim() : err}`);
    } finally {
      this.releasing.delete(taskId);
    }
  }

  private userOf = (task: Task): string | null => this.options.agents[task.agent]?.user ?? null;

  private forgetMerged(directory: string, user: string | null): Promise<void> {
    const isFinished = (id: number) => this.engine.one("select 1 from tasks where id = ? and finished_at is not null", id) !== undefined;
    return this.answer(this.options.checkouts.forgetMerged(directory, isFinished, user), "git");
  }

  /** The worktrees finished tasks have left behind, because there is something in them that is not committed. */
  async leftWorktrees(spaces?: string[]): Promise<LeftWorktree[]> {
    const left: LeftWorktree[] = [];
    for (const id of this.options.checkouts.tasksWithWorktrees()) {
      if (!this.engine.one("select 1 from tasks where id = ? and finished_at is not null", id) || this.releasing.has(id)) continue;
      const task = this.engine.getTask(id);
      if (spaces && !spaces.includes(task.space)) continue;
      for (const worktree of await this.answer(this.options.checkouts.worktrees(task, this.userOf(task)), "git")) left.push({ task: { id, title: task.title }, ...worktree });
    }
    return left;
  }

  /** Removes what has become superfluous since the tasks ended: worktrees somebody has cleaned up, and branches that were merged later. Called now and then. */
  async tidy(): Promise<void> {
    const failed = (what: string) => (err: unknown) => this.options.log?.(`${what}: ${err instanceof Error ? err.message.trim() : err}`);
    const dirty = new Set((await this.leftWorktrees()).filter((w) => w.uncommitted > 0).map((w) => w.task.id));
    for (const id of this.options.checkouts.tasksWithWorktrees()) if (!dirty.has(id) && this.engine.one("select 1 from tasks where id = ? and finished_at is not null", id)) await this.release(id);
    for (const { agent, directory } of this.engine.all("select distinct t.agent, w.value ->> 'directory' directory from tasks t, json_each(t.writes) w where t.finished_at is not null and w.value ->> 'worktree' = 1")) {
      if (existsSync(directory as string)) await this.forgetMerged(directory as string, this.options.agents[agent as string]?.user ?? null).catch(failed(`merged branches of ${directory} stay`));
    }
  }

  /**
   * The command line that opens a task's session in a terminal. It comes from the same adapter and
   * the same dock as a turn, so a person works under the same rules as the agent.
   */
  async terminal(taskId: number): Promise<Argv & { sessionId: number; user: string | null }> {
    const task = this.engine.getTask(taskId);
    const session = this.engine.currentSession(taskId);
    const config = this.options.agents[task.agent];
    const adapter = config ? adapterOf(config) : null;
    const args = session?.nativeId && config ? adapter?.terminal?.(config, { nativeId: session.nativeId, model: session.model }) : null;
    if (!session || !config || !args) throw new Error(`the session of task ${taskId} cannot be opened in a terminal`);
    // The person may work where another task holds the lock: they see what they are doing.
    const user = config.user ?? null;
    await this.homeOf(user);
    const cwd = await this.place(task, user);
    const argv = await this.command(task, cwd, { command: config.command, args, mode: "terminal", sessionId: session.id });
    // A person at the terminal is not a turn: there is no turn token.
    return { ...argv, user, env: agentEnvironment(this.environment(user), config.env, this.options.accounts.env(session.account), argv.env, { TJORCH_URL: this.options.url, TJORCH_TASK: String(taskId) }), sessionId: session.id };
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
