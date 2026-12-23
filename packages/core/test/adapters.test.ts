import { describe, expect, it } from "vitest";
import { adapterOf, claudeAdapter, codexAdapter, genericAdapter, type EntryBody, type OutputParser } from "../src/index.js";

const feed = (parser: OutputParser, lines: object[]): EntryBody[] => lines.flatMap((line) => parser.line(JSON.stringify(line), "stdout"));

describe("claude adapter", () => {
  const config = { adapter: "claude", command: "claude", args: ["--model", "m"], terminalArgs: ["--model", "m"] };

  it("starts headless with structured output, the brief on stdin, and resumes by id", () => {
    expect(claudeAdapter.headless(config, "BRIEF", null)).toEqual({ args: ["-p", "--output-format", "stream-json", "--verbose", "--model", "m"], stdin: "BRIEF" });
    expect(claudeAdapter.headless(config, "BRIEF", "abc").args.slice(-2)).toEqual(["--resume", "abc"]);
  });

  it("opens the session for a person with `claude --resume <id>`", () => {
    expect(claudeAdapter.terminal!({ command: "claude" }, "abc")).toEqual(["--resume", "abc"]);
    expect(claudeAdapter.terminal!(config, "abc")).toEqual(["--model", "m", "--resume", "abc"]);
  });

  it("parses text, tools, patches, errors and usage", () => {
    const parser = claudeAdapter.parser(null);
    expect(parser.nativeId).toBeNull();
    const entries = feed(parser, [
      { type: "system", subtype: "init", session_id: "s-1" },
      { type: "assistant", message: { content: [{ type: "text", text: "I will edit." }, { type: "tool_use", id: "a", name: "Edit", input: { file_path: "/w/a.ts" } }, { type: "tool_use", id: "b", name: "Bash", input: { command: "false" } }], usage: { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 } } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", is_error: true, content: [{ type: "text", text: "exit 1" }] }] } },
      { type: "result", is_error: true, result: "API Error: overloaded", usage: { input_tokens: 9, cache_creation_input_tokens: 1, cache_read_input_tokens: 190, output_tokens: 12 } },
    ]);
    expect(parser.nativeId).toBe("s-1");
    expect(entries).toEqual([
      { type: "text", text: "I will edit." },
      { type: "patch", files: [{ path: "/w/a.ts", change: "edit" }] },
      { type: "tool", name: "Bash", input: { command: "false" } },
      { type: "tool", name: "Bash", output: "exit 1", ok: false },
      { type: "error", text: "API Error: overloaded" },
      { type: "usage", usage: { inputTokens: 200, cachedTokens: 190, outputTokens: 12, contextTokens: 112 } },
    ]);
    expect(parser.finish()).toEqual({ usage: { inputTokens: 200, cachedTokens: 190, outputTokens: 12, contextTokens: 112 }, failure: undefined });
  });

  it("keeps lines that are not JSON, and stderr, as text", () => {
    const parser = claudeAdapter.parser(null);
    expect(parser.line("warning: something", "stdout")).toEqual([{ type: "text", text: "warning: something" }]);
    expect(parser.line('{"type":"assistant"}', "stderr")).toEqual([{ type: "text", text: '{"type":"assistant"}', stream: "stderr" }]);
    expect(parser.finish().usage).toBeNull();
  });

  it("reads a rejected rate limit as a spent quota with its reset time", () => {
    const parser = claudeAdapter.parser(null);
    feed(parser, [{ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1 } }]);
    expect(parser.finish().failure).toBeUndefined();
    feed(parser, [{ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1767225600 } }]);
    expect(parser.finish().failure).toEqual({ kind: "quota", resetAt: "2026-01-01T00:00:00.000Z" });
  });
});

describe("codex adapter", () => {
  const config = { adapter: "codex", command: "codex", args: ["-m", "m"] };

  it("starts with `exec --json -` and resumes with `exec resume --json <id> -`", () => {
    expect(codexAdapter.headless(config, "BRIEF", null)).toEqual({ args: ["exec", "--json", "-m", "m", "-"], stdin: "BRIEF" });
    expect(codexAdapter.headless(config, "BRIEF", "t-1").args).toEqual(["exec", "resume", "--json", "-m", "m", "t-1", "-"]);
  });

  it("opens the session for a person with `codex resume --no-daemon <id>`", () => {
    expect(codexAdapter.terminal!({ command: "codex" }, "t-1")).toEqual(["resume", "--no-daemon", "t-1"]);
  });

  it("parses messages, commands, file changes and errors", () => {
    const parser = codexAdapter.parser(null);
    const entries = feed(parser, [
      { type: "thread.started", thread_id: "t-1" },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "i0", type: "reasoning", text: "thinking" } },
      { type: "item.completed", item: { id: "i1", type: "command_execution", command: "npm test", aggregated_output: "ok", exit_code: 0, status: "completed" } },
      { type: "item.completed", item: { id: "i2", type: "file_change", changes: [{ path: "a.ts", kind: "update" }, { path: "b.ts", kind: "add" }] } },
      { type: "item.completed", item: { id: "i3", type: "agent_message", text: "done" } },
      { type: "turn.failed", error: { message: "stream disconnected" } },
    ]);
    expect(parser.nativeId).toBe("t-1");
    expect(entries).toEqual([
      { type: "tool", name: "shell", input: "npm test", output: "ok", ok: true },
      { type: "patch", files: [{ path: "a.ts", change: "update" }, { path: "b.ts", change: "add" }] },
      { type: "text", text: "done" },
      { type: "error", text: "stream disconnected" },
    ]);
  });

  it("stores the difference to the thread's last total, not the running total", () => {
    const first = codexAdapter.parser(null);
    feed(first, [{ type: "turn.completed", usage: { input_tokens: 11_966, cached_input_tokens: 9600, output_tokens: 5 } }]);
    const one = first.finish();
    expect(one.usage).toEqual({ inputTokens: 11_966, cachedTokens: 9600, outputTokens: 5, contextTokens: 11_971 });
    expect(one.nativeTotals).toEqual({ input: 11_966, cached: 9600, output: 5 });
    // The resumed turn reports the total of the whole thread.
    const second = codexAdapter.parser(one.nativeTotals);
    feed(second, [{ type: "turn.completed", usage: { input_tokens: 24_100, cached_input_tokens: 21_300, output_tokens: 45 } }]);
    expect(second.finish()).toEqual({ usage: { inputTokens: 12_134, cachedTokens: 11_700, outputTokens: 40, contextTokens: 12_174 }, nativeTotals: { input: 24_100, cached: 21_300, output: 45 } });
  });

  it("reports no usage and keeps the stored total when the turn never completed", () => {
    const parser = codexAdapter.parser({ input: 10, cached: 0, output: 1 });
    feed(parser, [{ type: "thread.started", thread_id: "t-1" }]);
    expect(parser.finish()).toEqual({ usage: null, nativeTotals: undefined });
  });
});

describe("generic adapter", () => {
  it("is the default, has no session and nothing to take over", () => {
    expect(adapterOf({ command: "x" })).toBe(genericAdapter);
    expect(adapterOf({ command: "x", adapter: "nope" })).toBeNull();
    expect(genericAdapter.terminal).toBeUndefined();
    const parser = genericAdapter.parser(null);
    expect(parser.line('{"session_id":"x"}', "stdout")).toEqual([{ type: "text", text: '{"session_id":"x"}' }]);
    expect(parser.nativeId).toBeNull();
  });

  it("puts the brief on stdin, or into {prompt}", () => {
    expect(genericAdapter.headless({ command: "x", args: ["-p"] }, "B", "ignored")).toEqual({ args: ["-p"], stdin: "B" });
    expect(genericAdapter.headless({ command: "x", args: ["--say={prompt}"] }, "B", null)).toEqual({ args: ["--say=B"], stdin: null });
    // The brief is put in as it is, whatever it contains.
    expect(genericAdapter.headless({ command: "x", args: ["{prompt}"] }, "costs $& and $1 and $$", null).args).toEqual(["costs $& and $1 and $$"]);
  });
});
