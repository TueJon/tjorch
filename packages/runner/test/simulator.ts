/**
 * A server, two runners and the lines between them in one process, with a clock of the test and agents that do as they
 * are told. The first runner lives in the process and the database of the server, as on a single machine; the second has
 * its own. Both can be killed and built anew from what they have written down, a line can break before or after any
 * message, the server can be brought back from a copy. After each step it is checked whether what tjorch promises holds.
 */
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { beginAt, dockedAt, directoryDocks, agentThere } from "../../core/test/docks.js";
import { Accounts, Automations, Checks, commitCheck, CommandError, Dispatcher, Engine, Inquiries, isDue, openDb, parseCron, person, Relocation, Runners, service, Terminals, untilStored, userOf, type AccountReading, type Actor, type Answer, type Checkout, type End, type EndTurn, type EngineOptions, type RunRecord, type ProbeOrder, type Screen as Seen, type Stop, type TaskEvent, type TerminalOrder, type TreeRecord, type TurnOrder } from "@tjorch/core";
import { lookAt, Runner, RunnerRecords, type Launcher, type Outcome, type Running, type Screen, type Tell } from "../src/index.js";
import type { Caller, Desk } from "../src/desk.js";
import type { Tree } from "../src/records.js";
import { callsOf } from "./helpers.js";

export const PEOPLE = { jo: person("jo"), kim: person("kim"), ann: person("ann") }; // ann is the operator
export const SECOND = 1000;
export const HOUR = 3600 * SECOND;
export const DAY = 24 * HOUR;
/** The commit all questions are about that name one. */
export const HEAD = "0123456789";

/** The clock of the test. What is under way without it goes on, but how long it takes here changes nothing. */
export const stopTheClock = () => vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"], now: Date.parse("2026-03-27T12:00:00Z") });

/** A small generator, so that a seed gives the same run again. */
function random(seed: number) {
  let a = seed * 0x9e3779b9;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const chance = (p: number) => next() < p;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  return { next, chance, pick, int: (from: number, to: number) => from + Math.floor(next() * (to - from + 1)) };
}

const NO_WRITES = "the database takes no writes";
const NOBODY_KNOWS = "nobody knows";

export class Injected extends Error {
  // What SQLite says when the disk does not answer: no record is to blame.
  code = "ERR_SQLITE_ERROR";
  errcode = 10;
}

/** An engine that can die, as a server does, and whose database sometimes refuses a write. */
class MortalEngine extends Engine {
  dead = false;
  constructor(db: DatabaseSync, options: EngineOptions, private readonly refuses: () => boolean) {
    super(db, options);
  }
  private alive(): void {
    if (this.dead) throw new Injected("the server is dead");
  }
  override run(...args: Parameters<Engine["run"]>) {
    this.alive();
    if (this.refuses()) throw new Injected(NO_WRITES);
    return super.run(...args);
  }
  override one(...args: Parameters<Engine["one"]>) {
    return this.alive(), super.one(...args);
  }
  override all(...args: Parameters<Engine["all"]>) {
    return this.alive(), super.all(...args);
  }
  override tx<T>(fn: () => T): T {
    return this.alive(), super.tx(fn);
  }
}

/** The line between a runner (0) and the server (1). It loses nothing and changes no order, but it can break, and whoever is at its ends does not notice at once. */
class Wire {
  private readonly ends = [0, 1].map(() => ({ on: null as Parameters<End<never>["open"]>[0] | null, inbox: [] as string[], told: false }));
  broken = false;
  /** Nothing gets through for now, and nobody knows. */
  held = false;

  constructor(public fate: (message: { type: string }) => "arrives" | "breaks before" | "breaks after" | "waits", public noticed: () => number) {}

  end(own: 0 | 1): End<unknown> {
    const here = this.ends[own]!;
    return {
      send: (message) => void (this.broken || this.ends[1 - own]!.inbox.push(JSON.stringify(message))),
      close: (why) => this.break(own, why),
      open: (on) => void (here.on = on),
    };
  }

  /** Whoever broke it knows; the other side may take a while. */
  break(by?: 0 | 1, why = "the line was cut"): void {
    this.broken = true;
    for (const [i, end] of this.ends.entries()) {
      end.inbox = [];
      if (end.told) continue;
      end.told = true;
      const wait = i === by ? 0 : this.noticed();
      const tell = () => end.on?.closed(why);
      if (wait) setTimeout(tell, wait);
      else setImmediate(tell);
    }
  }

  /** The process at an end is gone. It hears nothing any more. */
  die(own: 0 | 1): void {
    const { on } = this.ends[own]!;
    this.ends[own]!.on = null;
    this.ends[own]!.told = true;
    on?.closed("the process is gone");
    this.break(own);
  }

  /** Takes the next message to each end. False if there is none. */
  deliver(): boolean {
    let moved = false;
    for (const end of this.ends) {
      if (this.broken || this.held || !end.on || end.inbox.length === 0) continue;
      const fate = this.fate(JSON.parse(end.inbox[0]!) as { type: string });
      if (fate === "waits") this.held = true;
      if (fate === "breaks before") this.break();
      if (fate === "arrives" || fate === "breaks after") {
        end.on.message(end.inbox.shift()!);
        if (fate === "breaks after") this.break();
      }
      moved = true;
    }
    return moved;
  }
}

/** One start of a runner. What a dead one still does reaches nobody. */
interface Life {
  dead: boolean;
  runner: Runner;
  wire: Wire | null;
}

/** A computer with agents and a runner. */
export interface Machine {
  name: string;
  id: string;
  db: DatabaseSync;
  places: number;
  life: Life | null;
  /** No connection can be made. */
  cut: boolean;
  /** Its disk takes no writes. */
  full: boolean;
  /** What runs there cannot be listed. */
  hidden: boolean;
  /** Nor can its docks. */
  unreadable: boolean;
  /** What it has too little of to start agents. */
  short: "battery" | "disk" | null;
  /** The worktrees on its disk, whose they are, and whether something in them is nowhere else. */
  trees: Map<string, { key: string; dirty: boolean }>;
}

/** What runs on a machine with a mark. It outlives the runner that has started it. */
interface Program {
  machine: Machine;
  life: Life;
  mark: string;
  stop: Stop | null;
  alive: boolean;
  tell: Tell;
  exit(outcome: Outcome): void;
}

/** The program of a probe. */
interface Look extends Program {
  run: string;
  /** Which automation has it look. */
  name: string;
  /** What it has found and told a runner that lived. */
  found: string | null;
}

/** What a person has a session open in. */
export interface Sitting extends Program {
  order: TerminalOrder;
  /** All it has printed. */
  printed: string;
  print(text: string): void;
}

/** Somebody who sees a terminal. */
export interface Viewer {
  run: string;
  /** Null until there is something to see, and from when there is nothing more. */
  screen: Seen | null;
  seen: string;
  /** Why they see nothing more. */
  over: string | null;
}

/** An agent process. */
export interface Agent extends Program {
  order: TurnOrder;
  taskId: number;
  /** Its turn in the database of the server that ordered it. */
  turnId: number;
  token: string;
  paths: string[];
  brief: string;
  /** It has asked its runner for something and waits for the answer. */
  asking: boolean;
}

const inside = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
const never = <T>() => new Promise<T>(() => {});
/** What a runner has of a program that it was killed over. */
const NOTHING: Running & { screen: Screen } = { done: never(), interrupt() {}, screen: { size: () => ({ cols: 80, rows: 24 }), onData() {}, write() {}, resize() {}, pause() {}, resume() {} } };

/** What somebody has noted who only listens to the events. It is as old as the copy the server is brought back from. */
interface Books {
  /** The answers that are held. */
  held: Map<number, Answer>;
  answered: Map<number, string>;
  /** When the check of a question's premise last said yes. */
  premises: Map<string, number>;
  messages: Map<number, string>;
  /** What the child tasks are for that agents were told they have. */
  children: Set<string>;
}
const copyOf = (books: Books): Books => ({ held: new Map(books.held), answered: new Map(books.answered), premises: new Map(books.premises), messages: new Map(books.messages), children: new Set(books.children) });

/** What the agent of a run has said last. What it was told is recorded has to be there in the end. */
interface Said {
  machine: Machine;
  /** Endings it has tried. One without an answer may have arrived, and then it is the first. */
  tried: Set<string>;
  /** One of them it was told is recorded. */
  recorded: boolean;
  /** The notes that may be the latest, and whether some were recorded. */
  notes: Set<string>;
  noted: boolean;
  /** How many copies there were when it was told so last, and in which life of its runner that was. The clock would not do: it stands still between two steps. */
  copies: number;
  life: Life | null;
  /** The server was brought back from a copy that is older than that. */
  older: boolean;
  /** Its turn is over, and everything was there. */
  found: boolean;
}
const saidIn = (all: Map<string, Said>): Map<string, Said> => new Map([...all].map(([run, said]) => [run, { ...said, tried: new Set(said.tried), notes: new Set(said.notes) }]));

const inShort = (ending: Record<string, unknown>): string => `${ending.kind} ${(ending.decision as { title: string } | undefined)?.title ?? ending.reason ?? ending.result ?? ""}`.trim();

export class World {
  readonly r;
  db = openDb(":memory:");
  readonly root = mkdtempSync(join(tmpdir(), "tjorch-random-"));
  readonly dirs = ["a", "b", "b/inner", "c"].map((name) => this.directory(name));
  /** A repository, as far as anybody looks here: tasks have worktrees of it. */
  readonly repository = (this.directory("repo/.git"), writeFileSync(join(this.root, "repo/.git/HEAD"), ""), join(this.root, "repo"));
  readonly log: string[] = [];
  /** The first is part of the server. */
  readonly machines: Machine[] = [
    { name: "here", id: "", db: this.db, places: 3, life: null, cut: false, full: false, hidden: false, unreadable: false, short: null, trees: new Map() },
    { name: "there", id: "there", db: openDb(":memory:"), places: 2, life: null, cut: false, full: false, hidden: false, unreadable: false, short: null, trees: new Map() },
  ];
  engine!: MortalEngine;
  runners!: Runners;
  dispatcher!: Dispatcher;
  checks!: Checks;
  automations!: Automations;
  terminals!: Terminals;
  agents: Agent[] = [];
  looks: Look[] = [];
  sittings: Sitting[] = [];
  viewers: Viewer[] = [];
  /** Terminals the server knows nothing of any more: it was brought back from a copy, or has declared their runner lost. */
  readonly unknown = new Set<string>();
  /** Whose agent has been started, and on which machine. */
  readonly started = new Map<string, { machine: Machine; task: TurnOrder["task"] }>();
  /** What the first runner has started since the copy. It is as old as the server, so nobody knows. */
  readonly forgotten = new Set<string>();
  /** What has not been answered yet: agentdock, checks, the plugin that chooses accounts, what an agent needs before it starts. */
  open: Array<{ what: string; of: Machine; answer: (well: boolean) => void }> = [];
  copy: { number: number; at: number; file: string; books: Books; started: Set<string>; said: Map<string, Said> } | null = null;
  /** Where every branch is, if the runner can say it. */
  head = HEAD;
  books: Books = { held: new Map(), answered: new Map(), premises: new Map(), messages: new Map(), children: new Set() };
  /** By run. */
  said = new Map<string, Said>();
  questions = 0;
  texts = 0;
  keys = 0;
  copies = 0;
  /** The server has been away for a month already. */
  private monthPassed = false;
  trouble: string | null = null;
  /** What takes a while is done at once, or waits in `open`. */
  atOnce: boolean;

  /** Without a seed nothing goes wrong by itself. */
  constructor(readonly seed: number | null, public chaos = seed === null ? 0 : 0.002) {
    this.r = random(seed ?? 1);
    this.atOnce = seed === null;
  }

  private directory(name: string): string {
    return mkdirSync(join(this.root, name), { recursive: true }), join(this.root, name);
  }

  get here(): Machine {
    return this.machines[0]!;
  }
  get there(): Machine {
    return this.machines[1]!;
  }
  /** The space whose agents work on the other machine, as long as nobody takes it to this one. */
  get elsewhere(): string {
    return String(this.rows("select id from spaces where title = 'There'")[0]!.id);
  }
  get down(): boolean {
    return this.engine.dead;
  }

  note(text: string): void {
    this.log.push(`${new Date().toISOString().slice(5, 19)} ${text}`);
  }

  private breaks(what: string): void {
    this.trouble ??= what;
  }

  /** Reads the database of the server, also while there is none. */
  rows(sql: string, ...args: Array<string | number>): Array<Record<string, unknown>> {
    return this.db.prepare(sql).all(...args);
  }

  /** Lets everything happen that is under way, without the clock moving. */
  async settle(enough = 4): Promise<void> {
    for (let quiet = 0, n = 0; quiet < enough; n++) {
      await new Promise((r) => setImmediate(r));
      const moved = this.machines.filter(({ life }) => life?.wire?.deliver()).length > 0;
      quiet = moved ? 0 : quiet + 1;
      if (n > 1_000_000) throw new Error("BROKEN: the server and a runner talk without an end");
    }
  }

  /** Lets time pass. The first seconds of it are enough for what is under way. */
  async pass(ms: number): Promise<void> {
    for (const part of [Math.min(ms, SECOND), Math.min(Math.max(0, ms - SECOND), 14 * SECOND), Math.max(0, ms - 15 * SECOND)]) {
      if (!part) continue;
      // Timer by timer, each with what follows from it at once. (`advanceTimersByTimeAsync` waits in real time in between, so that a busy computer would change what a seed does.)
      let over = false;
      setTimeout(() => (over = true), part);
      while (!over) {
        vi.advanceTimersToNextTimer();
        await this.settle(2);
      }
      await this.settle();
    }
  }

  private answers<T>(what: string, of: Machine, answer: (well: boolean, resolve: (value: T | PromiseLike<T>) => void, reject: (err: Error) => void) => void): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.atOnce) return answer(true, resolve, reject);
      const question = { what, of, answer: (well: boolean) => answer(well, resolve, reject) };
      this.open.push(question);
      // Most take a moment. The others take until a step lets them come, and whoever has asked may have given up by then.
      const { seed, r } = this;
      if (seed !== null && r.chance(0.75)) setTimeout(() => this.open.includes(question) && this.open.splice(this.open.indexOf(question), 1)[0]!.answer(r.chance(0.9)), r.int(1, 3000));
    });
  }

  /** Whether something fails that seldom does. */
  private fails(more = 1): boolean {
    return this.chaos > 0 && this.r.chance(this.chaos * more);
  }

  /* The server */

  /** Starts the server and the runner that is part of it. */
  async start(): Promise<void> {
    const { r, here } = this;
    this.note("the server starts");
    this.monthPassed = false;
    let begun = false; // a server that cannot even begin does not start
    const engine = (this.engine = new MortalEngine(this.db, { operator: "ann", holdSeconds: 8, waitHours: 12, personWaitHours: 72, log: (m) => engine.dead || m.includes(NO_WRITES) || this.breaks(m) }, () => begun && (here.full || this.fails())));
    here.db = this.db;
    here.id = engine.firstRunner();
    if (!engine.one("select 1 from runners where id = ?", this.there.id)) {
      engine.run("insert into runners (id, name) values (?, 'there')", this.there.id);
      beginAt(engine, this.root);
      dockedAt(engine, [], { runner: this.there.id });
      const { id } = engine.spaces.create({ title: "There", dock: this.root, members: ["jo", "kim"] }, PEOPLE.ann);
      engine.run("update spaces set runner_id = ? where id = ?", this.there.id, id);
    }
    begun = true;
    engine.onEvent((e) => this.heard(e));
    const accounts = new Accounts(engine);
    if (this.seed !== null && r.chance(0.5)) {
      accounts.register(() => {
        if (r.chance(0.3)) return { refuse: "not now", until: new Date(Date.now() + r.int(1, 3600) * SECOND).toISOString() };
        if (r.chance(0.3)) return this.answers<null>("account", here, (_, resolve) => resolve(null));
        return r.chance(0.5) ? { account: "second" } : null;
      });
    }
    this.checks = new Checks(engine, { intervalSeconds: 60 });
    this.checks.register("test:it", {
      spaces: "*",
      poll: (args) =>
        this.answers(`check ${JSON.stringify(args)}`, here, (well, resolve, reject) => {
          const done = well || r.chance(0.3);
          if (!done && r.chance(0.3)) return reject(new Error("no network"));
          if (done) this.books.premises.set(String(args.q), Date.now());
          resolve({ done, evidence: { well } });
        }),
    });
    const log = (m: string) => engine.dead || this.note(`  server: ${m}`);
    this.runners = new Runners(engine, accounts, callsOf(engine, { log }), log);
    this.automations = new Automations(engine, this.runners);
    this.terminals = new Terminals(engine, this.runners);
    this.checks.register("git:commit", commitCheck(this.runners));
    const inquiries = new Inquiries({ engine, runners: this.runners, accounts, running: (runner, account) => this.dispatcher.running(runner, account), log });
    this.dispatcher = new Dispatcher(engine, { runners: this.runners, accounts, tickMs: 2e9, onTick: () => (this.checks.poll(), this.automations.runDue(), inquiries.poll()), log });
    void this.dispatcher.start();
    this.startRunner(here);
    await this.settle();
  }

  /** The server is gone from one moment to the next, and the runner in its process with it. */
  crash(): void {
    this.note("the server CRASHES");
    this.engine.dead = true;
    (this.dispatcher as unknown as { stopping: boolean }).stopping = true;
    for (const { life } of this.machines) life?.wire?.die(1);
    this.viewers = [];
    this.kill(this.here);
  }

  /** The server ends as it is meant to. */
  async stop(): Promise<void> {
    this.note("the server stops");
    await this.goes(Promise.all([this.dispatcher.stop(), this.here.life!.runner.stop()]), this.here);
    this.crash();
  }

  /** Copies the database while the server runs. */
  save(): void {
    const file = join(this.root, `copy-${++this.copies}.db`);
    this.db.exec(`vacuum into '${file}'`);
    this.note(`a copy is made: ${this.copies}`);
    this.copy = { number: this.copies, at: Date.now(), file, books: copyOf(this.books), started: new Set(this.started.keys()), said: saidIn(this.said) };
  }

  /** Puts the copy in the place of the database. The server must be down. */
  bringBack(): void {
    const { number, file, books, started, said } = this.copy!;
    this.note("the server is BROUGHT BACK from the copy");
    const own = `${file}-${++this.copies}`; // the copy can be needed once more
    copyFileSync(file, own);
    this.db = openDb(own);
    this.db.exec("pragma synchronous = off");
    this.books = copyOf(books);
    const open = new Set(this.rows("select run from terminals").map(({ run }) => run));
    // Also what the runner has been told to begin and has not begun yet.
    for (const run of [...this.sittings.map(({ order }) => order.run), ...this.there.db.prepare("select name from runner_records where kind = 'run'").all().map(({ name }) => name as string)]) if (!open.has(run)) this.unknown.add(run);
    // The records of the first runner are as old as the copy. The other one still has its own.
    this.said = new Map([...saidIn(said), ...this.said].filter(([run, { machine }]) => machine !== this.here || said.has(run)).map(([run, it]) => [run, it.machine === this.here ? saidIn(said).get(run)! : { ...it, older: it.older || it.copies >= number, found: false }]));
    for (const [run, { machine }] of this.started) if (machine === this.here && !started.has(run)) this.forgotten.add(run);
    // Whoever brings a copy back removes the worktrees it does not know, or knows as removed.
    const known = new Map(this.rows("select body ->> 'path' path, body ->> '$.task.key' key from runner_records where kind = 'tree' and body ->> 'state' not in ('gone', 'merged')").map((row) => [row.path, row.key]));
    for (const [path, { key }] of this.here.trees) if (known.get(path) !== key) this.here.trees.delete(path);
  }

  /* The runners */

  startRunner(machine: Machine): void {
    const { r } = this;
    this.note(`the runner ${machine.name} starts`);
    const life: Life = { dead: false, wire: null, runner: null as unknown as Runner };
    const db = {
      prepare: (sql: string) => {
        if (life.dead) throw new Injected("the runner is dead");
        if (!sql.startsWith("select") && (machine.full || this.fails())) throw new Injected("the disk of the runner takes no writes");
        return machine.db.prepare(sql);
      },
    } as unknown as DatabaseSync;
    const records = new RunnerRecords(db);
    life.runner = new Runner({
      id: machine.id, records, get places() { return machine.places; }, launcher: { ...this.keeper(machine, life, records), ...this.launcher(machine, life) },
      connection: (why) => life.dead || why === null || this.note(`  ${machine.name}: no connection: ${why}`),
      log: (m) => life.dead || this.note(`  ${machine.name}: ${m}`),
      dial: async () => {
        if (life.dead) return never();
        if (machine.cut || this.down) throw new Error("nobody answers");
        const wire = new Wire(
          () => (this.fails(4) ? r.pick(["breaks before", "breaks after", machine === this.here ? "breaks after" : "waits"] as const) : "arrives"),
          () => (this.seed === null || r.chance(0.6) ? 0 : r.int(1, 60) * SECOND),
        );
        life.wire = wire;
        this.runners.accept(wire.end(1), null);
        return wire.end(0);
      },
    });
    machine.life = life;
    life.runner.start().catch((err: Error) => life.dead || this.breaks(`the runner ${machine.name} does not start: ${err.message}`));
  }

  /** A runner is gone from one moment to the next. Its agents are not. */
  kill(machine: Machine): void {
    const { life } = machine;
    if (!life) return;
    this.note(`the runner ${machine.name} is KILLED`);
    life.dead = true;
    const { tidying, looking } = Object.assign(life.runner, { closed: true, stopping: true }) as unknown as Record<"tidying" | "looking", NodeJS.Timeout | undefined>;
    clearInterval(tidying);
    clearInterval(looking);
    machine.life = null;
    life.wire?.die(0);
    this.open = this.open.filter(({ of }) => of !== machine);
    // The screen of a terminal goes with its runner, and most programs with their screen.
    for (const sitting of this.sittings) if (sitting.alive && sitting.life === life && this.seed !== null && this.r.chance(0.7)) sitting.alive = false;
  }

  /** A runner ends as it is meant to. */
  async stopRunner(machine: Machine): Promise<void> {
    this.note(`the runner ${machine.name} stops`);
    await this.goes(machine.life!.runner.stop(), machine);
    this.kill(machine);
  }

  /** What is told to end does so, and most agents too. */
  private async goes(stopped: Promise<unknown>, machine: Machine): Promise<void> {
    let over = false;
    void stopped.then(() => (over = true));
    const programs = this.living(machine);
    const deaf = programs.filter(() => this.seed !== null && this.r.chance(0.2));
    for (let i = 0; !over; i++) {
      if (i > 12) throw new Error("BROKEN: it was told to stop and does not");
      for (const { answer } of this.open.filter(({ of }) => of === machine)) answer(true);
      this.open = this.open.filter(({ of }) => of !== machine);
      for (const program of programs) if (program.alive && program.stop && !deaf.includes(program)) program.exit({ exit: "ok" });
      await this.pass(5 * SECOND);
    }
  }

  /** The line of a runner breaks, and stays so until `cut` is false. */
  cut(machine: Machine): void {
    this.note(`the line to ${machine.name} breaks`);
    machine.cut = true;
    machine.life?.wire?.break();
  }

  /** Keeps the worktrees of a machine by the rules of `Checkouts`, on a disk that is only a list. What git makes of it is in `checkouts.test.ts`. */
  private keeper(machine: Machine, life: Life, records: RunnerRecords): Pick<Launcher, "worktrees" | "look" | "unpushed" | "prepare" | "commit" | "release" | "tidy"> {
    const { r } = this;
    const worktrees = `/worktrees/${machine.name}`;
    const order = new Map<string, Promise<unknown>>();
    const inOrder = <T>(key: string, what: () => Promise<T>): Promise<T> => {
      const mine = (order.get(key) ?? Promise.resolve()).then(what);
      order.set(key, mine.catch(() => {}));
      return mine;
    };
    const done = <T>(what: string, value: T, whyNot: string) => this.answers<T>(what, machine, (well, resolve, reject) => (well || r.chance(0.7) ? resolve(value) : reject(new Error(whyNot))));
    const set = (tree: Tree, change: Partial<Tree>) => records.writeTree(Object.assign(tree, change));
    const tidy = async (busy: (key: string) => boolean, only?: string) => {
      for (const key of new Set(records.treesOver(only).map(({ task }) => task.key))) {
        await inOrder(key, async () => {
          for (const tree of records.treesOver(key)) {
            // Its branch goes when it has been merged.
            if (tree.state === "gone") {
              if (r.chance(0.3)) set(tree, { state: "merged" });
              continue;
            }
            if (busy(key)) continue;
            const stays = (uncommitted: number, why: string) => void (tree.why !== why && set(tree, { uncommitted, why }));
            if (machine.trees.get(tree.path)?.dirty) {
              stays(1, "1 file is not committed");
              continue;
            }
            const goes = await done(`the end of a worktree of task ${tree.task.id}`, true, "").catch(() => false);
            if (life.dead) return never();
            if (!goes) {
              stays(0, "git cannot remove it");
              continue;
            }
            if (this.agents.some((agent) => agent.alive && agent.machine === machine && agent.order.task.key === key)) this.breaks(`a worktree of task ${tree.task.id} is removed while its agent works there`);
            machine.trees.delete(tree.path);
            set(tree, { state: "gone", uncommitted: 0, why: null });
          }
        });
      }
    };
    return {
      worktrees,
      look: async (directories) => [...(await lookAt(await done("where directories are", directories, NOBODY_KNOWS)))],
      prepare: async ({ task, writes }) => {
        await done("dock", null, "no such dock");
        const checkouts = await inOrder(task.key, async () => {
          for (const tree of records.trees(task.key)) if (tree.over) set(tree, { over: false, uncommitted: 0, why: null });
          const all: Checkout[] = [];
          for (const { directory, worktree } of writes) {
            const taken = new Set(records.treesOfNumber(task.id).filter((tree) => tree.task.key !== task.key).map(({ path }) => path));
            let path = "";
            for (let n = 1; !path || taken.has(path); n++) path = `task-${task.id}-${n}`;
            const tree: Tree = records.trees(task.key).find(({ checkout }) => checkout === directory) ?? { task, checkout: directory, path, branch: `tjorch/${path}`, base: "0", outdated: null, mark: "m", user: null, state: "making", over: false, uncommitted: 0, why: null };
            if (worktree && (tree.state !== "there" || !machine.trees.has(tree.path))) {
              set(tree, { state: "making" });
              await done(`a worktree of task ${task.id}`, null, "git does not make it");
              if (life.dead) return never<Checkout[]>();
              machine.trees.set(tree.path, { key: task.key, dirty: false });
              set(tree, { state: "there" });
            }
            all.push(worktree ? { checkout: directory, path: `${worktrees}/${tree.path}`, branch: tree.branch, base: tree.base, outdated: null } : { checkout: directory, path: directory, branch: null, base: null, outdated: null });
          }
          return all;
        });
        return { cwd: checkouts.find(({ branch }) => branch)?.path ?? this.root, checkouts };
      },
      commit: ({ ref }) =>
        this.answers(`the commit ${ref} is at`, machine, (well, resolve, reject) => {
          const at = well || r.chance(0.3) ? this.head : r.chance(0.5) ? "fedcba9876" : null;
          if (at === null) return reject(new Error("no such name"));
          if (at === HEAD) this.books.premises.set(ref, Date.now());
          resolve(at);
        }),
      unpushed: async (_, directories) => done("what is only here", directories.map((directory) => ({ directory, branch: "own", uncommitted: 1, unpushed: 0 })), "git does not say it"),
      release: async (task, busy) => {
        await inOrder(task.key, () => untilStored("that a task is over is not written down", () => {
          if (!life.dead) for (const tree of records.trees(task.key)) if (!tree.over) set(tree, { over: true });
        }));
        if (!life.dead) await tidy(busy, task.key);
      },
      tidy,
    };
  }

  private launcher(machine: Machine, life: Life): Omit<Launcher, keyof ReturnType<World["keeper"]>> {
    const { r } = this;
    /** What a program needs before it starts is there after a while, or it is not. */
    const begins = async <T extends Running>(what: string, begin: (tell: Tell) => T): Promise<(tell: Tell) => T> => {
      await this.answers<void>(what, machine, (well, resolve, reject) => (well || (this.seed !== null && !r.chance(0.1)) ? resolve() : reject(new Error("there is no such program"))));
      if (life.dead) return never();
      // Written down as begun, and then nothing more.
      return (tell) => (machine !== this.here && this.fails(5) ? (this.kill(machine), NOTHING as Running as T) : begin(tell));
    };
    return {
      agents: () => [agentThere("fake", { quotas: true }), agentThere("other", { user: "agent" })],
      agent: "fake",
      accounts: () => [{ name: "fake", parallel: 2, reserve: 0, credits: null }],
      docks: () => {
        if (machine.unreadable || this.fails(20)) throw new Error("the list of docks cannot be read");
        return directoryDocks().list();
      },
      dock: this.root,
      programs: async () => ({ agents: [], offered: [] }),
      models: async () => [],
      output: async () => ({ entries: [], at: 0 }),
      storage: async () => ({ output: { bytes: 0, largest: [] }, worktrees: null }),
      quotas: (_, account) => {
        if (this.agents.some((agent) => agent.alive && agent.machine === machine && agent.order.account === account)) this.breaks(`the program of an agent is asked about the account ${account} beside a turn on it`);
        return this.answers<AccountReading>(`how much of the account ${account} is used`, machine, (well, resolve, reject) => (well ? resolve({ quotas: [{ window: "5h", used: 0.1, resetAt: null, seenAt: new Date().toISOString() }] }) : reject(new Error("it does not say it"))));
      },
      probes: true,
      battery: machine !== this.here,
      short: () => machine.short,
      creditsKept: () => null,
      close: async () => {},
      user: (agent) => (agent === "other" ? "agent" : null),
      users: () => [null, "agent"],
      marks: async (user) => {
        if (life.dead) return never();
        if (machine.hidden || this.fails(20)) throw new Error("the processes cannot be listed");
        return this.living(machine).map(({ mark }) => mark).filter((mark) => userOf(mark) === user);
      },
      end: async (marks) => {
        if (life.dead) return never();
        const there = this.living(machine).filter(({ mark }) => marks.includes(mark));
        const left = there.filter(() => this.chaos > 0 && r.chance(0.3)).map(({ mark }) => mark);
        for (const program of there) if (!left.includes(program.mark)) program.exit({ exit: "failed", failure: { kind: "killed", signal: "SIGKILL" } });
        return { killed: there.length - left.length, left, ...(left.length ? { why: "they do not end" } : {}) };
      },
      ready: (order, mark, token) => begins(`what the agent of task ${order.task.id} needs`, (tell) => this.launch(machine, life, order, mark, token, tell)),
      probe: (order, mark) => begins(`what the probe ${order.command[1]} needs`, (tell) => this.look(machine, life, order, mark, tell)),
      terminal: (order, mark) => begins(`what the terminal of task ${order.task.id} needs`, (tell) => this.sitDown(machine, life, order, mark, tell)),
    };
  }

  /** What runs on a machine. */
  private living(machine: Machine): Program[] {
    return [...this.agents, ...this.looks, ...this.sittings].filter((program) => program.alive && program.machine === machine);
  }

  /**
   * What is alive, as far as a start on this machine has to mind it. The server cannot know of a program on the other one that it
   * has given up, or that is younger than the copy it was brought back from. Such a program is stopped when its machine connects.
   */
  private minded<P extends Program & ({ run: string } | { order: { run: string } })>(programs: P[], machine: Machine): P[] {
    const open = this.rows("select run from turns where ended_at is null union select run from automation_runs where outcome = 'running' union select run from terminals").map(({ run }) => run);
    return programs.filter((program) => program.alive && (program.machine === machine || open.includes("order" in program ? program.order.run : program.run)));
  }

  /** A probe begins. */
  private look(machine: Machine, life: Life, { run, command }: ProbeOrder, mark: string, tell: Tell): Running {
    const name = command[1]!;
    this.note(`  the probe ${name} begins (${run.slice(0, 8)}, ${machine.name})`);
    if (this.looks.some((other) => other.run === run)) this.breaks(`the probe of ${run} was started twice`);
    if (this.minded(this.looks, machine).some((other) => other.name === name)) this.breaks(`the probe ${name} runs twice at the same time`);
    let done!: (outcome: Outcome) => void;
    const over = new Promise<Outcome>((resolve) => (done = resolve));
    const look: Look = {
      machine, life, mark, run, name, found: null, stop: null, alive: true, tell,
      exit: (outcome) => {
        look.alive = false;
        const { stop } = look;
        if (!life.dead) done(stop ? { exit: stop.exit, diagnostic: stop.why, failure: stop.failure } : outcome);
      },
    };
    this.looks.push(look);
    return { done: over, interrupt: (stop) => void (look.stop ??= stop) };
  }

  /** One thing the program of a probe does: usually it ends, with a finding or without. */
  lookEnds(look: Look, easy = false): void {
    const { r } = this;
    if (look.stop && !easy && r.chance(0.3)) return;
    if (!easy && r.chance(0.1)) return look.tell.progress({ left: "it goes on by itself" });
    const how = look.stop || easy ? "quiet" : r.pick(["found", "found", "quiet", "failed", "unreadable"] as const);
    this.note(`the probe ${look.name} ends (${look.run.slice(0, 8)}): ${look.stop ? "told to" : how}`);
    if (how === "failed") return look.exit({ exit: "failed", diagnostic: "exit code 1" });
    const title = `F${++this.texts}`;
    if (how === "found" && !look.life.dead) look.found = title;
    look.exit({ exit: "ok", findings: how === "found" ? JSON.stringify({ key: title, title }) : how === "quiet" ? "" : "{" });
  }

  /** The program of a terminal begins. */
  private sitDown(machine: Machine, life: Life, order: TerminalOrder, mark: string, tell: Tell): Running & { screen: Screen } {
    const { task, run, resume } = order;
    this.note(`  the terminal of task ${task.id} begins (${run.slice(0, 8)}, ${machine.name})`);
    if (this.sittings.some((other) => other.order.run === run)) this.breaks(`the terminal of ${run} was started twice`);
    if (this.minded(this.sittings, machine).some((other) => other.order.resume === resume)) this.breaks(`the session ${resume} is open in two terminals`);
    if (this.minded(this.agents, machine).some((agent) => agent.order.resume === resume || (agent.taskId === task.id && agent.order.task.key === task.key))) this.breaks(`the session of task ${task.id} is opened in a terminal while an agent works in it`);
    let done!: (outcome: Outcome) => void;
    const over = new Promise<Outcome>((resolve) => (done = resolve));
    let listener = (_: string) => {};
    let held: string | null = null;
    const sitting: Sitting = {
      machine, life, order, mark, stop: null, alive: true, tell, printed: "",
      print: (text) => {
        if (held !== null) return void (held += text);
        sitting.printed += text;
        listener(text);
      },
      exit: (outcome) => {
        sitting.alive = false;
        const { stop } = sitting;
        if (!life.dead) done(stop ? { exit: stop.exit, diagnostic: stop.why, failure: stop.failure } : outcome);
      },
    };
    this.sittings.push(sitting);
    let size = { cols: 80, rows: 24 };
    return {
      done: over,
      interrupt: (stop) => void (sitting.stop ??= stop),
      screen: {
        size: () => size,
        onData: (told) => void (listener = told),
        write: (text) => sitting.alive && sitting.print(text),
        resize: (to) => void (size = to),
        pause: () => void (held ??= ""),
        resume: () => {
          const text = held;
          held = null;
          if (text) sitting.print(text);
        },
      },
    };
  }

  /** One thing the program of a terminal does. */
  sits(sitting: Sitting, easy = false): void {
    const { r } = this;
    if (easy ? !sitting.stop : r.chance(sitting.stop ? 0.3 : 0.8)) return sitting.print(r.chance(0.05) ? `${++this.texts} `.repeat(50_000) : `${++this.texts} `);
    if (!easy && r.chance(0.1)) return sitting.tell.progress({ left: "it goes on by itself" });
    this.note(`the terminal of task ${sitting.order.task.id} ends (${sitting.order.run.slice(0, 8)}): ${sitting.stop ? "told to" : "by itself"}`);
    if (r.chance(0.2)) sitting.print(`${++this.texts} `.repeat(100_000));
    sitting.exit({ exit: r.pick(["ok", "failed"] as const) });
  }

  /** Somebody looks at the terminal of a task, which is opened if there is none. Whoever comes later looks over their shoulder. */
  async sees(taskId: number): Promise<Viewer | undefined> {
    const terminal = this.tryTo(`look at the terminal of task ${taskId}`, () => this.terminals.open(this.engine.currentSession(taskId)!.id));
    if (!terminal) return undefined;
    const { run, runner } = terminal;
    const there = this.viewers.find((viewer) => viewer.run === run && viewer.over === null);
    if (there) return there;
    const viewer: Viewer = { run, screen: null, seen: "", over: null };
    const over = (why: string) => {
      if (viewer.over !== null) return;
      Object.assign(viewer, { over: why, screen: null });
      this.note(`a viewer of ${run.slice(0, 8)} sees nothing more: ${why}`);
      const printed = this.sittings.find(({ order }) => order.run === run)?.printed ?? "";
      if (why === "it has ended" ? !printed.endsWith(viewer.seen) : !printed.includes(viewer.seen)) this.breaks(`somebody saw something else in the terminal ${run} than it has printed`);
    };
    this.viewers.push(viewer);
    await this.runners
      .watch(runner, run, { data: (text) => viewer.over === null && (viewer.seen += text), ended: () => over("it has ended"), gone: () => over("the line is lost") })
      .then((screen) => viewer.over === null && (viewer.screen = screen), (err: Error) => over(err.message));
    return viewer;
  }

  /** Somebody takes a space to the other machine: after a look at both, as the server does it, or blindly. */
  async takesAway(id: string, look: boolean): Promise<void> {
    const { engine } = this;
    const space = engine.spaces.get(id);
    const runner = this.machines.find((machine) => machine.id !== space.runner)!.id;
    const what = `take the space ${id} to the machine ${runner}`;
    let scouted = null;
    try {
      if (look) scouted = await new Relocation(engine, this.runners).space(space, runner, space.dock);
    } catch (err) {
      return void this.tryTo(what, () => { throw err; });
    }
    if (!engine.dead) this.tryTo(what, () => engine.spaces.update(id, { runner, revision: space.revision }, person(space.owner ?? "jo"), scouted));
  }

  /** An agent begins. */
  private launch(machine: Machine, life: Life, order: TurnOrder, mark: string, token: string, tell: Agent["tell"]): Running {
    const { task, run } = order;
    const paths = order.locks.map(({ path }) => path);
    this.note(`  the agent of task ${task.id} begins (${run.slice(0, 8)}, ${machine.name})`);
    if (this.started.has(run)) this.breaks(`the agent of ${run} was started twice`);
    this.started.set(run, { machine, task });
    for (const other of this.minded(this.agents, machine)) {
      if (other.taskId === task.id && other.order.task.key === task.key) this.breaks(`two agents work on task ${task.id}`);
      if (order.resume !== null && other.order.resume === order.resume) this.breaks(`two agents go on in the session ${order.resume}`);
      if (other.machine !== machine) continue;
      for (const a of paths) for (const b of other.paths) if (inside(a, b)) this.breaks(`tasks ${task.id} and ${other.taskId} both write in ${a}`);
    }
    if (this.minded(this.sittings, machine).some((sitting) => sitting.order.resume === order.resume || (sitting.order.task.id === task.id && sitting.order.task.key === task.key))) this.breaks(`the agent of task ${task.id} begins while its session is open in a terminal`);
    // What it is told to work in has to be there, and its own.
    for (const [, path = ""] of `${order.brief}\n- ${order.cwd}`.matchAll(/^- \/worktrees\/\w+\/([^\s,]+)/gm)) if (machine.trees.get(path)?.key !== task.key) this.breaks(`the agent of task ${task.id} begins in ${path}, which is not there or another task's`);
    let done!: (outcome: Outcome) => void;
    const over = new Promise<Outcome>((resolve) => (done = resolve));
    const agent: Agent = {
      machine, life, order, mark, taskId: task.id, turnId: order.turn.id, token, paths, brief: order.brief, stop: null, alive: true, asking: false, tell,
      exit: (outcome) => {
        agent.alive = false;
        const { stop } = agent;
        for (const tree of machine.trees.values()) if (tree.key === task.key && this.chaos > 0) tree.dirty = this.r.chance(0.2);
        if (!life.dead) done(stop ? { exit: stop.exit, diagnostic: stop.why, failure: stop.failure } : outcome);
      },
    };
    this.agents.push(agent);
    if (this.seed === null || this.r.chance(0.8)) tell.progress({ nativeId: order.resume ?? `s${order.session}-${run.slice(0, 4)}`, usage: { inputTokens: 1000, cachedTokens: 0, outputTokens: 10, contextTokens: this.r.int(1000, 90_000) } });
    return { done: over, interrupt: (stop) => void (agent.stop ??= stop) };
  }

  /** Keeps the book on decisions from the events alone. */
  private heard(e: TaskEvent): void {
    if (process.env.TJORCH_EVENTS) this.note(`    ${e.kind} ${e.taskId ?? ""} ${JSON.stringify(e.payload).slice(0, 150)}`);
    if (e.kind === "turn.started") {
      const others = "select a.path, b.path other, b.task_id from locks a join locks b on b.runner_id = a.runner_id and b.task_id != a.task_id join waits w on w.task_id = b.task_id and w.closed_at is null and w.kind = 'takeover' where a.task_id = ? and a.admitted";
      for (const { path, other, task_id } of this.rows(others, e.taskId!)) if (inside(path as string, other as string)) this.breaks(`task ${e.taskId} starts where a person works in the session of task ${task_id}`);
      if (this.rows("select 1 from terminals t join sessions s on s.id = t.session_id where s.task_id = ?", e.taskId!).length) this.breaks(`task ${e.taskId} goes on before its terminal has ended`);
    }
    const id = (e.payload.decisionId ?? (e.payload.decision as { id: number } | undefined)?.id) as number;
    if (e.kind === "decision.held") this.books.held.set(id, e.payload.answer as Answer);
    if (["decision.taken_back", "decision.changed", "decision.asked", "decision.withdrawn"].includes(e.kind)) this.books.held.delete(id);
    if (e.kind === "decision.answered") {
      this.trouble ??= this.unjustified(id, e.payload.answer as Answer);
      this.books.held.delete(id);
      if (!(e.payload.answer as Answer).reject) this.books.answered.set(id, this.engine.getDecision(id).title);
    }
  }

  /** Why an answer should not have taken effect, or null. Written without looking at how the engine decides. */
  private unjustified(id: number, answer: Answer): string | null {
    const d = this.engine.getDecision(id);
    if (JSON.stringify(this.books.held.get(id)) !== JSON.stringify(answer)) return `decision ${id} took an answer that was taken back or never given`;
    if (Date.now() < Date.parse(answer.effectiveAt)) return `the answer to decision ${id} took effect too early`;
    if (d.premise && !((this.books.premises.get(String(d.premise.args.q ?? d.premise.args.ref)) ?? 0) >= Date.parse(answer.effectiveAt))) return `the premise of decision ${id} was not checked`;
    return answer.by.kind === "person" && answer.by.id === d.person ? null : `${answer.by.kind} ${answer.by.id} decided for ${d.person}`;
  }

  /** Does something a person or a program might do. A refusal is an answer; anything else is a mistake. */
  tryTo<T>(what: string, command: () => T): T | undefined {
    try {
      const result = command();
      this.note(what);
      return result;
    } catch (err) {
      if (!(err instanceof CommandError || err instanceof Injected)) throw err;
      this.note(`${what}: ${err.message.slice(0, 110)}`);
      return undefined;
    }
  }

  ids(sql: string): number[] {
    return this.engine.all(sql).map((row) => row.id as number);
  }

  question(): EndTurn {
    const { r } = this;
    const q = `Q${++this.questions}?`;
    return { kind: "ask", decision: { title: q, background: "Why now.", options: [{ label: "Yes", effect: "It happens.", recommended: true }, { label: "No", effect: "It happens." }], premise: r.pick([{ name: "test:it", args: { q } }, { name: "git:commit", args: { directory: this.root, ref: q, commit: HEAD } }, null]) } };
  }

  /**
   * What an agent runs on the command line of tjorch. It gets the answer its runner has for it, if both live to see it.
   * If the server cannot be reached, it may say the same again; in a test of one case the test does.
   */
  async asks<T>(agent: Agent, what: string, call: (desk: Desk, caller: Caller, key: string) => Promise<T>): Promise<T | undefined> {
    const { life } = agent;
    const alone = life.dead; // its runner was gone before
    const gone = () => !agent.alive || life.dead !== alone;
    for (let again = false; ; again = true) {
      try {
        if (alone) throw new CommandError("unreachable", "nobody listens");
        const { desk } = life.runner;
        const answer = await call(desk, desk.caller(agent.turnId, agent.token), `k${++this.keys}`);
        if (gone()) return never();
        this.note(`agent ${agent.taskId} ${what}`);
        return answer;
      } catch (err) {
        if (gone()) return never();
        const { message } = err as Error;
        if (!(err instanceof CommandError || message === NO_WRITES || message === NOBODY_KNOWS)) throw err;
        this.note(`agent ${agent.taskId} ${what}: ${message.slice(0, 110)}`);
        if ((err as CommandError).code !== "unreachable" || again || this.seed === null || !this.r.chance(0.5)) return undefined;
      }
    }
  }

  private saidBy({ order, machine }: Agent): Said {
    const said = this.said.get(order.run) ?? { machine, tried: new Set(), recorded: false, notes: new Set(), noted: false, copies: 0, life: null, older: false, found: false };
    this.said.set(order.run, said);
    return said;
  }

  /** An agent chooses how its turn ends. */
  async ends(agent: Agent, { notes, ...ending }: EndTurn): Promise<{ kept: boolean } | undefined> {
    const said = this.saidBy(agent);
    if (!said.recorded) said.tried.add(inShort(ending));
    if (notes) said.notes.add(notes);
    const told = await this.asks(agent, `ends with ${inShort(ending)}`, (desk, caller, key) => desk.end(caller, key, { notes, ...ending }));
    if (!told) return;
    Object.assign(said, { recorded: true, copies: this.copies, life: agent.machine.life, older: false });
    if (notes) Object.assign(said, { notes: new Set([notes]), noted: true });
    return told;
  }

  /** An agent saves its notes and works on. */
  async saves(agent: Agent, notes: string): Promise<{ kept: boolean } | undefined> {
    const said = this.saidBy(agent);
    said.notes.add(notes);
    const told = await this.asks(agent, `notes ${notes}`, (desk, caller, key) => desk.checkpoint(caller, key, notes));
    if (told) Object.assign(said, { notes: new Set([notes]), noted: true, copies: this.copies, life: agent.machine.life, older: false });
    return told;
  }

  /** An agent makes a child task. */
  async makes(agent: Agent, goal: string, input: { writes?: [] } = {}): Promise<number | undefined> {
    const made = await this.asks(agent, `creates a child for ${goal}`, (desk, caller, key) => desk.task(caller, key, { goal, ...input }));
    if (made) this.books.children.add(goal);
    return made?.task.id;
  }

  async tells(agent: Agent, task: number, text: string): Promise<void> {
    const told = await this.asks(agent, `tells ${task} ${text}`, (desk, caller, key) => desk.tell(caller, key, { task, text }));
    if (told) this.books.messages.set(told.message.id, text);
  }

  /** One thing an agent does: usually it ends its turn. */
  agentActs(agent: Agent, easy = false): void {
    if (agent.stop) {
      if (easy || this.r.chance(0.7)) agent.exit({ exit: "ok" });
      return;
    }
    if (agent.asking && !agent.life.dead) return;
    agent.asking = true;
    this.works(agent, easy).then(() => (agent.asking = false), (err: Error) => this.breaks(`an agent has got an answer that is none: ${err.stack}`));
  }

  private async works(agent: Agent, easy: boolean): Promise<void> {
    const { r } = this;
    if (easy) {
      await this.ends(agent, { kind: "done", result: `R${++this.texts}`, childrenGoOn: "they can" });
      return agent.exit({ exit: "ok" });
    }
    if (r.chance(0.1)) return agent.tell.progress({ silentSince: r.pick([null, Date.now()]) });
    if (r.chance(0.05)) {
      const seenAt = new Date().toISOString();
      return agent.tell.account({ quotas: [{ window: "5h", used: r.pick([0.2, 0.9, 1]), resetAt: new Date(Date.now() + HOUR).toISOString(), seenAt }], credits: r.pick([undefined, { balance: 0, unlimited: false, seenAt }, { balance: 9, unlimited: false, seenAt }]) });
    }
    if (r.chance(0.1)) return void (await this.saves(agent, `N${++this.texts}.`));
    if (r.chance(0.25)) return void (await this.makes(agent, `part ${++this.texts}`, r.chance(0.4) ? { writes: [] } : {}));
    // The copy a server was brought back from may be older than its first task.
    const task = () => (r.pick<Record<string, unknown> | undefined>(this.rows("select id from tasks")) ?? { id: 1 }).id as number;
    if (r.chance(0.1)) return this.tells(agent, task(), `M${++this.texts}.`);
    const hasChildren = this.rows("select 1 from tasks where parent_id = ? and finished_at is null", agent.taskId).length > 0;
    const reason = `W${++this.texts}`;
    // A deadline that passes while the child is being started is worth more than most things that can happen.
    const forChildren = (): EndTurn => ({ kind: "wait", reason, forChildren: true, ...(r.chance(0.7) ? { until: new Date(Date.now() + r.int(5, 60) * SECOND).toISOString() } : {}) });
    const ending = hasChildren && r.chance(0.6) ? forChildren() : r.pick<() => EndTurn | null>([
      () => this.question(),
      () => this.question(),
      () => this.question(),
      () => ({ kind: "done", result: reason, ...(r.chance(0.7) ? { childrenGoOn: "they can" } : {}) }),
      () => ({ kind: "wait", reason, until: new Date(Date.now() + r.int(1, 300) * 60 * SECOND).toISOString() }),
      () => ({ kind: "wait", reason, forTask: task() }),
      forChildren,
      () => ({ kind: "wait", reason, check: { name: "test:it", args: { n: r.int(1, 3) } } }),
      () => ({ kind: "stuck", reason }),
      () => ({ kind: "fresh" }),
      () => null,
    ])();
    if (ending) await this.ends(agent, { ...ending, ...(r.chance(0.9) ? { notes: `N${++this.texts}.` } : {}) });
    if (r.chance(0.1)) return; // it goes on for a while
    const outcome = r.chance(0.75)
      ? { exit: "ok" as const }
      : { exit: "failed" as const, failure: r.pick([{ kind: "error" }, { kind: "transient" }, { kind: "account" }, { kind: "killed", signal: "SIGKILL" }, { kind: "quota", resetAt: new Date(Date.now() + HOUR).toISOString() }, { kind: "quota", resetAt: null }] as const) };
    this.note(`agent ${agent.taskId} exits: ${outcome.exit} ${"failure" in outcome ? outcome.failure!.kind : ""}`);
    agent.exit(outcome);
  }

  /** Whatever somebody waits for is there. */
  private answerAll(): void {
    for (const { answer } of this.open.splice(0)) answer(true);
  }

  async step(): Promise<void> {
    if (this.down) return this.stepWithoutServer();
    const { r, engine, there } = this;
    const { decisions } = engine;
    const who = (): Actor => r.pick([PEOPLE.jo, PEOPLE.jo, PEOPLE.kim, PEOPLE.ann, service("bot")]);
    const one = (sql: string) => {
      const ids = this.ids(sql);
      if (!ids.length) throw new CommandError("not_found", "there is none");
      return r.pick(ids);
    };
    const task = () => one(r.chance(0.8) ? "select id from tasks where finished_at is null" : "select id from tasks");
    const living = this.agents.filter((a) => a.alive);
    const looking = this.looks.filter((l) => l.alive);
    const sitting = this.sittings.filter((s) => s.alive);
    const watching = this.viewers.filter(({ screen }) => screen);
    const takenOver = this.ids("select task_id id from waits where kind = 'takeover' and closed_at is null");
    const steps: Array<[weight: number, what: () => unknown]> = [
      [ // as many tasks as get done
        this.ids("select id from tasks where finished_at is null").length < 12 ? 8 : 0,
        () => this.tryTo("create", () => engine.createTask({ goal: "g", ...(r.chance(0.5) ? { space: this.elsewhere } : {}), agent: r.pick(["fake", "fake", "other"]), writes: r.chance(0.2) ? [] : r.chance(0.3) ? [{ directory: this.repository, worktree: true }, ...(r.chance(0.2) ? [{ directory: r.pick(this.dirs) }] : [])] : [...new Set([r.pick(this.dirs), ...(r.chance(0.2) ? [r.pick(this.dirs)] : [])])].map((directory) => ({ directory })), project: r.pick(["p", "q", undefined]), urgent: r.chance(0.1), ...(r.chance(0.2) ? { budget: { turns: r.int(1, 4) } } : {}) }, r.pick([PEOPLE.jo, PEOPLE.jo, PEOPLE.kim]))),
      ],
      [14, () => this.pass(r.pick([1, 5, 20, 20, 60, 600, 3600, 3600 * 9]) * SECOND)],
      [20, () => this.dispatcher.tick()],
      [living.length ? 24 : 0, () => this.agentActs(r.pick(living))],
      [looking.length ? 8 : 0, () => this.lookEnds(r.pick(looking))],
      [sitting.length ? 12 : 0, () => this.sits(r.pick(sitting))],
      [watching.length ? 3 : 0, () => r.pick(watching).screen!.type(`${++this.texts} `)],
      [watching.length ? 1 : 0, () => { const viewer = r.pick(watching); viewer.screen!.close(); Object.assign(viewer, { screen: null, over: "they look no more" }); }],
      [this.open.length ? 20 : 0, () => this.open.splice(r.int(0, this.open.length - 1), 1)[0]!.answer(r.chance(0.8))],
      [
        12,
        () => {
          const d = engine.getDecision(one("select id from decisions order by id desc limit 6"));
          const by = r.chance(0.8) ? person(d.person) : who();
          const revision = r.chance(0.9) ? d.revision : d.revision - 1;
          const answer = r.pick([{ option: "1" }, { option: "1" }, { option: "1" }, { option: "2" }, { reject: true, children: r.pick([undefined, "close", "keep"] as const) }]);
          const results = this.tryTo(`${by.id} answers ${d.id}@${revision} ${JSON.stringify(answer)}`, () => decisions.answer([{ decision: d.id, revision, ...answer }], by, r.pick([0, 0, 8, 60])));
          if (results?.[0]!.result === "answered" && (by.kind !== "person" || by.id !== d.person)) throw new Error(`BROKEN: ${by.id} answered for ${d.person}`);
        },
      ],
      [4, () => { const d = engine.getDecision(one("select id from decisions where answer is not null order by id desc limit 3")); return this.tryTo(`take back ${d.id}`, () => decisions.takeBack([{ decision: d.id, revision: r.chance(0.8) ? d.revision : d.revision - 1 }], person(d.person))); }],
      [3, () => { const d = engine.getDecision(one("select id from decisions where closed_at is null")); return this.tryTo(`snooze ${d.id}`, () => decisions.snooze([d.id], r.pick([{ until: new Date(Date.now() + HOUR).toISOString() }, { forTask: task() }, { check: { name: "test:it", args: { n: 1 } } }]), person(d.person))); }],
      [2, () => { const id = one("select id from decisions where closed_at is null"); return this.tryTo(`revise ${id}`, () => decisions.revise(id, r.pick([{ details: "e" }, { person: r.pick(["jo", "kim"]) }]), who())); }],
      [5, () => { const text = `M${++this.texts}.`; const id = task(); const m = this.tryTo(`message ${text} to ${id}`, () => engine.message(id, text, r.pick([PEOPLE.jo, service("bot")]), { holdSeconds: r.pick([0, 8, 60]) })); if (m) this.books.messages.set(m.id, text); }],
      [1, () => { const m = engine.getMessage(one("select id from messages order by id desc limit 5")); return this.tryTo(`cancel ${m.id}`, () => engine.cancelMessage(m.id, m.from)) && this.books.messages.delete(m.id); }],
      [6, () => { const id = r.chance(0.3) ? task() : one("select t.id from tasks t join sessions s on s.task_id = t.id where t.finished_at is null and s.native_id is not null"); return this.tryTo(`take over ${id}`, () => engine.takeOver(id, r.pick(["now", "after_turn"]), PEOPLE.jo)); }],
      [takenOver.length ? 24 : 0, () => void this.sees(r.pick(takenOver))],
      [4, () => { const id = one("select task_id id from waits where kind = 'takeover' and closed_at is null"); return this.tryTo(`hand back ${id}`, () => engine.handBack(id, "n", PEOPLE.jo)); }],
      [6, () => { const id = one("select task_id id from waits where kind = 'person' and closed_at is null"); return this.tryTo(`resume ${id}`, () => engine.resume(id, who())); }],
      [1, () => { const id = task(); return this.tryTo(`resume ${id}`, () => engine.resume(id, who())); }],
      [2, () => { const id = task(); return this.tryTo(`stop ${id}`, () => engine.stop(id, who())); }],
      [2, () => { const id = task(); return this.tryTo(`restart ${id}`, () => engine.restart(id, who())); }],
      [1, () => { const id = task(); return this.tryTo(`close ${id}`, () => engine.close(id, null, who(), r.pick([undefined, "close", "keep"]))); }],
      [1, () => { const id = one("select id from tasks where finished_at is not null"); return this.tryTo(`reopen ${id}`, () => { const text = `M${++this.texts}.`; engine.reopen(id, text, who()); this.books.messages.set(this.ids("select max(id) id from messages")[0]!, text); }); }],
      // An answer with a premise hangs on a check for a moment. That is when things have to go wrong.
      [
        this.ids("select id from decisions where closed_at is null and answer is not null and premise is not null").length ? 25 : 0,
        () => {
          const d = engine.getDecision(one("select id from decisions where closed_at is null and answer is not null and premise is not null"));
          return r.pick([
            () => this.tryTo(`take back ${d.id}`, () => decisions.takeBack([{ decision: d.id, revision: d.revision }], d.answer!.by)),
            () => this.tryTo(`restart ${d.taskId}`, () => engine.restart(d.taskId, PEOPLE.jo)),
            () => this.tryTo(`take over ${d.taskId}`, () => engine.takeOver(d.taskId, "now", PEOPLE.jo)),
            () => this.answerAll(),
            () => this.answerAll(),
          ])();
        },
      ],
      [1, () => { const id = task(); return this.tryTo(`assign ${id}`, () => engine.assign(id, { agent: r.pick(["fake", "other"]) }, who())); }],
      [1, () => (engine.getPause() ? this.tryTo("unpause", () => engine.unpause(PEOPLE.jo)) : r.chance(0.3) && this.tryTo("pause", () => engine.pause("p", PEOPLE.jo)))],
      [3, () => void this.takesAway(String(r.pick(this.rows("select id from spaces")).id), r.chance(0.7))],
      [1, () => this.crash()],
      [1, () => this.stop()],
      [1.5, () => this.save()],
      ...this.stepsOfRunner(),
      [!there.life?.wire || there.life.wire.broken ? 0.7 : 0, () => {
        const open = this.rows("select run from terminals where runner_id = ?", there.id);
        const lost = this.tryTo("the machine there is declared lost", () => this.runners.declareLost(there.id, PEOPLE.ann));
        if (lost) for (const { run } of open) this.unknown.add(run as string);
        // Its agents may still be at work when it comes back.
        for (const { id } of lost ?? []) if (r.chance(0.5)) this.tryTo(`close ${id}`, () => engine.close(id, null, PEOPLE.ann, "keep"));
      }],
    ];
    await this.oneOf(steps);
  }

  /** The agents work on, the runner of the other machine too, and people have nobody to talk to. */
  private async stepWithoutServer(): Promise<void> {
    const { r } = this;
    const living = this.agents.filter((a) => a.alive);
    const looking = this.looks.filter((l) => l.alive);
    const sitting = this.sittings.filter((s) => s.alive);
    await this.oneOf([
      [6, () => this.pass(r.pick([1, 20, 600, 3600 * 5]) * SECOND)],
      [living.length ? 6 : 0, () => this.agentActs(r.pick(living))],
      [looking.length ? 3 : 0, () => this.lookEnds(r.pick(looking))],
      [sitting.length ? 3 : 0, () => this.sits(r.pick(sitting))],
      [this.open.length ? 6 : 0, () => this.open.splice(r.int(0, this.open.length - 1), 1)[0]!.answer(r.chance(0.8))],
      ...this.stepsOfRunner(),
      // Longer than a runner keeps what it has written down, but not than missed runs are looked for. The clock is put forward; the timers are not.
      // What was due is looked for two months back, also from a copy.
      [this.monthPassed || (this.copy && Date.now() - this.copy.at > 20 * DAY) ? 0 : 0.1, () => (this.note("a month passes"), (this.monthPassed = true), vi.setSystemTime(Date.now() + 31 * DAY))],
      [this.copy ? 1.5 : 0, () => this.bringBack()],
      [8, () => this.start()],
    ]);
  }

  /** Somebody commits what lies about in the worktrees. */
  private tidyUp(): void {
    for (const { trees } of this.machines) for (const tree of trees.values()) tree.dirty = false;
  }

  /** What can happen to a runner on a machine of its own, whether there is a server or not. */
  private stepsOfRunner(): Array<[weight: number, what: () => unknown]> {
    const { r, there } = this;
    const { life } = there;
    return [
      [life ? 1 : 0, () => this.kill(there)],
      [life ? 0.7 : 0, () => this.stopRunner(there)],
      [life ? 0 : 12, () => this.startRunner(there)],
      [there.cut ? 0 : 1, () => this.cut(there)],
      [there.cut ? 10 : 0, () => (there.cut = false)],
      [life?.wire?.held ? 12 : 0, () => (life!.wire!.held = false)],
      [there.full ? 12 : 0.5, () => (there.full = !there.full)],
      [there.short ? 6 : 0.5, () => (there.short = there.short ? null : r.pick(["battery", "disk"] as const))],
      [1, () => this.tidyUp()],
      [life ? 0.3 : 0, () => { there.places = r.int(1, 3); return r.chance(0.5) && this.stopRunner(there); }],
    ];
  }

  private async oneOf(steps: Array<[weight: number, what: () => unknown]>): Promise<void> {
    let at = this.r.next() * steps.reduce((sum, [weight]) => sum + weight, 0);
    const [, what] = steps.find(([weight]) => (at -= weight) < 0)!;
    try {
      await what();
    } catch (err) {
      // There was nothing to do it to.
      if (!(err instanceof CommandError || err instanceof Injected)) throw err;
    }
    await this.settle();
  }

  /** What has to hold at any time. */
  check(): void {
    if (this.trouble) throw new Error(`BROKEN: ${this.trouble}`);
    const none = (what: string, sql: string) => {
      const [row] = this.rows(sql);
      if (row) throw new Error(`BROKEN: ${what}: ${JSON.stringify(row)}`);
    };
    none("a waiting task has not exactly one wait", "select id, state from tasks t where (state = 'waiting') != (select count(*) from waits w where w.task_id = t.id and closed_at is null)");
    none("a running task has not exactly one turn", "select id, state from tasks t where (state = 'running') != (select count(*) from turns where task_id = t.id and ended_at is null)");
    none("a decision and its wait are not both open", "select d.id from decisions d where (d.closed_at is null) != exists (select 1 from waits w where w.decision_id = d.id and w.closed_at is null)");
    none("a finished task holds a checkout", "select t.id from tasks t join locks l on l.task_id = t.id where finished_at is not null");
    none("a checkout is kept for a task that has never worked there", "select l.path, l.task_id from locks l where used = 0 and admitted = 0");
    none("an answer without a time, or the other way round", "select id from decisions where closed_at is null and (answer is null) != (effective_at is null)");
    none("a message was lost with its turn", "select m.id, m.task_id from messages m join turns t on t.id = m.turn_id where m.state = 'delivered' and t.exit != 'ok'");
    none("a child task was made twice", "select goal, count(*) n from tasks where goal like 'part %' group by goal having n > 1");
    none("an agent's message was sent twice", "select text, count(*) n from messages where text like 'M%' group by text having n > 1");
    none("a finding was handed over twice", "select title, count(*) n from tasks where title like 'F%' group by title having n > 1");
    none("a task is done although nobody has read a message", "select m.id, m.task_id from messages m join tasks t on t.id = m.task_id where m.state = 'queued' and t.state = 'done'");
    none("a terminal is open that nobody has taken over", "select t.run, s.task_id from terminals t join sessions s on s.id = t.session_id where stop_at is null and not exists (select 1 from waits w where w.task_id = s.task_id and w.kind = 'takeover' and w.closed_at is null)");
    const other = "s.id = t.space_id where s.runner_id != x.runner_id";
    none("a turn runs on a machine its space is not on", `select t.id, x.runner_id from turns x join tasks t on t.id = x.task_id join spaces s on ${other} and x.ended_at is null`);
    none("a checkout is kept on a machine the space is not on", `select t.id, x.runner_id, x.path from locks x join tasks t on t.id = x.task_id join spaces s on ${other}`);
    none("a terminal is open on a machine the space is not on", `select t.id, x.runner_id from terminals x join sessions c on c.id = x.session_id join tasks t on t.id = c.task_id join spaces s on ${other}`);
    for (const { order, alive } of this.sittings) {
      if (alive && !this.unknown.has(order.run) && !this.rows("select 1 from terminals where run = ?", order.run).length) throw new Error(`BROKEN: the terminal of task ${order.task.id} is over, but its program is alive`);
    }
    for (const [run, said] of this.said) if (!said.found) said.found = this.isThere(run, said);
    for (const agent of this.agents) {
      const [turn] = this.rows("select id, task_id, ended_at, exit, unstarted, failure ->> '$.kind' failure from turns where run = ?", agent.order.run);
      if (!turn) continue; // a turn after the copy
      if (turn.unstarted && !this.forgotten.has(agent.order.run)) throw new Error(`BROKEN: turn ${turn.id} of task ${turn.task_id} counts as never started, but its agent was`);
      if (agent.alive && turn.ended_at !== null && turn.failure !== "lost") throw new Error(`BROKEN: turn ${turn.id} of task ${turn.task_id} is over, but its agent is alive`);
      if (turn.exit !== "ok") continue;
      for (const { text } of this.rows("select text from messages where turn_id = ?", turn.id as number)) if (!agent.brief.includes(text as string)) throw new Error(`BROKEN: turn ${turn.id} was never told ${text}`);
    }
    for (const { run, name, alive } of this.looks) {
      const [is] = this.rows("select id, outcome from automation_runs where run = ? and outcome != 'running' and ifnull(output, '') != 'its runner was declared lost'", run);
      if (alive && is) throw new Error(`BROKEN: run ${is.id} is ${is.outcome}, but its probe ${name} is alive`);
    }
    this.agents = this.agents.filter((a) => a.alive || a.brief.includes("Question: ") || this.rows("select 1 from turns where run = ? and ended_at is null", a.order.run).length);
  }

  /** Whether the turn of a run is over, and what its agent was told is recorded has arrived, or been refused with a reason. */
  private isThere(run: string, said: Said): boolean {
    const { tried, recorded, notes, noted } = said;
    const [turn] = this.rows("select id, task_id, ending, refused from turns where run = ? and ended_at is not null and ifnull(failure ->> '$.kind', '') != 'lost'", run);
    if (!turn) return false;
    if (this.onlyInTheServer(run, said)) return true;
    const ending = turn.ending === null ? null : inShort(JSON.parse(turn.ending as string) as Record<string, unknown>);
    if (ending === null ? recorded && turn.refused === null : !tried.has(ending)) throw new Error(`BROKEN: the agent of turn ${turn.id} of task ${turn.task_id} has said ${[...tried].join(" or ")}, the server says ${ending ?? "nothing"}`);
    const [last] = this.rows("select payload ->> '$.notes' notes from events where turn_id = ? and kind = 'turn.checkpoint' order by id desc limit 1", turn.id as number);
    if (noted && !notes.has(last?.notes as string)) throw new Error(`BROKEN: the notes of turn ${turn.id} of task ${turn.task_id} were ${[...notes].join(" or ")}, the server has ${last?.notes ?? "none"}`);
    return true;
  }

  /**
   * What an agent has said can be lost in one way: the server had it and was brought back from an older copy, and the runner has
   * not written it down, because its disk took no writes until it was killed, or has forgotten it, a month after the server had it.
   */
  private onlyInTheServer(run: string, { machine, recorded, noted, older, life }: Said): boolean {
    if (!older) return false;
    const body = JSON.parse(String(machine.db.prepare("select body from runner_records where kind = 'run' and name = ?").get(run)?.body ?? "{}")) as { phase?: string; ending?: unknown; notes?: unknown };
    if ((!recorded || body.ending) && (!noted || body.notes)) return false;
    return body.phase === "forgotten" || life !== machine.life;
  }

  /** What has to hold once everything that can start has been looked at. */
  checkReasons(): void {
    const { engine } = this;
    if (engine.getPause()) return;
    const inside = this.dispatcher as unknown as { slots: Map<number, { runner: string }>; looking: Set<number>; accounts: Map<number, unknown> };
    const ready = this.runners.ready();
    const free = (runner: string) => (ready.get(runner)?.places ?? 0) > [...inside.slots.values()].filter((slot) => slot.runner === runner).length + engine.all("select 1 from turns where ended_at is null and runner_id = ?", runner).length;
    for (const task of engine.queue()) {
      if (!free(task.runner) || inside.slots.has(task.id) || inside.looking.has(task.id) || inside.accounts.has(task.id)) continue;
      if (task.blocked === null) throw new Error(`BROKEN: task ${task.id} does not start and does not say why`);
      if (task.blocked.startsWith("the machine ")) throw new Error(`BROKEN: task ${task.id} waits for a machine that is there: ${task.blocked}`);
      const [, holder] = /^task (\d+) is working in/.exec(task.blocked) ?? [];
      if (holder && !engine.one("select 1 from locks where task_id = ?", Number(holder))) throw new Error(`BROKEN: task ${task.id} waits for task ${holder}, which works nowhere`);
    }
    for (const wait of engine.all("select id, kind, until from waits w where closed_at is null and until <= ? and not exists (select 1 from decisions d where d.id = w.decision_id and d.answer is not null)", engine.stamp())) throw new Error(`BROKEN: a deadline passed unnoticed: ${JSON.stringify(wait)}`);
  }

  /** From here on everybody does their part. Then everything has to come to an end, or something is stuck for ever. */
  async drain(): Promise<void> {
    const { there } = this;
    this.chaos = 0;
    there.cut = false;
    if (this.down) await this.start();
    if (!there.life) this.startRunner(there);
    const { engine } = this;
    engine.run("update automations set enabled = 0");
    this.tryTo("unpause", () => engine.unpause(PEOPLE.jo));
    for (let round = 0; this.ids("select id from tasks where finished_at is null union all select id from automation_runs where outcome in ('due', 'running')").length; round++) {
      if (round > 600) throw new Error(`BROKEN: still not finished: ${JSON.stringify(engine.all("select t.id, t.state, t.blocked, w.kind, w.reason, w.until from tasks t left join waits w on w.task_id = t.id and w.closed_at is null where finished_at is null"))}`);
      this.answerAll();
      await this.settle();
      for (const agent of this.agents.filter((a) => a.alive)) this.agentActs(agent, true);
      for (const look of this.looks.filter((l) => l.alive)) this.lookEnds(look, true);
      for (const sitting of this.sittings.filter((s) => s.alive)) this.sits(sitting, true);
      for (const wait of engine.all("select task_id, kind, decision_id from waits where closed_at is null")) {
        const id = wait.task_id as number;
        if (wait.kind === "person") this.tryTo(`resume ${id}`, () => engine.resume(id, PEOPLE.jo));
        if (wait.kind === "takeover") this.tryTo(`hand back ${id}`, () => engine.handBack(id, "n", PEOPLE.jo));
        if (wait.kind === "decision") {
          const d = engine.getDecision(wait.decision_id as number);
          this.tryTo(`answer ${d.id}`, () => engine.decisions.answer([{ decision: d.id, revision: d.revision, option: "1" }], person(d.person), 0));
        }
      }
      await this.settle();
      this.answerAll();
      await this.settle();
      if (there.life?.wire) there.life.wire.held = false;
      there.full = false;
      there.short = null;
      await this.pass(10 * 60 * SECOND);
      this.dispatcher.tick();
      await this.settle();
      this.check();
    }
    // The worktrees are looked at within the hour.
    this.tidyUp();
    this.atOnce = true;
    this.answerAll();
    await this.settle();
    await this.pass(HOUR);
  }

  /** What must not have been lost on the way. */
  checkNothingLost(servedUntil: number): void {
    const { engine } = this;
    const state = (taskId: number) => engine.getTask(taskId).state;
    const read = (taskId: number, text: string) => this.agents.some((a) => a.taskId === taskId && a.brief.includes(text) && engine.one("select 1 from turns where run = ? and exit = 'ok'", a.order.run));
    for (const [id, text] of this.books.messages) {
      const m = engine.getMessage(id);
      if (m.state !== "delivered" && state(m.taskId) !== "closed") throw new Error(`BROKEN: message ${text} is ${m.state}`);
    }
    for (const goal of this.books.children) if (!this.rows("select 1 from tasks where goal = ?", goal).length) throw new Error(`BROKEN: an agent was told of a child task for ${goal}, and there is none`);
    for (const [run, said] of this.said) {
      const [turn] = this.rows("select id from turns where run = ? and ifnull(failure ->> '$.kind', '') != 'lost'", run);
      if (turn && !said.found) throw new Error(`BROKEN: nobody has looked at what the agent of turn ${turn.id} has said`);
    }
    for (const { run, name, found } of this.looks) {
      const [is] = found ? this.rows("select id, outcome from automation_runs where run = ? and outcome in ('quiet', 'finding')", run) : [];
      if (is && !this.rows("select 1 from tasks where title = ?", found!).length) throw new Error(`BROKEN: the probe ${name} has found ${found}, run ${is.id} is ${is.outcome}, and there is no task for it`);
    }
    for (const [id, question] of this.books.answered) {
      const { taskId } = engine.getDecision(id);
      if (state(taskId) !== "closed" && !read(taskId, `Question: ${question}`)) throw new Error(`BROKEN: no turn of task ${taskId} was told the answer to ${question}`);
    }
    for (const a of this.automations.list()) {
      const schedule = parseCron(a.schedule!);
      let due = 0;
      for (let minute = Math.floor(Date.parse(a.createdAt) / 60_000) + 1; minute <= servedUntil; minute++) if (isDue(schedule, new Date(minute * 60_000), a.timezone)) due++;
      const runs = engine.all("select outcome, missed from automation_runs where automation_id = ?", a.id);
      const recorded = runs.reduce((sum, r) => sum + 1 + (r.missed as number), 0);
      if (recorded !== due) throw new Error(`BROKEN: automation ${a.id} was due ${due} times, ${recorded} are recorded`);
      if (runs.some((r) => r.outcome === "due" || r.outcome === "running")) throw new Error(`BROKEN: a run of automation ${a.id} never happened`);
    }
  }

  /** What the runners know has to have arrived, and nothing may be left of what they have started and made. */
  checkRunners(): void {
    const alive = this.agents.find((agent) => agent.alive);
    if (alive) throw new Error(`BROKEN: every task is finished, but an agent of task ${alive.taskId} is alive`);
    const looking = this.looks.find((look) => look.alive);
    if (looking) throw new Error(`BROKEN: every run is over, but the probe ${looking.name} is alive`);
    const sitting = this.sittings.find(({ alive }) => alive);
    if (sitting) throw new Error(`BROKEN: every session is handed back, but the terminal of task ${sitting.order.task.id} is alive`);
    for (const { run } of this.rows("select run from terminals")) throw new Error(`BROKEN: every session is handed back, but the server waits for the end of the terminal ${run}`);
    for (const { id, name, db, trees } of this.machines) {
      for (const [path] of trees) throw new Error(`BROKEN: every task is finished, but the worktree ${path} is left on ${name}`);
      const own = db.prepare("select body from runner_records where kind = 'tree' and body ->> 'state' != 'merged'").all().map(({ body }) => JSON.parse(String(body)) as TreeRecord);
      const told = own.filter(({ task }) => this.rows("select 1 from tasks where id = ? and key = ?", task.id, task.key).length).map(({ task, state, over, why }) => `${task.id} ${state} ${over ? 1 : 0} ${why}`);
      const heard = this.rows("select * from worktrees where runner_id = ?", id).map((row) => `${row.task_id} ${row.state} ${row.over} ${row.why}`);
      if (told.sort().join() !== heard.sort().join()) throw new Error(`BROKEN: the worktrees on ${name} are ${told.join()}, the server knows of ${heard.join()}`);
      const rev = Number(db.prepare("select max(rev) rev from runner_records").get()!.rev);
      const [known] = this.rows("select rev from runners where id = ?", id);
      if (known!.rev !== rev) throw new Error(`BROKEN: the server knows the records of ${name} up to ${known!.rev}, there are ${rev}`);
      for (const { run, body } of db.prepare("select name run, body from runner_records where kind = 'run'").all()) {
        const { phase, outcome } = JSON.parse(String(body)) as RunRecord;
        const [turn] = this.rows("select id, exit, stop_at, failure ->> '$.kind' failure from turns where run = ?", String(run));
        const stopped = turn?.stop_at && turn.exit === "stopped";
        if (phase === "ended" && turn && turn.failure !== "lost" && !stopped && turn.exit !== outcome!.exit) throw new Error(`BROKEN: turn ${turn.id} came to ${outcome!.exit}, the server says ${turn.exit}`);
      }
    }
    for (const [run, { task }] of this.started) {
      if (this.forgotten.has(run) || this.rows("select 1 from turns where run = ? and ifnull(failure ->> '$.kind', '') != 'lost'", run).length) continue;
      if (this.rows("select 1 from tasks where id = ? and key = ?", task.id, task.key).length && !this.rows("select 1 from events where kind = 'turn.stray' and payload ->> '$.run' = ? and payload ->> '$.ended'", run).length) {
        throw new Error(`BROKEN: nobody was told what became of an agent of task ${task.id} (${run})`);
      }
    }
  }
}
