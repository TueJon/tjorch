import { join } from "node:path";
import { accountsOf, CommandError, within, type AccountLimits, type AccountReading, type AgentThere, type Docks, type NamedCommit, type Prepare, type Prepared, type ProbeOrder, type TaskRef, type TerminalOrder, type TurnOrder } from "@tjorch/core";
import { adapterOf, opensTerminal, type AgentConfig } from "./adapters/index.js";
import { Agents } from "./agents.js";
import { commitNamed, lookAt, startDirectory, type Checkouts } from "./checkouts.js";
import { agentEnvironment, type EnvironmentOptions } from "./environment.js";
import { Inquiries } from "./inquiries.js";
import { envOf, type Login } from "./logins.js";
import { Outputs } from "./output.js";
import { runProbe } from "./probe.js";
import { endMarked, markersOf, type Ended } from "./process.js";
import type { Launcher, Start, Tell } from "./runner.js";
import { runTerminal } from "./terminal.js";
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

/** The runner on the machine of the server: agents, docks, repositories and programs, as the core asks for them. */
export class Here implements Launcher {
  private readonly checked = new Map<string, Promise<{ home: string }>>();

  private readonly known: Agents;
  private readonly inquiries = new Inquiries();
  private readonly outputs: Outputs;

  constructor(private readonly options: HereOptions) {
    const { agents, logins, dataDir } = options;
    this.outputs = new Outputs(join(dataDir, "turns"));
    this.known = new Agents({ agents, logins, environment: (user) => this.environment(user), timeoutMs: this.programTimeoutMs });
  }

  private get programTimeoutMs() {
    return this.options.programTimeoutMs ?? 20_000;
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

  accounts(): AccountLimits[] {
    return Object.entries(this.options.logins).map(([name, { parallel = null, reserve = 0, credits = null }]) => ({ name, parallel, reserve, credits }));
  }

  docks() {
    return this.options.docks.list();
  }

  agents(): AgentThere[] {
    return Object.entries(this.options.agents).map(([name, config]) => {
      const adapter = adapterOf(config);
      return { name, adapter: adapter?.id ?? null, named: config.adapter, accounts: accountsOf(name, config), sharedSessions: !!config.sharedSessions, model: config.model ?? null, models: !!adapter?.models, quotas: !!adapter?.inquire, user: config.user ?? null, opensTerminal: opensTerminal(config) };
    });
  }

  async programs(fresh: boolean) {
    return { agents: await this.known.list(fresh), offered: await this.known.offered() };
  }

  models(agent: string) {
    return this.known.models(agent);
  }

  async quotas(agent: string, account: string): Promise<AccountReading> {
    const config = this.options.agents[agent];
    const inquiry = config && adapterOf(config)?.inquire?.();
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
    return [...(await this.answer(lookAt(directories), "looking at its directories"))];
  }

  async prepare({ agent, dock, docks, ...task }: Prepare): Promise<Prepared> {
    const user = this.user(agent);
    await this.homeOf(user);
    const { directory } = await this.answer(this.options.docks.open(dock, docks), "agentdock (open)");
    const checkouts = await this.answer(this.options.checkouts.prepare(task, user), "git");
    return { cwd: startDirectory(directory, checkouts), checkouts };
  }

  commit(named: NamedCommit) {
    return this.answer(commitNamed(named), "git");
  }

  release(task: TaskRef, busy: (key: string) => boolean) {
    return this.options.checkouts.release(task, busy);
  }

  tidy(busy: (key: string) => boolean, key?: string) {
    return this.options.checkouts.tidy(busy, key);
  }

  async ready(order: TurnOrder, marker: string, token: string): Promise<Start> {
    const { task, turn, brief, resume, model, cwd } = order;
    const config = this.options.agents[order.agent];
    const adapter = config && adapterOf(config);
    if (!adapter) throw new Error(`no agent named "${order.agent}" is configured on this machine`);
    const user = config.user ?? null;
    const home = await this.homeOf(user);
    const headless = adapter.headless(config, { brief, resume, model });
    const argv = await this.command(order, cwd, { command: config.command, args: headless.args, mode: "headless", sessionId: order.session });
    // The identity of the turn comes last: it replaces whatever the layers before it carried.
    const env = agentEnvironment(this.environment(user), config.env, envOf(this.options.logins, order.account), argv.env, { TJORCH_URL: this.options.url(), TJORCH_RUNNER: this.options.desk(), TJORCH_TASK: String(task.id), TJORCH_TURN: String(turn.id), TJORCH_TOKEN: token });
    const launch = { ...argv, env, stdin: headless.stdin, parser: adapter.parser({ resume, env: home === null ? env : { HOME: home, ...env }, config, brief, model, cwd }), limits: config };
    const { killGraceMs, endProcesses, log } = this.options;
    return (tell) => {
      const running = runTurn(launch, { ...tell, turn: turn.id, marker, killGraceMs, endProcesses, recorder: this.outputs.record(turn.id), log });
      running.done.finally(() => this.outputs.forget(turn.id)).catch(() => {});
      return running;
    };
  }

  /** Its program gets the user and the environment of the agent, and starts in the dock of its space. */
  async probe({ agent, command: [command = "", ...args], dock, event }: ProbeOrder, marker: string): Promise<Start> {
    const { agents, docks, probeTimeoutMs = 300_000 } = this.options;
    const config = agents[agent];
    if (!config) throw new Error(`no agent named "${agent}" is configured on this machine`);
    const user = config.user ?? null;
    await this.homeOf(user);
    const cwd = docks.list().find(({ id }) => id === dock)?.directory ?? null;
    const env = agentEnvironment(this.environment(user), event === null ? {} : { TJORCH_EVENT: event });
    return (tell) => runProbe({ command, args, marker, cwd, env, timeoutMs: probeTimeoutMs }, (left) => tell.progress({ left }));
  }

  /** It comes from the same adapter and the same dock as a turn, so a person works under the same rules as the agent. */
  async terminal(order: TerminalOrder, marker: string) {
    const { agents, logins, url, killGraceMs } = this.options;
    const config = agents[order.agent];
    const args = config && adapterOf(config)?.terminal?.(config, { nativeId: order.resume, model: order.model });
    if (!args) throw new Error(`the session of task ${order.task.id} cannot be opened in a terminal`);
    const { cwd } = await this.prepare(order);
    const argv = await this.command(order, cwd, { command: config.command, args, mode: "terminal", sessionId: order.session });
    const user = config.user ?? null;
    // A person at the terminal is not a turn: there is no turn token.
    const env = agentEnvironment(this.environment(user), config.env, envOf(logins, order.account), argv.env, { TJORCH_URL: url(), TJORCH_TASK: String(order.task.id) });
    return (tell: Tell) => runTerminal({ ...argv, env, user, marker, killGraceMs }, (left) => tell.progress({ left }));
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

  /** The home directory of the user an agent runs as, once it is certain that the user cannot read the server's secrets. Null for the server's own user. */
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
