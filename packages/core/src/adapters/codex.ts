import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Failure, Usage } from "../types.js";
import { fromSeconds, jsonLine, modelArgs, plain, toolText, type AgentAdapter, type EntryBody, type OutputParser, type Quota } from "./types.js";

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
  parser: ({ resume, env }) => new CodexParser(resume, env.CODEX_HOME ?? join(env.HOME ?? homedir(), ".codex")),
};

// `exec --json` gives an error as a sentence only. These are the CLI's own fixed sentences.
const QUOTA = /hit your usage limit/i;
const TRANSIENT = /stream disconnected|at capacity|high demand|exceeded retry limit|error sending request|unexpected status 5\d\d/i;

class CodexParser implements OutputParser {
  nativeId: string | null = null;
  quota: Quota | null = null;
  failure: Failure | undefined;
  private readonly before: Tokens | null;
  private total: Tokens | null = null;
  private context: number | null = null;

  constructor(resume: string | null, private readonly home: string) {
    // What the thread had used before this turn, a person's work in the terminal included.
    this.before = resume ? (readSession(home, resume)?.total ?? null) : { input_tokens: 0, output_tokens: 0 };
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
    this.quota = session.quota;
    if (this.failure?.kind === "quota") this.failure = { kind: "quota", resetAt: session.quota?.resetAt ?? null };
  }

  line(text: string, stream: "stdout" | "stderr"): EntryBody[] {
    const event = stream === "stdout" ? jsonLine(text) : null;
    if (!event) return plain(text, stream);
    switch (event.type) {
      case "thread.started":
        if (typeof event.thread_id === "string") this.nativeId = event.thread_id;
        return [];
      case "item.completed":
        return item(event.item ?? {});
      case "turn.completed":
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
    if (QUOTA.test(message)) this.failure = { kind: "quota", resetAt: null };
    else if (TRANSIENT.test(message)) this.failure ??= { kind: "transient" };
    return [{ type: "error", text: message }];
  }
}

function item(item: Record<string, any>): EntryBody[] {
  switch (item.type) {
    case "agent_message":
      return item.text?.trim() ? [{ type: "text", text: item.text }] : [];
    case "command_execution":
      return [{ type: "tool", name: "shell", input: item.command, output: toolText(item.aggregated_output ?? ""), ok: item.exit_code === 0 }];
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

const TAIL = 512 * 1024;

/** The last token count in a thread's session file: what the thread has used, its context, the quota. */
function readSession(home: string, threadId: string): { total: Tokens; context: number; quota: Quota | null } | null {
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
    const { info, rate_limits: limits } = jsonLine(line)?.payload ?? {};
    if (!info?.total_token_usage || !info.last_token_usage) continue;
    const windows = [limits?.primary, limits?.secondary].filter((w) => typeof w?.used_percent === "number").sort((a, b) => b.used_percent - a.used_percent);
    return {
      total: info.total_token_usage,
      context: (info.last_token_usage.input_tokens ?? 0) + (info.last_token_usage.output_tokens ?? 0),
      quota: windows.length ? { used: windows[0].used_percent / 100, resetAt: fromSeconds(windows[0].resets_at) } : null,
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
