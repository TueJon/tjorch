import type { Failure, Usage } from "@tjorch/core";
import { diffOf, jsonLine, modelArgs, plain, REFUSED, toolText, type AgentAdapter, type EntryBody, type OutputParser } from "./types.js";

/** `--standalone`: OpenCode otherwise hands the work to a background service, which outlives the turn and whose shell knows nothing of it. */
const ALONE = "--standalone";

/**
 * OpenCode with `run --format json`: one JSON event per line, each with the id of the session. A model is
 * named `provider/model`, so one agent reaches every provider OpenCode is logged in to.
 */
export const opencodeAdapter: AgentAdapter = {
  id: "opencode",
  models: true,
  headless: (config, { brief, resume, model }) => ({
    args: ["run", ALONE, "--format", "json", ...modelArgs(model), ...(config.args ?? []), ...(resume ? ["--session", resume] : [])],
    stdin: brief,
  }),
  // The interface takes no model; the session remembers its own.
  terminal: (config, { nativeId }) => [ALONE, ...(config.terminalArgs ?? []), "--session", nativeId],
  parser: () => new OpencodeParser(),
};

const EDITING = new Set(["write", "edit", "patch", "apply_patch", "multiedit"]);
/** OpenCode names the kind of an error. A spent quota says so, but not when it starts anew. */
const QUOTA = /^provider\.(quota|[a-z-]+-limit)$/;
const TRANSIENT = /^provider\.(rate-limit|transport|timeout|internal)$/;

class OpencodeParser implements OutputParser {
  readonly logsApart = true;
  nativeId: string | null = null;
  usage: Usage | null = null;
  failure: Failure | undefined;

  line(text: string, stream: "stdout" | "stderr"): EntryBody[] {
    const event = stream === "stdout" ? jsonLine(text) : null;
    if (!event) return plain(text, stream);
    if (typeof event.sessionID === "string") this.nativeId ??= event.sessionID;
    switch (event.type) {
      case "text":
        return event.part?.text?.trim() ? [{ type: "text", text: event.part.text }] : [];
      case "tool_use":
        return tool(event.part ?? {});
      case "step_finish":
        this.failure = undefined;
        return this.step(event.part?.tokens, event.sessionID === this.nativeId);
      case "retry":
        return [{ type: "error", text: `trying again: ${event.error?.message ?? "the provider did not answer"}` }];
      case "error": {
        const { type = "", status = 0, message } = event.error ?? {};
        if (TRANSIENT.test(type) || status >= 500) this.failure = { kind: "transient" };
        else if (QUOTA.test(type)) this.failure = { kind: "quota", resetAt: null };
        else if (REFUSED.includes(status)) this.failure = { kind: "account" };
        return [{ type: "error", text: String(message ?? (type || "the agent reported an error")) }];
      }
      default:
        return [];
    }
  }

  /** Every request reports what it used; cached and reasoning tokens are counted beside the others. */
  private step(tokens: Record<string, any> | undefined, own: boolean): EntryBody[] {
    if (!tokens) return [];
    const cached = tokens.cache?.read ?? 0;
    const input = (tokens.input ?? 0) + cached + (tokens.cache?.write ?? 0);
    const output = (tokens.output ?? 0) + (tokens.reasoning ?? 0);
    const { inputTokens = 0, cachedTokens = 0, outputTokens = 0, contextTokens = null } = this.usage ?? {};
    this.usage = { inputTokens: inputTokens + input, cachedTokens: cachedTokens + cached, outputTokens: outputTokens + output, contextTokens: own ? input + output : contextTokens }; // a subagent has its own context
    return [{ type: "usage", usage: this.usage }];
  }
}

function tool(part: Record<string, any>): EntryBody[] {
  const { status, input, output, error, metadata } = part.state ?? {};
  // A command that ran and failed is "completed"; its exit code is in the metadata.
  const ok = status === "completed" && !(metadata?.metadata?.exit ?? metadata?.exit);
  if (ok && EDITING.has(part.tool)) {
    const diff = diffOf(input?.oldString, input?.newString ?? input?.content);
    return [{ type: "patch", files: [{ path: String(input?.path ?? input?.filePath ?? ""), change: part.tool === "write" ? "write" : "edit", ...(diff ? { diff } : {}) }] }];
  }
  return [{ type: "tool", name: String(part.tool ?? "tool"), input, output: toolText(output ?? error ?? ""), ok }];
}
