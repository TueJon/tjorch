import type { Argv } from "@tjorch/plugin-api";
import type { Prepare } from "./protocol.js";
import type { Credits, Failure, Quota, TurnExit } from "./types.js";

/**
 * What the core asks of the machine with the agents. It starts no program itself and reads no repository: all of that is in
 * `packages/runner`, which implements this.
 */
export interface Services {
  /** The command line that opens the session of a task for a person. */
  terminal(task: Prepare, session: { id: number; nativeId: string; model: string | null; account: string }): Promise<Argv>;
  /** Ends all processes with these markers. */
  end(markers: string[]): Promise<Ended>;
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
