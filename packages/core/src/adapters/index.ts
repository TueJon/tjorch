import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { genericAdapter } from "./generic.js";
import type { AgentAdapter, AgentConfig } from "./types.js";

export { claudeAdapter, codexAdapter, genericAdapter };
export type { AgentAdapter, AgentConfig, EntryBody, Headless, OutputParser, Quota } from "./types.js";

const ADAPTERS: Record<string, AgentAdapter> = { generic: genericAdapter, claude: claudeAdapter, codex: codexAdapter };

/** The adapter an agent is configured with; null for a name tjorch does not know. */
export const adapterOf = (config: AgentConfig): AgentAdapter | null => ADAPTERS[config.adapter ?? "generic"] ?? null;
