import { existsSync } from "node:fs";
import { join } from "node:path";
import { accountsOf, within, type AgentThere, type Docks, type Ended, type Engine, type Probes, type Services, type StartOrder, type Task } from "@tjorch/core";
import { adapterOf, opensTerminal, type AgentConfig } from "./adapters/index.js";
import { lookAt, startDirectory, type Checkouts } from "./checkouts.js";
import { agentEnvironment, type EnvironmentOptions } from "./environment.js";
import { turnOutputFile, type OutputHub } from "./output.js";
import { endMarked, markersOf, supervise } from "./process.js";
import type { Launcher } from "./runner.js";
import { runTurn } from "./turn.js";
import { checkUser } from "./user.js";

export interface HereOptions {
  agents: Record<string, AgentConfig>;
  docks: Docks;
  checkouts: Checkouts;
  /** The environment that makes an agent CLI use an account. */
  accountEnv: (account: string) => Record<string, string>;
  /** Turn output is written to `<dataDir>/turns/<turnId>.jsonl`. */
  dataDir: string;
  /** Where the server listens; known when that has begun. */
  url: () => string;
  /** Directory that contains the `tjorch` executable; first on the PATH of turns and terminals. */
  binDir?: string;
  /** Files an agent that runs as another user must not be able to read; nothing is started if it can. */
  secrets?: string[];
  /** Names of further environment variables of the server that agents get. */
  passEnv?: string[];
  hub?: OutputHub;
  killGraceMs?: number;
  /** How long agentdock, or git, may take to answer. Default 60 seconds. */
  answerTimeoutMs?: number;
  /** For tests. */
  endProcesses?: typeof endMarked;
  log?: (message: string) => void;
}

/** The runner on the machine of the server: agents, docks, repositories and programs, as the core asks for them. */
export class Here implements Services, Probes, Launcher {
  private readonly checked = new Map<string, Promise<{ home: string }>>();

  constructor(private readonly engine: Engine, private readonly options: HereOptions) {}

  agent(name: string): AgentThere | null {
    const config = this.options.agents[name];
    if (!config) return null;
    return { name, adapter: adapterOf(config)?.id ?? null, named: config.adapter, accounts: accountsOf(name, config), sharedSessions: !!config.sharedSessions, model: config.model ?? null, user: config.user ?? null, opensTerminal: opensTerminal(config) };
  }

  look(directories: string[]) {
    return this.answer(lookAt(directories), "looking at its directories");
  }

  async prepare(task: Task, { user }: AgentThere): Promise<string> {
    await this.homeOf(user);
    const { directory } = await this.answer(this.options.docks.open(task.dock, task.docks), "agentdock (open)");
    await this.answer(this.options.checkouts.prepare(task, user), "git");
    return startDirectory(directory, this.checkouts(task));
  }

  checkouts(task: Pick<Task, "id" | "writes">) {
    return this.options.checkouts.of(task);
  }

  async ready(order: StartOrder, marker: string): ReturnType<Launcher["ready"]> {
    const { task, turn, brief, resume, model, cwd } = order;
    const config = this.options.agents[order.agent];
    const adapter = config && adapterOf(config);
    if (!adapter) throw new Error(`no agent named "${order.agent}" is configured on this machine`);
    const user = config.user ?? null;
    const home = await this.homeOf(user);
    const headless = adapter.headless(config, { brief, resume, model });
    const argv = await this.command(order, cwd, { command: config.command, args: headless.args, mode: "headless", sessionId: order.session });
    // The identity of the turn comes last: it replaces whatever the layers before it carried.
    const env = agentEnvironment(this.environment(user), config.env, order.env, argv.env, { TJORCH_URL: this.options.url(), TJORCH_TASK: String(task.id), TJORCH_TURN: String(turn.id), TJORCH_TOKEN: order.token });
    const launch = { ...argv, env, stdin: headless.stdin, parser: adapter.parser({ resume, env: home === null ? env : { HOME: home, ...env }, config, brief, model, cwd }), limits: config };
    const { hub, killGraceMs, endProcesses, dataDir, log } = this.options;
    return (tell) => runTurn(launch, { ...tell, turn: turn.id, marker, hub, killGraceMs, endProcesses, outputFile: turnOutputFile(dataDir, turn.id), log });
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

  /** It comes from the same adapter and the same dock as a turn, so a person works under the same rules as the agent. */
  async terminal(task: Task, agent: AgentThere, session: { id: number; nativeId: string; model: string | null; account: string }) {
    const config = this.options.agents[agent.name]!;
    const args = adapterOf(config)?.terminal?.(config, session);
    if (!args) throw new Error(`the session of task ${task.id} cannot be opened in a terminal`);
    const cwd = await this.prepare(task, agent);
    const argv = await this.command(task, cwd, { command: config.command, args, mode: "terminal", sessionId: session.id });
    // A person at the terminal is not a turn: there is no turn token.
    return { ...argv, env: agentEnvironment(this.environment(agent.user), config.env, this.options.accountEnv(session.account), argv.env, { TJORCH_URL: this.options.url(), TJORCH_TASK: String(task.id) }) };
  }

  async as(agent: string) {
    const config = this.options.agents[agent];
    if (!config) throw new Error(`no agent named "${agent}" is configured`);
    const user = config.user ?? null;
    await this.homeOf(user);
    return { user, start: starter(this.environment(user)) };
  }

  async release(taskId: number): Promise<void> {
    const repositories = this.engine.all("select checkout from worktrees where task_id = ?", taskId);
    await this.answer(this.options.checkouts.release({ id: taskId }), "git");
    for (const { checkout } of repositories) await this.answer(this.options.checkouts.forgetMerged(checkout as string), "git");
  }

  worktrees(taskId: number) {
    return this.answer(this.options.checkouts.worktrees({ id: taskId }), "git");
  }

  async forgetMerged(): Promise<void> {
    for (const { checkout } of this.engine.all("select distinct checkout from worktrees where state = 'gone'")) {
      if (existsSync(checkout as string)) await this.answer(this.options.checkouts.forgetMerged(checkout as string), "git").catch((err: Error) => this.options.log?.(`merged branches of ${checkout} stay: ${err.message.trim()}`));
    }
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

  private command({ dock, docks }: Pick<Task, "dock" | "docks">, cwd: string, start: Omit<Parameters<Docks["command"]>[1], "dock" | "docks">) {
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

/** Starts the programs of probes with the environment an agent gets. */
export const starter = (environment: EnvironmentOptions): Awaited<ReturnType<Probes["as"]>>["start"] => (program) => supervise({ ...program, stdin: null, env: agentEnvironment(environment, program.env) });
