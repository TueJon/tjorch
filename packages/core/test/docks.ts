import { existsSync } from "node:fs";
import { basename } from "node:path";
import { canonicalDirectory, checkoutAt } from "../../runner/src/checkouts.js";
import { Accounts, AgentCalls, person, Runners, service, type AccountLimits, type Actor, type AgentThere, type DockInfo, type Docks, type Engine, type NewTask, type Task } from "@tjorch/core";

export const lookedAt = (directories: string[]) => new Map(directories.map((directory) => [directory, checkoutAt(directory)]));
/** Creates a task as the API does, which asks about its directories first. */
export const createTask = (engine: Engine, input: NewTask & { automationId?: number }, by: Actor): Task => engine.createTask(input, by, lookedAt(engine.directoriesOf(input, by).directories));
/** Moves a task as the API does. */
export const move = (engine: Engine, id: number, to: { space: string; docks?: string[] }, by: Actor): Task => engine.move(id, to, by, lookedAt(engine.docksOfMove(engine.getTask(id), engine.spaces.get(to.space)).directories));

/** The directories a test has named as docks: each one is a dock, known by its path. */
const named = new Set<string>();
const dockAt = (id: string): DockInfo => ({ id, title: basename(id), directory: canonicalDirectory(id), attachable: true });

/** Directories in the place of docks. */
export const directoryDocks = <T extends Partial<Docks> & { first?: string }>(other: T = {} as T): Docks & T => {
  if (other.first) named.add(other.first);
  return {
    list: () => [...named].filter((id) => existsSync(id)).map(dockAt),
    open: async (dock: string) => ({ directory: canonicalDirectory(dock) }),
    command: async (cwd: string, { command, args }: { command: string; args: string[] }) => ({ command, args, cwd, env: {} }),
    ...other,
  };
};

export const agentThere = (name: string, more: Partial<AgentThere> = {}): AgentThere => ({ name, adapter: "generic", named: undefined, accounts: [name], sharedSessions: false, model: null, models: true, quotas: false, user: null, opensTerminal: false, ...more });
const AGENTS = ["fake", "a", "b", "c", "x", "codex", "other", "sh", "weird"].map((name) => agentThere(name));

const machineOf = (engine: Engine, runner: string) => engine.machines.of(runner) ?? { places: 4, worktrees: "/worktrees", agents: AGENTS, agent: "fake", accounts: [], docks: [], dock: "", probes: true, battery: false, short: null };

/** Accounts with limits on a machine. */
export function limited(engine: Engine, limits: Record<string, Partial<Omit<AccountLimits, "name">>>, runner = engine.firstRunner()): Accounts {
  engine.machines.says(runner, { ...machineOf(engine, runner), accounts: Object.entries(limits).map(([name, given]) => ({ name, parallel: null, reserve: 0, credits: null, ...given })) });
  return new Accounts(engine, runner);
}

/** Says what is on a machine, as its runner does: these directories are docks there, next to the ones it has named already. */
export function dockedAt(engine: Engine, directories: string[], { runner = engine.firstRunner(), docks = directoryDocks() }: { runner?: string; docks?: Docks } = {}): void {
  for (const directory of directories) named.add(directory);
  engine.machines.says(runner, { ...machineOf(engine, runner), docks: docks.list() });
}

/** The runners of a server whose machines are all away. */
export const nobodyThere = (engine: Engine): Runners => new Runners(engine, new Accounts(engine), new AgentCalls(engine, { full: () => null, log: () => {} }));

/** The first space begins with the dock in this directory. */
export function beginAt(engine: Engine, directory: string): void {
  dockedAt(engine, [directory]);
  engine.spaces.begin(directory);
}

/** The space of jo and kim whose tasks start in a directory. */
export function spaceAt(engine: Engine, directory: string): string {
  const known = engine.spaces.list(service("test")).find((s) => s.owner === null && s.dock === directory);
  if (!known) dockedAt(engine, [directory]);
  return (known ?? engine.spaces.create({ title: "ws", dock: directory, members: ["jo", "kim"] }, person(engine.operator))).id;
}
