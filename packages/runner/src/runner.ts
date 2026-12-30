import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BUILD, CommandError, fits, insist, ORDERS, passes, PerCheckout, PROTOCOL, QUESTIONS, toRunner, userOf, type AccountLimits, type AccountReading, type AccountSaid, type AgentThere, type Ask, type Credits, type DockInfo, type End, type FromRunner, type LeftBehind, type MachineRecord, type NamedCommit, type Place, type Prepare, type Prepared, type ProbeOrder, type Questions, type Quota, type RunOutcome, type RunPhase, type RunRecord, type RunnerRecord, type StartOrder, type StoredThere, type Stop, type TaskRef, type TerminalOrder, type ToRunner, type TurnOrder, type Usage, type Welcome } from "@tjorch/core";
import type { Schema } from "@tjorch/client/schema";
import { Desk } from "./desk.js";
import { newest, overspends } from "./logins.js";
import type { Page } from "./output.js";
import type { Ended } from "./process.js";
import type { RunnerRecords, Tree } from "./records.js";
import { Screens, type Screen } from "./screens.js";

/** What is known of a run while its agent works. */
export interface Progress {
  nativeId?: string | null;
  usage?: Usage | null;
  contextTokens?: number | null;
  /** Since when its agent has given no sign of life, once that is worth telling. */
  silentSince?: number | null;
  left?: string | null;
}

export type Outcome = RunOutcome & Pick<Progress, "nativeId" | "usage" | "contextTokens">;

export interface Running {
  /** Resolves when the agent and all it started have ended. Never rejects. */
  done: Promise<Outcome>;
  /** Ends the agent. The first reason counts. */
  interrupt(stop: Stop): void;
}

/** Who hears of what changes while a run goes on. */
export interface Tell {
  hasEnding(): boolean;
  progress(what: Progress): void;
  account(said: AccountReading): void;
}

/** Everything is ready: this starts the program. */
export type Start = (tell: Tell) => Running;

/** Who starts and ends agents for a runner, and makes and removes the worktrees they work in. */
export interface Launcher {
  /** The directory of all worktrees. */
  readonly worktrees: string;
  agents(): AgentThere[];
  /** The agent of tasks that name none. */
  readonly agent: string | null;
  /** Whether probes may run. */
  readonly probes: boolean;
  /** Whether the machine has a battery. */
  readonly battery: boolean;
  /** What there is too little of to start an agent. */
  short(): Machine["short"];
  accounts(): AccountLimits[];
  docks(): DockInfo[];
  /** The dock the first space begins with. */
  readonly dock: string;
  look(directories: string[]): Promise<Questions["look"]["answer"]>;
  prepare(task: Prepare): Promise<Prepared>;
  commit(named: NamedCommit): Promise<string>;
  /** What checkouts an agent has worked in have that is nowhere else. */
  unpushed(agent: string, directories: string[]): Promise<LeftBehind[]>;
  programs(fresh: boolean): Promise<Questions["programs"]["answer"]>;
  /** What the output of turns and the worktrees take. */
  storage(): Promise<StoredThere>;
  models(agent: string): Promise<string[]>;
  /** Asks the program of an agent how much of an account is used. */
  quotas(agent: string, account: string): Promise<AccountReading>;
  /** Down to how many credits turns on an account may go, once its quota is used up; null if they may spend none. */
  creditsKept(account: string): number | null;
  /** A task is over. `busy` says of the key of a task whether an agent may still be in its worktrees; they stay as long. */
  release(task: TaskRef, busy: (key: string) => boolean): Promise<void>;
  /** Removes what the task with this key, or every one, has left that is over. */
  tidy(busy: (key: string) => boolean, key?: string): Promise<void>;
  /** Makes everything ready for an agent, and returns what starts it. Refuses, with the reason, what cannot be started. The agent shows the token when it calls. */
  ready(order: TurnOrder, mark: string, token: string): Promise<Start>;
  /** The same for the program of a probe. */
  probe(order: ProbeOrder, mark: string): Promise<Start>;
  /** The same for the terminal of a session, which has a screen. */
  terminal(order: TerminalOrder, mark: string): Promise<(tell: Tell) => Running & { screen: Screen }>;
  /** What a turn has printed after an entry. If that is nothing yet, it waits a while for more, as long as `ends` has not happened. */
  output(turn: number, after: number, at: number, ends?: Promise<unknown>): Promise<Page>;
  /** The OS user an agent runs as; null for the runner's own. */
  user(agent: string): string | null;
  /** All that agents may run as. */
  users(): Array<string | null>;
  /** The marks of the processes of a user. */
  marks(user: string | null): Promise<string[]>;
  end(marks: string[]): Promise<Ended>;
  /** Ends the programs that were only asked something. */
  close(): Promise<void>;
}

export interface RunnerOptions {
  id: string;
  records: RunnerRecords;
  /** Opens a connection to the server. */
  dial(): Promise<End<FromRunner>>;
  /** Proves to a server on another machine that this is the runner it was paired with. */
  sign?(nonce: string): string;
  /** Hears when the server has let this runner in, which is null, and why there is no connection, once for each reason. */
  connection?(why: string | null): void;
  launcher: Launcher;
  /** So many agents may run at a time. */
  places: number;
  /** Hears that an agent is started, and once a minute whether any is at work. */
  busy?(busy: boolean): void;
  log?: (message: string) => void;
}

/** A run as it is written down. Its times are those of this machine. */
interface Run {
  purpose: StartOrder["purpose"];
  /** Null for a probe, for a terminal of a version before this one, and for a name this runner had never heard of. */
  task: TaskRef | null;
  /** What all of its processes carry. */
  mark: string;
  places: Place[];
  /** The session of the agent it goes on with. */
  resume: string | null;
  phase: RunPhase;
  at: number;
  nativeId: string | null;
  usage: Usage | null;
  contextTokens: number | null;
  silentSince: number | null;
  left: string | null;
  /** What its agent has said last, each with the id of its call: the server takes each once. */
  notes: RunRecord["notes"];
  ending: RunRecord["ending"];
  outcome: RunOutcome | null;
}

interface Account {
  at: number;
  quotas: Quota[];
  credits: Credits | null;
}

type Machine = { at: number } & Omit<MachineRecord, "kind">;

/** A run that has not ended. */
interface Living {
  run: Run;
  /** The turn it is, and its account. Null for one that an earlier start has left. */
  turn: number | null;
  account: string | null;
  /** So many it may use; null without a limit. */
  tokens: number | null;
  /** What it has seen of its account. */
  saw: AccountReading;
  /** Why it is to end. */
  stop: Stop | null;
  interrupt: ((stop: Stop) => void) | null;
  done: Promise<void>;
}

interface Link {
  end: End<FromRunner>;
  welcomed: boolean;
  /** Records to send, by what they are about, in the order of their numbers. */
  pending: Map<string, { kind: RunnerRecord["kind"]; name: string }>;
  /** Sent, and not yet confirmed. */
  flying: Map<string, number>;
  /** What the server has to hear before it may start anything here. */
  first: Set<string>;
  current: boolean;
}

/** The most time between two tries to reach the server. */
const LONGEST_WAIT_MS = 30_000;
const FLYING = 50;
/** So long the end of a run stays here after the server has it. The records note as `heardAt` when that was seen. */
const KEPT_MS = 30 * 24 * 3_600_000;
/** What keeps a worktree of a finished task may have gone without anybody saying so: a file was committed, a repository can be reached again. */
const TIDY_MS = 3_600_000;
/** How often it looks whether the machine has changed. */
const LOOK_MS = 60_000;
/** What an agent was stopped by when nobody decided about its turn. */
const restarted = (planned: boolean, unstarted: boolean): Outcome => ({
  exit: "interrupted",
  failure: { kind: "restart", planned },
  diagnostic: `tjorch ${planned ? "stopped" : "crashed"} ${unstarted ? "before the agent was started" : "during the turn"}`,
  ...(unstarted ? { unstarted } : {}),
});

/**
 * Runs agents for a server that may be on another machine. It writes down what it is told and what becomes of it before
 * it does or says anything, and sends the server its records until they are confirmed. Whether an agent runs,
 * only the runner says; when a turn starts, only the server.
 */
export class Runner {
  /** Where agents turn to while they work. */
  readonly desk: Desk;
  private readonly screens = new Screens((chunk) => this.link?.end.send(chunk));
  private readonly records: RunnerRecords;
  private readonly boot = randomUUID();
  private readonly living = new Map<string, Living>();
  private link: Link | null = null;
  /** Something that passes kept an order from being taken. The server hears when it has. */
  private refused = false;
  /** Users whose processes could not be looked at since the start, and why. */
  private readonly unseen = new Map<string | null, string>();
  private stopping = false;
  private closed = false;
  private has: number | null = null;
  /** Ends the wait for the next connection. */
  private wake = () => {};
  private idle: Array<() => void> = [];
  private tidying: NodeJS.Timeout | undefined;
  private looking: NodeJS.Timeout | undefined;

  constructor(private readonly options: RunnerOptions) {
    this.records = options.records;
    this.desk = new Desk({ look: (directories) => options.launcher.look(directories), send: () => this.link && this.send(this.link), log: (message) => options.log?.(message) });
    this.records.onWrite = ({ kind, name }) => {
      if (!this.link?.welcomed) return;
      this.link.pending.delete(`${kind} ${name}`);
      this.link.pending.set(`${kind} ${name}`, { kind, name });
      this.send(this.link);
    };
  }

  /** Ends what an earlier start has left behind, and connects. */
  async start(): Promise<void> {
    const { log } = this.options;
    await insist("the start of the runner is not written down", () => this.records.begin(this.boot), log);
    await this.endLeftovers();
    this.tidy();
    this.tidying = setInterval(() => this.tidy(), TIDY_MS).unref();
    // Each start says so anew: the server may only hear now that an earlier one has refused an order, and waits for this.
    await insist("what this machine has room for is not written down", () => this.sayMachine(), log);
    this.looking = setInterval(() => this.lookAround(), LOOK_MS).unref();
    void this.stayConnected();
  }

  /** The number of the latest record the server is known to have. Null as long as it has not said. */
  get confirmed(): number | null {
    return this.has;
  }

  /** Takes nothing more, and resolves when all that runs has ended by itself. `stop` need not wait for that. */
  async drain(): Promise<void> {
    await this.takeNothing();
    await Promise.all([...this.living.values()].map((living) => living.done));
  }

  /** The server hears that there is no place left. An order that crosses this is refused, and the refusal arrives too: none is lost with the connection. */
  private async takeNothing(): Promise<void> {
    this.stopping = true;
    await insist("that this machine takes nothing more is not written down", () => this.closed || this.sayMachine(), this.options.log);
  }

  /** Ends all agents and says so, as far as that works within the limit. What is left then, or cannot be said without a connection, the next start ends and says. */
  async stop(limitMs = 30_000): Promise<void> {
    const full = this.takeNothing();
    clearInterval(this.tidying);
    clearInterval(this.looking);
    const { diagnostic: why, exit, failure } = restarted(true, false);
    for (const name of this.living.keys()) this.end(name, { exit, why: why!, failure });
    const quiet = Promise.all([full, this.options.launcher.close(), ...[...this.living.values()].map((living) => living.done)]).then(() => this.delivered());
    let limit: NodeJS.Timeout;
    await Promise.race([quiet, new Promise((r) => (limit = setTimeout(r, limitMs)))]);
    clearTimeout(limit!);
    this.closed = true;
    this.wake();
    this.link?.end.close("the runner is being stopped");
  }

  /** Resolves when the server has everything, or nobody is there to tell. */
  private delivered(): Promise<void> {
    const { link } = this;
    if (!link || (link.welcomed && link.pending.size + link.flying.size === 0)) return Promise.resolve();
    return new Promise((resolve) => this.idle.push(resolve));
  }

  /* The connection */

  private async stayConnected(): Promise<void> {
    let said = "";
    for (let wait = 250; !this.closed; wait = Math.min(wait * 2, LONGEST_WAIT_MS)) {
      let why: string;
      try {
        const talked = await this.talk(await this.options.dial());
        why = talked.why;
        if (talked.welcomed) [wait, said] = [125, ""];
      } catch (err) {
        why = text(err);
      }
      // Once for each reason: this may go on for days.
      if (!this.closed && why !== said) this.options.connection?.((said = why));
      if (!this.closed) await this.rest(wait);
    }
  }

  /** The timer holds the process: it may have nothing else to do until the server is back. */
  private rest(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => (clearTimeout(timer), resolve());
    });
  }

  /** Resolves when the connection is closed, with whether the server had let this runner in. */
  private talk(end: End<FromRunner>): Promise<{ welcomed: boolean; why: string }> {
    return new Promise((resolve) => {
      const link: Link = { end, welcomed: false, pending: new Map(), flying: new Map(), first: new Set(), current: false };
      this.link = link;
      end.open({
        message: (message) => {
          try {
            this.hear(link, toRunner(message));
          } catch (err) {
            // What could not be written down has not been heard. The next connection compares anew.
            end.close(text(err));
          }
        },
        closed: (why) => {
          if (this.link === link) this.link = null;
          this.desk.connected(false);
          this.screens.lost();
          this.idle.splice(0).forEach((told) => told());
          resolve({ welcomed: link.welcomed, why });
        },
      });
    });
  }

  private hear(link: Link, message: ToRunner): void {
    if (message.type === "challenge") return link.end.send({ type: "hello", protocol: PROTOCOL, build: BUILD, runner: this.options.id, signature: this.options.sign?.(message.nonce) ?? null, boot: this.boot, now: Date.now(), rev: this.records.rev, boots: this.records.boots(), tasks: this.records.tasksWithTrees() });
    if (message.type === "welcome") return this.compare(link, message);
    if (message.type === "start") return this.accept(message);
    if (message.type === "stop") return this.end(message.run, message);
    if (message.type === "ask") return void this.answer(link, message);
    if (message.type === "release") return this.free(message.task);
    if (message.type === "answer") return this.desk.hear(message);
    if (message.type === "ack") {
      this.has = Math.max(this.has ?? 0, message.rev);
      for (const [key, rev] of link.flying) if (rev === message.rev) link.flying.delete(key);
      this.tryTo("that the server knows how a probe or a terminal has ended", () => this.records.forgetOthers(message.rev));
      return this.send(link);
    }
    if (message.type !== "refused") return this.screens.hear(message);
    // Whatever runs here has nobody any more whom it works for. What it has done so far stays where it is.
    if (message.why === "revoked") for (const name of [...this.living.keys()]) this.end(name, { exit: "stopped", why: message.text });
    link.end.close(message.text);
  }

  /** Says everything the server has not heard, and what became of the runs it takes for open. */
  private compare(link: Link, { have, open, stop, texts }: Welcome): void {
    this.desk.texts = texts;
    this.has = have;
    this.records.forgetBoots(have);
    this.records.forgetRuns(have, Date.now() - KEPT_MS);
    this.records.forgetOthers(have);
    const found = open.map((name) => ({ name, rev: this.records.read("run", name)?.rev ?? null }));
    const again = new Map([...found, ...[...this.living.keys()].map((name) => ({ name, rev: this.records.read("run", name)?.rev ?? null }))].flatMap(({ name, rev }) => (rev !== null && rev <= have ? [[name, rev]] : [])));
    for (const [name] of [...again].sort(([, a], [, b]) => a - b)) link.pending.set(`run ${name}`, { kind: "run", name });
    for (const { kind, name } of this.records.above(have)) link.pending.set(`${kind} ${name}`, { kind, name });
    link.first = new Set(link.pending.keys());
    link.welcomed = true;
    this.desk.connected(true);
    this.options.connection?.(null);
    for (const { name, rev } of found) {
      if (rev !== null) continue;
      link.first.add(`run ${name}`);
      if (!this.living.has(name)) this.clear(name, { ...UNKNOWN, mark: name });
    }
    for (const order of stop) this.end(order.run, order);
    this.send(link);
  }

  private send(link: Link): void {
    if (link !== this.link || !link.welcomed) return;
    for (const [key, { kind, name }] of link.pending) {
      // One after the other for each run, and never a number before a lower one: the server keeps only the highest.
      if (link.flying.size >= FLYING || link.flying.has(key)) break;
      const { rev, body } = this.records.read<Run & Account & Machine & Tree>(kind, name)!;
      link.pending.delete(key);
      link.flying.set(key, rev);
      link.first.delete(key);
      link.end.send({ type: "record", rev, ageMs: Math.max(0, Date.now() - body.at), record: RECORD[kind](name, body) });
    }
    if (!link.current && link.first.size === 0) {
      link.current = true;
      link.end.send({ type: "current" });
    }
    this.desk.send(link.end, (run) => !link.pending.has(`run ${run}`));
    if (link.pending.size + link.flying.size === 0) this.idle.splice(0).forEach((resolve) => resolve());
  }

  private write(kind: RunnerRecord["kind"], name: string, body: Run | Account | Machine): void {
    this.records.write(kind, name, body);
  }

  private sayMachine(): void {
    this.write("machine", "", { at: Date.now(), ...this.machine() });
  }

  private machine(): Omit<Machine, "at"> {
    const { launcher, places } = this.options;
    const short = launcher.short();
    return { places: this.stopping ? null : short ? 0 : places, worktrees: launcher.worktrees, agents: launcher.agents(), agent: launcher.agent, accounts: launcher.accounts(), docks: this.docks(), dock: launcher.dock, probes: launcher.probes, battery: launcher.battery, short };
  }

  /** A list that cannot be read takes away nothing that is known. */
  private docks(): Machine["docks"] {
    try {
      return this.options.launcher.docks();
    } catch (err) {
      this.options.log?.(`the list of docks cannot be read, so the last one holds: ${text(err)}`);
      return this.records.read<Machine>("machine", "")?.body.docks ?? [];
    }
  }

  /** Docks come and go without a word to the runner, and so does the mains. */
  private lookAround(): void {
    this.options.busy?.([...this.living.values()].some(({ turn }) => turn !== null));
    this.tryTo("what there is on this machine now", () => {
      const { at, ...said } = this.records.read<Machine>("machine", "")!.body;
      if (!isDeepStrictEqual(said, this.machine())) this.sayMachine();
    });
  }

  /* What is asked, and the worktrees */

  /** Whoever asked waits in this connection only. */
  private async answer(link: Link, ask: Ask): Promise<void> {
    const { id } = ask;
    try {
      link.end.send({ type: "answer", id, ok: await this.answerTo(ask) });
    } catch (err) {
      link.end.send({ type: "answer", id, error: { code: passes(err) ? "busy" : err instanceof CommandError ? err.code : null, message: text(err) } });
    }
  }

  private async answerTo(ask: Ask): Promise<Questions[Ask["name"]]["answer"]> {
    const { launcher } = this.options;
    fits(QUESTIONS[ask.name].body as Schema, ask.body, "the question");
    switch (ask.name) {
      case "look":
        return launcher.look(ask.body);
      case "prepare":
        return launcher.prepare(ask.body);
      case "commit":
        return launcher.commit(ask.body);
      case "unpushed":
        return launcher.unpushed(ask.body.agent, ask.body.directories);
      case "machine":
        this.sayMachine();
        return null;
      case "programs":
        return launcher.programs(ask.body.fresh);
      case "models":
        return launcher.models(ask.body.agent);
      case "quotas": {
        const { agent, account } = ask.body;
        // Of one that an earlier start has left it is not known on which account it is, and as long as nobody can look, not whether there is one.
        if (this.stopping || this.unseen.size || [...this.living.values()].some((living) => living.account === account || unknown(living.run))) throw new CommandError("busy", `the program of "${agent}" is not asked now`);
        return aged(await launcher.quotas(agent, account));
      }
      case "output": {
        const { turn, after, at, wait } = ask.body;
        // Looked up first: what ends while it is read may have printed more by then. What an earlier start has left prints for nobody.
        const living = [...this.living.values()].find((living) => living.turn === turn);
        const page = await launcher.output(turn, after, at, wait ? living?.done : undefined);
        return { ...page, over: !living && !page.entries.length };
      }
      case "storage":
        return launcher.storage();
      case "screen": {
        const { run } = ask.body;
        if (!this.screens.has(run)) {
          const outcome = this.records.read<Partial<Run>>("run", run)?.body.outcome;
          throw new CommandError(outcome?.refused?.lasting === false ? "busy" : "invalid_state", outcome?.diagnostic ?? "the terminal has ended");
        }
        return this.screens.show(ask.id, run);
      }
    }
  }

  /** Whether an agent may be at work for the task with a key. One nothing is known of may be at work for any. */
  private readonly busy = (key: string): boolean => this.unseen.size > 0 || [...this.living.values()].some(({ run }) => unknown(run) || run.task?.key === key);

  private free(task: TaskRef): void {
    this.options.launcher.release(task, this.busy).catch((err) => this.options.log?.(`the worktrees of task ${task.id} stay for now: ${text(err)}`));
  }

  private tidy(key?: string): void {
    if (this.stopping) return; // the next start does it
    this.options.launcher.tidy(this.busy, key).catch((err) => this.options.log?.(`what finished tasks have left stays for now: ${text(err)}`));
  }

  /* The runs */

  private accept(order: StartOrder): void {
    // What became of it is the answer, if this order was heard before.
    if (this.records.read("run", order.run)) return this.sayAgain(order.run);
    if (this.living.has(order.run)) return;
    const { launcher, id } = this.options;
    const wrong = ORDERS[order.purpose].check(order, "the order");
    if (wrong) return this.write("run", order.run, { ...UNKNOWN, purpose: order.purpose, phase: "ended", at: Date.now(), outcome: never(wrong) });
    const user = launcher.user(order.agent);
    const mark = `${order.run}/${id}${user === null ? "" : `@${user}`}`;
    const run: Run = { ...UNKNOWN, purpose: order.purpose, mark, phase: "accepted", at: Date.now(), ...(order.purpose === "turn" && { places: order.locks }), ...(order.purpose !== "probe" && { task: order.task, resume: order.resume }) };
    const why = this.whyNot(order);
    if (why) {
      this.write("run", order.run, { ...run, phase: "ended", outcome: notNow(why) });
      this.refused = true;
      return;
    }
    this.write("run", order.run, run);
    if (order.purpose === "probe") {
      const living = this.watch(order.run, run);
      living.done = this.run(order.run, living, () => launcher.probe(order, mark));
      return;
    }
    if (order.purpose === "terminal") {
      this.screens.expect(order.run);
      const living = this.watch(order.run, run);
      living.done = this.run(order.run, living, async () => {
        const start = await launcher.terminal(order, mark);
        return (tell) => {
          const running = start(tell);
          this.screens.opened(order.run, running.screen);
          return running;
        };
      });
      return;
    }
    const living = this.watch(order.run, run, order);
    const token = this.desk.open({ run: order.run, turn: order.turn.id, task: order.task.id, kept: () => living.run, keep: (what, certain) => this.keep(order.run, living, what, certain) });
    living.done = this.run(order.run, living, () => launcher.ready(order, mark, token));
    this.options.busy?.(true);
  }

  private watch(name: string, run: Run, order: TurnOrder | null = null): Living {
    const living: Living = { run, turn: order && order.turn.id, account: order && order.account, tokens: order && order.tokensLeft, saw: { quotas: [] }, stop: null, interrupt: null, done: Promise.resolve() };
    this.living.set(name, living);
    return living;
  }

  /** Sends the record of a run once more, unless it is on its way. */
  private sayAgain(name: string): void {
    const { link } = this;
    const key = `run ${name}`;
    if (!link || link.flying.has(key) || link.pending.has(key)) return;
    link.pending.set(key, { kind: "run", name });
    this.send(link);
  }

  /** What is in the way of an order for now. A probe works in no checkout, and a person at a terminal sees what else goes on there; neither is one of the agents that are counted. */
  private whyNot(order: StartOrder): string | null {
    if (this.stopping) return "tjorch is being stopped on the agent's machine";
    // An agent nobody knows of may be at work, in any checkout.
    for (const why of this.unseen.values()) return `what an earlier start left behind cannot be looked for: ${why}`;
    if (order.purpose === "probe") return null;
    const { places } = this.options;
    const runs = [...this.living.values()].map(({ run }) => run);
    const agents = runs.filter(({ purpose }) => purpose === "turn");
    if (order.purpose === "turn" && agents.length >= places) return `all ${places} places for agents are taken`;
    if (runs.some(unknown)) return "an agent nothing is known of has not ended yet";
    const same = order.resume !== null && runs.find(({ resume, nativeId }) => [resume, nativeId].includes(order.resume));
    if (same) return `another ${same.purpose} of the same session has not ended yet`;
    if (order.purpose === "terminal") return null;
    const inUse = new PerCheckout<true>();
    for (const run of agents) for (const place of run.places) inUse.add(place, true);
    const taken = order.locks.find((place) => inUse.near(place).length > 0);
    return taken ? `another turn in ${taken.path} has not ended yet` : null;
  }

  private async run(name: string, living: Living, ready: () => Promise<Start>): Promise<void> {
    let outcome: Outcome;
    try {
      outcome = await this.begin(name, living, await ready());
    } catch (err) {
      outcome = never(text(err));
    }
    await this.finish(name, living, outcome);
  }

  private async begin(name: string, living: Living, start: Start): Promise<Outcome> {
    // A stop that came while everything was made ready found no process to end.
    if (living.stop) return living.stop.failure?.kind === "restart" ? restarted(true, true) : { exit: living.stop.exit, failure: living.stop.failure, unstarted: true, diagnostic: "stopped before the agent was started" };
    try {
      this.note(name, living, { phase: "begun" });
    } catch (err) {
      return notNow(`it could not be written down: ${text(err)}`);
    }
    const running = start({
      hasEnding: () => living.run.ending !== null,
      progress: (what) => {
        this.tryTo("the state of a run", () => this.note(name, living, what));
        this.endSpent(name, living);
      },
      account: (said) => {
        const account = living.account!; // a probe says nothing of one
        this.tryTo(`what the provider said about the account ${account}`, () => this.noteAccount(account, said));
        living.saw = newest([living.saw, said]);
        this.endOverspent(account);
      },
    });
    living.interrupt = running.interrupt;
    return running.done;
  }

  private note(name: string, living: Living, what: Partial<Run>): void {
    living.run = { ...living.run, ...what, at: Date.now() }; // whatever happens to this try, the next one says it all
    this.write("run", name, living.run);
  }

  /** What an agent hears of. If it cannot be written down it has not been said, unless the server knows it: then the next one says it as well. */
  private keep(name: string, living: Living, what: Partial<Run>, certain: boolean): void {
    const { run } = living;
    try {
      this.note(name, living, what);
    } catch (err) {
      if (!certain) living.run = run;
      throw err;
    }
  }

  private noteAccount(name: string, { quotas, credits }: AccountReading): void {
    const was = this.records.read<Account>("account", name)?.body;
    const key = `account ${name}`;
    // What the server has confirmed it does not hear again: a person may have said since that it is no longer true.
    const heard = this.link?.welcomed && !this.link.pending.has(key) && !this.link.flying.has(key);
    const others = heard || !was ? [] : was.quotas.filter((old) => !quotas.some(({ window }) => window === old.window));
    this.write("account", name, { at: Date.now(), quotas: [...others, ...quotas], credits: credits === undefined ? (heard ? null : (was?.credits ?? null)) : credits });
  }

  /** Ends the turns that go on with credits nobody has allowed them to spend, unless they have already chosen how to end. The server cannot: it may be away for days. */
  private endOverspent(account: string): void {
    const runs = [...this.living].filter(([, living]) => living.account === account);
    const over = overspends(newest(runs.map(([, { saw }]) => saw)), this.options.launcher.creditsKept(account));
    if (!over) return;
    for (const [name, { run }] of runs) if (!run.ending) this.end(name, { exit: "failed", why: "the account's quota is used up, and its credits are not to be spent", failure: { kind: "quota", resetAt: over.until } });
  }

  /** The same for a budget. The server counts all turns that share one, but only as long as it hears of them. */
  private endSpent(name: string, { tokens, run: { usage, ending } }: Living): void {
    if (tokens === null || ending || !usage || usage.inputTokens + usage.outputTokens < tokens) return;
    this.end(name, { exit: "failed", why: "the token budget is used up", failure: { kind: "budget" } });
  }

  /** The end of a run, or that nothing is known of it, is written down however long that takes: nothing else would ever say so. */
  private async finish(name: string, living: Living, outcome: Outcome | null): Promise<void> {
    await this.desk.close(name);
    const { nativeId = living.run.nativeId, usage = living.run.usage, contextTokens = living.run.contextTokens, ...rest } = outcome ?? {};
    const run: Run = { ...living.run, nativeId, usage, contextTokens, phase: outcome ? "ended" : "unknown", at: Date.now(), silentSince: null, left: null, outcome: outcome && (rest as RunOutcome) };
    this.screens.flush(name);
    await insist("the end of a run is not written down", () => this.closed || this.write("run", name, run), this.options.log);
    this.living.delete(name);
    this.screens.ended(name, outcome?.diagnostic);
    // Only now: said before it, the server would hear of the refusal last and wait for room for ever.
    this.refused ||= outcome?.refused?.lasting === false;
    if (run.purpose !== "probe") this.tidy(run.task?.key);
    await this.sayRoom();
  }

  /** What kept an order from being taken may have passed. */
  private async sayRoom(): Promise<void> {
    if (this.refused) await insist("what this machine has room for is not written down", () => this.closed || this.stopping || (this.sayMachine(), (this.refused = false)), this.options.log);
  }

  private end(name: string, stop: Stop): void {
    const living = this.living.get(name);
    // The server only stops what it has ordered or heard of; if that is not written down, the line is closed already.
    if (!living) return void (this.records.read("run", name) && this.sayAgain(name));
    living.stop ??= stop;
    living.interrupt?.(stop);
  }

  /* What nobody looks after any more */

  private async endLeftovers(): Promise<void> {
    const { launcher, log } = this.options;
    const open = new Map(this.records.open<Run>().map(({ name, body }) => [name, body]));
    const look = async (user: string | null) => {
      for (const [name, run] of await this.strangers(user)) open.set(name, run);
    };
    await Promise.all(launcher.users().map((user) => look(user).catch((err) => void this.lookAgain(user, text(err)))));
    const marks = [...open.values()].map(({ mark }) => mark);
    // One user whose processes cannot be reached keeps nobody else's from being ended.
    const ended = await Promise.all([...new Set(marks.map(userOf))].map((user) => launcher.end(marks.filter((mark) => userOf(mark) === user))));
    const killed = ended.reduce((sum, each) => sum + each.killed, 0);
    if (killed) log?.(`ended ${killed} processes an earlier start had left behind`);
    const left = new Set(ended.flatMap((each) => each.left));
    for (const [name, run] of open) {
      if (left.has(run.mark)) this.clear(name, run);
      else if (!unknown(run)) await this.finish(name, this.watch(name, run), restarted(false, run.phase === "accepted"));
      else if (this.records.read("run", name)) await this.finish(name, this.watch(name, run), null);
    }
  }

  /** Agents this runner has started and has nothing written of: its records may have been brought back from a copy. */
  private async strangers(user: string | null): Promise<Array<[name: string, run: Run]>> {
    return (await this.options.launcher.marks(user)).flatMap((mark) => {
      const [name = "", runner] = mark.split("@")[0]!.split("/");
      return runner === this.options.id && !this.living.has(name) && !this.records.read("run", name) ? [[name, { ...UNKNOWN, mark }]] : [];
    });
  }

  private async lookAgain(user: string | null, why: string): Promise<void> {
    this.options.log?.(`what an earlier start left behind cannot be looked for: ${why}`);
    this.unseen.set(user, why);
    for (let wait = 250; this.unseen.has(user) && !this.closed; wait = Math.min(wait * 2, 10_000)) {
      await new Promise((r) => setTimeout(r, wait).unref());
      try {
        for (const [name, run] of await this.strangers(user)) this.clear(name, run);
        this.unseen.delete(user);
      } catch (err) {
        this.unseen.set(user, text(err));
      }
    }
    await this.sayRoom();
  }

  /** Ends what is left of a run, however long that takes. */
  private clear(name: string, run: Run): void {
    const living = this.watch(name, run);
    living.done = (async () => {
      for (let wait = 250; ; wait = Math.min(wait * 2, 10_000)) {
        const left = await this.left(name, living.run);
        if (left === null) break;
        if (left !== living.run.left) this.tryTo("what is left of a run", () => this.note(name, living, { phase: "begun", left }));
        await new Promise((r) => setTimeout(r, wait).unref());
      }
      await this.finish(name, living, unknown(run) ? null : restarted(false, false));
    })();
  }

  /** Ends the processes of a run. Says why some may be left, null if none is. */
  private async left(name: string, run: Run): Promise<string | null> {
    const { launcher } = this.options;
    try {
      // Nobody knows as whom an unknown one ran.
      const marks = !unknown(run) ? [run.mark] : (await Promise.all(launcher.users().map((user) => launcher.marks(user)))).flat().filter((there) => there === name || there.startsWith(`${name}/`));
      if (marks.length === 0) return null;
      const { left, why } = await launcher.end(marks);
      return left.length ? (why ?? "its processes do not end") : null;
    } catch (err) {
      return text(err);
    }
  }

  private tryTo(what: string, write: () => void): void {
    try {
      write();
    } catch (err) {
      this.options.log?.(`${what} is not written down: ${text(err)}`);
    }
  }
}

const UNKNOWN: Run = { purpose: "turn", task: null, mark: "", places: [], resume: null, phase: "begun", at: 0, nativeId: null, usage: null, contextTokens: null, silentSince: null, left: null, notes: null, ending: null, outcome: null };

/** Nothing but its name is known of it. It may be anything. */
const unknown = ({ purpose, task }: Run): boolean => purpose === "turn" && !task;

const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const never = (why: string): Outcome => ({ exit: "failed", unstarted: true, diagnostic: `could not start: ${why}`, refused: { lasting: true } });
const notNow = (why: string): Outcome => ({ exit: "interrupted", unstarted: true, diagnostic: `could not start: ${why}`, refused: { lasting: false } });

const ago = <T extends { seenAt: string }>({ seenAt, ...rest }: T) => ({ ...rest, seenAgoMs: Math.max(0, Date.now() - Date.parse(seenAt)) });

const aged = ({ quotas, credits }: AccountReading): AccountSaid => ({ quotas: quotas.map(ago), credits: credits ? ago(credits) : null });

/** What is stored, as it is sent. */
const RECORD: Record<RunnerRecord["kind"], (name: string, body: Run & Account & Machine & Tree) => RunnerRecord> = {
  // The server gives up a turn it does not know, and with it the task. A terminal it does not know is only ended.
  run: (run, { purpose, task, phase, at, nativeId = null, usage = null, contextTokens = null, silentSince = null, left = null, notes = null, ending = null, outcome = null }) => ({ kind: "run", run, task: purpose === "terminal" ? null : task, phase, nativeId, usage, contextTokens, silentForMs: silentSince && Math.max(0, at - silentSince), left, notes, ending, outcome }),
  account: (account, { quotas, credits }) => ({ kind: "account", account, ...aged({ quotas, credits }) }),
  machine: (_, { places, worktrees, agents, agent, accounts, docks, dock, probes, battery, short }) => ({ kind: "machine", places, worktrees, agents, agent, accounts, docks, dock, probes, battery, short }),
  tree: (_, { task, checkout, path, branch, base, outdated, state, over, uncommitted, why }) => ({ kind: "tree", task, checkout, path, branch, base, outdated, state, over, uncommitted, why }),
};
