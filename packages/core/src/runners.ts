import type { Accounts } from "./accounts.js";
import { TJORCH } from "./actors.js";
import { CommandError, type Actor, type Task } from "./types.js";
import type { AgentCalls } from "./calls.js";
import type { Engine } from "./engine.js";
import { untilStored } from "./patience.js";
import type { Answered, Ask, Call, End, FromRunner, Hello, Questions, Recorded, RunnerRecord, RunRecord, StartOrder, StopOrder, TaskRef, ToRunner } from "./protocol.js";
import type { Stop } from "./services.js";
import type { Looked, ToLookAt } from "./writes.js";

/** A runner that can take orders. */
export interface Ready {
  /** Its start, by which an order is known that never reached it. */
  boot: string;
  /** How many agents it runs at a time. */
  places: number;
}

/** The connection of a runner. */
interface Link {
  end: End<ToRunner, FromRunner>;
  hello: Hello;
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

const STOPPED: Stop = { exit: "stopped", why: "stopped on request" };

/**
 * The runners as the server sees them: takes in what they say, in order and each thing once, and hands them orders. A turn
 * is open until its runner says that nothing of it is left. How long that takes ends no turn.
 */
export class Runners {
  private readonly links = new Map<string, Link>();
  private readonly listeners: Array<() => void> = [];
  /** Who waits until a runner has said what it had to say. */
  private awaited: Array<{ runner: string; resolve: () => void }> = [];
  private asked = 0;

  constructor(private readonly engine: Engine, private readonly accounts: Accounts, private readonly calls: AgentCalls, private readonly log: (message: string) => void = () => {}) {
    engine.onEvent((event) => {
      if (event.kind === "task.done" || event.kind === "task.closed") for (const runner of engine.worktrees.runnersWith(event.taskId!)) this.release(runner, engine.refOf(event.taskId!));
      if (event.kind !== "turn.stop_requested" || event.turnId === null) return;
      const { runner_id, run } = engine.one("select runner_id, run from turns where id = ?", event.turnId)!;
      this.stop(runner_id as string, run as string, STOPPED);
    });
  }

  /** Called whenever a runner has become ready to take orders. */
  onReady(listener: () => void): void {
    this.listeners.push(listener);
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
      if (!link) return reject(new CommandError("busy", "the runner is not connected"));
      const id = ++this.asked;
      link.questions.set(id, { answered: resolve as (answer: unknown) => void, failed: reject });
      link.end.send({ type: "ask", id, name, body } as Ask);
    });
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
  private stop(runner: string, run: string, stop: Stop): void {
    this.links.get(runner)?.end.send({ ...stop, type: "stop", run });
  }

  /** Gives up the turns of a runner that does not come back; see `Engine.declareLost`. */
  declareLost(runner: string, by: Actor): Task[] {
    if (this.links.has(runner)) throw new CommandError("invalid_state", "this runner is connected; stop its tasks instead");
    return this.engine.declareLost(runner, by);
  }

  /** A runner has opened a connection. */
  accept(end: End<ToRunner, FromRunner>): void {
    const inbox: FromRunner[] = [];
    let link: Link | null = null;
    let open = true;
    let busy = false;
    // In order, and one that the database does not take now holds up those behind it: whatever is confirmed is stored.
    const drain = async () => {
      if (busy) return;
      busy = true;
      try {
        for (; open && inbox.length > 0; inbox.shift()) {
          const message = inbox[0]!;
          await untilStored("what a runner says cannot be stored", () => {
            if (!open) return;
            if (message.type === "hello") link ??= this.greet(end, message);
            else if (link) this.hear(link, message);
          }, this.log);
        }
      } catch (err) {
        this.log(`the connection to a runner is closed: ${err instanceof Error ? err.message : err}`);
        end.close();
      }
      busy = false;
    };
    end.open({
      message: (message) => {
        inbox.push(message);
        void drain();
      },
      closed: () => {
        open = false;
        if (!link) return;
        if (this.links.get(link.hello.runner) === link) this.links.delete(link.hello.runner);
        for (const { failed } of link.questions.values()) failed(new CommandError("busy", "the connection to the runner was lost"));
        link.questions.clear();
        this.calls.dropped(link.hello.runner);
      },
    });
  }

  /** Lets a runner in, if it is the one it says, and tells it what is known here. */
  private greet(end: End<ToRunner, FromRunner>, hello: Hello): Link | null {
    const { engine } = this;
    const { runner, boot } = hello;
    const refuse = (why: "unknown" | "behind" | "taken", text: string) => {
      end.send({ type: "refused", why, text });
      return null;
    };
    const row = engine.one("select rev, boot, machine from runners where id = ?", runner);
    if (!row) return refuse("unknown", "this server does not know the runner");
    const other = this.links.get(runner);
    if (other && other.hello.boot !== boot) return refuse("taken", "the runner is already connected from somewhere else");
    // Numbers this server has seen, but written by another start: the runner's records were brought back from a copy, or there are two of it.
    const have = row.rev as number;
    if (have > 0 && (hello.rev < have || writer(hello, have) !== row.boot)) return refuse("behind", "the runner does not have all records that are known of it here; it was brought back from a copy, or there are two of it");
    engine.run("update runners set seen_at = ? where id = ?", engine.stamp(), runner);
    const link: Link = { end, hello, places: null, synced: false, refused: false, strays: new Set(), questions: new Map() };
    link.places = engine.machines.of(runner)?.places ?? null;
    this.links.set(runner, link);
    other?.end.close(); // the runner has given it up
    const turns = engine.all("select run, stop_at from turns where runner_id = ? and ended_at is null order by id", runner);
    end.send({
      type: "welcome",
      have,
      texts: engine.texts,
      open: turns.map((turn) => turn.run as string),
      stop: turns.filter((turn) => turn.stop_at !== null).map((turn): StopOrder => ({ ...STOPPED, type: "stop", run: turn.run as string })),
    });
    // Its description was unreadable here and is gone; the runner has no reason of its own to repeat it.
    if (have > 0 && link.places === null) this.ask(runner, "machine", null).catch(() => {});
    return link;
  }

  private hear(link: Link, message: Recorded | { type: "current" } | Answered<number> | Call): void {
    if (message.type === "answer") return this.answered(link, message);
    if (message.type === "call") return this.calls.take(link.hello.runner, message, (answer) => link.end.send(answer));
    const was = isReady(link);
    if (message.type === "current") {
      // What it was to be told while there was no connection.
      this.stopOverspent(link);
      for (const task of link.hello.tasks) if (!this.isOpen(task)) this.release(link.hello.runner, task);
      link.synced = true;
      const heard = this.awaited.filter(({ runner }) => runner === link.hello.runner);
      this.awaited = this.awaited.filter((other) => !heard.includes(other));
      for (const { resolve } of heard) resolve();
    } else this.take(link, message);
    if (!was && isReady(link)) for (const listener of this.listeners) listener();
  }

  private answered({ questions }: Link, { id, ok, error }: Answered<number>): void {
    const question = questions.get(id);
    questions.delete(id);
    if (error) question?.failed(error.code ? new CommandError(error.code, error.message) : new Error(error.message));
    else question?.answered(ok);
  }

  /** Stores a record, that it is stored, and what follows from it, or nothing of that. */
  private take(link: Link, { rev, ageMs, record }: Recorded): void {
    const { engine } = this;
    const { runner } = link.hello;
    let then = () => {};
    engine.tx(() => {
      engine.run("update runners set rev = ?, boot = ?, seen_at = ? where id = ? and rev < ?", rev, writer(link.hello, rev) ?? null, engine.stamp(), runner, rev);
      const store = () => void (then = this.store(link, record, ageMs));
      const lost = (err: unknown) => this.log(`a record of a runner is lost, because it cannot be stored: ${err instanceof Error ? err.message : err}`);
      // The runner would send it for ever. An end that cannot be stored as it is ends the turn all the same.
      const without = (err: unknown) => {
        lost(err);
        const turn = record.kind === "run" && OVER.includes(record.phase) && engine.one("select id from turns where run = ? and runner_id = ? and ended_at is null", record.run, runner);
        if (turn) engine.apart(() => engine.giveUp(turn.id as number, `the end of the turn cannot be stored: ${err instanceof Error ? err.message : err}`), lost);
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
      // The first space is made when there is a dock for it. A dock that has gone since must not keep the rest from being known.
      if (runner === engine.firstRunner() && engine.machines.dock(runner, machine.dock)) engine.spaces.begin(machine.dock);
      return () => {
        link.places = record.places;
        link.refused = false;
      };
    }
    if (record.kind === "account") {
      const seen = <T extends { seenAgoMs: number }>({ seenAgoMs, ...rest }: T) => ({ ...rest, seenAt: new Date(engine.now().getTime() - seenAgoMs).toISOString() });
      this.accounts.on(runner).note(record.account, { quotas: record.quotas.map(seen), credits: record.credits ? seen(record.credits) : undefined });
      return () => this.stopOverspent(link, record.account);
    }
    if (record.kind === "tree") {
      if (engine.one("select id from tasks where id = ? and key = ?", record.task.id, record.task.key)) engine.worktrees.note(runner, record.task.id, record);
      // It was made while the task was being closed.
      return () => void (!record.over && !this.isOpen(record.task) && this.release(runner, record.task));
    }
    const turn = engine.one("select id, boot, ended_at from turns where run = ? and runner_id = ?", record.run, runner);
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
    return () => void (link.refused ||= record.outcome?.refused?.lasting === false);
  }

  /**
   * A run for which no turn is open here: its turn was declared lost, or this server was brought back from a copy that is
   * older than the run. The task may have gone on without it, so it is ended, and what it came to is kept with the task:
   * also how its agent chose to end, and its notes.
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
      if (turnId === null && heard.length === 0) engine.setAside(task.id as number, `an agent has worked on it that this server knows nothing of, as after it was brought back from a copy; it ${what}`);
    }
    return () => {
      if (over) return void link.strays.delete(run);
      link.strays.add(run);
      this.stop(link.hello.runner, run, { exit: "stopped", why: "the server has no open turn for this agent" });
    };
  }

  /** Ends the turns that go on with credits nobody has allowed them to spend, unless they have already chosen how to end. */
  private stopOverspent(link: Link, account?: string): void {
    const { runner } = link.hello;
    const turns = this.engine.all("select run, account from turns where runner_id = ? and account = coalesce(?, account) and ended_at is null and ending is null", runner, account ?? null);
    for (const name of new Set(turns.map((turn) => turn.account as string))) {
      const over = this.accounts.on(runner).overspends(name);
      if (over) for (const { run } of turns.filter((turn) => turn.account === name)) this.stop(runner, run as string, { exit: "failed", why: "the account's quota is used up, and its credits are not to be spent", failure: { kind: "quota", resetAt: over.until } });
    }
  }
}

/** Phases after which nothing of a run is left. */
const OVER: Array<RunRecord["phase"]> = ["ended", "unknown", "forgotten"];

const isReady = (link: Link): boolean => link.synced && !link.refused && link.strays.size === 0 && link.places !== null;

/** Which start of a runner has written the record with a number. */
const writer = ({ boot, rev: latest, boots }: Hello, rev: number): string | undefined => (rev > latest ? boot : boots.findLast(([, from]) => from <= rev)?.[0]);
