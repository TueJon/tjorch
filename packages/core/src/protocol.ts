import type { TurnOutcome } from "./engine.js";
import type { AgentState, Entry, OfferedAgent } from "@tjorch/client";
import type { Attachment, ChildTask, Checkout, CommandError, Credits, DockInfo, Ending, Failure, LeftBehind, Quota, Reference, ReferenceInput, RunnerRefusal, SentMessageResponse, TaskResponse, TextLimits, TurnExit, Usage, Write } from "./types.js";
import type { Place } from "./writes.js";

/**
 * What a runner and the server say to each other, over the one connection the runner opens. The runner keeps
 * records and sends their latest state, the server gives orders. No message carries a point in time, only an age:
 * the clocks of two machines need not agree.
 */

/** A task as a run knows it. The number alone could mean another one in a server restored from a copy. */
export interface TaskRef {
  id: number;
  key: string;
}

/** What a provider says about an account. */
export interface AccountReading {
  quotas: Quota[];
  credits?: Credits | null;
}

/** Why a running agent is ended from here. */
export interface Stop {
  exit: TurnExit;
  why: string;
  raw?: string;
  failure?: Failure;
}

/**
 * The version of all this. It goes up with every change by which the two sides would no longer understand each other, and both
 * must have the same: that a runner of one version works with a server of another is not something anybody could test.
 */
export const PROTOCOL = 1;

/** The first word is the server's. This, `Refused`, and the first fields of `Hello` stay as they are in every version. */
export interface Challenge {
  type: "challenge";
  protocol: number;
  /** The version of tjorch, for people. */
  build: string;
  /** What the runner signs, new for each connection. */
  nonce: string;
}

/** What a runner has written down so far. */
export interface Written {
  /** The number of its latest record. */
  rev: number;
  /** Which start of the runner wrote from which number on: a clone counts on under the same numbers. */
  boots: Array<[boot: string, from: number]>;
}

export interface Hello extends Written {
  type: "hello";
  protocol: number;
  build: string;
  runner: string;
  /** See `Greeted`. Null within the process of the server. */
  signature: string | null;
  boot: string;
  /** What its clock says, in ms. */
  now: number;
  /** The tasks it keeps worktrees for, as far as it knows they are not over. */
  tasks: TaskRef[];
}

export interface Welcome {
  type: "welcome";
  /** The number of the latest record the server has. */
  have: number;
  /** Runs that are open here; the runner says of each what became of it. */
  open: string[];
  stop: StopOrder[];
  /** How long texts may be: the runner checks what its agents say also while it is alone. */
  texts: TextLimits;
}

export interface Refused {
  type: "refused";
  why: RunnerRefusal;
  text: string;
}

/** How a run ended. What only its last words tell stands in the record itself. */
export type RunOutcome = Omit<TurnOutcome, "nativeId" | "usage" | "contextTokens"> & {
  /** The runner did not take the order. A lasting reason is the same at the next try. */
  refused?: { lasting: boolean };
  /** What a probe has printed. */
  findings?: string;
};

export type RunPhase = "accepted" | "begun" | "ended" | "unknown" | "forgotten";

export interface RunRecord {
  kind: "run";
  run: string;
  /** The task of a turn. Null for a probe, a terminal, and a name the runner had never heard of. */
  task: TaskRef | null;
  phase: RunPhase;
  nativeId: string | null;
  usage: Usage | null;
  contextTokens: number | null;
  /** How long its agent has given no sign of life, once that is worth telling. */
  silentForMs: number | null;
  /** Its agent has ended, but these processes it started have not. */
  left: string | null;
  /**
   * What its agent has said last about its work, and how it chose to end the turn, each with the id of its call. They stay
   * here also when the server has taken them: one that was brought back from a copy gets them again.
   */
  notes: { call: string; text: string } | null;
  ending: { call: string; body: Ending } | null;
  outcome: RunOutcome | null;
}

/** Phases after which nothing of a run is left. */
export const OVER: RunPhase[] = ["ended", "unknown", "forgotten"];

type Aged<T> = Omit<T, "seenAt"> & { seenAgoMs: number };

/** What was last said about an account. */
export interface AccountSaid {
  quotas: Array<Aged<Quota>>;
  credits: Aged<Credits> | null;
}

export interface AccountRecord extends AccountSaid {
  kind: "account";
  account: string;
}

/** An agent as it is configured on the machine of a runner. */
export interface AgentThere {
  name: string;
  /** Who knows its command line; null for a name nobody knows, which is `named`. */
  adapter: string | null;
  named?: string;
  /** The accounts it can run on, and whether these keep their sessions in one place. */
  accounts: string[];
  sharedSessions: boolean;
  model: string | null;
  /** Whether it can be told which model to use. */
  models: boolean;
  /** Whether its program says without a turn how much of an account is used. */
  quotas: boolean;
  /** The OS user it runs as, if that is not the runner's. */
  user: string | null;
  /** Whether a person can open its sessions. */
  opensTerminal: boolean;
}

/** How far the turns of agents may use an account. */
export interface AccountLimits {
  name: string;
  /** Turns that may run at the same time; null for no limit of its own. */
  parallel: number | null;
  /** The share of the provider's quota that is kept for the person, from 0 to 1. */
  reserve: number;
  /** Beyond the quota turns go on while more prepaid credits than this are left; null if none are ever spent. */
  credits: number | null;
}

/**
 * What there is on the machine. Written with every start, when some of it has changed, when the server asks, and when something
 * that made the runner refuse has passed: the server then tries again.
 */
export interface MachineRecord {
  kind: "machine";
  /** So many agents may run at a time. Null while the runner is being stopped and takes nothing at all. */
  places: number | null;
  /** The directory of all worktrees. */
  worktrees: string;
  agents: AgentThere[];
  /** The one a task gets that names none; null without any. */
  agent: string | null;
  /** The accounts that are configured. */
  accounts: AccountLimits[];
  docks: DockInfo[];
  /** The dock the first space begins with. */
  dock: string;
  /** Whether the probes of automations may run here. */
  probes: boolean;
  /** Whether it has a battery, so that it is normal for it to be away. */
  battery: boolean;
  /** What there is too little of. That is why it has no places now. */
  short: "battery" | "disk" | null;
}

/** A worktree of a task. */
export interface TreeRecord {
  kind: "tree";
  task: TaskRef;
  checkout: string;
  /** Within the directory of all worktrees. */
  path: string;
  /** Where the task goes on: the branch that was checked out last. */
  branch: string;
  /** The commit it began from; null for one from before that was written down. */
  base: string | null;
  /** Why the repository could not be brought up to date when it was made. */
  outdated: string | null;
  /** `making` until git is through with it: what a crash leaves then holds nobody's work. `merged` when its branch has gone as well. */
  state: "making" | "there" | "gone" | "merged";
  /** The task is over: it goes as soon as nothing keeps it. */
  over: boolean;
  /** How many files are not committed, and what keeps it, in words: as of the last try to remove it. */
  uncommitted: number;
  why: string | null;
}

export type RunnerRecord = RunRecord | TreeRecord | AccountRecord | MachineRecord;

export interface Recorded {
  type: "record";
  rev: number;
  /** Of what the record tells: for a run that ended, of its end. */
  ageMs: number;
  record: RunnerRecord;
}

/** What the server asks because it cannot go on without the answer. It is asked in one connection, and answered in it or never. */
export interface Questions {
  /** Which checkouts directories are in. */
  look: { body: string[]; answer: Array<[directory: string, place: Place]> };
  /** Opens the docks of a task and makes its worktrees. Repeatable: asked before every turn. */
  prepare: { body: Prepare; answer: Prepared };
  /** Which commit a name stands for in a repository. */
  commit: { body: NamedCommit; answer: string };
  /** What checkouts have that is nowhere else, before their task goes to another machine. One that is gone is left out. */
  unpushed: { body: { agent: string; directories: string[] }; answer: LeftBehind[] };
  /** Has the runner look at its machine and write down what it is like now. The record is on its way before the answer. */
  machine: { body: null; answer: null };
  /** Whether the programs of its agents are there and logged in. `fresh`: not what they said a moment ago. */
  programs: { body: { fresh: boolean }; answer: { agents: AgentFound[]; offered: OfferedAgent[] } };
  /** The models an agent can be told to use. */
  models: { body: { agent: string }; answer: string[] };
  /** How much of an account is used, from the program of an agent. Not while a turn runs on it, which says so by itself and shares the login. */
  quotas: { body: { agent: string; account: string }; answer: AccountSaid };
  /**
   * What a turn has printed after an entry: about 256 KB, or one entry that is longer. If that is nothing yet, `wait` has the
   * runner wait up to 20 seconds for some. `at` is what the answer before said, 0 at first: where to read on.
   */
  output: { body: { turn: number; after: number; at: number; wait: boolean }; answer: { entries: Entry[]; at: number; /** There will never be more. */ over: boolean } };
  /**
   * Shows the screen of a terminal from now on, as soon as its program has started, and says how large it is. What it has
   * printed so far is sent before the answer.
   */
  screen: { body: { run: string }; answer: ScreenSize };
  /** What turns and tasks have left on the machine. */
  storage: { body: null; answer: StoredThere };
}

/** What the output of turns takes, by the number of the turn, and worktrees, by the name of the directory of their task: `task-57`. Null if counting them took too long. */
export interface StoredThere {
  output: Sizes<number>;
  worktrees: Sizes<string> | null;
}

export interface Sizes<Of> {
  /** Of all there are. */
  bytes: number;
  largest: Array<[Of, bytes: number]>;
}

export interface ScreenSize {
  cols: number;
  rows: number;
}

/** So much of what a terminal has printed is kept for whoever looks later, and so much may be on its way to the server. More is not read from its program. */
export const SCREEN = 256 * 1024;

/** An agent as its program says it is. What only the server knows, such as a quota that is used up, is not in it. */
export type AgentFound = Omit<AgentState, "usable">;

export interface NamedCommit {
  directory: string;
  ref: string;
}

export interface Prepare {
  task: TaskRef;
  /** The task it was created from, on whose work it goes on. */
  parent: TaskRef | null;
  writes: Write[];
  agent: string;
  dock: string;
  docks: string[];
}

export interface Prepared {
  /** Where the agent will stand. */
  cwd: string;
  /** Where the task writes. */
  checkouts: Checkout[];
}

export type Ask = { [Name in keyof Questions]: { type: "ask"; id: number; name: Name; body: Questions[Name]["body"] } }[keyof Questions];

export interface Answered<Id> {
  type: "answer";
  id: Id;
  ok?: unknown;
  /** The code is that of a refused command. `busy` passes; any other reason is the same at the next try. */
  error?: { code: CommandError["code"] | null; message: string };
}

/** The bytes of a file that one call carries. */
export const PIECE = 256 * 1024;

/**
 * What a running agent wants done. A call is done once for its id, however often it arrives: over another connection it is
 * sent again as it was.
 */
export interface Calls {
  end: { body: Ending; answer: null };
  checkpoint: { body: { notes: string }; answer: null };
  tell: { body: { task: number; text: string }; answer: SentMessageResponse };
  /** `looked`: the checkouts the directories named are in, as far as the runner could look at them. */
  task: { body: { task: ChildTask; looked: Array<[directory: string, place: Place]> }; answer: TaskResponse };
  link: { body: ReferenceInput; answer: { reference: Reference } };
  /** A piece of a file, named by the id of the command. Its answer says how much is there: the next one begins there. */
  attach: { body: { file: string; name: string; mediaType: string; from: number; data: string; last: boolean }; answer: { received: number } | { attachment: Attachment } };
  /** A piece of a file that was given to the task. */
  fetch: { body: { id: number; from: number }; answer: { name: string; mediaType: string; size: number; data: string } };
}

export type Call = { [Name in keyof Calls]: { type: "call"; id: string; run: string; name: Name; body: Calls[Name]["body"] } }[keyof Calls];

/** What a terminal has printed, for the question that asked to see it. */
export interface Chunk {
  type: "chunk";
  id: number;
  data: string;
}

export type FromRunner = Hello | Recorded | { type: "current" } | Answered<number> | Call | Chunk;

export interface TurnOrder {
  type: "start";
  purpose: "turn";
  run: string;
  task: TaskRef;
  cwd: string;
  agent: string;
  account: string;
  model: string | null;
  /** The agent's own session to go on with. */
  resume: string | null;
  brief: string;
  /** So many tokens are left of the budgets the task hangs on; null without any. The runner ends the turn when they are used up, whether the server can be reached or not. */
  tokensLeft: number | null;
  /** The checkouts the turn works in: no two turns in one. */
  locks: Place[];
  /** What the server calls the turn: its agent names it with every call, and the file of its output is named after it. */
  turn: { id: number; number: number };
  session: number;
  dock: string;
  docks: string[];
}

/** To run the probe of an automation. */
export interface ProbeOrder {
  type: "start";
  purpose: "probe";
  run: string;
  /** It runs as the user of this agent, and with the environment that one gets. */
  agent: string;
  command: string[];
  /** It runs in the directory of this dock. */
  dock: string;
  /** What came with the event that started it, as JSON. */
  event: string | null;
}

/** To open the session of an agent for a person. It stands where the next turn would: the same docks, the same worktrees. */
export interface TerminalOrder extends Prepare {
  type: "start";
  purpose: "terminal";
  run: string;
  account: string;
  model: string | null;
  /** The agent's own session. */
  resume: string;
  /** What the server calls it. */
  session: number;
}

export type StartOrder = TurnOrder | ProbeOrder | TerminalOrder;

export type StopOrder = { type: "stop"; run: string } & Stop;

/** A task is over: its worktrees are to go. */
export interface Release {
  type: "release";
  task: TaskRef;
}

/** What a person does at a terminal. It is said once: what is lost with the connection was never typed. */
export type AtScreen =
  | { type: "input"; run: string; data: string }
  | { type: "resize"; run: string; size: ScreenSize }
  /** So much of what was sent for a question has been taken. */
  | { type: "more"; id: number; length: number }
  /** Nobody looks any more. */
  | { type: "close"; id: number };

export type ToRunner = Challenge | Welcome | Refused | { type: "ack"; rev: number } | StartOrder | StopOrder | Release | Ask | Answered<string> | AtScreen;

/** One end of a connection. What arrives is handed on as it came: whoever gets it reads it with `fromRunner` or `toRunner`. */
export interface End<Sent> {
  send(message: Sent): void;
  /** The other side hears why. */
  close(why: string): void;
  /** Nothing is lost that arrives before this is called. `closed` comes once, whoever closed. */
  open(on: { message(text: string): void; closed(why: string): void }): void;
}

/**
 * A connection within one process. The messages cross as text and in turns with everything else the process does,
 * as they would over a network: nobody can hold on to an object of the other side.
 */
export function pair(): [End<FromRunner>, End<ToRunner>] {
  const ends: Array<{ on: Parameters<End<never>["open"]>[0] | null; inbox: string[] }> = [
    { on: null, inbox: [] },
    { on: null, inbox: [] },
  ];
  let open = true;
  let due = false;
  const deliver = () => {
    due = false;
    if (!open) return;
    // All that is there, as from a socket: one message a round would keep an order waiting behind what everybody else says.
    for (const end of ends) for (let n = end.on ? end.inbox.length : 0; n > 0 && open; n--) end.on!.message(end.inbox.shift()!);
    soon();
  };
  const soon = () => {
    if (due || !open || !ends.some((end) => end.on && end.inbox.length > 0)) return;
    due = true;
    // Right after what runs now, not in a round of the event loop: on a busy server each round is a wait, and a start takes several.
    queueMicrotask(deliver);
  };
  const end = (own: number): End<unknown> => ({
    send(message) {
      if (!open) return;
      ends[1 - own]!.inbox.push(JSON.stringify(message));
      soon();
    },
    close(why) {
      if (!open) return;
      open = false;
      setImmediate(() => {
        for (const each of ends) each.on?.closed(why);
      });
    },
    open(on) {
      ends[own]!.on = on;
      soon();
    },
  });
  return [end(0), end(1)];
}
