import { join } from "node:path";
import { accountsOf, CommandError, within, type AccountLimits, type AccountReading, type AgentThere, type Docks, type NamedCommit, type Prepare, type Prepared, type ProbeOrder, type TaskRef, type TerminalOrder, type TurnOrder } from "@tjorch/core";
import { adapterOf, opensTerminal, type AgentConfig } from "./adapters/index.js";
import { Agents } from "./agents.js";
import { battery } from "./battery.js";
import { commitNamed, leadsInto, lookAt, rootOf, startDirectory, type Checkouts } from "./checkouts.js";
import { freeGb, tooFull } from "./directory.js";
import { agentEnvironment, type EnvironmentOptions } from "./environment.js";
import { Inquiries } from "./inquiries.js";
import { envOf, type Login } from "./logins.js";
import { Outputs } from "./output.js";
import { runProbe } from "./probe.js";
import { endMarked, markersOf, type Ended } from "./process.js";
import type { Launcher, Start, Tell } from "./runner.js";
import { storedIn } from "./stored.js";
import { loadPty, runTerminal } from "./terminal.js";
import { runTurn } from "./turn.js";
import { asUser, checkUser } from "./user.js";

export interface HereOptions {
  agents: Record<string, AgentConfig>;
  docks: Docks;
  /** The one the first space begins with. */
  dock: string;
  checkouts: Checkouts;
  /** The agent of tasks that name none. Default: the first one. */
  defaultAgent?: string;
  /** The accounts of this machine. */
  logins: Record<string, Login>;
  /** Turn output is written to `<dataDir>/turns/<turnId>.jsonl`. */
  dataDir: string;
  /** Where the server listens; known when that has begun. */
  url: () => string;
  /** Where agents turn to while they work. */
  desk: () => string;
  /** Directory that contains the `tjorch` executable; first on the PATH of turns and terminals. */
  binDir?: string;
  /** Files an agent that runs as another user must not be able to read; nothing is started if it can. */
  secrets?: string[];
  /** Names of further environment variables of the server that agents get. */
  passEnv?: string[];
  /** Tasks may only name directories that lie in one of these, besides those of the docks. Default: any. */
  directories?: string[];
  /** With less than this on the disk of `dataDir` no turn starts. Default 0: nobody looks. */
  minFreeGb?: number;
  /** The output of a turn goes this long after its end. Null, the default: never. */
  keepFilesDays?: number | null;
  /** Whether people may open the sessions of agents in a terminal. Default true. */
  terminals?: boolean;
  /** Whether the probes of automations may run here. Default true. */
  probes?: boolean;
  killGraceMs?: number;
  /** How long agentdock, or git, may take to answer. Default 60 seconds. */
  answerTimeoutMs?: number;
  /** How long the program of an agent may take to say something about itself. Default 20 seconds. */
  programTimeoutMs?: number;
  /** A probe that runs longer than this has failed. Default 5 minutes. */
  probeTimeoutMs?: number;
  /** For tests. */
  endProcesses?: typeof endMarked;
  log?: (message: string) => void;
}

/** With less than this in the battery no agent is started any more. */
const LOW = 0.2;
/** Of so many turns and worktrees the server hears the size of each, which fits in a frame. */
const SIZES_TOLD = 10_000;

/**
 * The agents, docks, repositories and programs of this machine, as the server asks for them. The server decides what is
 * done, the settings of the machine what may be: each request is held against them here, whatever the server believes them
 * to be, and refused for good if they do not allow it.
 */
export class Here implements Launcher {
  readonly battery = battery() !== null;
  private readonly checked = new Map<string, Promise<{ home: string }>>();
  private full = false;

  private readonly known: Agents;
  private readonly inquiries = new Inquiries();
  private readonly outputs: Outputs;

  constructor(private readonly options: HereOptions) {
    const { agents, logins, dataDir, terminals } = options;
    this.outputs = new Outputs(join(dataDir, "turns"));
    this.known = new Agents({ agents, logins, terminals, environment: (user) => this.environment(user), timeoutMs: this.programTimeoutMs });
  }

  private get programTimeoutMs() {
    return this.options.programTimeoutMs ?? 20_000;
  }

  short() {
    const now = this.battery ? battery() : null;
    if (now !== null && now.drains && now.left < LOW) return "battery";
    return this.lacksRoom() ? "disk" : null;
  }

  /** A little more than the limit is needed to go on, or it would change with every file. */
  private lacksRoom(): boolean {
    const { dataDir, minFreeGb = 0, log } = this.options;
    if (minFreeGb === 0) return false;
    const free = freeGb(dataDir);
    const full = free < minFreeGb * (this.full ? 1.1 : 1);
    if (full && !this.full) log?.(`no turn starts here: ${tooFull(dataDir, free, minFreeGb)}`);
    if (!full && this.full) log?.("there is room on the disk again; turns start");
    return (this.full = full);
  }

  get worktrees() {
    return this.options.checkouts.root;
  }

  get dock() {
    return this.options.dock;
  }

  get agent() {
    return this.options.defaultAgent ?? Object.keys(this.options.agents)[0] ?? null;
  }

  get probes() {
    return this.options.probes !== false;
  }

  accounts(): AccountLimits[] {
    return Object.entries(this.options.logins).map(([name, { parallel = null, reserve = 0, credits = null }]) => ({ name, parallel, reserve, credits }));
  }

  docks() {
    return this.options.docks.list();
  }

  agents(): AgentThere[] {
    return Object.entries(this.options.agents).map(([name, config]) => {
      const adapter = adapterOf(config);
      return { name, adapter: adapter?.id ?? null, named: config.adapter, accounts: accountsOf(name, config), sharedSessions: !!config.sharedSessions, model: config.model ?? null, models: !!adapter?.models, quotas: !!adapter?.inquire, user: config.user ?? null, opensTerminal: this.options.terminals !== false && opensTerminal(config) };
    });
  }

  async programs(fresh: boolean) {
    return { agents: await this.known.list(fresh), offered: await this.known.offered() };
  }

  models(agent: string) {
    return this.known.models(agent);
  }

  async quotas(agent: string, account: string): Promise<AccountReading> {
    const config = this.configOf(agent, account);
    const inquiry = adapterOf(config)?.inquire?.();
    if (!inquiry) throw new CommandError("invalid_state", `the program of "${agent}" does not say how much of an account is used`);
    const user = config.user ?? null;
    const env = agentEnvironment(this.environment(user), config.env, envOf(this.options.logins, account));
    return this.inquiries.ask(asUser(user, { command: config.command, args: inquiry.args, cwd: null, env }), inquiry, this.programTimeoutMs);
  }

  creditsKept(account: string) {
    return this.options.logins[account]?.credits ?? null;
  }

  close() {
    return this.inquiries.close();
  }

  async look(directories: string[]) {
    this.allow(directories);
    return [...(await this.answer(lookAt(directories), "looking at its directories"))];
  }

  async prepare({ agent, dock, docks, ...task }: Prepare): Promise<Prepared> {
    const user = this.configOf(agent).user ?? null;
    this.allow(task.writes.map(({ directory }) => directory));
    await this.homeOf(user);
    const { directory } = await this.answer(this.options.docks.open(dock, docks), "agentdock (open)");
    const checkouts = await this.answer(this.options.checkouts.prepare(task, user), "git");
    return { cwd: startDirectory(directory, checkouts), checkouts };
  }

  async commit(named: NamedCommit) {
    this.allow([named.directory]);
    return this.answer(commitNamed(named), "git");
  }

  async unpushed(agent: string, directories: string[]) {
    this.allow(directories);
    const { agents, checkouts } = this.options;
    // As whom an agent has worked that is not in the settings any more is not known: not simply as the user of the runner.
    const user = Object.hasOwn(agents, agent) ? (agents[agent]!.user ?? null) : undefined;
    return this.answer(checkouts.unpushed(directories, user), "git");
  }

  storage() {
    return storedIn(this.options.dataDir, SIZES_TOLD);
  }

  release(task: TaskRef, busy: (key: string) => boolean) {
    return this.options.checkouts.release(task, busy);
  }

  async tidy(busy: (key: string) => boolean, key?: string) {
    const { checkouts, keepFilesDays } = this.options;
    await Promise.all([checkouts.tidy(busy, key), key === undefined && keepFilesDays ? this.outputs.drop(keepFilesDays) : undefined]);
  }

  async ready(order: TurnOrder, marker: string, token: string): Promise<Start> {
    const { task, turn, brief, resume, model, cwd } = order;
    const config = this.configOf(order.agent, order.account);
    const adapter = adapterOf(config);
    if (!adapter) throw new Error(`the agent "${order.agent}" has an adapter that tjorch does not know, "${config.adapter}"`);
    if (!this.options.docks.list().some(({ directory }) => directory === cwd)) this.allow([cwd]);
    const user = config.user ?? null;
    const home = await this.homeOf(user);
    const headless = adapter.headless(config, { brief, resume, model });
    const argv = await this.command(order, cwd, { adapter: config.adapter, command: config.command, args: headless.args, mode: "headless", sessionId: order.session });
    const { binDir } = this.options;
    // The identity of the turn comes last: it replaces whatever the layers before it carried.
    const env = agentEnvironment(this.environment(user), config.env, envOf(this.options.logins, order.account), argv.env, {
      ...(binDir && { TJORCH_COMMAND: join(binDir, "tjorch") }), // a login shell may set a PATH of its own
      TJORCH_URL: this.options.url(),
      TJORCH_RUNNER: this.options.desk(),
      TJORCH_TASK: String(task.id),
      TJORCH_TURN: String(turn.id),
      TJORCH_TOKEN: token,
    });
    const launch = { ...argv, directory: cwd, env, stdin: headless.stdin, parser: adapter.parser({ resume, env: home === null ? env : { HOME: home, ...env }, config, brief, model, cwd }), limits: config };
    const { killGraceMs, endProcesses, log } = this.options;
    return (tell) => {
      const running = runTurn(launch, { ...tell, turn: turn.id, marker, killGraceMs, endProcesses, recorder: this.outputs.record(turn.id), log });
      running.done.finally(() => this.outputs.forget(turn.id)).catch(() => {});
      return running;
    };
  }

  /** Its program gets the user and the environment of the agent, and starts in the dock of its space. */
  async probe({ agent, command: [command = "", ...args], dock, event }: ProbeOrder, marker: string): Promise<Start> {
    const { docks, probeTimeoutMs = 300_000 } = this.options;
    if (!this.probes) throw new Error("no probe may run on this machine (`probes` in its config.toml)");
    const user = this.configOf(agent).user ?? null;
    await this.homeOf(user);
    const cwd = docks.list().find(({ id }) => id === dock)?.directory;
    if (cwd === undefined) throw new Error(`there is no dock "${dock}" on this machine`);
    const env = agentEnvironment(this.environment(user), event === null ? {} : { TJORCH_EVENT: event });
    return (tell) => runProbe({ command, args, marker, cwd, env, timeoutMs: probeTimeoutMs }, (left) => tell.progress({ left }));
  }

  /** It comes from the same adapter and the same dock as a turn, so a person works under the same rules as the agent. */
  async terminal(order: TerminalOrder, marker: string) {
    const { logins, url, killGraceMs, terminals } = this.options;
    const pty = terminals === false ? null : await loadPty();
    if (!pty) throw new Error("no session can be opened in a terminal on this machine: `terminals` in its config.toml says so, or node-pty is missing there");
    const config = this.configOf(order.agent, order.account);
    const args = adapterOf(config)?.terminal?.(config, { nativeId: order.resume, model: order.model });
    if (!args) throw new Error(`the session of task ${order.task.id} cannot be opened in a terminal`);
    const { cwd } = await this.prepare(order);
    const argv = await this.command(order, cwd, { adapter: config.adapter, command: config.command, args, mode: "terminal", sessionId: order.session });
    const user = config.user ?? null;
    // A person at the terminal is not a turn: there is no turn token.
    const env = agentEnvironment(this.environment(user), config.env, envOf(logins, order.account), argv.env, { TJORCH_URL: url(), TJORCH_TASK: String(order.task.id) });
    return (tell: Tell) => runTerminal(pty, { ...argv, env, user, marker, killGraceMs }, (left) => tell.progress({ left }));
  }

  output(turn: number, after: number, at: number, ends?: Promise<unknown>) {
    return this.outputs.read(turn, after, at, ends);
  }

  user(agent: string) {
    return this.options.agents[agent]?.user ?? null;
  }

  users() {
    return [...new Set([null, ...Object.values(this.options.agents).map((config) => config.user ?? null)])];
  }

  marks(user: string | null) {
    return markersOf(user);
  }

  end(markers: string[]): Promise<Ended> {
    return (this.options.endProcesses ?? endMarked)(markers);
  }

  /**
   * An agent of this machine, on an account of its own or on any other of the settings, which a plugin may choose.
   * In the place of an account that is not there no other one is taken.
   */
  private configOf(agent: string, account?: string): AgentConfig {
    const { agents } = this.options;
    const config = Object.hasOwn(agents, agent) ? agents[agent] : undefined;
    if (!config) throw new CommandError("invalid_input", `no agent named "${agent}" is configured on this machine`);
    if (account !== undefined && !accountsOf(agent, config).includes(account) && !Object.hasOwn(this.options.logins, account)) throw new CommandError("invalid_input", `the agent "${agent}" has no account "${account}" on this machine`);
    return config;
  }

  /**
   * Beside the directories of the settings those of the docks are open, which nobody can set up from afar, and the worktrees
   * that are made here. With a directory goes the whole checkout it is in, which may begin further up: that is what git works with.
   */
  private allow(paths: string[]): void {
    const { directories, docks } = this.options;
    if (!directories) return;
    const others = paths.filter((path) => !leadsInto(path, this.worktrees)).flatMap((path) => [path, rootOf(path)]);
    const open = [...directories, ...docks.list().map(({ directory }) => directory)];
    const outside = others.find((path) => !open.some((directory) => leadsInto(path, directory)));
    if (outside !== undefined) throw new CommandError("invalid_input", `"${outside}" is outside of the \`directories\` that the config.toml of its machine allows`);
  }

  /** The home directory of the user an agent runs as, once it is certain that the user cannot read the runner's secrets. Null for the runner's own user. */
  private async homeOf(user: string | null): Promise<string | null> {
    if (user === null) return null;
    let checked = this.checked.get(user);
    if (!checked) {
      const { binDir, secrets = [] } = this.options;
      this.checked.set(user, (checked = checkUser(user, secrets, binDir ? join(binDir, "tjorch") : null)));
      checked.catch(() => this.checked.delete(user)); // looked at again with the next start
    }
    return (await checked).home;
  }

  private command({ dock, docks }: Pick<Prepare, "dock" | "docks">, cwd: string, start: Omit<Parameters<Docks["command"]>[1], "dock" | "docks">) {
    return this.answer(this.options.docks.command(cwd, { ...start, dock, docks }), "agentdock (command)");
  }

  private environment(user: string | null): EnvironmentOptions {
    return { passEnv: this.options.passEnv, binDirs: [this.options.binDir, this.options.docks.binDir].filter((dir) => dir !== undefined), user };
  }

  /** Waits for a limited time: a program that hangs must not keep every other task from starting. */
  private answer<T>(answer: Promise<T>, whose: string): Promise<T> {
    return within(answer, this.options.answerTimeoutMs ?? 60_000, whose);
  }
}
