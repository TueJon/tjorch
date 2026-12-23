import type { Argv } from "@tjorch/plugin-api";
import type { ClaimedTurn } from "./engine.js";
import type { Checkout, Credits, Failure, Quota, Task, TurnExit } from "./types.js";
import type { Looked } from "./writes.js";

/**
 * What the core asks of the machine with the agents. It starts no program itself and reads no repository: all of that is in
 * `packages/runner`, which implements this.
 */
export interface Services {
  /** An agent by its name; null if nobody has configured it. */
  agent(name: string): AgentThere | null;
  /** Which checkouts directories are in. */
  look(directories: string[]): Promise<Looked>;
  /** Opens the docks of a task and makes its worktrees. Says where its agent starts, and refuses, with the reason, what is not to be started. */
  prepare(task: Task, agent: AgentThere): Promise<string>;
  /** Where a task writes. Creates nothing. */
  checkouts(task: Pick<Task, "id" | "writes">): Checkout[];
  /** Starts the agent of a turn. Null, and nothing has been started, if `stopped` says so when all is ready. */
  run(claim: ClaimedTurn, order: Order, stopped: () => boolean): Promise<RunningTurn | null>;
  /** The command line that opens the session of a task for a person. */
  terminal(task: Task, agent: AgentThere, session: { id: number; nativeId: string; model: string | null; account: string }): Promise<Argv>;
  /** Takes the worktrees of a finished task back, as far as nothing in them is nowhere else. */
  release(taskId: number): Promise<void>;
  /** The worktrees of a task, with what would be lost with them. */
  worktrees(taskId: number): Promise<Array<{ path: string; branch: string; uncommitted: number; why: string | null }>>;
  /** Removes the branches of finished tasks that have been merged since. */
  forgetMerged(): Promise<void>;
  /** Ends all processes with these markers. */
  end(markers: string[]): Promise<Ended>;
}

/** An agent as it is configured there. */
export interface AgentThere {
  name: string;
  /** Who knows its command line; null for a name nobody knows, which is `named`. */
  adapter: string | null;
  named: string | undefined;
  /** The accounts it can run on, and whether these keep their sessions in one place. */
  accounts: string[];
  sharedSessions: boolean;
  model: string | null;
  /** The OS user it runs as, if that is not the runner's. */
  user: string | null;
  /** Whether a person can open its sessions. */
  opensTerminal: boolean;
}

/** What an agent is started with. */
export interface Order {
  cwd: string;
  brief: string;
  account: string;
  /** What a plugin adds to the environment of the account. */
  env: Record<string, string>;
  model: string | null;
  resume: string | null;
  onAccount(said: AccountReading): void;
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

export interface RunningTurn {
  /** Resolves when the turn is settled in the engine. Never rejects. */
  done: Promise<void>;
  /** Ends the agent. The first reason counts. */
  interrupt(stop: Stop): void;
}

/** What became of the processes with some markers. */
export interface Ended {
  killed: number;
  /** Markers of processes that may still be there: they could not be looked for, or did not die. */
  left: string[];
  /** Why, when something is left. */
  why?: string;
}

/** How a process went: `code`, or the `signal` that ended it, or the `error` that kept it from starting. */
export interface ProcessEnd {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
}

/** The program of a probe. */
export interface Program {
  command: string;
  args: string[];
  /** Null for the root directory. */
  cwd: string | null;
  /** What it gets beside the environment of its agent. */
  env: Record<string, string>;
  marker: string;
  killGraceMs: number;
  /** Told, again and again, why the program does not count as ended although it has exited: something it started is still there. */
  onLeft(why: string): void;
  onLine(line: string, stream: "stdout" | "stderr"): void;
}

/** Starts the programs of probes. */
export interface Probes {
  /** As whom the program runs, once it is certain that this user is kept from the server's secrets. */
  as(agent: string): Promise<{ user: string | null; start(program: Program): { stop(): void; ended: Promise<ProcessEnd> } }>;
}

/** For automations that were given nobody who starts programs. */
export const noProbes: Probes = { as: () => Promise.reject(new Error("no program can be started here")) };
