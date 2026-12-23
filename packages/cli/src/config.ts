import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import type { AccountConfig, AgentConfig } from "@tjorch/core";

export interface Config {
  port: number;
  host: string;
  maxParallel: number;
  accounts: Record<string, AccountConfig>;
  turnBudget: number | null;
  tokenBudget: number | null;
  resumeWithinMinutes: number;
  resumeBelowTokens: number;
  person: string | undefined;
  holdSeconds: number;
  neverByRule: string[];
  waitHours: number;
  personWaitHours: number;
  keepEventsDays: number | null;
  directories: string[];
  checkIntervalSeconds: number;
  defaultAgent: string;
  agents: Record<string, AgentConfig>;
  passEnv: string[];
  publicUrls: string[];
  plugins: string[];
  plugin: Record<string, Record<string, unknown>>;
}

const DEFAULT_CONFIG = `# tjorch configuration

port = 4580
host = "127.0.0.1"
maxParallel = 2            # turns running at the same time
turnBudget = 50            # turns a task may use, with the tasks created from it, before it comes to you; 0 = no limit
tokenBudget = 0            # the same in tokens (input plus output); 0 = no limit
resumeWithinMinutes = 30   # a turn continues the agent's session only this soon after the last one …
resumeBelowTokens = 60000  # … and only while the session's context is smaller than this; otherwise it starts fresh
holdSeconds = 8            # an answer can be taken back this long before it takes effect
neverByRule = []           # classes of actions no standing rule may allow, e.g. ["deploy", "payment"]
waitHours = 24             # deadline of a wait that names none
personWaitHours = 168      # an unanswered question goes back to the agent, and other things that wait for you are brought up again, after this long
keepEventsDays = 0         # delete events older than this; 0 = keep them all
# person = "jo"            # who you are in the records; default: your user name on this machine
defaultAgent = "claude"
directories = []           # directories listed as contexts; any existing directory works without being listed
checkIntervalSeconds = 30  # how often a condition tasks wait on is checked, unless its plugin says otherwise
passEnv = []               # environment variables of the server that agents get besides PATH, HOME and the like, e.g. ["ANTHROPIC_API_KEY"]
publicUrls = []            # addresses under which a proxy or tunnel makes the server reachable, e.g. ["https://tjorch.example.com"]
plugins = []               # npm packages or paths (relative to this directory) of tjorch plugins

# An account at a provider. Agents name theirs with \`account = "…"\`; without it, it is the agent's name.
# [accounts.claude]
# parallel = 2             # turns running on it at the same time
# reserve = 0.2            # agents leave this share of its quota to you
# env = { CLAUDE_CONFIG_DIR = "/home/me/.claude-work" }

# An agent is a program. "claude" and "codex" have adapters: tjorch resumes their sessions, reads their
# output and lets you take a session over in a terminal. Any other CLI works with the generic adapter:
# it gets the brief on stdin (or in place of {prompt}) and ends its turn by running \`tjorch turn …\`.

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
  const raw = parse(readFileSync(file, "utf8")) as Partial<Config>;
  const agents = raw.agents ?? {};
  for (const [name, agent] of Object.entries(agents)) {
    if (typeof agent.command !== "string" || !agent.command) throw new Error(`config.toml: agents.${name}.command is missing`);
  }
  const limit = (value: number | null | undefined, fallback: number | null) => (value === undefined ? fallback : value === 0 ? null : value);
  return {
    port: raw.port ?? 4580,
    host: raw.host ?? "127.0.0.1",
    maxParallel: raw.maxParallel ?? 2,
    accounts: raw.accounts ?? {},
    turnBudget: limit(raw.turnBudget, 50),
    tokenBudget: limit(raw.tokenBudget, null),
    resumeWithinMinutes: raw.resumeWithinMinutes ?? 30,
    resumeBelowTokens: raw.resumeBelowTokens ?? 60_000,
    person: raw.person,
    holdSeconds: raw.holdSeconds ?? 8,
    neverByRule: raw.neverByRule ?? [],
    waitHours: raw.waitHours ?? 24,
    personWaitHours: raw.personWaitHours ?? 168,
    keepEventsDays: limit(raw.keepEventsDays, null),
    directories: raw.directories ?? [],
    checkIntervalSeconds: raw.checkIntervalSeconds ?? 30,
    defaultAgent: raw.defaultAgent ?? Object.keys(agents)[0] ?? "claude",
    agents,
    passEnv: raw.passEnv ?? [],
    publicUrls: raw.publicUrls ?? [],
    plugins: raw.plugins ?? [],
    plugin: raw.plugin ?? {},
  };
}
