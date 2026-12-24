import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { agentdock } from "@tjorch/agentdock";
import type { Docks } from "@tjorch/core";
import type { AgentConfig } from "./adapters/index.js";
import { Agents } from "./agents.js";
import { Awake } from "./awake.js";
import { Checkouts } from "./checkouts.js";
import { freeGb, nearest } from "./directory.js";
import { onPath } from "./environment.js";
import { firstDock } from "./first-dock.js";
import { Here } from "./here.js";
import { listen, type Listener } from "./listener.js";
import type { Login } from "./logins.js";
import { RunnerRecords } from "./records.js";
import { Runner, type RunnerOptions } from "./runner.js";
import { loadPty } from "./terminal.js";
import { checkUser } from "./user.js";

/** What `config.toml` says about a machine that has agents. */
export interface MachineSettings {
  agents: Record<string, AgentConfig>;
  /** The agent of tasks that name none. Default: the first one. */
  defaultAgent?: string;
  /** Limits, reserve and environment per agent account. */
  accounts?: Record<string, Login>;
  /** The dock new spaces begin with. Default: the only one on this machine; if there is none, one is made. */
  dock?: string;
  /** Turns running at the same time. Default 2. */
  maxParallel?: number;
  /** Names of further environment variables of this process that agents and terminals get; `NAME_*` for all with that beginning. */
  passEnv?: string[];
  /** Tasks may only name directories that lie in one of these, besides those of the docks. Default: any. */
  directories?: string[];
  /** Whether people may open the sessions of agents in a terminal. Default true. */
  terminals?: boolean;
  /** Whether the probes of automations may run here. Default true. */
  probes?: boolean;
  /** With less than this on the disk of the data directory no turn starts. Default 0: nobody looks. */
  minFreeGb?: number;
  /** The output of a turn goes this long after its end. Null, the default: never. */
  keepFilesDays?: number | null;
}

export interface MachineOptions extends MachineSettings, Pick<RunnerOptions, "id" | "dial" | "sign" | "connection"> {
  dataDir: string;
  /** Where the runner keeps what it has to know after a restart. */
  db: DatabaseSync;
  /** The dock that was the first one before there was a runner to say so. */
  before?: string;
  /** Where the server is reached. */
  url: () => string;
  /** Files an agent that runs as another user must not be able to read. */
  secrets: string[];
  /** Directory with the `tjorch` executable, put on every agent's PATH. */
  binDir?: string;
  killGraceMs?: number;
  /** Directories in the place of docks. For tests; a machine always uses agentdock. */
  docks?: Docks & { first: string };
  log: (message: string) => void;
}

/** The agents, docks and repositories of a machine, with the runner that works with them. */
export interface Machine {
  runner: Runner;
  /** Resolves when nothing of an earlier start is left. The connection to the server comes afterwards, by itself. */
  start(): Promise<void>;
  /** Ends all agents. */
  stop(): Promise<void>;
}

/** The same for a server with a runner of its own and for a runner by itself: they differ in the database and in how the server is reached. */
export async function openMachine(options: MachineOptions): Promise<Machine> {
  const { id, dial, sign, connection, db, dataDir, agents, defaultAgent, accounts = {}, maxParallel = 2, url, secrets, binDir, passEnv, directories, terminals, probes, minFreeGb, keepFilesDays, killGraceMs, log } = options;
  const own = agentdock();
  const docks = options.docks ?? own;
  const records = new RunnerRecords(db);
  const dock = options.docks?.first ?? (await firstDock(docks, { named: options.dock, before: records.dock ?? options.before, create: () => own.ensure(join(dataDir, "dock")) }));
  const checkouts = new Checkouts(records, join(dataDir, "worktrees"), log);
  let desk: Listener | undefined;
  const launcher = new Here({ agents, defaultAgent, docks, dock, checkouts, logins: accounts, dataDir, url, desk: () => desk!.url, binDir, secrets, passEnv, directories, terminals: terminals !== false && (await loadPty()) !== null, probes, minFreeGb, keepFilesDays, killGraceMs, log });
  const awake = new Awake();
  const runner = new Runner({ id, records, dial, sign, connection, launcher, places: maxParallel, busy: (busy) => awake.look(busy), log });
  return {
    runner,
    async start() {
      desk = await listen(runner.desk);
      await runner.start();
    },
    async stop() {
      await runner.stop();
      awake.look(false);
      await desk?.close();
    },
  };
}

/** Something that was found wrong before a start. `stops`: it would not start. Otherwise it starts without what is broken. */
export interface SetupProblem {
  about: string;
  problem: string;
  stops: boolean;
  /** What is typed against it. */
  fix?: string;
  /** Only a person can do that. */
  needsPerson?: boolean;
}

/** What `tjorch check` says of a disk on which no turn starts. */
export function checkRoom(dataDir: string, minFreeGb = 0): SetupProblem[] {
  const free = freeGb(nearest(dataDir));
  return free < minFreeGb ? [{ about: "the disk", problem: `only ${free.toFixed(1)} GB are free where ${dataDir} is; no turn starts with less than ${minFreeGb} GB (minFreeGb in config.toml)`, stops: false }] : [];
}

/**
 * What is wrong with the part of a machine that has agents, as far as that can be told without starting it: whether its
 * docks and programs are there, and what the agents say of their logins. Changes nothing. `notes` are no problems, but
 * good to know before a start; `docks` are those a server could use.
 */
export async function checkMachine({ agents, accounts = {}, defaultAgent, passEnv, dock, directories = [], terminals, before }: MachineSettings & { before?: string }): Promise<{ problems: SetupProblem[]; notes: string[]; docks: string[] }> {
  const problems: SetupProblem[] = [];
  const notes: string[] = [];
  const docks = agentdock();
  const stops = async (about: string, look: () => Promise<unknown>) => look().catch((err: Error) => void problems.push({ about, problem: err.message, stops: true }));
  await stops("agentdock", () => docks.check());
  await stops("the first dock", () => firstDock(docks, { named: dock, before, create: async () => "" }));

  for (const directory of directories) if (!existsSync(directory)) problems.push({ about: "directories", problem: `there is no "${directory}"`, stops: false });

  if (terminals !== false && !(await loadPty())) notes.push("no session can be opened in a terminal here: node-pty is not installed, or could not be compiled, which takes make and a C++ compiler");

  // Another user has a PATH of their own, and only they can be asked what is on it.
  const absent = Object.entries(agents).filter(([, { command, user }]) => !user && !(command.includes("/") ? existsSync(command) : onPath(command)));
  const others = Object.keys(agents).filter((name) => !absent.some(([gone]) => gone === name));
  for (const [name, { command }] of absent) {
    const problem = `there is no program "${command}"${command.includes("/") ? "" : " on the PATH of this shell"}`;
    // Nobody needs every agent the first configuration names.
    if (!others.length) problems.push({ about: `agent ${name}`, problem, stops: false });
    else notes.push(`agent ${name}: ${problem}${name === defaultAgent ? `. Tasks that name no agent would get it; \`defaultAgent = "${others[0]}"\` in config.toml changes that` : ""}`);
  }

  const users = new Map(await Promise.all([...new Set(Object.values(agents).flatMap(({ user }) => user ?? []))].map(async (user) => [user, await checkUser(user, [], null).then(() => null, (err: Error) => err.message)] as const)));
  for (const [user, problem] of users) if (problem) problems.push({ about: `the user ${user}`, problem, stops: false });
  const askable = Object.entries(agents).filter(([name, { user }]) => others.includes(name) && !(user && users.get(user)));
  const asked = await new Agents({ agents: Object.fromEntries(askable), logins: accounts, environment: (user) => ({ passEnv, user }), timeoutMs: 20_000 }).list();
  for (const agent of asked) {
    if (agent.problem) problems.push({ about: `agent ${agent.name}`, problem: agent.problem, stops: false });
    for (const { name, loggedIn, login } of agent.accounts) {
      if (loggedIn === false) problems.push({ about: name === agent.name ? `agent ${name}` : `agent ${agent.name}, account ${name}`, problem: "not logged in", stops: false, ...(login ? { fix: login } : {}), needsPerson: true });
    }
  }
  return { problems, notes, docks: problems.some(({ stops }) => stops) ? [] : docks.list().map(({ id }) => id) };
}
