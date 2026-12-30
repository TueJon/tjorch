import type { Failure, Quota, Usage } from "@tjorch/core";
import { diffOf, fromSeconds, jsonLine, modelArgs, plain, REFUSED, toolText, type AgentAdapter, type EntryBody, type OutputParser } from "./types.js";

const EDITING = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

type Tokens = Record<string, number> | undefined;
/** A refusal without a status of its own, or by the CLI itself when nobody is logged in. */
const REFUSED_TEXT = /credit balance is too low|run \/login/i;
/** Input tokens of one request as Claude reports them: uncached, written to the cache and read from it. */
const inputOf = (u: Tokens) => (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);

/**
 * Claude Code in print mode with `--output-format stream-json`: one JSON object per line.
 * `system/init` names the session, `assistant` and `user` carry text, tool calls and their results,
 * and a `result` carries the usage summed over the requests since the one before it. There is usually one;
 * when work in the background ends after it, the CLI goes on and prints another.
 */
export const claudeAdapter: AgentAdapter = {
  id: "claude",
  models: true,
  headless: (config, { brief, resume, model }) => ({
    args: ["-p", "--output-format", "stream-json", "--verbose", ...modelArgs(model), ...(config.args ?? []), ...(resume ? ["--resume", resume] : [])],
    stdin: brief,
  }),
  terminal: (config, { nativeId, model }) => [...modelArgs(model), ...(config.terminalArgs ?? []), "--resume", nativeId],
  parser: () => new ClaudeParser(),
};

class ClaudeParser implements OutputParser {
  readonly logsApart = true;
  nativeId: string | null = null;
  quotas: Quota[] = [];
  failure: Failure | undefined;
  completed = false;
  /** The calls whose result has not come yet. */
  private calls = new Map<string, { name: string; input: any }>();
  /** What the results have said. */
  private totals: Tokens[] = [];
  /** Usage per request since the last result. One request can arrive in several messages, each repeating its usage. */
  private requests = new Map<string, Tokens>();
  private context: number | null = null;

  /** What was reported as a total, and the requests no total has come for: the turn was cut off, or still runs. */
  get usage(): Usage | null {
    const parts = [...this.totals, ...this.requests.values()];
    if (!parts.length) return null;
    const sum = (of: (u: Tokens) => number) => parts.reduce((n, u) => n + of(u), 0);
    return { inputTokens: sum(inputOf), cachedTokens: sum((u) => u?.cache_read_input_tokens ?? 0), outputTokens: sum((u) => u?.output_tokens ?? 0), contextTokens: this.context };
  }

  line(text: string, stream: "stdout" | "stderr"): EntryBody[] {
    const msg = stream === "stdout" ? jsonLine(text) : null;
    if (!msg) return plain(text, stream);
    if (typeof msg.session_id === "string" && this.nativeId === null) this.nativeId = msg.session_id;
    switch (msg.type) {
      case "assistant": {
        this.completed = false;
        if (msg.message?.usage) {
          this.requests.set(String(msg.message.id ?? this.requests.size), msg.message.usage);
          // The last request's input plus its answer is what the session holds afterwards. A subagent has its own context.
          if (!msg.parent_tool_use_id) this.context = inputOf(msg.message.usage) + (msg.message.usage.output_tokens ?? 0);
        }
        return this.content(msg.message?.content);
      }
      case "user":
        this.completed = false;
        return this.content(msg.message?.content);
      case "system":
        return msg.subtype === "api_retry" ? [{ type: "error", text: `trying again: ${msg.error ?? "the provider did not answer"}${msg.error_status ? ` (HTTP ${msg.error_status})` : ""}` }] : [];
      case "rate_limit_event":
        this.rateLimit(msg.rate_limit_info);
        return [];
      case "result": {
        this.completed = msg.subtype === "success" && msg.is_error === false;
        if (msg.usage) (this.totals.push(msg.usage), this.requests.clear());
        const usage: EntryBody[] = this.usage ? [{ type: "usage", usage: this.usage }] : [];
        if (!msg.is_error) {
          // The CLI may go on after a rejected request (another model, paid overage). It succeeded; nothing failed.
          this.failure = undefined;
          return usage;
        }
        // A status of 5xx, or a 429 without a spent quota, is the provider's trouble and passes.
        const { api_error_status: status } = msg;
        if (REFUSED.includes(status) || REFUSED_TEXT.test(String(msg.result))) this.failure ??= { kind: "account" };
        else if (typeof status === "number" && (status >= 500 || status === 429)) this.failure ??= { kind: "transient" };
        return [{ type: "error", text: String(msg.result || msg.subtype || "the agent reported an error") }, ...usage];
      }
      default:
        return [];
    }
  }

  private rateLimit(info: Record<string, any> | undefined): void {
    const seenAt = new Date().toISOString();
    const windows = Object.entries((info?.unifiedWindows ?? {}) as Record<string, { utilization?: number; resetsAt?: number }>);
    const quotas = windows.flatMap(([window, w]): Quota[] => (typeof w?.utilization === "number" ? [{ window, used: w.utilization, resetAt: fromSeconds(w.resetsAt), seenAt }] : []));
    if (quotas.length) this.quotas = quotas;
    if (info?.status !== "rejected") return;
    const resetAt = fromSeconds(info.resetsAt);
    this.failure = { kind: "quota", resetAt };
    const window = String(info.rateLimitType ?? "quota");
    this.quotas = [...this.quotas.filter((q) => q.window !== window), { window, used: 1, resetAt, seenAt }].sort((x, y) => (x.window < y.window ? -1 : 1));
  }

  private content(content: unknown): EntryBody[] {
    if (!Array.isArray(content)) return [];
    const entries: EntryBody[] = [];
    for (const part of content as Array<Record<string, any> | null>) {
      if (part?.type === "text" && part.text?.trim()) entries.push({ type: "text", text: part.text });
      else if (part?.type === "tool_use") {
        this.calls.set(part.id, { name: part.name, input: part.input });
        // A file is changed once the result says so.
        if (!EDITING.has(part.name)) entries.push({ type: "tool", name: part.name, call: part.id, input: part.input });
      } else if (part?.type === "tool_result") {
        const { tool_use_id: call } = part;
        const { name = "tool", input } = this.calls.get(call) ?? {};
        const ok = part.is_error !== true;
        this.calls.delete(call);
        if (!EDITING.has(name)) entries.push({ type: "tool", name, call, output: toolText(part.content), ok });
        else if (ok) entries.push({ type: "patch", files: [edited(name, input)] });
        else entries.push({ type: "tool", name, call, input: { file_path: pathOf(input) }, output: toolText(part.content), ok });
      }
    }
    return entries;
  }
}

const pathOf = (input: any) => String(input?.file_path ?? input?.notebook_path ?? "");
/** What a call that succeeded has changed. It tells of the places it changed, not of the whole file. */
function edited(name: string, input: any): { path: string; change: string; diff?: string } {
  const parts: any[] = input?.edits ?? [input];
  const diff = parts.map((e) => diffOf(e?.old_string, e?.new_string ?? e?.content ?? e?.new_source)).filter(Boolean).join("\n");
  return { path: pathOf(input), change: name === "Write" ? "write" : "edit", ...(diff ? { diff } : {}) };
}
