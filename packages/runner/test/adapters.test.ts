import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { adapterOf, claudeAdapter, codexAdapter, genericAdapter, opencodeAdapter, type EntryBody, type OutputParser } from "../src/index.js";

const feed = (parser: OutputParser, lines: object[]): EntryBody[] => lines.flatMap((line) => parser.line(JSON.stringify(line), "stdout"));

describe("claude adapter", () => {
  const config = { adapter: "claude", command: "claude", args: ["--fast"], terminalArgs: ["--fast"] };

  it("starts headless with structured output, the brief on stdin, and resumes by id", () => {
    expect(claudeAdapter.headless(config, { brief: "BRIEF", resume: null, model: null })).toEqual({ args: ["-p", "--output-format", "stream-json", "--verbose", "--fast"], stdin: "BRIEF" });
    expect(claudeAdapter.headless(config, { brief: "BRIEF", resume: "abc", model: null }).args.slice(-2)).toEqual(["--resume", "abc"]);
  });

  it("opens the session for a person with `claude --resume <id>`", () => {
    expect(claudeAdapter.terminal!({ command: "claude" }, { nativeId: "abc", model: null })).toEqual(["--resume", "abc"]);
    expect(claudeAdapter.terminal!(config, { nativeId: "abc", model: null })).toEqual(["--fast", "--resume", "abc"]);
  });

  it("parses text, tools, patches, errors and usage", () => {
    const parser = claudeAdapter.parser({ resume: null, env: {} });
    expect(parser.nativeId).toBeNull();
    const entries = feed(parser, [
      { type: "system", subtype: "init", session_id: "s-1" },
      { type: "assistant", message: { content: [{ type: "text", text: "I will edit." }, { type: "tool_use", id: "a", name: "Edit", input: { file_path: "/w/a.ts", old_string: "same\nold\nend", new_string: "same\nnew\nmore\nend" } }, { type: "tool_use", id: "b", name: "Bash", input: { command: "false" } }], usage: { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 } } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", is_error: true, content: [{ type: "text", text: "exit 1" }] }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "The file /w/a.ts has been updated." }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "c", name: "Write", input: { file_path: "/w/b.ts", content: "one\ntwo\n" } }, { type: "tool_use", id: "d", name: "Edit", input: { file_path: "/w/c.ts", old_string: "x", new_string: "y" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c", content: "File created successfully" }, { type: "tool_result", tool_use_id: "d", is_error: true, content: "String to replace not found in file." }] } },
      { type: "result", is_error: true, result: "API Error: overloaded", usage: { input_tokens: 9, cache_creation_input_tokens: 1, cache_read_input_tokens: 190, output_tokens: 12 } },
    ]);
    expect(parser.nativeId).toBe("s-1");
    expect(entries).toEqual([
      { type: "text", text: "I will edit." },
      { type: "tool", name: "Bash", call: "b", input: { command: "false" } },
      { type: "tool", name: "Bash", call: "b", output: "exit 1", ok: false },
      { type: "patch", files: [{ path: "/w/a.ts", change: "edit", diff: " same\n-old\n+new\n+more\n end" }] },
      { type: "patch", files: [{ path: "/w/b.ts", change: "write", diff: "+one\n+two" }] },
      { type: "tool", name: "Edit", call: "d", input: { file_path: "/w/c.ts" }, output: "String to replace not found in file.", ok: false },
      { type: "error", text: "API Error: overloaded" },
      { type: "usage", usage: { inputTokens: 200, cachedTokens: 190, outputTokens: 12, contextTokens: 112 } },
    ]);
    expect(parser.usage).toEqual({ inputTokens: 200, cachedTokens: 190, outputTokens: 12, contextTokens: 112 });
    expect(parser.failure).toBeUndefined();
  });

  it("keeps lines that are not JSON, and stderr, as text", () => {
    const parser = claudeAdapter.parser({ resume: null, env: {} });
    expect(parser.line("warning: something", "stdout")).toEqual([{ type: "text", text: "warning: something" }]);
    expect(parser.line('{"type":"assistant"}', "stderr")).toEqual([{ type: "text", text: '{"type":"assistant"}', stream: "stderr" }]);
    expect(parser.usage).toBeNull();
  });

  it("reads a rejected rate limit as a spent quota with its reset time", () => {
    const parser = claudeAdapter.parser({ resume: null, env: {} });
    feed(parser, [{ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1 } }]);
    expect(parser.failure).toBeUndefined();
    feed(parser, [{ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1767225600 } }]);
    expect(parser.failure).toEqual({ kind: "quota", resetAt: "2026-01-01T00:00:00.000Z" });
  });
});

describe("claude adapter, output of real sessions", () => {
  // Claude Code 2.1.356, shortened.
  const allowed = { type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1798002000, rateLimitType: "seven_day", unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: 1797990000 }, seven_day: { utilization: 0.73, resetsAt: 1798002000, status: "allowed" } } } };
  const rejected = { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1798002000, isUsingOverage: false } };
  const message = (id: string, input: number, output: number) => ({ type: "assistant", message: { id, content: [{ type: "text", text: "ok" }], usage: { input_tokens: input, cache_read_input_tokens: 1000, output_tokens: output } }, parent_tool_use_id: null });
  const result = (extra: object) => ({ type: "result", subtype: "success", is_error: false, api_error_status: null, result: "ok", ...extra });
  const parse = (...lines: object[]) => {
    const parser = claudeAdapter.parser({ resume: null, env: {} });
    feed(parser, lines);
    return parser;
  };

  it("knows how much is used of every window of the quota", () => {
    const seenAt = expect.any(String);
    const [soon, later] = [1797990000, 1798002000].map((s) => new Date(s * 1000).toISOString());
    expect(parse(allowed).quotas).toEqual([{ window: "five_hour", used: 0.2, resetAt: soon, seenAt }, { window: "seven_day", used: 0.73, resetAt: later, seenAt }]);
    expect(parse(rejected).quotas).toEqual([{ window: "quota", used: 1, resetAt: later, seenAt }]); // it does not say which
    const which = { ...allowed.rate_limit_info, status: "rejected", rateLimitType: "five_hour", resetsAt: 1797990000 };
    expect(parse({ ...allowed, rate_limit_info: which }).quotas).toMatchObject([{ window: "five_hour", used: 1 }, { window: "seven_day", used: 0.73 }]);
  });

  it("counts no failure when the CLI went on after a rejected request and succeeded", () => {
    expect(parse(rejected, result({})).failure).toBeUndefined();
    expect(parse(rejected, result({ is_error: true, api_error_status: 429 })).failure).toMatchObject({ kind: "quota" });
  });

  it("tells trouble at the provider from an error of the task", () => {
    expect(parse(result({ is_error: true, api_error_status: 529, result: "API Error: 529 Overloaded" })).failure).toEqual({ kind: "transient" });
    expect(parse(result({ is_error: true, api_error_status: 400 })).failure).toBeUndefined();
    for (const said of [{ api_error_status: 401 }, { api_error_status: 402 }, { api_error_status: 403 }, { api_error_status: 400, result: "Credit balance is too low" }, { result: "Invalid API key · Please run /login" }]) expect(parse(result({ is_error: true, ...said })).failure).toEqual({ kind: "account" });
    expect(parse(result({ is_error: true, subtype: "error_max_turns" })).failure).toBeUndefined();
  });

  it("adds up the results of a turn that went on after the first, for work in the background", () => {
    const parser = parse(message("a", 100, 5), result({ usage: { input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 40 } }), message("b", 200, 7), result({ usage: { input_tokens: 200, cache_read_input_tokens: 1000, output_tokens: 60 } }), message("c", 300, 9));
    expect(parser.usage).toEqual({ inputTokens: 3600, cachedTokens: 3000, outputTokens: 109, contextTokens: 1309 });
  });

  it("counts the requests of a turn that was cut off before its result, each once", () => {
    const parser = parse(message("m1", 93_000, 10), message("m1", 93_000, 10), message("m2", 200, 40));
    expect(parser.usage).toEqual({ inputTokens: 95_200, cachedTokens: 2000, outputTokens: 50, contextTokens: 1240 });
  });

  it("survives messages of another shape", () => {
    expect(() => parse({ type: "assistant", message: { content: [null] } }, { type: "assistant" }, { type: "rate_limit_event" }, { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1767225600000000 } }, { type: "result" })).not.toThrow();
  });
});

describe("codex adapter", () => {
  const config = { adapter: "codex", command: "codex", args: ["--fast"] };

  it("starts with `exec --json -` and resumes with `exec resume --json <id> -`", () => {
    expect(codexAdapter.headless(config, { brief: "BRIEF", resume: null, model: null })).toEqual({ args: ["exec", "--json", "--fast", "-"], stdin: "BRIEF" });
    expect(codexAdapter.headless(config, { brief: "BRIEF", resume: "t-1", model: null }).args).toEqual(["exec", "resume", "--json", "--fast", "t-1", "-"]);
  });

  it("opens the session for a person with `codex resume --no-daemon <id>`", () => {
    expect(codexAdapter.terminal!({ command: "codex" }, { nativeId: "t-1", model: null })).toEqual(["resume", "--no-daemon", "t-1"]);
  });

  it("Codex: names the command and not the shell around it, unless that would change it", () => {
    const named = (command: string) => (codexAdapter.parser({ resume: null, env: {} }).line(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command, aggregated_output: "", exit_code: 0 } }), "stdout")[0] as { input: string }).input;
    expect(named("/bin/bash -lc 'npm test && cat a.json'")).toBe("npm test && cat a.json");
    expect(named("bash -lc ls")).toBe("ls");
    expect(named(`/bin/bash -lc "echo 'one' \\"two\\" \\$HOME"`)).toBe(`echo 'one' "two" $HOME`);
    expect(named(`/usr/bin/zsh -lc 'it'"'"'s'`)).toBe("it's");
    for (const other of ["npm test", "bash -lc 'ls' extra", 'bash -lc "ls $DIR"', "bash run.sh", "bash -lc 'open"]) expect(named(other)).toBe(other);
  });

  it("parses messages, commands, file changes and errors", () => {
    const parser = codexAdapter.parser({ resume: null, env: {} });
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

  /** A Codex home with a session file for a thread that began at the given time, as Codex 0.179 writes it. */
  const home = (tokenCounts: Array<{ total: number[]; last: number[]; used?: number; resets?: number; week?: number }>) => {
    const dir = mkdtempSync(join(tmpdir(), "tjorch-codex-"));
    const began = new Date(2026, 11, 22, 23, 41, 23);
    const thread = `${began.getTime().toString(16).padStart(12, "0").replace(/^(.{8})/, "$1-")}-7a13-a4f9-90f2143d03cf`;
    const day = join(dir, "sessions/2026/12/22");
    mkdirSync(day, { recursive: true });
    const tokens = ([input, cached, output]: number[]) => ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output });
    const write = (counts: typeof tokenCounts) =>
      writeFileSync(
        join(day, `rollout-2026-12-22T23-41-23-${thread}.jsonl`),
        counts.map((c) => JSON.stringify({ timestamp: "2026-12-22T23:00:00.000Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: tokens(c.total), last_token_usage: tokens(c.last) }, rate_limits: { limit_id: "codex", primary: { used_percent: c.used ?? 10, window_minutes: 300, resets_at: c.resets ?? 1798322326 }, secondary: c.week === undefined ? null : { used_percent: c.week, window_minutes: 10080, resets_at: 1798900000 } } } })).join("\n") + '\n{"type":"response_item"}\n',
      );
    write(tokenCounts);
    return { env: { CODEX_HOME: dir }, thread, write };
  };

  it("takes the thread's total from before the turn off the total it reports", () => {
    const first = codexAdapter.parser({ resume: null, env: {} });
    feed(first, [{ type: "turn.completed", usage: { input_tokens: 11_966, cached_input_tokens: 9600, output_tokens: 5 } }]);
    expect(first.usage).toEqual({ inputTokens: 11_966, cachedTokens: 9600, outputTokens: 5, contextTokens: null });
    const h = home([{ total: [11_966, 9600, 5], last: [11_966, 9600, 5] }]);
    const second = codexAdapter.parser({ resume: h.thread, env: h.env });
    feed(second, [{ type: "turn.completed", usage: { input_tokens: 24_100, cached_input_tokens: 21_300, output_tokens: 45 } }]);
    expect(second.usage).toMatchObject({ inputTokens: 12_134, cachedTokens: 11_700, outputTokens: 40 });
  });

  it("does not guess the usage of a resumed turn when the total from before it is unknown", () => {
    const parser = codexAdapter.parser({ resume: "01a2a021-8e27-7a13-a4f9-90f2143d03cf", env: { CODEX_HOME: "/nonexistent" } });
    feed(parser, [{ type: "turn.completed", usage: { input_tokens: 24_100, cached_input_tokens: 0, output_tokens: 45 } }]);
    expect(parser.usage).toBeNull();
  });

  it("reads context, quota and the tokens so far from the session file, also in the middle of a turn", () => {
    const h = home([]);
    const parser = codexAdapter.parser({ resume: null, env: h.env });
    feed(parser, [{ type: "thread.started", thread_id: h.thread }]);
    parser.refresh!();
    expect(parser.usage).toBeNull();
    // Six requests of about 12,000 tokens: the turn used 72,000, the session holds 12,300.
    h.write([{ total: [12_000, 0, 100], last: [12_000, 0, 100] }, { total: [72_000, 60_000, 900], last: [12_000, 11_000, 300], used: 48, week: 85 }]);
    parser.refresh!();
    expect(parser.usage).toEqual({ inputTokens: 72_000, cachedTokens: 60_000, outputTokens: 900, contextTokens: 12_300 });
    // When it was so, not when it was read: the file may be older than what another turn has just learned.
    const seenAt = "2026-12-22T23:00:00.000Z";
    expect(parser.quotas).toEqual([{ window: "5h", used: 0.48, resetAt: new Date(1798322326_000).toISOString(), seenAt }, { window: "7d", used: 0.85, resetAt: new Date(1798900000_000).toISOString(), seenAt }]);
  });

  it("knows a spent quota, with the reset time of the session file, and trouble that passes", () => {
    const h = home([{ total: [10, 0, 1], last: [10, 0, 1], used: 100, resets: 1798322326 }]);
    const failure = (message: string, env: Record<string, string> = {}) => {
      const parser = codexAdapter.parser({ resume: null, env });
      feed(parser, [{ type: "thread.started", thread_id: h.thread }, { type: "error", message }, { type: "turn.failed", error: { message } }]);
      parser.refresh!();
      return parser.failure;
    };
    expect(failure("You've hit your usage limit. Upgrade to Pro (https://…) or try again later.", h.env)).toEqual({ kind: "quota", resetAt: new Date(1798322326_000).toISOString() });
    h.write([{ total: [10, 0, 1], last: [10, 0, 1], used: 100, resets: 1798322326, week: 100 }]);
    expect(failure("You've hit your usage limit.", h.env)).toEqual({ kind: "quota", resetAt: new Date(1798900000_000).toISOString() }); // both are spent
    expect(failure("You've hit your usage limit.", { CODEX_HOME: "/nonexistent" })).toEqual({ kind: "quota", resetAt: null });
    expect(failure("stream disconnected before completion: response.completed not received")).toEqual({ kind: "transient" });
    expect(failure("Selected model is at capacity. Please try a different model.")).toEqual({ kind: "transient" });
    for (const said of ["Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.", "unexpected status 401 Unauthorized: Missing bearer", "exceeded retry limit, last status: 401 Unauthorized", "unexpected status 402 Payment Required"]) expect(failure(said)).toEqual({ kind: "account" });
    expect(failure("The model `gpt-0` does not exist")).toBeUndefined();
  });

  it("knows that nobody is logged in, which Codex says on stderr and without an event", () => {
    const parser = codexAdapter.parser({ resume: null, env: {} });
    const text = "Error: Not logged in. Run `codex login` or set CODEX_API_KEY.";
    expect(parser.line(text, "stderr")).toEqual([{ type: "error", text }]);
    expect(parser.failure).toEqual({ kind: "account" });
  });

  it("counts no failure when Codex reconnected and finished", () => {
    const parser = codexAdapter.parser({ resume: null, env: {} });
    feed(parser, [{ type: "error", message: "stream disconnected before completion" }, { type: "turn.completed", usage: { input_tokens: 5, output_tokens: 1 } }]);
    expect(parser.failure).toBeUndefined();
  });
});

describe("opencode adapter", () => {
  const config = { adapter: "opencode", command: "opencode", args: ["--auto"] };

  it("runs on its own, never in the background service, with the brief on stdin, and resumes by session", () => {
    expect(opencodeAdapter.headless(config, { brief: "BRIEF", resume: null, model: "acme/small" })).toEqual({ args: ["run", "--standalone", "--format", "json", "--model", "acme/small", "--auto"], stdin: "BRIEF" });
    expect(opencodeAdapter.headless(config, { brief: "BRIEF", resume: "ses_1", model: null }).args).toEqual(["run", "--standalone", "--format", "json", "--auto", "--session", "ses_1"]);
    expect(opencodeAdapter.terminal!({ command: "opencode", terminalArgs: ["--auto"] }, { nativeId: "ses_1", model: "acme/small" })).toEqual(["--standalone", "--auto", "--session", "ses_1"]);
  });

  // OpenCode 2.6.7, shortened.
  const at = { timestamp: 1798042594909, sessionID: "ses_d5c4" };
  const step = (input: number, output: number, reasoning: number, read: number) => ({ ...at, type: "step_finish", part: { type: "step-finish", reason: "stop", cost: 0, tokens: { input, output, reasoning, cache: { read, write: 0 } } } });
  const used = (tool: string, state: object) => ({ ...at, type: "tool_use", part: { type: "tool", tool, state } });

  it("parses the output of a real session: retries, files, commands with their exit code, text, tokens", () => {
    const parser = opencodeAdapter.parser({ resume: null, env: {} });
    const entries = feed(parser, [
      { ...at, type: "step_start", part: { type: "step-start" } },
      { ...at, type: "retry", attempt: 2, error: { type: "provider.transport", message: "Can't reach opencode.ai." } },
      used("write", { status: "completed", input: { content: "hello\n", path: "note.txt" }, output: "Created file successfully: note.txt", metadata: { metadata: { truncated: false } } }),
      step(7906, 55, 38, 2304),
      used("shell", { status: "completed", input: { command: "cat missing.txt" }, output: "cat: missing.txt: No such file or directory\n", metadata: { metadata: { exit: 1 } } }),
      { ...at, type: "text", part: { type: "text", text: "done" } },
      step(8095, 2, 1, 2304),
    ]);
    expect(parser.nativeId).toBe("ses_d5c4");
    expect(entries.filter((e) => e.type !== "usage")).toEqual([
      { type: "error", text: "trying again: Can't reach opencode.ai." },
      { type: "patch", files: [{ path: "note.txt", change: "write", diff: "+hello" }] },
      { type: "tool", name: "shell", input: { command: "cat missing.txt" }, output: "cat: missing.txt: No such file or directory\n", ok: false },
      { type: "text", text: "done" },
    ]);
    // Input, cached and reasoning tokens are reported apart; the turn is the sum of its requests, the context the last one.
    expect(parser.usage).toEqual({ inputTokens: 20_609, cachedTokens: 4608, outputTokens: 96, contextTokens: 10_402 });
    expect(parser.failure).toBeUndefined();
  });

  it("tells a spent quota and trouble that passes from what a person has to see to", () => {
    const failure = (error: object, ...then: object[]) => {
      const parser = opencodeAdapter.parser({ resume: null, env: {} });
      const entries = feed(parser, [{ ...at, type: "error", error }, ...then]);
      return [parser.failure, entries[0]];
    };
    expect(failure({ type: "provider.go-access", message: "Your OpenCode Go subscription has ended.", status: 403 })).toEqual([{ kind: "account" }, { type: "error", text: "Your OpenCode Go subscription has ended." }]);
    for (const type of ["provider.quota", "provider.go-limit", "provider.free-limit", "provider.chatgpt-limit"]) expect(failure({ type, status: 429 })[0]).toEqual({ kind: "quota", resetAt: null });
    for (const error of [{ type: "provider.transport" }, { type: "provider.rate-limit", status: 429 }, { type: "provider.unknown", status: 503 }]) expect(failure(error)[0]).toEqual({ kind: "transient" });
    expect(failure({ type: "provider.transport" }, step(1, 1, 0, 0))[0]).toBeUndefined(); // it went on
  });
});

describe("models", () => {
  it("are named the same way for a turn and a terminal, before the configured arguments", () => {
    const turn = { brief: "B", resume: "s", model: "small" };
    expect(claudeAdapter.headless({ command: "c", args: ["--fast"] }, turn).args.slice(4)).toEqual(["--model", "small", "--fast", "--resume", "s"]);
    expect(codexAdapter.headless({ command: "c", args: ["--fast"] }, turn).args).toEqual(["exec", "resume", "--json", "--model", "small", "--fast", "s", "-"]);
    expect(claudeAdapter.terminal!({ command: "c" }, { nativeId: "s", model: "small" })).toEqual(["--model", "small", "--resume", "s"]);
    expect(codexAdapter.terminal!({ command: "c" }, { nativeId: "s", model: "small" })).toEqual(["resume", "--no-daemon", "--model", "small", "s"]);
    expect([claudeAdapter, codexAdapter, genericAdapter].map((a) => a.models)).toEqual([true, true, false]);
  });
});

describe("generic adapter", () => {
  it("is the default, has no session and nothing to take over", () => {
    expect(adapterOf({ command: "x" })).toBe(genericAdapter);
    expect(adapterOf({ command: "x", adapter: "nope" })).toBeNull();
    expect(genericAdapter.terminal).toBeUndefined();
    const parser = genericAdapter.parser({ resume: null, env: {} });
    expect(parser.line('{"session_id":"x"}', "stdout")).toEqual([{ type: "text", text: '{"session_id":"x"}' }]);
    expect(parser.nativeId).toBeNull();
  });

  it("puts the brief on stdin, or into {prompt}", () => {
    expect(genericAdapter.headless({ command: "x", args: ["-p"] }, { brief: "B", resume: "ignored", model: null })).toEqual({ args: ["-p"], stdin: "B" });
    expect(genericAdapter.headless({ command: "x", args: ["--say={prompt}"] }, { brief: "B", resume: null, model: null })).toEqual({ args: ["--say=B"], stdin: null });
    // The brief is put in as it is, whatever it contains.
    expect(genericAdapter.headless({ command: "x", args: ["{prompt}"] }, { brief: "costs $& and $1 and $$", resume: null, model: null }).args).toEqual(["costs $& and $1 and $$"]);
  });
});
