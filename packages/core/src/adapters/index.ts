import { acpAdapter } from "./acp.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { genericAdapter } from "./generic.js";
import { opencodeAdapter } from "./opencode.js";
import { CommandError } from "../types.js";
import type { AgentAdapter, AgentConfig } from "./types.js";

export { acpAdapter, claudeAdapter, codexAdapter, genericAdapter, opencodeAdapter };
export type { AccountInquiry, AccountReading, AgentAdapter, AgentConfig, EntryBody, Headless, OutputParser, ParsedTurn } from "./types.js";

const ADAPTERS: Record<string, AgentAdapter> = { generic: genericAdapter, claude: claudeAdapter, codex: codexAdapter, opencode: opencodeAdapter, acp: acpAdapter };

/** The adapter an agent is configured with; null for a name tjorch does not know. */
export const adapterOf = (config: AgentConfig): AgentAdapter | null => ADAPTERS[config.adapter ?? "generic"] ?? null;

/** Refuses an agent nobody configured, and a model for an agent that cannot be told one. */
export function checkAgent(agents: Record<string, AgentConfig>, agent: string, model: string | null = null): void {
  const config = agents[agent];
  if (!config) throw new CommandError("invalid_input", `no agent named "${agent}"; configured: ${Object.keys(agents).join(", ") || "none"}`);
  if (model && !adapterOf(config)?.models) throw new CommandError("invalid_input", `the agent "${agent}" cannot be told which model to use`);
}

/** Whether a person can open a session of this agent in a terminal. */
export const opensTerminal = (config: AgentConfig): boolean => !!adapterOf(config)?.terminal?.(config, { nativeId: "", model: null });
