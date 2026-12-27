import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AccountReading, Credits, Failure, Quota, Usage } from "@tjorch/core";
import { fromSeconds, jsonLine, modelArgs, plain, toolText, type AccountInquiry, type AgentAdapter, type EntryBody, type OutputParser } from "./types.js";

interface Tokens {
  input_tokens: number;
  cached_input_tokens?: number;
  output_tokens: number;
}

/**
 * Codex with `exec --json`: one JSON event per line. `thread.started` names the session, completed
 * items carry messages, commands and file changes, and `turn.completed` carries the usage.
 *
 * The usage is a running total of the thread, so the total from before the turn is taken off. That
 * total, the size of the context and the state of the quota are in the thread's own session file.
 */
export const codexAdapter: AgentAdapter = {
  id: "codex",
  models: true,
  headless: (config, { brief, resume, model }) => ({
    args: ["exec", ...(resume ? ["resume"] : []), "--json", ...modelArgs(model), ...(config.args ?? []), ...(resume ? [resume] : []), "-"],
    stdin: brief,
  }),
  // Without --no-daemon the shared background server keeps the session open, and the next headless
  // turn fails with "already has an active writer".
  terminal: (config, { nativeId, model }) => ["resume", "--no-daemon", ...modelArgs(model), ...(config.terminalArgs ?? []), nativeId],
  inquire,
  parser: ({ resume, env }) => new CodexParser(resume, env.CODEX_HOME ?? join(env.HOME ?? homedir(), ".codex")),
};

// `exec --json` gives an error as a sentence only. These are the CLI's own fixed sentences.
const QUOTA = /hit your usage limit/i;
const REFUSED = /refresh token|401 unauthorized|402 payment required/i;
/** Without a login it prints no event at all, only this on stderr. */
const LOGGED_OUT = /^Error: Not logged in/;
const TRANSIENT = /stream disconnected|at capacity|high demand|exceeded retry limit|error sending request|unexpected status 5\d\d/i;

class CodexParser implements OutputParser {
  readonly logsApart = true;
  nativeId: string | null = null;
  quotas: Quota[] = [];
  credits: Credits | null = null;
  failure: Failure | undefined;
  completed = false;
  private readonly before: Tokens | null;
  /** When the thread last said something before this turn. That was about the account it ran on then. */
  private readonly saidBefore: string | null;
  private total: Tokens | null = null;
  private context: number | null = null;

  constructor(resume: string | null, private readonly home: string) {
    // What the thread had used before this turn, a person's work in the terminal included.
    const session = resume ? readSession(home, resume) : null;
    this.before = resume ? (session?.total ?? null) : { input_tokens: 0, output_tokens: 0 };
    this.saidBefore = session?.at ?? null;
  }

  /** Unknown, not zero, when the thread's total from before the turn is unknown. */
  get usage(): Usage | null {
    if (!this.total || !this.before) return null;
    const since = (key: keyof Tokens) => Math.max(0, (this.total![key] ?? 0) - (this.before![key] ?? 0));
    return { inputTokens: since("input_tokens"), cachedTokens: since("cached_input_tokens"), outputTokens: since("output_tokens"), contextTokens: this.context };
  }

  refresh(): void {
    const session = this.nativeId ? readSession(this.home, this.nativeId) : null;
    if (!session) return;
    if (!this.total || session.total.input_tokens > this.total.input_tokens) this.total = session.total;
    this.context = session.context;
    if (session.at === this.saidBefore) return;
    this.quotas = session.quotas;
    this.credits = session.credits;
    if (this.failure?.kind === "quota") this.failure = { kind: "quota", resetAt: lastReset(session.quotas) };
  }

  line(text: string, stream: "stdout" | "stderr"): EntryBody[] {
    const event = stream === "stdout" ? jsonLine(text) : null;
    if (!event && LOGGED_OUT.test(text)) return (this.failure = { kind: "account" }), [{ type: "error", text }];
    if (!event) return plain(text, stream);
    switch (event.type) {
      case "thread.started":
        if (typeof event.thread_id === "string") this.nativeId = event.thread_id;
        return [];
      case "item.completed":
        return item(event.item ?? {});
      case "turn.started":
        this.completed = false;
        return [];
      case "turn.completed":
        this.completed = true;
        this.failure = undefined;
        if (event.usage) this.total = event.usage;
        this.refresh();
        return this.usage ? [{ type: "usage", usage: this.usage }] : [];
      case "turn.failed":
        return this.failed(String(event.error?.message ?? "the turn failed"));
      case "error":
        return this.failed(String(event.message ?? "error"));
      default:
        return [];
    }
  }

  private failed(message: string): EntryBody[] {
    this.completed = false;
    if (QUOTA.test(message)) this.failure = { kind: "quota", resetAt: null };
    else if (REFUSED.test(message)) this.failure = { kind: "account" };
    else if (TRANSIENT.test(message)) this.failure ??= { kind: "transient" };
    return [{ type: "error", text: message }];
  }
}

function item(item: Record<string, any>): EntryBody[] {
  switch (item.type) {
    case "agent_message":
      return item.text?.trim() ? [{ type: "text", text: item.text }] : [];
    case "command_execution":
      return [{ type: "tool", name: "shell", input: withoutShell(item.command), output: toolText(item.aggregated_output ?? ""), ok: item.exit_code === 0 }];
    case "file_change":
      return [{ type: "patch", files: (item.changes ?? []).map((c: Record<string, unknown>) => ({ path: String(c.path ?? ""), change: String(c.kind ?? "update") })) }];
    case "mcp_tool_call":
      return [{ type: "tool", name: `${item.server}.${item.tool}`, input: item.arguments, output: toolText(item.result ?? item.error ?? ""), ok: item.status !== "failed" }];
    case "error":
      return [{ type: "error", text: String(item.message ?? "error") }];
    default:
      return [];
  }
}

/** Some models have a limit of their own beside the account's. */
function windowName(limit: unknown, minutes: unknown, name: string): string {
  const length = typeof minutes === "number" ? (minutes % 1440 ? `${minutes / 60}h` : `${minutes / 1440}d`) : name;
  return limit && limit !== "codex" ? `${limit} ${length}` : length;
}

/** The balance comes as a text. */
function creditsOf(has: unknown, credits: { unlimited?: unknown; balance?: unknown } | null | undefined, seenAt: string): Credits | null {
  if (typeof has !== "boolean") return null;
  const balance = has ? parseFloat(String(credits?.balance)) : 0;
  return { balance: Number.isNaN(balance) ? null : balance, unlimited: credits?.unlimited === true, seenAt };
}

/** `codex app-server` speaks JSON-RPC over stdin and stdout, and `account/rateLimits/read` asks no model. See https://learn.chatgpt.com/docs/app-server. */
function inquire(): AccountInquiry {
  return {
    args: ["app-server"],
    begin: JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "tjorch", title: "tjorch", version: "1" } } }),
    line(text, send): AccountReading | null {
      const { id, error, result } = jsonLine(text) ?? {};
      if (error) throw new Error(String(error.message ?? "it refused to say"));
      if (id === 1) (send(JSON.stringify({ method: "initialized" })), send(JSON.stringify({ id: 2, method: "account/rateLimits/read" })));
      if (id !== 2) return null;
      const seenAt = new Date().toISOString();
      const limits = result?.rateLimits;
      return {
        quotas: (["primary", "secondary"] as const).flatMap((name): Quota[] => {
          const w = limits?.[name];
          return typeof w?.usedPercent === "number" ? [{ window: windowName(limits.limitId, w.windowDurationMins, name), used: w.usedPercent / 100, resetAt: fromSeconds(w.resetsAt), seenAt }] : [];
        }),
        credits: creditsOf(limits?.credits?.hasCredits, limits?.credits, seenAt),
      };
    },
  };
}

/** When a spent quota can be used again: when the last of its spent windows starts anew. */
function lastReset(quotas: Quota[]): string | null {
  const spent = quotas.filter((q) => q.used >= 1);
  const resets = (spent.length ? spent : quotas).flatMap((q) => q.resetAt ?? []);
  return resets.sort().at(-1) ?? null;
}

const TAIL = 512 * 1024;

/** Null also when the files belong to another user, who does not let the server read them. */
function readSession(home: string, threadId: string): ReturnType<typeof readSessionFile> {
  try {
    return readSessionFile(home, threadId);
  } catch {
    return null;
  }
}

/** The last token count in a thread's session file: when it was, what the thread has used, its context, the account. */
function readSessionFile(home: string, threadId: string): { at: string; total: Tokens; context: number; quotas: Quota[]; credits: Credits | null } | null {
  const file = sessionFile(home, threadId);
  if (!file) return null;
  const fd = openSync(file, "r");
  let text: string;
  try {
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, TAIL));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    text = buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
  for (const line of text.split("\n").reverse()) {
    if (!line.includes('"token_count"')) continue;
    const { timestamp, payload } = jsonLine(line) ?? {};
    const { info, rate_limits: limits } = payload ?? {};
    if (!info?.total_token_usage || !info.last_token_usage) continue;
    const at = String(timestamp ?? new Date().toISOString());
    return {
      at,
      total: info.total_token_usage,
      context: (info.last_token_usage.input_tokens ?? 0) + (info.last_token_usage.output_tokens ?? 0),
      quotas: (["primary", "secondary"] as const).flatMap((name): Quota[] => {
        const w = limits?.[name];
        if (typeof w?.used_percent !== "number") return [];
        return [{ window: windowName(limits.limit_id, w.window_minutes, name), used: w.used_percent / 100, resetAt: fromSeconds(w.resets_at), seenAt: at }];
      }),
      credits: creditsOf(limits?.credits?.has_credits, limits?.credits, at),
    };
  }
  return null;
}

/**
 * `<home>/sessions/<year>/<month>/<day>/rollout-<time>-<thread id>.jsonl`, by the local day on which
 * the thread began. A thread id is a UUIDv7: its first 48 bits are that moment.
 */
function sessionFile(home: string, threadId: string): string | null {
  const began = parseInt(threadId.replaceAll("-", "").slice(0, 12), 16);
  if (Number.isNaN(began)) return null;
  for (const days of [0, -1, 1]) {
    const day = new Date(began + days * 86_400_000);
    const dir = join(home, "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
    const name = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith(`${threadId}.jsonl`)) : undefined;
    if (name) return join(dir, name);
  }
  return null;
}

/** `/bin/bash -lc 'npm test'` is `npm test`: Codex runs every command through a shell and names that as well. */
function withoutShell(command: string): string {
  const quoted = /^(?:\/\S+\/)?(?:ba|z|da)?sh -l?c (?=\S)(.+)$/s.exec(command)?.[1];
  if (quoted === undefined) return command;
  // Only what is one word for the shell, and the same whoever reads it, stands for the command.
  const parts = [...quoted.matchAll(/'([^']*)'|"((?:[^"\\$`]|\\.)*)"|\\(.)|([^\s'"\\$`;&|<>()]+)/gsy)];
  if (parts.reduce((length, [part]) => length + part.length, 0) !== quoted.length) return command;
  return parts.map(([, single, double, escaped, bare]) => single ?? double?.replace(/\\([\\"$`])/g, "$1") ?? escaped ?? bare).join("");
}
