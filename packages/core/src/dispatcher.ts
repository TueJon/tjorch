import { describeRefusal, isRefusal, type AccountRequest, type Accounts, type ChosenAccount, type KnownAccounts, type Refusal } from "./accounts.js";
import { renderBrief } from "./brief.js";
import type { AccountState } from "@tjorch/plugin-api";
import { spentBudgets, tokensLeft, type Spent } from "./budgets.js";
import type { Engine, Queued } from "./engine.js";
import { Locks } from "./locks.js";
import type { Machine } from "./machines.js";
import { passes } from "./mend.js";
import type { AgentThere, Prepared } from "./protocol.js";
import { isForMachine, type Ready, type Runners } from "./runners.js";
import type { Task } from "./types.js";
import { insist, untilStored, within } from "./patience.js";
import { lockedPlaces, PerCheckout, unlooked } from "./writes.js";

export interface DispatcherOptions {
  /** Who runs the agents. */
  runners: Runners;
  accounts: Accounts;
  /** Directory that contains the `tjorch` executable; a brief names it where that may be missing on the PATH. */
  binDir?: string;
  tickMs?: number;
  /** Called on every tick before tasks are started: checks, automations. */
  onTick?: () => void;
  /** Why no turn may start now, whatever the tasks are; null if they may. */
  hold?: () => string | null;
  log?: (message: string) => void;
}

/** After this long in the queue a task's checkouts are kept for it as soon as only running turns are in its way. */
const PATIENCE_MS = 3_600_000;
/** The longest brief that is sent, in bytes. A frame between the server and a runner has 4 MB at most. */
const LONGEST_BRIEF = 2_000_000;

/** A turn that is being prepared. It has a place already, on its runner and on its account. */
interface Slot {
  runner: string;
  account: string;
  started: Promise<void>;
}

/** What decides about the starts of one tick, looked up once for all queued tasks. */
interface Round {
  /** The runners that take orders, and how many turns still find a place there. */
  free: Map<string, number>;
  /** What is known of their machines. */
  machines: Map<string, Machine | null>;
  spent: Map<number, Spent>;
  locks: Locks;
  accounts: Map<string, KnownAccounts>;
  /** What was found for tasks with the same agent and session. Forgotten when a turn starts. */
  choices: Map<string, ChosenAccount | Refusal>;
  /** What is told to a plugin that chooses, per agent. */
  states: Map<string, AccountState[]>;
  /** Checkouts that are kept for a task that has waited for long. */
  promised: PerCheckout<{ task: number; path: string; runner: string }>;
  /** Sessions somebody had in a terminal that has not ended, and why, if its program has. */
  terminals: Map<number, string | null>;
  /** Why tasks do not start, where that is new. */
  blocked: Map<number, string | null>;
}

/**
 * Starts queued tasks: urgent first, then first in, first out, within the limits. Every turn counts that is open or being
 * prepared: an open one may still have an agent, also while nobody hears of its runner.
 */
export class Dispatcher {
  private slots = new Map<number, Slot>();
  /** Tasks whose directories are being looked at. */
  private looking = new Set<number>();
  /** What the plugin that chooses accounts said about a queued task; without `choice` while it is being asked. */
  private accounts = new Map<number, { choice?: ChosenAccount | Refusal; until: number }>();
  private timer: NodeJS.Timeout | undefined;
  private soon = false;
  /** A machine is there again; what waited for it may say so still. */
  private returned = false;
  private tookMs = 0;
  private stopping = false;
  /** When a tick last went through without an error; null before the first one. */
  tickedAt: number | null = null;

  constructor(private readonly engine: Engine, private readonly options: DispatcherOptions) {
    engine.onEvent((event) => {
      if (event.taskId === null) return;
      // New work does not wait for the next tick, nor does what waited for a place.
      if (["task.created", "task.woken", "task.reopened", "turn.ended", "session.terminal_ended"].includes(event.kind)) this.tickSoon();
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

  async start(): Promise<void> {
    await insist("what the server before was about to start cannot be forgotten", () => this.engine.forgetStarts(), this.options.log);
    if (this.stopping) return;
    this.timer = setInterval(() => this.tick(), this.options.tickMs ?? 1000);
    this.options.runners.onReady(() => (this.lookAhead(), (this.returned = true), this.tickSoon()));
    this.lookAhead();
    this.tick();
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
      if (this.mayStart()) this.startQueued();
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

  private startQueued(): void {
    const { engine } = this;
    const free = new Map([...this.options.runners.ready()].map(([runner, { places }]) => [runner, places - this.count({ runner })]));
    const inTheWay = this.options.runners.inTheWay();
    if (!this.returned && inTheWay.size === 0 && ![...free.values()].some((places) => places > 0)) return;
    const queue = engine.queue();
    const queued = new Set(queue.map((task) => task.id));
    for (const id of this.accounts.keys()) if (!queued.has(id)) this.accounts.delete(id);
    if (!queue.length) return void (this.returned = false);
    const round: Round = { free, machines: new Map([...free.keys()].map((runner) => [runner, engine.machines.of(runner)])), spent: spentBudgets(engine, "queued"), locks: new Locks(engine), accounts: new Map(), choices: new Map(), states: new Map(), promised: new PerCheckout(), terminals: new Map(engine.all("select s.task_id, t.left from terminals t join sessions s on s.id = t.session_id").map((row) => [row.task_id as number, row.left as string | null])), blocked: new Map() };
    for (const task of queue) {
      const reason = inTheWay.get(task.runner) ?? null;
      if (reason !== task.blocked && (reason !== null || (this.returned && isForMachine(task.blocked)))) round.blocked.set(task.id, reason);
      // One that is full or away holds up nobody who works elsewhere.
      if ((free.get(task.runner) ?? 0) <= 0) continue;
      if (this.slots.has(task.id) || this.looking.has(task.id)) continue;
      try {
        this.consider(task, round);
      } catch (err) {
        engine.failed(task.id, err);
      }
    }
    if (round.blocked.size) engine.tx(() => round.blocked.forEach((reason, id) => engine.setBlocked(id, reason)));
    this.returned = false;
  }

  /** Starts a queued task, or says why it does not start. One that cannot goes to a person and leaves the queue; it never blocks the tasks behind it. */
  private consider(task: Queued, round: Round): void {
    const { engine } = this;
    const agent = round.machines.get(task.runner)?.agents.find(({ name }) => name === task.agent);
    if (!agent?.adapter) return engine.failStart(task.id, agent ? `agent "${task.agent}" names an unknown adapter "${agent.named}"` : `no agent named "${task.agent}" is configured`);
    const waits = (reason: string) => void (task.blocked !== reason && round.blocked.set(task.id, reason));
    // Whatever keeps the task from starting is found out before it takes a place or a checkout from others.
    const spent = round.spent.get(task.id);
    if (spent) return engine.stopForBudget(task.id, spent);
    if (task.unlooked.length) {
      return this.look(task.id, (err) => untilStored(`why task ${task.id} does not start could not be stored`, () => passes(err) || engine.failStart(task.id, err instanceof Error ? err.message : String(err)), this.options.log));
    }
    // Whoever is in a checkout already is who the others wait for.
    const [promise] = round.locks.isIn(task.id) ? [] : task.places.flatMap((place) => round.promised.near(place)).filter(({ runner }) => runner === task.runner);
    const obstacle = promise ? { reason: `task ${promise.task} has waited longer for ${promise.path}`, soon: false } : round.locks.inTheWay(task.id, task.places, task.runner);
    if (obstacle) {
      // A task that needs several checkouts would wait for ever if others always took one of them meanwhile.
      if (obstacle.soon && engine.now().getTime() - Date.parse(task.since) > PATIENCE_MS) for (const place of task.places) round.promised.add(place, { task: task.id, path: place.path, runner: task.runner });
      return waits(obstacle.reason);
    }
    // Two at once in one session of an agent would write over each other.
    const left = round.terminals.get(task.id);
    if (left !== undefined) return waits(`the terminal of its session has not ended yet${left ? `: ${left}` : ""}`);
    const account = this.account(task, agent, round, waits);
    if (!account) return;
    const now = engine.getTask(task.id);
    if (!engine.lockCheckouts(now)) return;
    // The slot is taken here, before anything asynchronous, so no other tick can start the task as well.
    const slot: Slot = { runner: task.runner, account: account.account, started: Promise.resolve() };
    this.slots.set(task.id, slot);
    this.options.accounts.on(task.runner).begins(account.account);
    round.free.set(task.runner, round.free.get(task.runner)! - 1);
    round.locks = new Locks(engine);
    round.choices.clear();
    slot.started = this.begin(now, task.runner, account, agent);
  }

  /** Finds out which checkouts a task writes in, where whoever created it could not wait for that. */
  private look(taskId: number, failed: (err: unknown) => unknown): void {
    this.looking.add(taskId);
    const look = async () => {
      const where = () => this.engine.runnerOf(this.engine.getTask(taskId).space);
      const runner = where();
      // It may have gone to another machine meanwhile. What this one says counts for nothing then, not even that something is missing.
      const counts = () => !this.stopping && where() === runner;
      const looked = await this.options.runners.look({ runner, directories: unlooked(this.engine.getTask(taskId).writes) }).catch((err) => {
        if (counts()) throw err;
      });
      if (looked && counts()) this.engine.setWrites(taskId, looked);
    };
    void look()
      .catch(failed)
      .catch((err: unknown) => this.failed(`the directories of task ${taskId}`, err))
      .finally(() => (this.looking.delete(taskId), this.tickSoon()));
  }

  /** A checkout that a task keeps while it waits must not be taken for a plain directory: nobody would start in the repositories within it. */
  private lookAhead(): void {
    const ready = this.options.runners.ready();
    for (const { id, runner_id } of this.engine.all("select t.id, s.runner_id from tasks t join spaces s on s.id = t.space_id where finished_at is null and exists (select 1 from json_each(iif(json_valid(t.writes), t.writes, '[]')) w where w.value ->> '$.git' is null)")) {
      if (ready.has(runner_id as string) && !this.looking.has(id as number)) this.look(id as number, () => {}); // said when it is to start
    }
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

  get activeTurns(): number {
    return this.count();
  }

  /** Turns on an account of a runner. */
  running(runner: string, account: string): number {
    return this.count({ runner, account });
  }

  /** Turns that are open or being prepared, on an account of a runner, on all of it or everywhere. */
  private count({ runner, account }: { runner?: string; account?: string } = {}): number {
    const open = this.engine.one("select count(*) n from turns where ended_at is null and runner_id = coalesce(?, runner_id) and account = coalesce(?, account)", runner ?? null, account ?? null)!.n as number;
    return open + [...this.slots.values()].filter((slot) => slot.runner === (runner ?? slot.runner) && slot.account === (account ?? slot.account)).length;
  }

  /**
   * The account for a task's next turn, or null when there is none now; the reason is on the task
   * then. A plugin that chooses is asked first, which takes a moment; the task takes no place meanwhile.
   */
  private account(task: Queued, agent: AgentThere, round: Round, waits: (reason: string) => void): ChosenAccount | null {
    const { runner } = task;
    const accounts = this.options.accounts.on(runner);
    const request: AccountRequest = { agent: task.agent, candidates: agent.accounts, session: task.session, bound: !agent.sharedSessions && task.bound };
    const running = (name: string) => this.count({ runner, account: name });
    let choice: ChosenAccount | Refusal;
    if (accounts.chosenByPlugin) {
      const said = this.accounts.get(task.id);
      if (!said || (said.choice && this.engine.now().getTime() >= said.until)) {
        const key = `${runner} ${task.agent}`;
        let states = round.states.get(key);
        if (!states) round.states.set(key, (states = accounts.list(running, request.candidates)));
        return this.askForAccount(task, request, agent.adapter!, states), null;
      }
      if (!said.choice || isRefusal(said.choice)) return null;
      choice = accounts.refusal(said.choice.account, running(said.choice.account)) ?? said.choice;
    } else {
      const same = JSON.stringify([runner, task.agent, task.session, task.bound]);
      let known = round.accounts.get(runner);
      if (!known) round.accounts.set(runner, (known = new Map()));
      choice = round.choices.get(same) ?? accounts.choose(request, running, known);
      round.choices.set(same, choice);
    }
    if (!isRefusal(choice)) return this.accounts.delete(task.id), choice;
    waits(describeRefusal(choice));
    // The plugin may know another account by then.
    if (accounts.chosenByPlugin) this.accounts.set(task.id, { choice, until: this.engine.now().getTime() + 30_000 });
    return null;
  }

  private askForAccount(task: Queued, request: AccountRequest, adapter: string, states: AccountState[]): void {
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
    this.options.accounts.on(task.runner).ask({ task: this.engine.getTask(task.id), adapter, candidates: request.candidates, session: request.session, accounts: states }, request, (name) => this.count({ runner: task.runner, account: name })).then(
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

  private async begin(task: Task, runner: string, account: ChosenAccount, agent: AgentThere): Promise<void> {
    try {
      this.engine.spaces.check(task);
      const place = await this.options.runners.ask(runner, "prepare", this.engine.placeOf(task));
      if (!this.order(task, runner, account, agent, place)) await this.notNow(task);
    } catch (err) {
      try {
        await this.notNow(task, passes(err) ? null : err instanceof Error ? err.message : String(err));
      } catch (inner) {
        this.options.log?.(`task ${task.id} could not be parked: ${inner instanceof Error ? inner.message : inner}`); // it is still queued; the next tick tries again
        this.slots.delete(task.id);
      }
    }
  }

  /**
   * The turn begins, and its runner is told to start the agent. All that was known when the start began has to hold in
   * this moment: nothing waits between the look and the order. So the connection is still the one in which the runner has
   * said that the place is ready: its answer is what brought us here. False if something does not hold any more.
   */
  private order(task: Task, runner: string, { account }: ChosenAccount, agent: AgentThere, { cwd, checkouts }: Prepared): boolean {
    const { engine } = this;
    const { runners, accounts, binDir } = this.options;
    const there: Ready | undefined = runners.ready().get(runner);
    if (!there || !this.mayStart() || accounts.on(runner).refusal(account, this.count({ runner, account }) - 1) !== null) return false;
    const model = task.model ?? agent.model;
    const sharedWith = agent.sharedSessions && agent.accounts.includes(account) ? agent.accounts : [];
    // Without its brief there is no turn.
    const begun = engine.tx(() => {
      const claim = engine.claim(task.id, { revision: task.revision, adapter: agent.adapter!, account, sharedWith, model, cwd, boot: there.boot });
      if (!claim) return null;
      const brief = renderBrief(engine.briefs.of(claim.turn.id), checkouts, { binDir, user: agent.user });
      const length = Buffer.byteLength(JSON.stringify(brief));
      if (length > LONGEST_BRIEF) throw new Error(`the agent would have to read ${(length / 1e6).toFixed(1)} MB at once, and more than ${LONGEST_BRIEF / 1e6} MB are not sent`);
      return { ...claim, brief, tokensLeft: tokensLeft(engine, task.id) };
    });
    if (!begun) return false;
    this.slots.delete(task.id); // it is counted as an open one now
    const { turn, session, run, key, ...rest } = begun;
    runners.start(runner, {
      type: "start",
      purpose: "turn",
      run, cwd, account, model,
      brief: rest.brief,
      tokensLeft: rest.tokensLeft,
      task: { id: task.id, key },
      agent: task.agent,
      resume: turn.mode === "resume" ? session.nativeId : null,
      locks: lockedPlaces(task),
      turn: { id: turn.id, number: turn.seq },
      session: session.id,
      dock: task.dock,
      docks: task.docks,
    });
    return true;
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
  }

  /** Whether the agent of a task has a CLI session a person could open. */
  canTakeOver(task: Task): boolean {
    return !!this.agentOf(task)?.opensTerminal;
  }

  private agentOf({ space, agent }: Task): AgentThere | null {
    return this.engine.machines.agent(this.engine.runnerOf(space), agent);
  }

  /** Starts nothing any more. Resolves when what was being prepared has either become a turn or gone back to the queue, or after `limitMs`. */
  async stop(limitMs = 30_000): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await within(Promise.all([...this.slots.values()].map((slot) => slot.started)), limitMs, "preparing the next turns").catch((err: Error) => this.options.log?.(err.message));
  }
}
