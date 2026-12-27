import type { AccountReading, Credits, Entry, Failure, Quota, Usage } from "@tjorch/core";

/** How an agent is configured. `adapter` chooses who builds its command line and reads its output. */
export interface AgentConfig {
  /** `claude`, `codex`, `opencode`, `acp` for any agent that speaks the Agent Client Protocol, or `generic` (default) for any other CLI. */
  adapter?: string;
  command: string;
  /** The OS user the agent runs as. Without one it is the runner's own user and can read all the runner can, beside a server the operator token included. See docs/separate-user.md. */
  user?: string;
  /** Extra arguments for a headless turn, e.g. the permission mode. */
  args?: string[];
  /** The model, unless a task names another. Belongs here, not into the arguments. */
  model?: string;
  /** Extra arguments when a person opens the session in a terminal. With the `acp` adapter all of them; `{session}` stands for the id of the session. */
  terminalArgs?: string[];
  /** What an agent of the `acp` adapter hears when it asks whether it may do something. Nobody is there to ask, so it is `reject` unless you say `allow`. */
  permissions?: "allow" | "reject";
  /** What tjorch cannot know about an agent that is not in its catalogue: what a person types to log in, and the arguments with which the program exits with 0 if somebody has, and with which it lists its models, one per line. */
  login?: string;
  loginCheck?: string[];
  listModels?: string[];
  /** Extra environment for the agent process. */
  env?: Record<string, string>;
  /** The accounts at the provider it can run on, each with limits and a quota it shares with other agents. Default: one with the agent's name. */
  accounts?: string[];
  /** These accounts keep their sessions in one place, so that one account can continue what another began. */
  sharedSessions?: boolean;
  /** A turn that prints nothing, or nothing but errors, for this long is reported, and ended as failed. Defaults 15 and 30. */
  silenceWarnMinutes?: number;
  silenceStopMinutes?: number;
  /** A turn is ended as failed after this long, however busy it is. Default 24 hours. */
  timeoutMinutes?: number;
}

/** An entry as the parser produces it; the runner numbers and dates it. */
export type EntryBody = Entry extends infer E ? (E extends unknown ? Omit<E, "seq" | "at"> : never) : never;

/** Reads the output of one turn, line by line. It may throw on a line it cannot read; the turn goes on. */
export interface OutputParser {
  line(text: string, stream: "stdout" | "stderr"): EntryBody[];
  /** What it does comes on stdout. Whatever it prints on stderr is a log, and no sign that it gets on. */
  readonly logsApart?: boolean;
  /** The id the CLI gave its conversation, as soon as a line carried it. */
  nativeId: string | null;
  /** Looks up what the output does not say, where the CLI keeps it elsewhere. Called now and then, and at the end. */
  refresh?(): void;
  /** Tokens of the turn so far; null while nothing is known. */
  usage: Usage | null;
  /** Size of the session's context, from an agent that says it without the tokens of the turn. */
  contextTokens?: number | null;
  /** What the provider said about the account during this turn, with the time it was so. */
  quotas?: Quota[];
  credits?: Credits | null;
  /** Why the turn failed, in the agent CLI's own terms. */
  failure?: Failure;
  /**
   * For an agent that is talked to instead of given one text. Called when it has started; what is sent
   * goes to its stdin as a line, and `line` gets what it says.
   */
  talk?(send: (line: string) => void): void;
  /** A headless CLI reported successful completion and has not started work again. */
  completed?: boolean;
  /** Such an agent does not end by itself. This says that the conversation is over, and with which error; then the exit code has no meaning. */
  over?: { error: string | null } | null;
}

/** The turn whose output is read. */
export interface ParsedTurn {
  /** The native session id that is continued. */
  resume: string | null;
  /** The environment the agent gets; it says where the CLI keeps its files. */
  env: Record<string, string>;
  config?: AgentConfig;
  brief?: string;
  model?: string | null;
  /** Where the agent works. */
  cwd?: string;
}

export interface Headless {
  args: string[];
  /** Text for the agent's stdin, or null when the brief is part of `args`. */
  stdin: string | null;
}

/** A conversation in which a program says how much of its account is used, without a turn. It is over when `line` returns that, or throws. */
export interface AccountInquiry {
  args: string[];
  /** The first thing to say. */
  begin: string;
  line(text: string, send: (line: string) => void): AccountReading | null;
}

/** Knows one agent CLI: how to start and resume it, and what its output means. */
export interface AgentAdapter {
  id: string;
  /** Whether the CLI can be told which model to use. */
  models: boolean;
  /** Arguments of a headless turn. `resume` is the native session id to continue, or null for a fresh start. */
  headless(config: AgentConfig, turn: { brief: string; resume: string | null; model: string | null }): Headless;
  parser(turn: ParsedTurn): OutputParser;
  /** Asks the program about its account. Only where the provider documents a way that uses nothing up. */
  inquire?(): AccountInquiry;
  /** Arguments that open the session for a person. Absent, or null, when the CLI has no such thing. */
  terminal?(config: AgentConfig, session: { nativeId: string; model: string | null }): string[] | null;
}

/** `--model <name>`, understood by both Claude Code and Codex. */
export const modelArgs = (model: string | null): string[] => (model === null ? [] : ["--model", model]);

/** HTTP statuses with which a provider refuses an account: the login, the bill, the permission. */
export const REFUSED = [401, 402, 403];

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

/** An ISO time from the seconds since 1970 a provider sent; null for anything that is no such time. */
export function fromSeconds(value: unknown): string | null {
  const date = new Date(typeof value === "number" ? value * 1000 : NaN);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const clip = (text: string, max = 8000) => (text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text);

/** Output that is not part of the protocol (warnings, stderr) is kept as plain text. */
export const plain = (text: string, stream: "stdout" | "stderr"): EntryBody[] => (text.trim() ? [{ type: "text", text: clip(text), ...(stream === "stderr" ? { stream } : {}) }] : []);

/**
 * What was taken out of a text and what was put in, as lines with `-` and `+`. What is the same at both ends stands around
 * it, three lines at most. Undefined if the agent did not say what is there now.
 */
export function diffOf(before: unknown, after: unknown): string | undefined {
  if (typeof after !== "string") return undefined;
  const old = typeof before === "string" && before ? before.replace(/\n$/, "").split("\n") : [];
  const now = after ? after.replace(/\n$/, "").split("\n") : [];
  let start = 0;
  let end = 0;
  while (start < Math.min(old.length, now.length) && old[start] === now[start]) start++;
  while (end < Math.min(old.length, now.length) - start && old.at(-1 - end) === now.at(-1 - end)) end++;
  const lines = [
    ...now.slice(Math.max(0, start - 3), start).map((l) => ` ${l}`),
    ...old.slice(start, old.length - end).map((l) => `-${l}`),
    ...now.slice(start, now.length - end).map((l) => `+${l}`),
    ...now.slice(now.length - end).slice(0, 3).map((l) => ` ${l}`),
  ];
  return clip(lines.join("\n"));
}

/** Tool output as text, shortened: the full output lives in the agent's own transcript. */
export function toolText(content: unknown): string {
  if (typeof content === "string") return clip(content);
  if (Array.isArray(content)) return clip(content.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : JSON.stringify(part))).join("\n"));
  return clip(JSON.stringify(content ?? ""));
}
