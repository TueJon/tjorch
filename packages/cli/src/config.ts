import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { accountsProblem, adapterOf, TEXT_LIMITS, type AccountConfig, type AgentConfig } from "@tjorch/core";
import { UsageError } from "./context.js";

/** Every setting with its default. A budget of 0, `keepEventsDays = 0` and `keepFilesDays = 0` mean "no limit". */
const DEFAULTS = {
  port: 4580,
  host: "127.0.0.1",
  person: undefined as string | undefined,
  dock: undefined as string | undefined,
  maxParallel: 2,
  turnBudget: 50,
  tokenBudget: 0,
  resumeWithinMinutes: 30,
  resumeBelowTokens: 60_000,
  holdSeconds: 8,
  waitHours: 24,
  personWaitHours: 168,
  keepEventsDays: 0,
  keepFilesDays: 0,

  checkIntervalSeconds: 30,
  passEnv: [] as string[],
  publicUrls: [] as string[],
  login: "password",
  plugins: [] as string[],
  plugin: {} as Record<string, Record<string, unknown>>,
  accounts: {} as Record<string, AccountConfig>,
  texts: { ...TEXT_LIMITS },
  defaultAgent: "claude",
  agents: {} as Record<string, AgentConfig>,
};

type Settings = typeof DEFAULTS;
export type Config = Omit<Settings, "turnBudget" | "tokenBudget" | "keepEventsDays" | "keepFilesDays"> & Record<"turnBudget" | "tokenBudget" | "keepEventsDays" | "keepFilesDays", number | null>;

const DEFAULT_CONFIG = `# tjorch configuration

port = 4580
host = "127.0.0.1"
maxParallel = 2            # turns running at the same time
turnBudget = 50            # turns a task may use, with the tasks created from it, before it comes to you; 0 = no limit
tokenBudget = 0            # the same in tokens (input plus output); 0 = no limit
resumeWithinMinutes = 30   # a turn continues the agent's session only this soon after the last one …
resumeBelowTokens = 60000  # … and only while the session's context is smaller than this; otherwise it starts fresh
holdSeconds = 8            # an answer can be taken back this long before it takes effect
waitHours = 24             # deadline of a wait that names none
personWaitHours = 168      # an unanswered question goes back to the agent, and other things that wait for you are brought up again, after this long
keepEventsDays = 0         # delete events older than this; 0 = keep them all
keepFilesDays = 0          # delete the output and the attachments of a task this long after its end; 0 = keep them all
# person = "jo"            # who you are in the records; default: your user name on this machine
# dock = "work"            # the dock your tasks start in; needed only if there are several (\`tjorch docks\` lists them, or \`dock list\`)
defaultAgent = "claude"

checkIntervalSeconds = 30  # how often a condition tasks wait on is checked, unless its plugin says otherwise
passEnv = []               # environment variables of the server that agents get besides PATH, HOME and the like, e.g. ["ANTHROPIC_API_KEY"]
publicUrls = []            # addresses under which a proxy or tunnel makes the server reachable, e.g. ["https://tjorch.example.com"]
login = "password"         # how people log in: "password", or the id of the plugin that does it (\`tjorch person\` invites them)
plugins = []               # npm packages or paths (relative to this directory) of tjorch plugins

# How long the texts may be that you read about a task, in characters; longer ones are refused.
# [texts]
# questionTitle = 90       # a question; it ends with a question mark
# background = 280         # what the question is about and why it comes now
# effect = 120             # what an option brings about
# taskTitle = 90
# resultLine = 140         # the first line of a result
# instructions = 8000      # the instructions of the installation and of a space, each

# An account at a provider. Agents name theirs with \`accounts = ["work", "second"]\`, and each turn runs on the one that
# has used the least of its quota; without it, it is one account with the agent's name.
# [accounts.claude]
# parallel = 2             # turns running on it at the same time
# reserve = 0.2            # agents leave this share of its quota to you
# credits = 2000           # turns may go beyond the quota while more prepaid credits than this are left; without it, never
# env = { CLAUDE_CONFIG_DIR = "/home/me/.claude-work" }

# An agent is a program. "claude", "codex" and "opencode" have adapters: tjorch resumes their sessions, reads
# their output and lets you take a session over in a terminal. The adapter "acp" runs every agent that speaks
# the Agent Client Protocol. Any other CLI works with the generic adapter: it gets the brief on stdin (or in
# place of {prompt}) and ends its turn by running \`tjorch turn …\`. \`tjorch agents\` says which are installed and
# logged in, and what to write here for others.
# With \`user = "tjorch-agent"\` an agent runs as another user of this machine and cannot read what the server
# can, the token of this server included; docs/separate-user.md has the few steps that needs.

[agents.claude]
adapter = "claude"
command = "claude"
args = ["--dangerously-skip-permissions"]

[agents.codex]
adapter = "codex"
command = "codex"
args = ["--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check"]
terminalArgs = ["--dangerously-bypass-approvals-and-sandbox"]
`;

/** `$TJORCH_HOME`, or `~/.tjorch`. Holds the database, config, operator token and turn logs. */
export function dataDir(): string {
  return process.env.TJORCH_HOME ?? join(homedir(), ".tjorch");
}

/** Loads `config.toml` from the data directory, writing the documented default on first use. */
export function loadConfig(dir = dataDir()): Config {
  const file = join(dir, "config.toml");
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, DEFAULT_CONFIG);
  }
  return readConfig(parse(readFileSync(file, "utf8")));
}

const AGENT_KEYS: Array<keyof AgentConfig> = ["adapter", "command", "user", "args", "model", "terminalArgs", "permissions", "login", "loginCheck", "listModels", "env", "accounts", "sharedSessions", "silenceWarnMinutes", "silenceStopMinutes", "timeoutMinutes"];
const ACCOUNT_KEYS: Array<keyof AccountConfig> = ["parallel", "reserve", "credits", "env"];

/** A misspelt `user` or `reserve` would be a protection that is not there. */
function checkKeys(table: string, given: object, known: string[]): void {
  const unknown = Object.keys(given).find((key) => !known.includes(key));
  if (unknown) throw new UsageError(`config.toml: there is no setting "${unknown}" in [${table}]; it has ${known.join(", ")}`);
}

const typeOf = (value: unknown) => (Array.isArray(value) ? "list" : typeof value === "object" ? "table" : typeof value);

/** Checks what was written instead of guessing: a misspelt or malformed setting stops the start and says so. */
export function readConfig(raw: Record<string, unknown>): Config {
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in DEFAULTS)) throw new UsageError(`config.toml: there is no setting "${key}"`);
    const wanted = typeOf(DEFAULTS[key as keyof Settings] ?? "");
    if (typeOf(value) !== wanted) throw new UsageError(`config.toml: ${key} must be a ${wanted}`);
    if (typeof value === "number" && !(value >= 0)) throw new UsageError(`config.toml: ${key} must not be negative`);
  }
  const config: Settings = { ...DEFAULTS, ...raw };
  checkKeys("texts", config.texts, Object.keys(TEXT_LIMITS));
  const limit = Object.entries(config.texts).find(([, value]) => !Number.isInteger(value) || (value as number) < 1);
  if (limit) throw new UsageError(`config.toml: texts.${limit[0]} must be a whole number of characters, 1 or more`);
  config.texts = { ...TEXT_LIMITS, ...config.texts };
  const names = Object.keys(config.agents);
  for (const name of names) {
    const agent = config.agents[name]!;
    const { command, user } = agent;
    checkKeys(`agents.${name}`, agent, AGENT_KEYS);
    if (user !== undefined && (typeof user !== "string" || !/^[\w.-]+$/.test(user))) throw new UsageError(`config.toml: agents.${name}.user must be the name of a user`);
    if (agent.adapter !== undefined && !adapterOf(agent)) throw new UsageError(`config.toml: agents.${name}.adapter is "${agent.adapter}", which tjorch does not know`);
    if (agent.permissions !== undefined && !(agent.adapter === "acp" && ["allow", "reject"].includes(agent.permissions))) throw new UsageError(`config.toml: agents.${name}.permissions is for the adapter "acp" and must be "allow" or "reject"`);
    const wrong = accountsProblem(agent, config.accounts);
    if (wrong) throw new UsageError(`config.toml: agents.${name}: ${wrong}`);
    if (agent.sharedSessions !== undefined && typeof agent.sharedSessions !== "boolean") throw new UsageError(`config.toml: agents.${name}.sharedSessions must be true or false`);
    if (typeof command !== "string" || !command) throw new UsageError(`config.toml: agents.${name}.command is missing`);
  }
  for (const [name, account] of Object.entries(config.accounts)) {
    checkKeys(`accounts.${name}`, account, ACCOUNT_KEYS);
    const { reserve = 0, credits = 0 } = account;
    if (!(reserve >= 0 && reserve <= 1)) throw new UsageError(`config.toml: accounts.${name}.reserve must be a share from 0 to 1`);
    if (!(typeof credits === "number" && credits >= 0)) throw new UsageError(`config.toml: accounts.${name}.credits must be the number of credits that are kept, 0 or more`);
  }
  if (raw.defaultAgent === undefined) config.defaultAgent = names[0] ?? config.defaultAgent;
  else if (!names.includes(config.defaultAgent)) throw new UsageError(`config.toml: defaultAgent is "${config.defaultAgent}", but there is no [agents.${config.defaultAgent}]`);
  return { ...config, turnBudget: config.turnBudget || null, tokenBudget: config.tokenBudget || null, keepEventsDays: config.keepEventsDays || null, keepFilesDays: config.keepFilesDays || null };
}
