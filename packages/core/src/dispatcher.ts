import { existsSync } from "node:fs";
import { join } from "node:path";
import { accountsOf, describeRefusal, isRefusal, type AccountRequest, type Accounts, type ChosenAccount, type KnownAccounts, type Refusal } from "./accounts.js";
import { adapterOf, opensTerminal, type AccountReading, type AgentAdapter, type AgentConfig } from "./adapters/index.js";
import { renderBrief } from "./brief.js";
import type { AccountState, Argv } from "@tjorch/plugin-api";
import { spentBudgets, type Spent } from "./budgets.js";
import { lookAt, startDirectory, type Checkouts } from "./checkouts.js";
import type { ClaimedTurn, Engine, Queued } from "./engine.js";
import { Locks } from "./locks.js";
import { turnOutputFile, type OutputHub } from "./output.js";
import type { DockRequest } from "./docks.js";
import { agentEnvironment, type EnvironmentOptions } from "./environment.js";
import { endMarked } from "./process.js";
import { databaseFails } from "./mend.js";
import { finished } from "./records.js";
import { runTurn, settle, type RunningTurn } from "./runner.js";
import type { LeftWorktree, Task } from "./types.js";
import { insist, untilStored, within } from "./patience.js";
import { checkUser } from "./user.js";
import { PerCheckout, unlooked } from "./writes.js";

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

/** What decides about the starts of one tick, looked up once for all queued tasks. */
interface Round {
  spent: Map<number, Spent>;
  locks: Locks;
  accounts: KnownAccounts;
  /** What was found for tasks with the same agent and session. Forgotten when a turn starts. */
  choices: Map<string, ChosenAccount | Refusal>;
  /** What is told to a plugin that chooses, per agent. */
  states: Map<string, AccountState[]>;
  /** Checkouts that are kept for a task that has waited for long. */
  promised: PerCheckout<{ task: number; path: string }>;
  /** Why tasks do not start, where that is new. */
  blocked: Map<number, string>;
}

/**
 * Starts queued tasks: urgent first, then first in, first out, within the limits. The limits are
 * counted from the turns this process is actually running, never from the database.
 */
export class Dispatcher {
  private slots = new Map<number, Slot>();
  private releasing = new Set<number>();
  /** Tasks whose directories are being looked at. */
  private looking = new Set<number>();
  /** What the plugin that chooses accounts said about a queued task; without `choice` while it is being asked. */
  private accounts = new Map<number, { choice?: ChosenAccount | Refusal; until: number }>();
  private users = new Map<string, Promise<{ home: string }>>();
  private timer: NodeJS.Timeout | undefined;
  private soon = false;
  private tookMs = 0;
  private stopping = false;
  /** When a tick last went through without an error; null before the first one. */
  tickedAt: number | null = null;

  constructor(private readonly engine: Engine, private readonly options: DispatcherOptions) {
    engine.onEvent((event) => {
      if (event.taskId === null) return;
      if (event.kind === "turn.stop_requested") this.slots.get(event.taskId)?.run?.interrupt({ exit: "stopped", why: "stopped on request" });
      if (event.kind === "task.done" || event.kind === "task.closed") void this.release(event.taskId);
      // New work does not wait for the next tick.
      if ((event.kind === "task.created" || event.kind === "task.woken" || event.kind === "task.reopened")) this.tickSoon();
    });
  }

  /** Looks again without waiting for the next tick. If that takes long, half of the time stays for everything else, however much happens at once. */
  private tickSoon(): void {
    if (this.soon) return;
    this.soon = true;
    const look = () => {
      this.soon = false;
      if (this.timer) this.tick();
    };
    if (this.tookMs < 20) setImmediate(look);
    else setTimeout(look, this.tookMs).unref();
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
    // From before that was written down. A checkout somebody keeps must not be taken for a plain directory.
    for (const { id } of this.engine.all("select t.id from tasks t where finished_at is null and exists (select 1 from json_each(iif(json_valid(t.writes), t.writes, '[]')) w where w.value ->> '$.git' is null)")) await this.look(id as number).catch(() => {}); // said when it is to start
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
    const began = performance.now();
    let broken = false;
    try {
      this.engine.tick();
      try {
        this.options.onTick?.();
      } catch (err) {
        // Checks and automations are extras; a broken one must not keep tasks from starting.
        this.failed("tick hook", err);
      }
      if (this.mayStart() && !this.isFull()) this.startQueued();
    } catch (err) {
      broken = true;
      this.failed("dispatcher tick", err);
    } finally {
      if (!broken) this.tickedAt = Date.now();
      this.tookMs = performance.now() - began;
    }
  }

  private mayStart(): boolean {
    return !this.stopping && !this.engine.getPause() && !this.options.hold?.();
  }

  private isFull(): boolean {
    return this.slots.size >= (this.options.maxParallel ?? 2);
  }

  private startQueued(): void {
    const { engine } = this;
    const queue = engine.queue();
    const queued = new Set(queue.map((task) => task.id));
    for (const id of this.accounts.keys()) if (!queued.has(id)) this.accounts.delete(id);
    if (!queue.length) return;
    const round: Round = { spent: spentBudgets(engine, "queued"), locks: new Locks(engine), accounts: new Map(), choices: new Map(), states: new Map(), promised: new PerCheckout(), blocked: new Map() };
    for (const task of queue) {
      if (this.isFull()) break;
      if (this.slots.has(task.id) || this.releasing.has(task.id) || this.looking.has(task.id)) continue;
      try {
        this.consider(task, round);
      } catch (err) {
        engine.failed(task.id, err);
      }
    }
    if (round.blocked.size) engine.tx(() => round.blocked.forEach((reason, id) => engine.setBlocked(id, reason)));
  }

  /** Starts a queued task, or says why it does not start. One that cannot goes to a person and leaves the queue; it never blocks the tasks behind it. */
  private consider(task: Queued, round: Round): void {
    const { engine } = this;
    const config = this.options.agents[task.agent];
    const adapter = config ? adapterOf(config) : null;
    if (!config || !adapter) return engine.failStart(task.id, config ? `agent "${task.agent}" names an unknown adapter "${config.adapter}"` : `no agent named "${task.agent}" is configured`);
    const waits = (reason: string) => void (task.blocked !== reason && round.blocked.set(task.id, reason));
    // Whatever keeps the task from starting is found out before it takes a place or a checkout from others.
    const spent = round.spent.get(task.id);
    if (spent) return engine.stopForBudget(task.id, spent);
    if (task.unlooked.length) {
      this.looking.add(task.id);
      return void this.look(task.id)
        .catch((err: unknown) => untilStored(`why task ${task.id} does not start could not be stored`, () => databaseFails(err) || engine.failStart(task.id, err instanceof Error ? err.message : String(err)), this.options.log))
        .catch((err: unknown) => this.failed(`the directories of task ${task.id}`, err))
        .finally(() => (this.looking.delete(task.id), this.tickSoon()));
    }
    // Whoever is in a checkout already is who the others wait for.
    const [promise] = round.locks.isIn(task.id) ? [] : task.places.flatMap((place) => round.promised.near(place));
    const obstacle = promise ? { reason: `task ${promise.task} has waited longer for ${promise.path}`, soon: false } : round.locks.inTheWay(task.id, task.places);
    if (obstacle) {
      // A task that needs several checkouts would wait for ever if others always took one of them meanwhile.
      if (obstacle.soon && engine.now().getTime() - Date.parse(task.since) > PATIENCE_MS) for (const place of task.places) round.promised.add(place, { task: task.id, path: place.path });
      return waits(obstacle.reason);
    }
    const account = this.account(task, config, adapter, round, waits);
    if (!account) return;
    const now = engine.getTask(task.id);
    if (!engine.lockCheckouts(now)) return;
    // The slot is taken here, before anything asynchronous, so no other tick can start the task as well.
    const slot: Slot = { account: account.account, started: Promise.resolve() };
    this.slots.set(task.id, slot);
    this.options.accounts.begins(account.account);
    round.locks = new Locks(engine);
    round.choices.clear();
    slot.started = this.begin(now, slot, account, config, adapter);
  }

  /** Finds out which checkouts a task writes in, where whoever created it could not wait for that. */
  private async look(taskId: number): Promise<void> {
    const looked = await this.answer(lookAt(unlooked(this.engine.getTask(taskId).writes)), "looking at its directories");
    if (!this.stopping) this.engine.setWrites(taskId, looked);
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
  private account(task: Queued, config: AgentConfig, adapter: AgentAdapter, round: Round, waits: (reason: string) => void): ChosenAccount | null {
    const { accounts } = this.options;
    const request: AccountRequest = { agent: task.agent, candidates: accountsOf(task.agent, config), session: task.session, bound: !config.sharedSessions && task.bound };
    const running = (name: string) => this.running(name);
    let choice: ChosenAccount | Refusal;
    if (accounts.chosenByPlugin) {
      const said = this.accounts.get(task.id);
      if (!said || (said.choice && this.engine.now().getTime() >= said.until)) {
        let states = round.states.get(task.agent);
        if (!states) round.states.set(task.agent, (states = accounts.list(running, request.candidates)));
        return this.askForAccount(task, request, adapter, states), null;
      }
      if (!said.choice || isRefusal(said.choice)) return null;
      choice = accounts.refusal(said.choice.account, this.running(said.choice.account)) ?? said.choice;
    } else {
      const same = JSON.stringify([task.agent, task.session, task.bound]);
      choice = round.choices.get(same) ?? accounts.choose(request, running, round.accounts);
      round.choices.set(same, choice);
    }
    if (!isRefusal(choice)) return this.accounts.delete(task.id), choice;
    waits(describeRefusal(choice));
    // The plugin may know another account by then.
    if (accounts.chosenByPlugin) this.accounts.set(task.id, { choice, until: this.engine.now().getTime() + 30_000 });
    return null;
  }

  private askForAccount(task: Queued, request: AccountRequest, adapter: AgentAdapter, states: AccountState[]): void {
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
    };
    this.options.accounts.ask({ task: this.engine.getTask(task.id), adapter: adapter.id, candidates: request.candidates, session: request.session, accounts: states }, request, (name) => this.running(name)).then(
      (choice) =>
        answered(() => {
          const now = this.engine.now().getTime();
          this.accounts.set(task.id, { choice, until: isRefusal(choice) ? (choice.until ? Date.parse(choice.until) : now + 30_000) : now + 10_000 });
          if (isRefusal(choice)) this.engine.setBlocked(task.id, describeRefusal(choice));
          else this.tickSoon();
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
      // All that was known when the start began has to hold in this moment, in which the turn begins: nothing waits between the two.
      const accountIsFree = this.options.accounts.refusal(account.account, this.running(account.account) - 1) === null;
      if (this.mayStart() && accountIsFree) claim = this.engine.claim(task.id, { revision: task.revision, adapter: adapter.id, account: account.account, sharedWith, model, cwd, user });
      if (!claim) return await this.notNow(task);
      const resume = claim.turn.mode === "resume" ? claim.session.nativeId : null;
      const brief = renderBrief(this.engine.briefs.of(claim.turn.id), this.options.checkouts.of(task), { binDir: this.options.binDir, user });
      const headless = adapter.headless(config, { brief, resume, model });
      const argv = await this.command(task, cwd, { command: config.command, args: headless.args, mode: "headless", sessionId: claim.session.id });
      // A stop or take-over that came while the command was being prepared found no process to stop.
      // The turn is settled here, without ever starting the agent.
      if (this.stopping || this.engine.getTurn(claim.turn.id).stopRequested) {
        await settle(this.engine, claim.turn.id, this.stopping ? { exit: "interrupted", failure: { kind: "restart", planned: true }, diagnostic: "the server stopped before the agent was started", unstarted: true } : { exit: "stopped", diagnostic: "stopped before the agent was started" }, this.options.log);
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
        this.tickSoon();
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        if (claim) await settle(this.engine, claim.turn.id, { exit: "failed", diagnostic: `could not start: ${message}` }, this.options.log);
        else return await this.notNow(task, databaseFails(err) ? null : message);
      } catch (inner) {
        this.options.log?.(`task ${task.id} could not be parked: ${inner instanceof Error ? inner.message : inner}`); // it is still queued; the next tick tries again
      }
      this.slots.delete(task.id);
    }
  }

  /**
   * The start of a turn comes to nothing, because something has changed while it was prepared: the server stops, all is
   * paused, the account is held, the database does not answer, or somebody has moved, stopped, closed the task or given
   * it to another agent. If it is still queued, the next tick begins anew with what holds then. Only a task that cannot
   * start as it is goes to a person, with `why`.
   */
  private async notNow(task: Task, why: string | null = null): Promise<void> {
    await untilStored(`the start of task ${task.id} could not be taken back`, () => {
      const isAsItWas = !this.stopping && this.engine.getTask(task.id).revision === task.revision;
      if (why !== null && isAsItWas) this.engine.failStart(task.id, why);
      else this.engine.leaveCheckouts(task.id);
    }, this.options.log);
    this.slots.delete(task.id);
    if (finished(this.engine.getTask(task.id))) void this.release(task.id);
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

  /** What the agent of this name runs with, and as whom, for whatever else runs in its place. Refuses a user of whom it is not certain that he is kept from the server's secrets. */
  async environmentOf(agent: string): Promise<EnvironmentOptions> {
    const config = this.options.agents[agent];
    if (!config) throw new Error(`no agent named "${agent}" is configured`);
    await this.homeOf(config.user ?? null);
    return this.environment(config.user ?? null);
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
    if (this.releasing.has(taskId)) return;
    this.releasing.add(taskId);
    const { checkouts } = this.options;
    try {
      const repositories = this.engine.all("select checkout from worktrees where task_id = ?", taskId);
      await this.answer(checkouts.release({ id: taskId }), "git");
      for (const { checkout } of repositories) await this.answer(checkouts.forgetMerged(checkout as string), "git");
    } catch (err) {
      this.options.log?.(`the worktrees of task ${taskId} stay: ${err instanceof Error ? err.message.trim() : err}`);
    } finally {
      this.releasing.delete(taskId);
    }
  }

  /** The worktrees finished tasks have left behind, because there is something in them that is nowhere else. */
  async leftWorktrees(spaces?: string[]): Promise<LeftWorktree[]> {
    const left: LeftWorktree[] = [];
    for (const { id, title, space_id } of this.engine.all("select id, title, space_id from tasks where finished_at is not null and id in (select task_id from worktrees where state != 'gone') order by id")) {
      if (this.releasing.has(id as number) || (spaces && !spaces.includes(space_id as string))) continue;
      for (const worktree of await this.answer(this.options.checkouts.worktrees({ id: id as number }), "git")) left.push({ task: { id: id as number, title: title as string }, ...worktree });
    }
    return left;
  }

  /** Removes what has become superfluous since the tasks ended: worktrees somebody has cleaned up, and branches that were merged later. Called now and then. */
  async tidy(): Promise<void> {
    const stay = new Set((await this.leftWorktrees()).filter((w) => w.why !== null).map((w) => w.task.id));
    for (const { id } of this.engine.all("select id from tasks where finished_at is not null and id in (select task_id from worktrees where state != 'gone')")) if (!stay.has(id as number)) await this.release(id as number);
    for (const { checkout } of this.engine.all("select distinct checkout from worktrees where state = 'gone'")) {
      if (existsSync(checkout as string)) await this.answer(this.options.checkouts.forgetMerged(checkout as string), "git").catch((err: Error) => this.options.log?.(`merged branches of ${checkout} stay: ${err.message.trim()}`));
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
