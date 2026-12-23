import { execFile } from "node:child_process";
import { basename } from "node:path";
import type { AgentState, KnownAgent, OfferedAgent } from "@tjorch/client";
import { accountsOf, describeRefusal, type Accounts } from "./accounts.js";
import { adapterOf, opensTerminal, type AgentConfig } from "./adapters/index.js";
import { CATALOGUE } from "./catalogue.js";
import { agentEnvironment, type EnvironmentOptions } from "./environment.js";
import { CommandError } from "./types.js";
import { asUser } from "./user.js";

/** How long what was found out about an agent is taken for true. */
const FRESH_MS = 60_000;

/** `tooOldFor`: what the program would have to be, if it is older than that. */
type Found = { path: string | null; loggedIn: boolean | null; tooOldFor?: string };

/**
 * What is known about the configured agents: whether the program is there and logged in. Found out by asking
 * the program itself, as the user and with the account the agent runs with. That takes a moment, so an answer
 * is kept for a minute.
 */
export class Agents {
  private readonly found = new Map<string, { until: number; answer: Promise<Found> }>();

  constructor(
    private readonly options: {
      agents: Record<string, AgentConfig>;
      accounts: Accounts;
      /** Turns running on an account. */
      running: (account: string) => number;
      environment: Omit<EnvironmentOptions, "user">;
      /** How long a program may take to answer. Default 20 seconds. */
      timeoutMs?: number;
    },
  ) {}

  /** The configured agents, and whether each can work now. */
  async list(fresh = false): Promise<AgentState[]> {
    if (fresh) this.found.clear();
    return Promise.all(Object.entries(this.options.agents).map(([name, config]) => this.state(name, config)));
  }

  /** The agents of the catalogue nobody has configured, with what to write into config.toml. */
  async offered(): Promise<OfferedAgent[]> {
    const configured = Object.values(this.options.agents).map((a) => basename(a.command));
    const others = CATALOGUE.filter((known) => !configured.includes(known.config.command));
    return Promise.all(others.map(async (known) => {
      const { path, tooOldFor } = await this.look(`offered ${known.name}`, known.config, known.name);
      return { ...known, installed: path !== null, problem: tooOldFor ? tooOld(tooOldFor) : null };
    }));
  }

  /** The models an agent can be told to use, as the program names them. */
  async models(name: string): Promise<string[]> {
    const config = this.options.agents[name];
    if (!config) throw new CommandError("not_found", `no agent named "${name}"`);
    const args = config.listModels ?? knownAs(config)?.listModels;
    if (!args) throw new CommandError("invalid_state", `tjorch does not know how to ask "${name}" for its models; \`listModels\` in its configuration can say it`);
    const { code, output } = await this.run(config, accountsOf(name, config)[0]!, config.command, args);
    if (code !== 0) throw new CommandError("invalid_state", `"${name}" did not say which models it has: ${output.trim().split("\n").at(-1) || "no answer"}`);
    return modelsIn(output);
  }

  private async state(name: string, config: AgentConfig): Promise<AgentState> {
    const known = knownAs(config);
    const found = await Promise.all(accountsOf(name, config).map(async (account) => ({ account, ...(await this.look(`${name} ${account}`, config, account)) })));
    const { path, tooOldFor } = found[0]!;
    const accounts = found.map(({ account, loggedIn }) => {
      const login = this.loginOf(config, account);
      const refusal = this.options.accounts.refusal(account, this.options.running(account));
      return { name: account, loggedIn, login, problem: loggedIn === false ? `not logged in${login ? `; a person does that with: ${login}` : ""}` : refusal && describeRefusal(refusal) };
    });
    const problem = path === null ? `not installed: there is no program "${config.command}"${config.user ? ` for the user ${config.user}` : ""}` : tooOldFor ? tooOld(tooOldFor) : accounts.some((a) => a.problem === null) ? null : accounts.map((a) => (accounts.length > 1 ? `${a.name}: ${a.problem}` : a.problem)).join("; ");
    return { name, title: known?.title ?? null, adapter: config.adapter ?? "generic", command: config.command, model: config.model ?? null, user: config.user ?? null, takeOver: opensTerminal(config), listsModels: !!(config.listModels ?? known?.listModels), path, accounts, usable: problem === null, problem };
  }

  /** What a person types to log in on an account. */
  private loginOf(config: AgentConfig, account: string): string | null {
    const known = knownAs(config);
    const command = config.login ?? known?.login;
    if (command === undefined) return null;
    const home = known?.homeVariable && { ...config.env, ...this.options.accounts.env(account) }[known.homeVariable];
    return `${config.user ? `sudo -u ${config.user} -i ` : ""}${home ? `${config.user ? "env " : ""}${known.homeVariable}=${home} ` : ""}${command}`;
  }

  private look(key: string, config: AgentConfig, account: string): Promise<Found> {
    const before = this.found.get(key);
    if (before && Date.now() < before.until) return before.answer;
    const answer = (async () => {
      const { code, output } = await this.run(config, account, "/bin/sh", ["-c", 'command -v -- "$1"', "sh", config.command]);
      const path = code === 0 ? output.trim() : null;
      const check = config.loginCheck ?? knownAs(config)?.loginCheck;
      if (path === null) return { path, loggedIn: null };
      const needs = knownAs(config)?.needs;
      if (needs) {
        const help = await this.run(config, account, config.command, needs.args);
        if (help.code !== null && !help.output.includes(needs.option)) return { path, loggedIn: null, tooOldFor: needs.version };
      }
      if (!check) return { path, loggedIn: null };
      const said = await this.run(config, account, config.command, check);
      // No answer is no answer: only a program that says so is not logged in.
      return { path, loggedIn: said.code === null ? null : said.code === 0 && !/^\s*(\[\s*\]|\{\s*\})\s*$/.test(said.output) };
    })();
    this.found.set(key, { until: Date.now() + FRESH_MS, answer });
    return answer;
  }

  /** Runs a program the way a turn of the agent would. Without an exit code it did not run to its end. */
  private run(config: AgentConfig, account: string, command: string, args: string[]): Promise<{ code: number | null; output: string }> {
    const user = config.user ?? null;
    const env = agentEnvironment({ ...this.options.environment, user }, config.env, this.options.accounts.env(account));
    const program = asUser(user, { command, args, cwd: null, env });
    return new Promise((resolve) => {
      const child = execFile(program.command, program.args, { cwd: program.cwd, env: program.env, timeout: this.options.timeoutMs ?? 20_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === "number" ? err.code : null) : 0, output: stdout || (err ? stderr : "") });
      });
      child.stdin?.end();
    });
  }
}

const tooOld = (version: string): string => `too old: tjorch needs ${version} or newer`;

/** The entry of the catalogue an agent is configured like. */
const knownAs = (config: AgentConfig): KnownAgent | undefined => CATALOGUE.find((known) => known.config.adapter === adapterOf(config)?.id && known.config.command === basename(config.command));

/** One model per line, or JSON with a list of objects that have a `slug` or an `id`. */
function modelsIn(output: string): string[] {
  try {
    const value = JSON.parse(output) as unknown;
    const list = Array.isArray(value) ? value : (Object.values(value as object).find(Array.isArray) ?? []);
    return list.map((m: Record<string, unknown> | string) => (typeof m === "string" ? m : String(m.slug ?? m.id ?? m.name)));
  } catch {
    return output.split("\n").map((line) => line.trim()).filter(Boolean);
  }
}
