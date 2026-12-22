import type { Usage } from "../types.js";
import { jsonLine, plain, toolText, type AgentAdapter, type EntryBody, type OutputParser } from "./types.js";

interface Totals {
  input: number;
  cached: number;
  output: number;
}

/**
 * Codex with `exec --json`: one JSON event per line. `thread.started` names the session, completed
 * items carry messages, commands and file changes, and `turn.completed` carries the usage.
 *
 * Codex reports usage as a running total of the thread. The adapter keeps the last total with the
 * session and stores the difference, so a resumed turn is not charged for the turns before it.
 */
export const codexAdapter: AgentAdapter = {
  id: "codex",
  headless: (config, brief, resume) => ({
    args: resume ? ["exec", "resume", "--json", ...(config.args ?? []), resume, "-"] : ["exec", "--json", ...(config.args ?? []), "-"],
    stdin: brief,
  }),
  // Without --no-daemon the shared background server keeps the session open, and the next headless
  // turn fails with "already has an active writer".
  terminal: (config, nativeId) => ["resume", "--no-daemon", ...(config.terminalArgs ?? []), nativeId],
  parser: (previousTotals) => new CodexParser(isTotals(previousTotals) ? previousTotals : { input: 0, cached: 0, output: 0 }),
};

const isTotals = (value: unknown): value is Totals => typeof value === "object" && value !== null && ["input", "cached", "output"].every((k) => typeof (value as Record<string, unknown>)[k] === "number");

class CodexParser implements OutputParser {
  nativeId: string | null = null;
  private totals: Totals | null = null;

  constructor(private readonly before: Totals) {}

  line(text: string, stream: "stdout" | "stderr"): EntryBody[] {
    const event = stream === "stdout" ? jsonLine(text) : null;
    if (!event) return plain(text, stream);
    switch (event.type) {
      case "thread.started":
        if (typeof event.thread_id === "string") this.nativeId = event.thread_id;
        return [];
      case "item.completed":
        return item(event.item ?? {});
      case "turn.completed": {
        const u = event.usage ?? {};
        this.totals = { input: u.input_tokens ?? 0, cached: u.cached_input_tokens ?? 0, output: u.output_tokens ?? 0 };
        return [{ type: "usage", usage: this.usage()! }];
      }
      case "turn.failed":
        return [{ type: "error", text: String(event.error?.message ?? "the turn failed") }];
      case "error":
        return [{ type: "error", text: String(event.message ?? "error") }];
      default:
        return [];
    }
  }

  private usage(): Usage | null {
    if (!this.totals) return null;
    // A total below the last one means the thread started counting again; then the total is the turn.
    const since = (now: number, before: number) => (now >= before ? now - before : now);
    const inputTokens = since(this.totals.input, this.before.input);
    const outputTokens = since(this.totals.output, this.before.output);
    // Codex does not report the context size. The turn's input plus output is an upper bound: no
    // single request of the turn was larger. Too high is the safe side; it only means a fresh start.
    return { inputTokens, cachedTokens: Math.min(inputTokens, since(this.totals.cached, this.before.cached)), outputTokens, contextTokens: inputTokens + outputTokens };
  }

  finish() {
    return { usage: this.usage(), nativeTotals: this.totals ?? undefined };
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
