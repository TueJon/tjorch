import type { Argv } from "@tjorch/plugin-api";
import type { DockInfo } from "./types.js";

/** What is started in a dock: the agent and its arguments, not a finished command line. */
export interface DockRequest {
  dock: string;
  /** Docks to attach. */
  docks: string[];
  /** The agent's program as configured. */
  command: string;
  args: string[];
  /** A headless turn, or a terminal a person sits at. */
  mode: "headless" | "terminal";
  sessionId: number;
}

/**
 * The docks of this machine. A server always uses agentdock (`@tjorch/agentdock`); this is the seam
 * at which tests put directories in its place, and no setting.
 */
export interface Docks {
  /** Directory with the `dock` command, for the PATH of agents. */
  readonly binDir?: string;
  list(): DockInfo[];
  find(id: string): DockInfo | undefined;
  /** Refuses, with the reason, docks no session can be started in. `directory` is where one starts, or null if `command` sees to that. Called before every turn. */
  open(dock: string, docks: string[]): Promise<{ directory: string | null }>;
  /** The command line for a turn or a terminal; both go through here, so both get the same rules. `cwd` is where the agent should start. */
  command(cwd: string | null, request: DockRequest): Promise<Argv>;
}

/** For an engine that was given none. */
export const noDocks: Docks = {
  list: () => [],
  find: () => undefined,
  open: () => Promise.reject(new Error("there are no docks here")),
  command: () => Promise.reject(new Error("there are no docks here")),
};
