import { randomBytes } from "node:crypto";
import type { Accounts } from "./accounts.js";
import { TJORCH } from "./actors.js";
import { BUILD } from "./build.js";
import { CommandError, failureOf, type Actor, type Task, type TurnedAway } from "./types.js";
import type { AgentCalls } from "./calls.js";
import type { Engine } from "./engine.js";
import { checkHello, fits, fromRunner, QUESTIONS, RECORDS } from "./frames.js";
import { isSigned } from "./keys.js";
import { untilStored } from "./patience.js";
import { OVER, PROTOCOL } from "./protocol.js";
import type { AccountReading, AccountSaid, Answered, Ask, AtScreen, End, FromRunner, Hello, Questions, Recorded, Refused, RunnerRecord, RunOutcome, RunRecord, ScreenSize, StartOrder, Stop, StopOrder, TaskRef, ToRunner, Written } from "./protocol.js";
import type { Looked, ToLookAt } from "./writes.js";
import type { Schema } from "@tjorch/client/schema";

/** A runner that can take orders. */
export interface Ready {
  /** Its start, by which an order is known that never reached it. */
  boot: string;
  /** How many agents it runs at a time. */
  places: number;
}

/** Whoever has runs at the runners that are no turns. */
export interface Keeper {
  /** Those that are open at a runner, and why one is to end. */
  open(runner: string): Array<{ run: string; stop: Stop | null }>;
  /** Takes in what a runner says of a run, false if none of this name is open there. `boot` is the start of the runner that says it. */
  take(runner: string, run: RunRecord, boot: string): boolean;
  /** The end of a run cannot be stored as it is. */
  giveUp(runner: string, run: string, why: string): void;
  /** A runner does not come back. */
  lost(runner: string): void;
}

/** Who sees the screen of a terminal. */
export interface Watcher {
  data(text: string): void;
  /** It is over, as its runner says. Null if that cannot say how. */
  ended(outcome: RunOutcome | null): void;
  /** The connection to its runner is lost. */
  gone(): void;
}

/** The screen of a terminal, as one of those who see it has it. */
export interface Screen extends ScreenSize {
  type(data: string): void;
  resize(size: ScreenSize): void;
  close(): void;
}

/** The connection of a runner. */
interface Link {
  end: End<ToRunner>;
  hello: Hello;
  /** How far its clock is ahead of the one here. */
  clockMs: number;
  places: number | null;
  /** It has said what became of all that is open here. */
  synced: boolean;
  /** It could not take an order. What it says next about its machine tells that the reason has passed. */
  refused: boolean;
  /** What runs there although no turn here is open for it. Nothing starts beside it. */
  strays: Set<string>;
  /** What it has been asked and has not answered. */
  questions: Map<number, { answered(answer: unknown): void; failed(err: Error): void }>;
}

/** So long a runner has to be let in. */
const GREETING_MS = 10_000;

/** So long a lost connection is nothing to talk about. */
const MOMENT_MS = 60_000;

/** Why one that is there starts nothing, by what it has too little of. */
const SHORT_OF = {
  battery: "runs on a battery that is nearly empty, and starts no turn before it is charged",
  disk: "has too little room on its disk, and starts no turn before there is more (minFreeGb in its config.toml)",
};

/** How whatever is said of a machine begins. */
const MACHINE = 'the machine "';

/** Whether a task waits for its machine, by the reason it gives. */
export const isForMachine = (reason: string | null): boolean => reason !== null && reason.startsWith(MACHINE);

const REVOKED = "this runner was revoked at the server";

const STOPPED: Stop = { exit: "stopped", why: "stopped on request" };

/**
 * The runners as the server sees them: takes in what they say, in order and each thing once, and hands them orders. A turn
 * is open until its runner says that nothing of it is left. How long that takes ends no turn.
 */
export class Runners {
  private readonly links = new Map<string, Link>();
  /** Every connection that is open, also of whoever has not said yet who it is. */
  private readonly ends = new Set<End<ToRunner>>();
  /** Those that proved who they are, and were not let in since. */
  private readonly refused = new Map<string, TurnedAway>();
  private readonly listeners: Array<() => void> = [];
  private readonly keepers: Keeper[] = [];
  /** Who waits until a runner has said what it had to say. */
  private awaited: Array<{ runner: string; resolve: () => void }> = [];
  /** Who sees which run, by the question that asked for it. */
  private readonly watchers = new Map<number, Watcher & { runner: string; run: string }>();
  private asked = 0;

  private readonly startedAt: number;

  constructor(private readonly engine: Engine, private readonly accounts: Accounts, private readonly calls: AgentCalls, private readonly log: (message: string) => void = () => {}) {
    this.startedAt = engine.now().getTime();
    engine.onEvent((event) => {
      if (event.kind === "task.done" || event.kind === "task.closed") for (const runner of engine.worktrees.runnersWith(event.taskId!)) this.release(runner, engine.refOf(event.taskId!));
      if (event.kind !== "turn.stop_requested" || event.turnId === null) return;
      const { runner_id, run } = engine.one("select runner_id, run from turns where id = ?", event.turnId)!;
      this.stop(runner_id as string, run as string);
    });
  }

  /** Called whenever a runner has become ready to take orders. */
  onReady(listener: () => void): void {
    this.listeners.push(listener);
  }

  /** From now on somebody else has runs at the runners. */
  keep(keeper: Keeper): void {
    this.keepers.push(keeper);
  }

  /** Those that can be given work now. */
  ready(): Map<string, Ready> {
    return new Map([...this.links].flatMap(([runner, link]) => (isReady(link) ? [[runner, { boot: link.hello.boot, places: link.places! }]] : [])));
  }

  /** Sends an order that was stored in this moment. It is sent only once: if it is lost, the runner says so when the two compare. */
  start(runner: string, order: StartOrder): void {
    this.links.get(runner)?.end.send(order);
  }

  /**
   * Asks a runner something, and waits for its answer. That ends with the connection, and never comes from another one: who
   * asks again gets an answer that holds. How long the work behind it may take, the runner decides.
   */
  ask<Name extends keyof Questions>(runner: string, name: Name, body: Questions[Name]["body"]): Promise<Questions[Name]["answer"]> {
    return new Promise((resolve, reject) => {
      const link = this.links.get(runner);
      if (!link) return reject(this.away(runner));
      const id = ++this.asked;
      const answered = (answer: unknown) => {
        const { answer: schema }: { answer: Schema<Questions[Name]["answer"]> } = QUESTIONS[name];
        try {
          fits(schema, answer, "the answer of the runner");
          resolve(answer);
        } catch (err) {
          reject(err as Error);
        }
      };
      link.questions.set(id, { answered, failed: reject });
      link.end.send({ type: "ask", id, name, body } as Ask);
    });
  }

  /** Shows a watcher what a terminal has printed, first all that is kept of it. Then this resolves with the size of its screen. One watches a run at a time: whoever comes later takes its place. */
  async watch(runner: string, run: string, watcher: Watcher): Promise<Screen> {
    if (!this.links.has(runner)) throw this.away(runner);
    const answer = this.ask(runner, "screen", { run });
    const id = this.asked;
    this.watchers.set(id, { ...watcher, runner, run });
    // Whoever sees nothing more is not heard either: what they type is not for a screen they do not see.
    const tell = (message: AtScreen) => this.watchers.has(id) && this.links.get(runner)?.end.send(message);
    try {
      return {
        ...(await answer),
        type: (data) => void tell({ type: "input", run, data }),
        resize: (size) => void tell({ type: "resize", run, size }),
        close: () => (tell({ type: "close", id }), void this.watchers.delete(id)),
      };
    } catch (err) {
      this.watchers.delete(id);
      throw err;
    }
  }

  /** What a turn has printed. Its runner keeps that. */
  output(turn: number, page: Omit<Questions["output"]["body"], "turn">): Promise<Questions["output"]["answer"]> {
    return this.ask(this.engine.one("select runner_id from turns where id = ?", turn)!.runner_id as string, "output", { turn, ...page });
  }

  /** Resolves once a runner has said all that had happened before it connected. */
  heard(runner: string): Promise<void> {
    if (this.links.get(runner)?.synced) return Promise.resolve();
    return new Promise((resolve) => this.awaited.push({ runner, resolve }));
  }

  /** Which checkouts directories are in. */
  async look({ runner, directories, machine }: ToLookAt): Promise<Looked> {
    if (machine) await this.ask(runner, "machine", null);
    return new Map(directories.length > 0 ? await this.ask(runner, "look", directories) : []);
  }

  /** A task that is not known here is over as well: this server was brought back from a copy that is older than the task. */
  private isOpen(task: TaskRef): boolean {
    return this.engine.one("select id from tasks where id = ? and key = ? and finished_at is null", task.id, task.key) !== undefined;
  }

  /** The worktrees of a finished task are to go. If this is lost, it is said again: the runner names the task when it connects. */
  private release(runner: string, task: TaskRef): void {
    this.links.get(runner)?.end.send({ type: "release", task });
  }

  /** Has a run ended. What does not reach the runner now, it hears when it connects. */
  stop(runner: string, run: string, stop: Stop = STOPPED): void {
    this.links.get(runner)?.end.send({ ...stop, type: "stop", run });
  }

  connection(runner: string): { connected: boolean; clockMs: number | null; refused: TurnedAway | null } {
    const link = this.links.get(runner);
    return { connected: link !== undefined, clockMs: link?.clockMs ?? null, refused: this.refused.get(runner) ?? null };
  }

  /** For whoever needs a runner now that is not connected; null if it is. */
  away(runner: string): CommandError | null {
    return this.links.has(runner) ? null : new CommandError("away", this.missing(runner));
  }

  /** How long a runner has been away, as far as this server can know: since it has started itself, it was to be heard of. Null while it is connected. */
  awayMs(runner: string): number | null {
    if (this.links.has(runner)) return null;
    const seen = this.engine.one("select seen_at from runners where id = ?", runner)!.seen_at as string | null;
    return this.engine.now().getTime() - Math.max(this.startedAt, seen === null ? 0 : Date.parse(seen));
  }

  /**
   * Why nothing starts at the runners that spaces are on, for those where something is in the way. A connection that is
   * lost for a moment is none of that: every queued task would say so and take it back.
   */
  inTheWay(): Map<string, string> {
    const reasons = new Map<string, string>();
    for (const { runner_id } of this.engine.all("select distinct runner_id from spaces")) {
      const runner = runner_id as string;
      const machine = this.links.get(runner)?.synced ? this.engine.machines.of(runner) : null;
      if ((this.awayMs(runner) ?? 0) > MOMENT_MS) reasons.set(runner, this.missing(runner));
      else if (machine?.places === null) reasons.set(runner, `${this.called(runner)} is being stopped and starts nothing more`);
      else if (machine?.short) reasons.set(runner, `${this.called(runner)} ${SHORT_OF[machine.short]}`);
    }
    return reasons;
  }

  /** Keeps the time at which the connected ones were heard of last. If this server is ended with no notice, no other time is known. */
  note(): void {
    for (const runner of this.links.keys()) this.engine.run("update runners set seen_at = ? where id = ?", this.engine.stamp(), runner);
  }

  private missing(runner: string): string {
    const refused = this.refused.get(runner);
    if (refused) return `${this.called(runner)} is not let in: ${refused.text}`;
    const { seen_at: seen, revoked_at: revoked } = this.engine.one("select seen_at, revoked_at from runners where id = ?", runner) as { seen_at: string | null; revoked_at: string | null };
    if (revoked !== null) return `${this.called(runner)} was revoked`;
    return seen === null ? `${this.called(runner)} has not connected so far` : `${this.called(runner)} has not been connected since ${seen.slice(0, 16).replace("T", " ")} UTC`;
  }

  private called(runner: string): string {
    return `${MACHINE}${this.engine.one("select name from runners where id = ?", runner)?.name}"`;
  }

  /** The server ends, and its connections before the database: when a runner was last heard of has to be stored. */
  close(): void {
    for (const end of this.ends) end.close("the server is being stopped");
    for (const link of [...this.links.values()]) this.drop(link);
  }

  /** Ends the connection of a runner that was revoked. */
  turnAway(runner: string): void {
    const link = this.links.get(runner);
    if (!link) return;
    link.end.send({ type: "refused", why: "revoked", text: REVOKED });
    this.drop(link);
    link.end.close(REVOKED);
  }

  /** Gives up the turns of a runner that does not come back; see `Engine.declareLost`. */
  declareLost(runner: string, by: Actor): Task[] {
    if (this.links.has(runner)) throw new CommandError("invalid_state", "this runner is connected; stop its tasks instead");
    return this.giveUp(runner, by);
  }

  /** The same for one that is not to come back; `did` is what has been done with it. */
  giveUp(runner: string, by: Actor, did?: string): Task[] {
    return this.engine.tx(() => {
      for (const keeper of this.keepers) keeper.lost(runner);
      return this.engine.declareLost(runner, by, did);
    });
  }

  /** A runner has opened a connection. `hosts` are the addresses of this server, for one of which it has to sign; null for the runner within this process. */
  accept(end: End<ToRunner>, hosts: string[] | null): void {
    const nonce = randomBytes(32).toString("base64url");
    const inbox: FromRunner[] = [];
    let greeted = false;
    let link: Link | null = null;
    let open = true;
    let busy = false;
    const give = (err: unknown) => {
      this.log(`the connection to a runner is closed: ${text(err)}`);
      end.close(text(err));
    };
    // Whoever is refused closes the connection, and may never do so.
    const late = setTimeout(() => link ?? end.close("the greeting takes too long"), GREETING_MS).unref();
    // In order, and one that the database does not take now holds up those behind it: whatever is confirmed is stored.
    const drain = async () => {
      if (busy) return;
      busy = true;
      try {
        for (; open && inbox.length > 0; inbox.shift()) {
          const message = inbox[0]!;
          await untilStored("what a runner says cannot be stored", () => {
            if (!open) return;
            if (message.type === "hello") link = this.greet(end, message, nonce, hosts);
            else this.hear(link!, message);
          }, this.log);
        }
      } catch (err) {
        give(err);
      }
      busy = false;
    };
    this.ends.add(end);
    end.open({
      message: (text) => {
        if (!open) return;
        try {
          const message = fromRunner(text);
          if (message.type === "hello" ? greeted : !link) throw new Error("the runner speaks before it is let in");
          greeted = true;
          inbox.push(message);
        } catch (err) {
          return give(err);
        }
        void drain();
      },
      closed: () => {
        open = false;
        this.ends.delete(end);
        clearTimeout(late);
        if (link) this.drop(link);
      },
    });
    end.send({ type: "challenge", protocol: PROTOCOL, build: BUILD, nonce });
  }

  /** Nothing more comes over a connection. The runner may have opened the next one before it is noticed that this one has closed. */
  private drop(link: Link): void {
    const { engine } = this;
    const { runner } = link.hello;
    if (this.links.get(runner) !== link) return;
    this.links.delete(runner);
    try {
      engine.run("update runners set seen_at = ? where id = ?", engine.stamp(), runner);
    } catch (err) {
      // The database does not answer now.
      this.log(`since when a runner is away cannot be stored: ${text(err)}`);
    }
    for (const { failed } of link.questions.values()) failed(new CommandError("away", "the connection to the machine was lost"));
    link.questions.clear();
    this.calls.dropped(runner);
    for (const watcher of this.leave((watched) => watched.runner === runner)) watcher.gone();
  }

  /** Lets a runner in, if it is the one it says, and tells it what is known here. */
  private greet(end: End<ToRunner>, hello: Hello, nonce: string, hosts: string[] | null): Link | null {
    const { engine } = this;
    const { runner, boot, protocol, build } = hello;
    const row = engine.one("select key, rev, boot, machine, revoked_at from runners where id = ?", runner);
    const proven = row !== undefined && (hosts === null || (row.key !== null && hosts.some((host) => isSigned(row.key as string, { host, nonce, runner }, hello.signature ?? ""))));
    const refuse = (why: Refused["why"], text: string) => {
      if (proven) this.refused.set(runner, { why, text, build, at: engine.stamp() });
      end.send({ type: "refused", why, text });
      return null;
    };
    if (!proven) return refuse("unknown", "the server does not know this runner, or knows it by another key; pair it with `tjorch runner pair`");
    if (row.revoked_at !== null && hosts !== null) return refuse("revoked", REVOKED);
    if (protocol !== PROTOCOL) return refuse("protocol", `the tjorch of the runner (${hello.build}) and that of the server (${BUILD}) do not understand each other; bring the ${protocol < PROTOCOL ? "runner" : "server"} up to date`);
    checkHello(hello);
    const other = this.links.get(runner);
    if (other && other.hello.boot !== boot) return refuse("taken", "the runner is already connected from somewhere else");
    // Numbers this server has seen, but written by another start: the runner's records were brought back from a copy, or there are two of it.
    const have = row.rev as number;
    if (isBehind(hello, have, row.boot as string | null)) return refuse("behind", "the runner does not have all records that are known of it here; it was brought back from a copy, or there are two of it; if there is only this one, pair it again, with the command that `tjorch runner invite --replaces <runner>` prints");
    this.refused.delete(runner);
    engine.run("update runners set seen_at = ? where id = ?", engine.stamp(), runner);
    const link: Link = { end, hello, clockMs: hello.now - engine.now().getTime(), places: null, synced: false, refused: false, strays: new Set(), questions: new Map() };
    const machine = engine.machines.of(runner);
    link.places = machine?.places ?? null;
    if (other) {
      this.drop(other); // the runner has given it up
      other.end.close("the runner has opened another connection");
    }
    this.links.set(runner, link);
    const turns = engine.all("select run, stop_at from turns where runner_id = ? and ended_at is null order by id", runner);
    const open = [...turns.map((turn) => ({ run: turn.run as string, stop: turn.stop_at === null ? null : STOPPED })), ...this.keepers.flatMap((keeper) => keeper.open(runner))];
    end.send({
      type: "welcome",
      have,
      texts: engine.texts,
      open: open.map(({ run }) => run),
      stop: open.flatMap(({ run, stop }): StopOrder[] => (stop ? [{ ...stop, type: "stop", run }] : [])),
    });
    // Its description was unreadable here and is gone; the runner has no reason of its own to repeat it.
    if (have > 0 && !machine) this.ask(runner, "machine", null).catch(() => {});
    return link;
  }

  private hear(link: Link, message: Exclude<FromRunner, Hello>): void {
    if (message.type === "answer") return this.answered(link, message);
    if (message.type === "chunk") {
      const watcher = this.watchers.get(message.id);
      if (watcher?.runner === link.hello.runner) watcher.data(message.data);
      return link.end.send({ type: "more", id: message.id, length: message.data.length });
    }
    if (message.type === "call") return this.calls.take(link.hello.runner, message, (answer) => link.end.send(answer));
    const was = opening(link);
    if (message.type === "current") {
      // What it was to be told while there was no connection.
      for (const task of link.hello.tasks) if (!this.isOpen(task)) this.release(link.hello.runner, task);
      link.synced = true;
      const heard = this.awaited.filter(({ runner }) => runner === link.hello.runner);
      this.awaited = this.awaited.filter((other) => !heard.includes(other));
      for (const { resolve } of heard) resolve();
    } else this.take(link, message);
    if (opening(link) > was) for (const listener of this.listeners) listener();
  }

  /** Those who see some runs. They will see nothing more of them. */
  private leave(some: (watched: { runner: string; run: string }) => boolean): Watcher[] {
    const leaving = [...this.watchers].filter(([, watcher]) => some(watcher));
    for (const [id] of leaving) this.watchers.delete(id);
    return leaving.map(([, watcher]) => watcher);
  }

  private answered({ questions }: Link, { id, ok, error }: Answered<number>): void {
    const question = questions.get(id);
    questions.delete(id);
    if (error) question?.failed(failureOf(error));
    else question?.answered(ok);
  }

  /** Stores a record, that it is stored, and what follows from it, or nothing of that. */
  private take(link: Link, { rev, ageMs, record }: Recorded): void {
    const { engine } = this;
    const { runner } = link.hello;
    let then = () => {};
    engine.tx(() => {
      engine.run("update runners set rev = ?, boot = ?, seen_at = ? where id = ? and rev < ?", rev, writer(link.hello, rev) ?? null, engine.stamp(), runner, rev);
      const store = () => {
        fits(RECORDS[record.kind] as Schema, record, "the record");
        then = this.store(link, record, ageMs);
      };
      const lost = (err: unknown) => this.log(`a record of a runner is lost, because it cannot be stored: ${text(err)}`);
      // The runner would send it for ever. An end that cannot be stored as it is ends the turn all the same.
      const without = (err: unknown) => {
        lost(err);
        if (record.kind !== "run" || typeof record.run !== "string" || !OVER.includes(record.phase)) return;
        const turn = engine.one("select id from turns where run = ? and runner_id = ? and ended_at is null", record.run, runner);
        if (turn) return engine.apart(() => engine.giveUp(turn.id as number, `the end of the turn cannot be stored: ${text(err)}`), lost);
        for (const keeper of this.keepers) engine.apart(() => keeper.giveUp(runner, record.run, `the end of the run cannot be stored: ${text(err)}`), lost);
      };
      engine.apart(store, (err) => (engine.mend(err) ? engine.apart(store, without) : without(err)));
    });
    link.end.send({ type: "ack", rev });
    then();
  }

  /** Returns what is to be done once all is stored. */
  private store(link: Link, record: RunnerRecord, ageMs: number): () => void {
    const { engine } = this;
    const { runner } = link.hello;
    if (record.kind === "machine") {
      const { kind: _, ...machine } = record;
      engine.machines.says(runner, machine);
      engine.spaces.follow();
      return () => {
        link.places = record.places;
        link.refused = false;
      };
    }
    if (record.kind === "account") {
      this.accounts.on(runner).note(record.account, readingOf(record, engine.now()));
      return () => {};
    }
    if (record.kind === "tree") {
      if (engine.one("select id from tasks where id = ? and key = ?", record.task.id, record.task.key)) engine.worktrees.note(runner, record.task.id, record);
      // It was made while the task was being closed.
      return () => void (!record.over && !this.isOpen(record.task) && this.release(runner, record.task));
    }
    const turn = engine.one("select id, boot, ended_at from turns where run = ? and runner_id = ?", record.run, runner);
    const after = () => {
      link.refused ||= record.outcome?.refused?.lasting === false;
      if (OVER.includes(record.phase)) for (const watcher of this.leave(({ run }) => run === record.run)) watcher.ended(record.outcome);
    };
    if (!turn && this.keepers.some((keeper) => keeper.take(runner, record, link.hello.boot))) return after;
    if (!turn || turn.ended_at !== null) return this.stray(link, record, turn ? (turn.id as number) : null);
    const id = turn.id as number;
    this.calls.settle(id, record);
    if (!OVER.includes(record.phase)) {
      const { overBudget } = engine.noteProgress(id, record);
      engine.noteSilence(id, record.silentForMs === null ? null : ageMs + record.silentForMs);
      if (record.left !== null) engine.setBlocked(engine.getTurn(id).taskId, `the agent has ended, but not all it started: ${record.left}`);
      return () => void (overBudget && this.stop(runner, record.run, { exit: "failed", why: overBudget, failure: { kind: "budget" } }));
    }
    const { nativeId, usage, contextTokens } = record;
    if (record.phase === "ended") engine.endTurn(id, { ...record.outcome!, nativeId, usage, contextTokens }, ageMs);
    // An order that was lost on its way to the runner that is still the same: nobody has begun anything. Of any other nobody knows.
    else if (record.phase === "unknown" && turn.boot === link.hello.boot) engine.endTurn(id, { exit: "interrupted", unstarted: true, diagnostic: "the order to start the agent was lost with the connection" });
    else engine.endTurn(id, { exit: "failed", diagnostic: "its runner knows nothing of this turn any more; the agent may have worked or not" });
    return after;
  }

  /**
   * A run for which no turn is open here: its turn was declared lost, or this server was brought back from a copy that is
   * older than the run. The task may have gone on without it, so it is ended, and what it came to is kept with the task:
   * also how its agent chose to end, and its notes. Once a task has moved from that machine to another one, a word from
   * there does not stop it any more.
   */
  private stray(link: Link, { run, task: ref, phase, outcome, notes, ending }: RunRecord, turnId: number | null): () => void {
    const { engine } = this;
    const over = OVER.includes(phase);
    const task = ref && !outcome?.unstarted ? engine.one("select id, finished_at from tasks where id = ? and key = ?", ref.id, ref.key) : undefined;
    const heard = task ? engine.all("select payload ->> '$.ended' ended from events where task_id = ? and kind = 'turn.stray' and payload ->> '$.run' = ?", task.id as number, run) : [];
    const wasLost = turnId !== null && engine.one("select 1 from turns where id = ? and failure ->> '$.kind' = 'lost'", turnId) !== undefined;
    if (task && (turnId === null || wasLost) && (over ? heard.every(({ ended }) => !ended) : heard.length === 0)) {
      engine.emit(task.id as number, turnId, TJORCH, "turn.stray", { run, ended: over, exit: outcome?.exit ?? null, diagnostic: outcome?.diagnostic ?? null, ending: ending?.body ?? null, notes: notes?.text ?? null });
      const what = over ? `has ended${outcome ? ` (${outcome.exit}${outcome.diagnostic ? `: ${outcome.diagnostic}` : ""})` : ""}` : "is being ended";
      const movedOn = engine.one("select 1 from tasks join spaces on spaces.id = tasks.space_id where tasks.id = ? and spaces.runner_id is not ? and exists (select 1 from turns where task_id = tasks.id and runner_id = ?)", task.id as number, link.hello.runner, link.hello.runner);
      if (turnId === null && heard.length === 0 && !movedOn) engine.setAside(task.id as number, `an agent has worked on it that this server knows nothing of, as after it was brought back from a copy; it ${what}`);
    }
    return () => {
      if (over) return void link.strays.delete(run);
      link.strays.add(run);
      this.stop(link.hello.runner, run, { exit: "stopped", why: "the server has no open turn for this agent" });
    };
  }
}

/** What a runner says about an account, by the clock of this machine. */
export function readingOf({ quotas, credits }: AccountSaid, now: Date): AccountReading {
  const seen = <T extends { seenAgoMs: number }>({ seenAgoMs, ...rest }: T) => ({ ...rest, seenAt: new Date(now.getTime() - seenAgoMs).toISOString() });
  return { quotas: quotas.map(seen), credits: credits ? seen(credits) : undefined };
}

const isReady = (link: Link): boolean => link.synced && !link.refused && link.strays.size === 0 && link.places !== null;
/** What can be started there: nothing, all but turns, or everything. */
const opening = (link: Link): number => (isReady(link) ? (link.places ? 2 : 1) : 0);

/** Which start of a runner has written the record with a number. */
const writer = ({ boot, rev: latest, boots }: Hello, rev: number): string | undefined => (rev > latest ? boot : startOf(boots, rev));

const startOf = (boots: Written["boots"], rev: number): string | undefined => boots.findLast(([, from]) => from <= rev)?.[0];

/** Whether a runner lacks records that are known of it here: `have` of them, the last one written by its start `boot`. */
export const isBehind = ({ rev, boots }: Written, have: number, boot: string | null): boolean => have > 0 && (rev < have || startOf(boots, have) !== boot);

const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));
