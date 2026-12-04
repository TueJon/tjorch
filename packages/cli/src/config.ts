import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import type { AgentConfig } from "@tjorch/core";

export interface Config {
  port: number;
  host: string;
  maxParallel: number;
  turnBudget: number;
  defaultAgent: string;
  agents: Record<string, AgentConfig>;
  plugins: string[];
  plugin: Record<string, Record<string, unknown>>;
}

const DEFAULT_CONFIG = `# tjorch configuration

port = 4580
host = "127.0.0.1"
maxParallel = 2        # turns running at the same time
turnBudget = 50        # turns a task may use before it is handed back to you
defaultAgent = "claude"
plugins = []           # npm packages or paths (relative to this directory) of tjorch plugins

# An agent is a program. It receives the turn brief on stdin, or in place of {prompt}.
# It ends its turn by running \`tjorch turn …\` (see the brief). Any CLI that can run
# shell commands works.

[agents.claude]
command = "claude"
args = ["-p", "--dangerously-skip-permissions"]

[agents.codex]
command = "codex"
args = ["exec", "--dangerously-bypass-approvals-and-sandbox", "-"]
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
  return {
    port: raw.port ?? 4580,
    host: raw.host ?? "127.0.0.1",
    maxParallel: raw.maxParallel ?? 2,
    turnBudget: raw.turnBudget ?? 50,
    defaultAgent: raw.defaultAgent ?? Object.keys(agents)[0] ?? "claude",
    agents,
    plugins: raw.plugins ?? [],
    plugin: raw.plugin ?? {},
  };
}
