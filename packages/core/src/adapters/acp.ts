import type { Failure, Usage } from "../types.js";
import { jsonLine, plain, toolText, type AgentAdapter, type EntryBody, type OutputParser, type ParsedTurn } from "./types.js";

/**
 * Any agent that speaks the Agent Client Protocol, version 1 (agentclientprotocol.com): JSON-RPC, one
 * message per line. tjorch opens or continues a session, sends the brief as one prompt and is done when
 * that is answered. It offers the agent neither files nor terminals of its own; the agent uses the machine.
 */
export const acpAdapter: AgentAdapter = {
  id: "acp",
  models: true,
  headless: (config) => ({ args: config.args ?? [], stdin: "" }),
  // The protocol knows no terminal. Where the program has one, the configuration says how it opens a session.
  terminal: ({ terminalArgs = [] }, { nativeId }) => (terminalArgs.some((a) => a.includes("{session}")) ? terminalArgs.map((a) => a.replaceAll("{session}", () => nativeId)) : null),
  parser: (turn) => new Conversation(turn),
};

type Json = Record<string, any>;
const AUTH_REQUIRED = -32000;
const NOT_FOUND = -32601;

class Conversation implements OutputParser {
  nativeId: string | null = null;
  usage: Usage | null = null;
  failure: Failure | undefined;
  over: { error: string | null } | null = null;
  private send: (message: Json) => void = () => {};
  private calls = 0;
  /** What to do with the answer to each request that is still open. */
  private readonly waiting = new Map<number, (result: Json) => void>();
  private readonly tools = new Map<string, Json>();
  /** The message the agent is writing; it comes in pieces. */
  private text = "";
  /** What an agent tells about an earlier turn while it loads the session is no news. */
  private prompted = false;

  constructor(private readonly turn: ParsedTurn) {
    if (!turn.cwd) throw new Error("this agent has to be told where it works, and the context provider does not say where that is");
  }

  talk(send: (line: string) => void): void {
    this.send = (message) => send(JSON.stringify({ jsonrpc: "2.0", ...message }));
    this.ask("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "tjorch", version: "1" } }, (hello) => this.open(hello));
  }

  line(text: string, stream: "stdout" | "stderr"): EntryBody[] {
    const message = stream === "stdout" ? jsonLine(text) : null;
    if (!message) return plain(text, stream);
    if (this.over) return [];
    if (message.method === "session/update") return this.prompted ? this.update(message.params?.update ?? {}) : [];
    if (message.method === "session/request_permission") return this.permission(message);
    if (message.method !== undefined) {
      if (message.id !== undefined) this.send({ id: message.id, error: { code: NOT_FOUND, message: `tjorch does not offer ${message.method}` } });
      return [];
    }
    const answered = this.waiting.get(message.id);
    if (!answered) return [];
    this.waiting.delete(message.id);
    if (message.error) return this.end(this.explain(message.error));
    answered(message.result ?? {});
    // The answer may have been the last word, or have made the next step impossible.
    return this.over ? this.end((this.over as { error: string | null }).error) : [];
  }

  private ask(method: string, params: Json, then: (result: Json) => void): void {
    this.waiting.set(++this.calls, then);
    this.send({ id: this.calls, method, params });
  }

  private open(hello: Json): void {
    if (hello.protocolVersion !== 1) return this.fail(`the agent speaks version ${hello.protocolVersion} of the Agent Client Protocol, tjorch version 1`);
    const { loadSession, sessionCapabilities } = hello.agentCapabilities ?? {};
    const canResume = !!sessionCapabilities?.resume;
    const place = { cwd: this.turn.cwd, mcpServers: [] };
    const { resume } = this.turn;
    if (resume === null) {
      this.ask("session/new", place, (session) => {
        // An id that cannot be continued is none: the next turn starts with an empty context and the notes.
        if (loadSession || canResume) this.nativeId = String(session.sessionId);
        this.chooseModel(String(session.sessionId), session);
      });
    } else if (canResume || loadSession) {
      this.nativeId = resume;
      this.ask(canResume ? "session/resume" : "session/load", { sessionId: resume, ...place }, (session) => this.chooseModel(resume, session));
    } else this.fail("this agent cannot continue a session");
  }

  private chooseModel(sessionId: string, session: Json): void {
    const { model } = this.turn;
    if (!model) return this.prompt(sessionId);
    const option = ((session.configOptions ?? []) as Json[]).find((o) => o.category === "model" || o.id === "model");
    if (!option) return this.fail(`this agent cannot be told over the protocol which model to use; name "${model}" in its arguments, if it has one for that`);
    const offered = ((option.options ?? []) as Json[]).flatMap((o) => (Array.isArray(o.options) ? (o.options as Json[]) : [o])).map((o) => String(o.value));
    if (!offered.includes(model)) return this.fail(`the agent does not offer the model "${model}", but ${offered.slice(0, 20).join(", ") || "none"}${offered.length > 20 ? " and others" : ""}`);
    this.ask("session/set_config_option", { sessionId, configId: option.id, value: model }, () => this.prompt(sessionId));
  }

  private prompt(sessionId: string): void {
    this.prompted = true;
    this.ask("session/prompt", { sessionId, prompt: [{ type: "text", text: this.turn.brief ?? "" }] }, ({ stopReason, usage }) => {
      if (usage) this.count(usage);
      this.over = { error: stopReason === "end_turn" ? null : `the agent stopped early: ${stopReason}` };
    });
  }

  private update(update: Json): EntryBody[] {
    if (update.sessionUpdate === "agent_message_chunk") {
      if (update.content?.type === "text") this.text += update.content.text;
      return [];
    }
    switch (update.sessionUpdate) {
      case "tool_call":
      case "tool_call_update": {
        const known = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== null && value !== undefined));
        const call = { ...this.tools.get(update.toolCallId), ...known };
        this.tools.set(update.toolCallId, call);
        if (call.status !== "completed" && call.status !== "failed") return this.said();
        this.tools.delete(update.toolCallId);
        return [...this.said(), tool(call)];
      }
      case "usage_update":
        this.usage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, ...this.usage, contextTokens: Number(update.used) || null };
        return [];
      default:
        return [];
    }
  }

  /** Tokens of the turn: not part of the protocol yet, but some agents say them with the answer. */
  private count({ inputTokens = 0, outputTokens = 0, thoughtTokens = 0, cachedReadTokens = 0, cachedWriteTokens = 0 }: Json): void {
    this.usage = { inputTokens: inputTokens + cachedReadTokens + cachedWriteTokens, cachedTokens: cachedReadTokens, outputTokens: outputTokens + thoughtTokens, contextTokens: this.usage?.contextTokens ?? null };
  }

  private permission({ id, params }: Json): EntryBody[] {
    const allow = this.turn.config?.permissions === "allow";
    const options = (params?.options ?? []) as Json[];
    // Once, not always: the agent must not write a standing permission into its own settings.
    const choice = (allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"]).flatMap((kind) => options.find((o) => o.kind === kind) ?? [])[0];
    this.send({ id, result: { outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" } } });
    if (allow && choice) return [];
    const { toolCallId, title } = params?.toolCall ?? {};
    return [...this.said(), { type: "error", text: `not permitted: ${title ?? this.tools.get(toolCallId)?.title ?? "what the agent asked for"}. \`permissions = "allow"\` in the agent's configuration permits it.` }];
  }

  /** The finished message, once something else begins. */
  private said(): EntryBody[] {
    const { text } = this;
    this.text = "";
    return text.trim() ? [{ type: "text", text }] : [];
  }

  private fail(error: string): void {
    this.over = { error };
  }

  private end(error: string | null): EntryBody[] {
    this.over = { error };
    return [...this.said(), ...(error ? [{ type: "error" as const, text: error }] : []), ...(this.usage ? [{ type: "usage" as const, usage: this.usage }] : [])];
  }

  private explain({ code, message, data }: Json): string {
    const detail = typeof data === "string" ? data : (data?.details ?? data?.message);
    const text = `${message ?? "the agent reported an error"}${detail ? `: ${detail}` : ""}`;
    return code === AUTH_REQUIRED ? `the agent is not logged in (${text}); log in with its own program, \`tjorch agents\` says how` : text;
  }
}

function tool(call: Json): EntryBody {
  const content = (call.content ?? []) as Json[];
  const ok = call.status === "completed";
  const changed = content.flatMap((c) => (c.type === "diff" ? [{ path: String(c.path), change: c.oldText == null ? "write" : "edit" }] : []));
  if (ok && changed.length) return { type: "patch", files: changed };
  const text = content.flatMap((c) => (c.type === "content" && c.content?.type === "text" ? [String(c.content.text)] : [])).join("\n");
  return { type: "tool", name: String(call.name ?? call.title ?? "tool"), input: call.rawInput, output: toolText(text || (call.rawOutput ?? "")), ok };
}
