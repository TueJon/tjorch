import type { Failure, Usage } from "../types.js";
import { jsonLine, plain, toolText, type AgentAdapter, type EntryBody, type OutputParser } from "./types.js";

const EDITING = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** Input tokens of one request as Claude reports them: uncached, written to the cache and read from it. */
const inputOf = (u: Record<string, number> | undefined) => (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);

/**
 * Claude Code in print mode with `--output-format stream-json`: one JSON object per line.
 * `system/init` names the session, `assistant` and `user` carry text, tool calls and their results,
 * and the final `result` carries the usage summed over all requests of this invocation.
 */
export const claudeAdapter: AgentAdapter = {
  id: "claude",
  headless: (config, brief, resume) => ({
    args: ["-p", "--output-format", "stream-json", "--verbose", ...(config.args ?? []), ...(resume ? ["--resume", resume] : [])],
    stdin: brief,
  }),
  terminal: (config, nativeId) => [...(config.terminalArgs ?? []), "--resume", nativeId],
  parser: () => new ClaudeParser(),
};

class ClaudeParser implements OutputParser {
  nativeId: string | null = null;
  private tools = new Map<string, string>();
  private usage: Usage | null = null;
  private context: number | null = null;
  private failure: Failure | undefined;

  line(text: string, stream: "stdout" | "stderr"): EntryBody[] {
    const msg = stream === "stdout" ? jsonLine(text) : null;
    if (!msg) return plain(text, stream);
    if (typeof msg.session_id === "string" && this.nativeId === null) this.nativeId = msg.session_id;
    switch (msg.type) {
      case "assistant": {
        // The last request's input plus its answer is what the session holds afterwards.
        if (msg.message?.usage) this.context = inputOf(msg.message.usage) + (msg.message.usage.output_tokens ?? 0);
        return this.content(msg.message?.content);
      }
      case "user":
        return this.content(msg.message?.content);
      case "rate_limit_event": {
        const info = msg.rate_limit_info;
        if (info?.status === "rejected") this.failure = { kind: "quota", resetAt: typeof info.resetsAt === "number" ? new Date(info.resetsAt * 1000).toISOString() : null };
        return [];
      }
      case "result": {
        const u = msg.usage as Record<string, number> | undefined;
        this.usage = { inputTokens: inputOf(u), cachedTokens: u?.cache_read_input_tokens ?? 0, outputTokens: u?.output_tokens ?? 0, contextTokens: this.context };
        const entries: EntryBody[] = msg.is_error ? [{ type: "error", text: String(msg.result ?? msg.subtype ?? "the agent reported an error") }] : [];
        return [...entries, { type: "usage", usage: this.usage }];
      }
      default:
        return [];
    }
  }

  private content(content: unknown): EntryBody[] {
    if (!Array.isArray(content)) return [];
    const entries: EntryBody[] = [];
    for (const part of content as Array<Record<string, any>>) {
      if (part.type === "text" && part.text?.trim()) entries.push({ type: "text", text: part.text });
      else if (part.type === "tool_use") {
        this.tools.set(part.id, part.name);
        if (EDITING.has(part.name)) entries.push({ type: "patch", files: [{ path: String(part.input?.file_path ?? part.input?.notebook_path ?? ""), change: part.name === "Write" ? "write" : "edit" }] });
        else entries.push({ type: "tool", name: part.name, input: part.input });
      } else if (part.type === "tool_result") {
        entries.push({ type: "tool", name: this.tools.get(part.tool_use_id) ?? "tool", output: toolText(part.content), ok: part.is_error !== true });
      }
    }
    return entries;
  }

  finish() {
    return { usage: this.usage, failure: this.failure };
  }
}
