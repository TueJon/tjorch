import type { Entry, Failure, Usage } from "../types.js";

/** How an agent is configured. `adapter` chooses who builds its command line and reads its output. */
export interface AgentConfig {
  /** `claude`, `codex`, or `generic` (default) for any other CLI. */
  adapter?: string;
  command: string;
  /** Extra arguments for a headless turn, e.g. the model or the permission mode. */
  args?: string[];
  /** Extra arguments when a person opens the session in a terminal. */
  terminalArgs?: string[];
  /** Extra environment for the agent process. */
  env?: Record<string, string>;
  /** Agents with the same account share one limit of parallel turns. Default: the agent's name. */
  account?: string;
  /** The turn is ended as failed after this long. Default 120. */
  timeoutMinutes?: number;
}

/** An entry as the parser produces it; the runner numbers and dates it. */
export type EntryBody = Entry extends infer E ? (E extends unknown ? Omit<E, "seq" | "at"> : never) : never;

/** Reads the output of one turn, line by line. */
export interface OutputParser {
  line(text: string, stream: "stdout" | "stderr"): EntryBody[];
  /** The id the CLI gave its conversation, as soon as a line carried it. */
  nativeId: string | null;
  /** Called once when the process is gone. */
  finish(): { usage: Usage | null; nativeTotals?: unknown; failure?: Failure };
}

export interface Headless {
  args: string[];
  /** Text for the agent's stdin, or null when the brief is part of `args`. */
  stdin: string | null;
}

/** Knows one agent CLI: how to start and resume it, and what its output means. */
export interface AgentAdapter {
  id: string;
  /** Arguments of a headless turn. `resume` is the native session id to continue, or null for a fresh start. */
  headless(config: AgentConfig, brief: string, resume: string | null): Headless;
  /** `previousTotals` is what `finish` returned as `nativeTotals` for the last turn of the resumed session. */
  parser(previousTotals: unknown): OutputParser;
  /** Arguments that open the session for a person. Absent when the CLI has no such thing. */
  terminal?(config: AgentConfig, nativeId: string): string[];
}

export const NO_USAGE: Usage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, contextTokens: null };

/** Parses a line of JSON output; null for anything that is not a JSON object. */
export function jsonLine(text: string): Record<string, any> | null {
  if (!text.startsWith("{")) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === "object" ? (value as Record<string, any>) : null;
  } catch {
    return null;
  }
}

/** Output that is not part of the protocol (warnings, stderr) is kept as plain text. */
export const plain = (text: string, stream: "stdout" | "stderr"): EntryBody[] => (text.trim() ? [{ type: "text", text, ...(stream === "stderr" ? { stream } : {}) }] : []);

const clip = (text: string, max = 8000) => (text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text);

/** Tool output as text, shortened: the full output lives in the agent's own transcript. */
export function toolText(content: unknown): string {
  if (typeof content === "string") return clip(content);
  if (Array.isArray(content)) return clip(content.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : JSON.stringify(part))).join("\n"));
  return clip(JSON.stringify(content ?? ""));
}
