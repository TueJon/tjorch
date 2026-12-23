import type { KnownAgent } from "@tjorch/client";

/**
 * Agents tjorch knows how to run. One entry says everything there is to know: which adapter reads it, how
 * a person logs in, and how to find out whether somebody has. tjorch itself never logs in anywhere and never
 * looks at a login; it asks the program. docs/agents.md says which of this was tried and what the providers
 * allow. An agent that is not here needs the same few lines in config.toml.
 */
export const CATALOGUE: KnownAgent[] = [
  {
    name: "claude",
    title: "Claude Code",
    config: { adapter: "claude", command: "claude", args: ["--dangerously-skip-permissions"] },
    login: "claude auth login",
    loginCheck: ["auth", "status"],
    homeVariable: "CLAUDE_CONFIG_DIR",
    docs: "https://code.claude.com/docs/en/authentication",
  },
  {
    name: "codex",
    title: "Codex",
    config: { adapter: "codex", command: "codex", args: ["--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check"], terminalArgs: ["--dangerously-bypass-approvals-and-sandbox"] },
    login: "codex login",
    loginCheck: ["login", "status"],
    listModels: ["debug", "models"],
    homeVariable: "CODEX_HOME",
    docs: "https://learn.chatgpt.com/docs/auth",
  },
  {
    name: "opencode",
    title: "OpenCode",
    config: { adapter: "opencode", command: "opencode", args: ["--auto"], terminalArgs: ["--auto"] },
    login: "opencode auth login",
    loginCheck: ["auth", "list", "--standalone", "--format", "json"],
    listModels: ["models", "--standalone"],
    needs: { version: "OpenCode 2 (on npm: @opencode/cli)", args: ["run", "--help"], option: "--standalone" },
    homeVariable: "XDG_DATA_HOME",
    docs: "https://opencode.ai/docs/providers",
  },
  {
    name: "gemini",
    title: "Gemini CLI",
    config: { adapter: "acp", command: "gemini", args: ["--acp"], permissions: "allow" },
    login: "gemini",
    docs: "https://geminicli.com/docs/cli/acp-mode/",
  },
  {
    name: "kimi",
    title: "Kimi Code",
    config: { adapter: "acp", command: "kimi", args: ["acp"], permissions: "allow" },
    login: "kimi login",
    docs: "https://moonshotai.github.io/kimi-code/en/reference/kimi-acp.html",
  },
  {
    name: "copilot",
    title: "GitHub Copilot CLI",
    config: { adapter: "acp", command: "copilot", args: ["--acp"], permissions: "allow" },
    login: "copilot login",
    docs: "https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server",
  },
];
