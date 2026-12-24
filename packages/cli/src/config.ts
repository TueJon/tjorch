import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { TEXT_LIMITS } from "@tjorch/core";
import { accountsProblem, adapterOf, type AgentConfig, type Login } from "@tjorch/runner";
import { UsageError } from "./context.js";

/** The settings of a server, with their defaults. A budget of 0, `keepEventsDays = 0` and `keepFilesDays = 0` mean "no limit". */
export const SERVER = {
  port: 4580,
  host: "127.0.0.1",
  person: undefined as string | undefined,
  runner: true,
  turnBudget: 50,
  tokenBudget: 0,
  resumeWithinMinutes: 30,
  resumeBelowTokens: 60_000,
  holdSeconds: 8,
  waitHours: 24,
  personWaitHours: 168,
  keepEventsDays: 0,
  keepFilesDays: 0,
  keepBackups: 7,
  maxStorageGb: 20,
  minFreeGb: 2,
  metricsToken: undefined as string | undefined,
  checkIntervalSeconds: 30,
  publicUrls: [] as string[],
  login: "password",
  ui: undefined as string | undefined,
  plugins: [] as string[],
  plugin: {} as Record<string, Record<string, unknown>>,
  texts: { ...TEXT_LIMITS },
};

/** Those of a machine with agents, which may be the same one: nobody else can say what may run on it, and as whom. A disk is on both, with files that agents have left. */
export const MACHINE = {
  minFreeGb: SERVER.minFreeGb,
  keepFilesDays: SERVER.keepFilesDays,
  dock: undefined as string | undefined,
  maxParallel: 2,
  directories: ["/"],
  terminals: true,
  probes: true,
  passEnv: [] as string[],
  accounts: {} as Record<string, Login>,
  defaultAgent: "claude",
  agents: {} as Record<string, AgentConfig>,
};

type Unlimited = "turnBudget" | "tokenBudget" | "keepEventsDays" | "keepFilesDays";
type ServerConfig = Omit<typeof SERVER, Unlimited> & Record<Unlimited, number | null>;
export type MachineConfig = Omit<typeof MACHINE, "keepFilesDays"> & { keepFilesDays: number | null };
export type Config = ServerConfig & MachineConfig;

// In TOML whatever follows a table belongs to it, so the settings outside of tables come first.
const ROOM_LINE = `minFreeGb = 2              # with less free space on the disk of this directory no turn starts; 0 = nobody looks
`;

const SERVER_LINES = `port = 4580
host = "127.0.0.1"
# runner = false           # no agents on this machine: they work on others, which \`tjorch runner invite\` lets in
turnBudget = 50            # turns a task may use, with the tasks created from it, before it comes to you; 0 = no limit
tokenBudget = 0            # the same in tokens (input plus output); 0 = no limit
resumeWithinMinutes = 30   # a turn continues the agent's session only this soon after the last one …
resumeBelowTokens = 60000  # … and only while the session's context is smaller than this; otherwise it starts fresh
holdSeconds = 8            # an answer can be taken back this long before it takes effect
waitHours = 24             # deadline of a wait that names none
personWaitHours = 168      # an unanswered question goes back to the agent, and other things that wait for you are brought up again, after this long
keepEventsDays = 0         # delete the events of a task this long after its end; 0 = keep them all
keepFilesDays = 0          # delete the output and the attachments of a task this long after its end; 0 = keep them all
keepBackups = 7            # daily copies of the database kept in backups/ of this directory, beside four weekly ones; 0 = none are made
maxStorageGb = 20          # database, attachments and copies together: a warning at 80 percent, no new files at 95; 0 = no limit
${ROOM_LINE}# metricsToken = "…"       # opens /metrics for Prometheus, which has to present it; at least 20 characters
# person = "jo"            # who you are in the records; default: your user name on this machine
checkIntervalSeconds = 30  # how often a condition tasks wait on is checked, unless its plugin says otherwise
publicUrls = []            # addresses under which a proxy or tunnel makes the server reachable, e.g. ["https://tjorch.example.com"]
login = "password"         # how people log in: "password", or the id of the plugin that does it (\`tjorch person\` invites them)
# ui = "/srv/my-ui/dist"  # the built files of a web UI of your own, served instead of the one that comes along
plugins = []               # npm packages or paths (relative to this directory) of tjorch plugins
`;

const OUTPUT_LINE = `keepFilesDays = 0          # delete the output of a turn this long after its end; 0 = keep them all
`;

const MACHINE_LINES = `maxParallel = 2            # turns running at the same time
# dock = "work"            # the dock your tasks start in; needed only if there are several (\`tjorch docks\` lists them, or \`dock list\`)
defaultAgent = "claude"
directories = ["/"]        # tasks can only name directories in these, besides those of the docks, e.g. ["~/code"]
terminals = true           # people may open the session of an agent in a terminal; false = nobody can
probes = true              # automations may run a program here before they create a task; false = none can
passEnv = []               # environment variables of tjorch that agents get besides PATH, HOME and the like, e.g. ["ANTHROPIC_API_KEY"]
`;

export const SERVER_TABLES = `# How long the texts may be that you read about a task, in characters; longer ones are refused.
# [texts]
# questionTitle = 90       # a question; it ends with a question mark
# background = 280         # what the question is about and why it comes now
# effect = 120             # what an option brings about
# taskTitle = 90
# resultLine = 140         # the first line of a result
# instructions = 8000      # the instructions of the installation and of a space, each
`;

const MACHINE_TABLES = `# An account at a provider. Agents name theirs with \`accounts = ["work", "second"]\`, and each turn runs on the one that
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
# With \`user = "tjorch-agent"\` an agent runs as another user of this machine and cannot read what tjorch
# itself can, its own database included; docs/separate-user.md has the few steps that needs.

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

const HERE = "# What runs on this machine\n\n";
/** What is said there about agents without belonging to one setting. */
export const MACHINE_COMMENTS = HERE + MACHINE_TABLES;
/** Of a server with agents beside it, as it is without a word about it. */
const DEFAULT_CONFIG = ["# tjorch configuration\n", SERVER_LINES, HERE + MACHINE_LINES, SERVER_TABLES, MACHINE_TABLES].join("\n");
/** Of a machine whose server is somewhere else. */
export const DEFAULT_MACHINE_CONFIG = ["# tjorch configuration of a machine with agents; the rest is set at its server\n", MACHINE_LINES + ROOM_LINE + OUTPUT_LINE, MACHINE_TABLES].join("\n");

/** `$TJORCH_HOME`, or `~/.tjorch`. Holds the database, config, operator token and turn logs. */
export function dataDir(): string {
  return process.env.TJORCH_HOME ?? join(homedir(), ".tjorch");
}

/** Loads `config.toml` from the data directory, writing the documented default on first use. */
export function loadConfig(dir = dataDir()): Config {
  writeOnce(dir, DEFAULT_CONFIG);
  return readConfigFile(join(dir, "config.toml"));
}

/** The first `config.toml` of a server for which somebody has decided more than nothing. */
export function newConfig({ agents, url, user }: { agents: "here" | "elsewhere"; url?: string; user?: string }): string {
  let text = agents === "here" ? DEFAULT_CONFIG : ["# tjorch configuration\n", SERVER_LINES.replace("# runner = false ", "runner = false   "), SERVER_TABLES].join("\n");
  if (url) text = withAddress(text, url)!;
  return user ? withUser(text, user) : text;
}

/** With agents that run as another user of the machine. */
export const withUser = (text: string, user: string): string => text.replace(/^command = .+$/gm, (line) => `${line}\nuser = ${JSON.stringify(user)}`);

/** The text of a `config.toml` with a further public address in it and everything else as it was, or null if that cannot be said of what comes out. */
export function withAddress(text: string, url: string): string | null {
  const before = parse(text) as { publicUrls?: string[] };
  const publicUrls = [...(before.publicUrls ?? []), url];
  const line = `publicUrls = [${publicUrls.map((address) => JSON.stringify(address)).join(", ")}]`;
  // Settings of the server stand before the first table, so a new one goes to the top, below what is said there.
  const after = before.publicUrls ? text.replace(/^publicUrls\s*=\s*\[[^\]\n]*\]/m, () => line) : text.replace(/^(?:[ \t]*(?:#.*)?\r?\n)*/, (head) => `${head}${line}\n`);
  try {
    return isDeepStrictEqual({ ...parse(after) }, { ...before, publicUrls }) ? after : null;
  } catch {
    return null;
  }
}

/** Whether this is a server whose agents all work on other machines. */
export function agentsElsewhere(dir = dataDir()): boolean {
  const file = join(dir, "config.toml");
  return existsSync(file) && parsed(readFileSync(file, "utf8")).runner === false;
}

/** The same on a machine whose server is somewhere else. */
export function loadMachineConfig(dir = dataDir()): MachineConfig {
  writeOnce(dir, DEFAULT_MACHINE_CONFIG);
  return machineConfig(dir);
}

/** That one without writing anything: what holds there now, or would with the default. */
export function machineConfig(dir = dataDir()): MachineConfig {
  const file = join(dir, "config.toml");
  return readMachineConfigText(existsSync(file) ? readFileSync(file, "utf8") : DEFAULT_MACHINE_CONFIG);
}

function writeOnce(dir: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, "config.toml"))) writeFileSync(join(dir, "config.toml"), text);
}

/** Reads and checks the configuration of a server that is there. */
export const readConfigText = (text: string): Config => readConfig(parsed(text));
export const readMachineConfigText = (text: string): MachineConfig => readMachineConfig(parsed(text));
export const readConfigFile = (file: string): Config => readConfigText(readFileSync(file, "utf8"));

function parsed(text: string): Record<string, unknown> {
  try {
    return parse(text);
  } catch (err) {
    throw new UsageError(`config.toml cannot be read: ${(err as Error).message.trim()}`);
  }
}

/** What has to be a list of texts, a table of texts or a number; the other settings are looked at one by one. */
const AGENT_TYPES = { adapter: "string", model: "string", login: "string", args: "list", terminalArgs: "list", loginCheck: "list", listModels: "list", env: "table", silenceWarnMinutes: "number", silenceStopMinutes: "number", timeoutMinutes: "number" };
const ACCOUNT_TYPES = { parallel: "number", env: "table" };

const AGENT_KEYS: Array<keyof AgentConfig> = ["adapter", "command", "user", "args", "model", "terminalArgs", "permissions", "login", "loginCheck", "listModels", "env", "accounts", "sharedSessions", "silenceWarnMinutes", "silenceStopMinutes", "timeoutMinutes"];
const ACCOUNT_KEYS: Array<keyof Login> = ["parallel", "reserve", "credits", "env"];

/** A misspelt `user` or `reserve` would be a protection that is not there. */
function checkKeys(table: string, given: object, known: string[], types: Record<string, string> = {}): void {
  if (typeOf(given) !== "table") throw new UsageError(`config.toml: ${table} must be a table, [${table}]`);
  const unknown = Object.keys(given).find((key) => !known.includes(key));
  if (unknown) throw new UsageError(`config.toml: there is no setting "${unknown}" in [${table}]; it has ${known.join(", ")}`);
  for (const [key, value] of Object.entries(given)) {
    const wanted = types[key];
    if (!wanted) continue;
    const texts = typeof value === "object" && value !== null ? Object.values(value) : [];
    if (typeOf(value) !== wanted || texts.some((v) => typeof v !== "string") || (typeof value === "number" && !(value > 0))) {
      throw new UsageError(`config.toml: ${table}.${key} must be ${{ string: "a text", list: "a list of texts", table: "a table of texts", number: "a number above 0" }[wanted]}`);
    }
  }
}

const typeOf = (value: unknown) => (Array.isArray(value) ? "list" : typeof value === "object" ? "table" : typeof value);

/** Checks what was written instead of guessing: a misspelt or malformed setting stops the start and says so. */
export function readConfig(raw: Record<string, unknown>): Config {
  checkSettings(raw, { ...SERVER, ...MACHINE });
  const elsewhere = Object.keys(raw).filter((key) => key in MACHINE && !(key in SERVER));
  if (raw.runner === false && elsewhere.length) throw new UsageError(`config.toml: with runner = false no agents work on this machine; ${elsewhere.join(", ")} belong${elsewhere.length > 1 ? "" : "s"} into the config.toml of the machine they work on`);
  const config = { ...SERVER, ...raw } as typeof SERVER;
  checkKeys("texts", config.texts, Object.keys(TEXT_LIMITS));
  const limit = Object.entries(config.texts).find(([, value]) => !Number.isInteger(value) || (value as number) < 1);
  if (limit) throw new UsageError(`config.toml: texts.${limit[0]} must be a whole number of characters, 1 or more`);
  for (const key of ["plugins", "publicUrls"] as const) checkTexts(key, config[key]);
  const address = config.publicUrls.find((url) => !/^https?:$/.test(URL.parse(url)?.protocol ?? ""));
  if (address) throw new UsageError(`config.toml: publicUrls has "${address}", which is no address like "https://tjorch.example.com"`);
  for (const [name, table] of Object.entries(config.plugin)) if (typeOf(table) !== "table") throw new UsageError(`config.toml: plugin.${name} must be a table, [plugin.${name}]`);
  if (!(Number.isInteger(config.port) && config.port <= 65_535)) throw new UsageError("config.toml: port must be a whole number from 0 to 65535");
  if (!Number.isInteger(config.keepBackups)) throw new UsageError("config.toml: keepBackups must be a whole number");
  if (config.metricsToken !== undefined && config.metricsToken.length < 20) throw new UsageError("config.toml: metricsToken must have at least 20 characters, or it can be guessed");
  return {
    ...config,
    texts: { ...TEXT_LIMITS, ...config.texts },
    turnBudget: config.turnBudget || null,
    tokenBudget: config.tokenBudget || null,
    keepEventsDays: config.keepEventsDays || null,
    ...machineOf(raw),
  };
}

/** The same for a machine whose server is somewhere else. */
export function readMachineConfig(raw: Record<string, unknown>): MachineConfig {
  const elsewhere = Object.keys(raw).filter((key) => key in SERVER && !(key in MACHINE));
  if (elsewhere.length) throw new UsageError(`config.toml: the server of this machine is somewhere else; ${elsewhere.join(", ")} belong${elsewhere.length > 1 ? "" : "s"} into the config.toml over there`);
  checkSettings(raw, MACHINE);
  return machineOf(raw);
}

function checkSettings(raw: Record<string, unknown>, defaults: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in defaults)) throw new UsageError(`config.toml: there is no setting "${key}"`);
    const wanted = typeOf(defaults[key] ?? "");
    if (typeOf(value) !== wanted) throw new UsageError(`config.toml: ${key} must be a ${wanted}`);
    if (typeof value === "number" && !(value >= 0)) throw new UsageError(`config.toml: ${key} must not be negative`);
  }
}

function checkTexts(key: string, list: unknown[]): void {
  if (list.some((v) => typeof v !== "string" || !v)) throw new UsageError(`config.toml: ${key} must be a list of texts`);
}

/** The settings of the machine out of all there are, of which the names and types are right already. */
function machineOf(raw: Record<string, unknown>): MachineConfig {
  const given = Object.fromEntries(Object.entries(raw).filter(([key]) => key in MACHINE));
  const config: MachineConfig = { ...MACHINE, ...given };
  config.keepFilesDays ||= null;
  checkTexts("passEnv", config.passEnv);
  checkTexts("directories", config.directories);
  config.directories = config.directories.map((directory) => directory.replace(/^~(?=\/|$)/, homedir()));
  const unclear = config.directories.find((directory) => !isAbsolute(directory));
  if (unclear !== undefined) throw new UsageError(`config.toml: directories has "${unclear}", which must begin with / or ~/`);
  const names = Object.keys(config.agents);
  for (const name of names) {
    const agent = config.agents[name]!;
    const { command, user } = agent;
    checkKeys(`agents.${name}`, agent, AGENT_KEYS, AGENT_TYPES);
    if (user !== undefined && (typeof user !== "string" || !/^[\w.-]+$/.test(user))) throw new UsageError(`config.toml: agents.${name}.user must be the name of a user`);
    if (agent.adapter !== undefined && !adapterOf(agent)) throw new UsageError(`config.toml: agents.${name}.adapter is "${agent.adapter}", which tjorch does not know`);
    if (agent.permissions !== undefined && !(agent.adapter === "acp" && ["allow", "reject"].includes(agent.permissions))) throw new UsageError(`config.toml: agents.${name}.permissions is for the adapter "acp" and must be "allow" or "reject"`);
    const wrong = accountsProblem(agent, config.accounts);
    if (wrong) throw new UsageError(`config.toml: agents.${name}: ${wrong}`);
    if (agent.sharedSessions !== undefined && typeof agent.sharedSessions !== "boolean") throw new UsageError(`config.toml: agents.${name}.sharedSessions must be true or false`);
    if (typeof command !== "string" || !command) throw new UsageError(`config.toml: agents.${name}.command is missing`);
  }
  for (const [name, account] of Object.entries(config.accounts)) {
    checkKeys(`accounts.${name}`, account, ACCOUNT_KEYS, ACCOUNT_TYPES);
    const { reserve = 0, credits = 0 } = account;
    if (!(reserve >= 0 && reserve <= 1)) throw new UsageError(`config.toml: accounts.${name}.reserve must be a share from 0 to 1`);
    if (!(typeof credits === "number" && credits >= 0)) throw new UsageError(`config.toml: accounts.${name}.credits must be the number of credits that are kept, 0 or more`);
  }
  if (raw.defaultAgent === undefined) config.defaultAgent = names[0] ?? config.defaultAgent;
  else if (!names.includes(config.defaultAgent)) throw new UsageError(`config.toml: defaultAgent is "${config.defaultAgent}", but there is no [agents.${config.defaultAgent}]`);
  return config;
}
