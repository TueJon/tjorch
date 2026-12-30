import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTask, spaceAt } from "../../core/test/docks.js";
import { Engine, openDb, renderBrief } from "@tjorch/core";
import { Outputs, adapterOf, agentEnvironment, endMarked, type AgentConfig, type Progress, type RunContext, type Running } from "../src/index.js";
import { markersOf } from "../src/process.js";
import { endWith, jo } from "../../core/test/helpers.js";
import { alive, markOf, readEntries, runClaimed, SETSID, sleep } from "./helpers.js";

function setup({ maxOutputBytes, ...options }: Partial<RunContext> & { maxOutputBytes?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tjorch-runner-"));
  const engine = new Engine(openDb(":memory:"));
  const task = createTask(engine, { goal: "say hello", space: spaceAt(engine, dir), agent: "sh" }, jo);
  const outputs = new Outputs(join(dir, "turns"), { maxBytes: maxOutputBytes });
  const logs: string[] = [];
  const start = (agent: AgentConfig, args?: string[]) => {
    const adapter = adapterOf(agent)!;
    const claim = engine.claim(task.id, { adapter: adapter.id, account: "acc", cwd: dir })!;
    const headless = adapter.headless(agent, { brief: renderBrief(engine.briefs.of(claim.turn.id)), resume: null, model: null });
    const env = agentEnvironment({}, agent.env, { TJORCH_TASK: String(task.id), TJORCH_TURN: String(claim.turn.id), TJORCH_TOKEN: "of-this-turn" });
    const running = runClaimed(
      engine,
      claim,
      { command: agent.command, args: args ?? headless.args, cwd: dir, directory: dir, env, stdin: headless.stdin, parser: adapter.parser({ resume: null, env }), limits: agent },
      { recorder: outputs.record(claim.turn.id), killGraceMs: 200, log: (m) => logs.push(m), ...options },
    );
    return { claim, running };
  };
  const result = (turnId: number) => ({ turn: engine.getTurn(turnId), entries: readEntries(dir, turnId), text: readEntries(dir, turnId).map((e) => ("text" in e ? e.text : "")).join("\n") });
  const run = async (agent: AgentConfig, during?: (running: Running) => void, args?: string[]) => {
    const { claim, running } = start(agent, args);
    during?.(running);
    await running.done;
    return result(claim.turn.id);
  };
  return { engine, task, run, start, result, dir, outputs, logs };
}
const sh = (script: string, extra: Partial<AgentConfig> = {}): AgentConfig => ({ command: "sh", args: ["-c", script], ...extra });

describe("runTurn", () => {
  it("passes the brief on stdin, never in the arguments, and the turn identity in the environment", async () => {
    const { run, task } = setup();
    process.env.TJORCH_TOKEN = "left over from the server's own environment";
    const { turn, text } = await run(sh('cat; echo; echo "task=$TJORCH_TASK turn=$TJORCH_TURN token=$TJORCH_TOKEN args=$#"'));
    delete process.env.TJORCH_TOKEN;
    expect(turn.exit).toBe("ok");
    expect(text).toContain("## Goal\nsay hello");
    expect(text).toMatch(new RegExp(`task=${task.id} turn=${turn.id} token=of-this-turn args=0`));
  });

  it.runIf(existsSync("/proc/self/oom_score_adj"))("lets the kernel end the agent and all it starts before the server when memory runs out", async () => {
    const { text } = await setup().run(sh("sleep 0.1; cat /proc/self/oom_score_adj; echo; (sh -c 'cat /proc/self/oom_score_adj')"));
    const own = Number(readFileSync("/proc/self/oom_score_adj", "utf8"));
    expect(text.trim().split(/\s+/).map(Number)).toEqual([Math.min(1000, own + 500), Math.min(1000, own + 500)]);
  });

  it("passes the brief as an argument only when the configuration asks for {prompt}", async () => {
    const { run } = setup();
    const { text } = await run({ command: "printf", args: ["%s", "{prompt}"] });
    expect(text).toContain("How to end this turn");
  });

  it("records a failing exit with the last output line", async () => {
    const { run, engine, task } = setup();
    const { turn, entries } = await run(sh("echo boom >&2; exit 3"));
    expect(turn).toMatchObject({ exit: "failed", diagnostic: "the agent ended with exit code 3: boom", raw: null, failure: { kind: "error" } });
    expect(entries).toMatchObject([{ seq: 1, type: "text", text: "boom", stream: "stderr" }]);
    expect(engine.activeWait(task.id)!.kind).toBe("person");
  });

  it("says why a turn failed in a sentence, and keeps what the agent printed", async () => {
    const said = (line: string, adapter: string) => setup().run({ adapter, command: "sh" }, undefined, ["-c", `cat >/dev/null; echo '${line}'; exit 1`]).then(({ turn }) => [turn.diagnostic, turn.raw]);
    const inner = JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", message: "The model x is not supported." } });
    const codex = JSON.stringify({ type: "turn.failed", error: { message: inner } });
    expect(await said(codex, "codex")).toEqual(["the agent ended with exit code 1: The model x is not supported.", inner]);
    const claude = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: `API Error: 400 ${inner}` });
    expect(await said(claude, "claude")).toEqual(["the agent ended with exit code 1: API Error: 400: The model x is not supported.", `API Error: 400 ${inner}`]);
    const event = JSON.stringify({ type: "system", subtype: "init", tools: ["a"] });
    expect(await said(event, "claude")).toEqual(["the agent ended with exit code 1", event]);
  });

  it("turns a program that cannot be started into a failed turn", async () => {
    const { run } = setup();
    const { turn } = await run({ command: "/nonexistent/agent" });
    expect(turn.exit).toBe("failed");
    expect(turn.diagnostic).toContain('could not start "/nonexistent/agent"');
  });

  it("turns a spawn that throws into a failed turn, not an exception", async () => {
    const { run } = setup();
    const { turn } = await run({ command: "printf", args: ["x".repeat(3_000_000) + "{prompt}"] }); // E2BIG
    expect(turn.exit).toBe("failed");
    expect(turn.diagnostic).toContain("could not start");
  });

  it("survives an agent that dies without reading its stdin", async () => {
    const { run } = setup();
    const { turn } = await run({ command: "true" });
    expect(turn.exit).toBe("ok");
  });

  it("stops on request: SIGTERM to the whole process group, then SIGKILL", async () => {
    const { start, result, engine, task } = setup();
    // The agent ignores SIGTERM and starts a grandchild that does too and holds no pipe.
    const { claim, running } = start(sh("trap '' TERM; (trap '' TERM; exec sleep 30 >/dev/null 2>&1) & echo child=$!; sleep 30"));
    await sleep(150);
    const child = Number(/child=(\d+)/.exec(result(claim.turn.id).text)![1]);
    expect(alive(child)).toBe(true);
    engine.stop(task.id, jo);
    const began = Date.now();
    running.interrupt({ exit: "stopped", why: "stopped on request" });
    await running.done;
    expect(Date.now() - began).toBeGreaterThanOrEqual(180); // the grace period was given
    expect(engine.getTurn(claim.turn.id)).toMatchObject({ exit: "stopped", diagnostic: "stopped on request" });
    await sleep(50);
    expect(alive(child)).toBe(false);
  });

  it("kills what the agent left running when the agent itself exits", async () => {
    const { run, result } = setup();
    const { turn, text } = await run(sh("(sleep 30 >/dev/null 2>&1) & echo child=$!"));
    expect(turn.exit).toBe("ok");
    await sleep(50);
    expect(alive(Number(/child=(\d+)/.exec(text)![1]))).toBe(false);
    void result;
  });

  it("tells a kill from outside from a stop and a timeout", async () => {
    const { start, engine } = setup();
    const killed = start(sh("kill -KILL $$"));
    await killed.running.done;
    expect(engine.getTurn(killed.claim.turn.id)).toMatchObject({ exit: "failed", diagnostic: "killed from outside by SIGKILL (exit 137)", failure: { kind: "killed", signal: "SIGKILL" } });
    const other = setup();
    const timed = other.start(sh("sleep 30", { timeoutMinutes: 0.002 }));
    await timed.running.done;
    expect(other.engine.getTurn(timed.claim.turn.id)).toMatchObject({ exit: "failed", diagnostic: "timed out after 0.002 minutes", failure: { kind: "timeout" } });
  });

  it("ends a turn as interrupted by a restart when the server stops", async () => {
    const { run } = setup();
    const { turn } = await run(sh("sleep 30"), (running) => setTimeout(() => running.interrupt({ exit: "interrupted", why: "tjorch stopped during the turn", failure: { kind: "restart", planned: true } }), 50));
    expect(turn).toMatchObject({ exit: "interrupted", failure: { kind: "restart" } });
  });

  it("leaves a mark from which a later start finds everything a turn started, and only that", async () => {
    const { start } = setup();
    const { claim, running } = start(sh(`${SETSID} sleep 30 & sleep 30`));
    const mark = markOf(claim);
    await sleep(150);
    const bystander = spawn("sleep", ["30"], { env: { NOTE: `TJORCH_RUN=${mark}` } }); // it only mentions the mark
    await new Promise((r) => bystander.once("spawn", r));
    expect(await endMarked(["another-mark"])).toEqual({ killed: 0, left: [] });
    const ended = await endMarked([mark]);
    expect(ended).toMatchObject({ left: [] });
    expect(ended.killed).toBeGreaterThan(0); // the turn itself ends the rest of its group as soon as the shell is gone
    expect(alive(bystander.pid!)).toBe(true);
    bystander.kill();
    await running.done;
  });

  it("has left nothing running as a user who does not exist or cannot be asked and has no processes", async () => {
    expect(await markersOf("nobody-we-know")).toEqual([]);
  });

  it("is not over while something it started may still be there, and says so", async () => {
    let sure = false;
    const said: Progress[] = [];
    const { start, engine } = setup({ progress: (what) => said.push(what), endProcesses: async (marks) => (sure ? { killed: 0, left: [] } : { killed: 0, left: marks, why: "the processes 7 do not end" }) });
    const { claim, running } = start(sh("exit 0"));
    await sleep(400);
    expect(engine.getTurn(claim.turn.id).endedAt).toBeNull();
    expect(said).toContainEqual({ left: "the processes 7 do not end" });
    sure = true;
    await running.done;
    expect(engine.getTurn(claim.turn.id).exit).toBe("ok");
  });

  it("ends a helper that moved to a session of its own, as the shell commands of agents do", async () => {
    const { run } = setup();
    const { turn, text } = await run(sh(`${SETSID} sh -c 'echo helper=$$; exec sleep 30' & sleep 0.5`));
    expect(turn.exit).toBe("ok");
    expect(alive(Number(/helper=(\d+)/.exec(text)![1]))).toBe(false);
  });

  it("keeps umlauts whole that arrive in two pieces", async () => {
    const { run } = setup();
    const { text } = await run({ command: process.execPath, args: ["-e", 'process.stdout.write("a" + "ü".repeat(200000) + "\\n" + "ü".repeat(100))'] });
    expect(text).not.toContain("\uFFFD");
    expect(text).toContain("200001 more characters".replace("200001", "192001")); // long lines are shortened, too
  });

  it("goes on when a line of the agent cannot be read, and keeps the line", async () => {
    const { run, dir, logs } = setup();
    const odd = JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: { "a.ts": "update" } } });
    const cli = join(dir, "codex");
    writeFileSync(cli, `#!/bin/sh\necho '${odd}'\necho '{"type":"item.completed","item":{"type":"agent_message","text":"still here"}}'\n`, { mode: 0o755 });
    const { turn, text } = await run({ adapter: "codex", command: cli });
    expect(turn.exit).toBe("ok");
    expect(text).toBe(`${odd}\nstill here`);
    expect(logs[0]).toContain("a line of the agent could not be read");
  });

  it("ends a turn that prints nothing for too long, and says so before", async () => {
    const { start, engine } = setup();
    const kinds: string[] = [];
    engine.onEvent((e) => kinds.push(e.kind));
    const { claim, running } = start(sh("echo working; sleep 30", { silenceWarnMinutes: 0.003, silenceStopMinutes: 0.01 }));
    await running.done;
    expect(engine.getTurn(claim.turn.id)).toMatchObject({ exit: "failed", failure: { kind: "silence" }, diagnostic: "the agent printed nothing for 0.01 minutes" });
    expect(kinds.filter((k) => k.startsWith("turn."))).toEqual(["turn.started", "turn.silent", "turn.ended"]);
    expect(engine.activeWait(claim.task.id)!.kind).toBe("person");
  });

  it("does not count the time in which the machine slept or its clock was set, neither as silence nor as running time", async () => {
    const { start, engine } = setup();
    const { claim, running } = start(sh("sleep 1.2", { silenceWarnMinutes: 0.02, timeoutMinutes: 60 }));
    const real = Date.now;
    const [performanceNow, started] = [performance.now.bind(performance), Date.now()];
    // The lid is closed for two hours after 0.3 seconds. Some systems count that in the steady clock as well.
    const slept = () => (real() - started > 300 ? 2 * 3_600_000 : 0);
    Date.now = () => real() + slept();
    performance.now = () => performanceNow() + slept();
    try {
      await running.done;
    } finally {
      Date.now = real;
      performance.now = performanceNow;
    }
    expect(engine.getTurn(claim.turn.id).exit).toBe("ok");
  });

  it("keeps the beginning and the end of an output without limit, says so in between, and lets the agent wait instead of filling the memory", async () => {
    const { run, dir } = setup({ maxOutputBytes: 100_000 });
    let most = 0;
    const timer = setInterval(() => (most = Math.max(most, process.memoryUsage().rss)), 5);
    const before = process.memoryUsage().rss;
    const { turn, entries } = await run(sh("cat > /dev/null; i=0; while [ $i -lt 40000 ]; do i=$((i+1)); echo line $i; done; echo why it ended; exit 1"));
    clearInterval(timer);
    expect(turn).toMatchObject({ exit: "failed", diagnostic: expect.stringContaining("why it ended") });
    expect(statSync(join(dir, "turns", `${turn.id}.jsonl`)).size).toBeLessThan(150_000);
    expect(entries[0]).toMatchObject({ text: "line 1" });
    expect(entries.at(-1)).toMatchObject({ text: "why it ended" });
    const marks = entries.filter((e) => e.type === "error").map((e) => e.type === "error" && e.text);
    expect(marks).toEqual([expect.stringMatching(/^The output is larger than/), expect.stringMatching(/^3\d{4} entries were left out here\.$/)]);
    expect(entries.map((e) => e.seq)).toEqual([...entries.map((e) => e.seq)].sort((a, b) => a - b));
    expect(new Set(entries.map((e) => e.seq)).size).toBe(entries.length);
    expect(most - before).toBeLessThan(200_000_000);
  });

  it("puts a line of many megabytes together without going through it again and again", async () => {
    const { run } = setup();
    const { turn, entries } = await run(sh("cat > /dev/null; head -c 12000000 /dev/zero | tr '\\0' x; echo; echo after"));
    expect(turn.exit).toBe("ok");
    expect(entries.map((e) => e.type === "text" && e.text.slice(0, 5))).toEqual(["xxxxx", "after"]);
  });

  it("ends a turn that prints nothing but retries, as trouble of the provider that passes", async () => {
    const retry = '{"type":"error","message":"Reconnecting... unexpected status 429 Too Many Requests"}';
    const script = (first: string) => ["-c", `cat >/dev/null; for i in 1 2 3 4 5 6 7 8; do ${first}; echo "log line" >&2; sleep 0.2; done; echo '{"type":"turn.completed"}'`];
    const codex: AgentConfig = { adapter: "codex", command: "sh", silenceWarnMinutes: 0.005, silenceStopMinutes: 0.01 };
    const failed = await setup().run(codex, undefined, script(`echo '${retry}'`));
    expect(failed.turn).toMatchObject({ exit: "failed", failure: { kind: "transient" }, diagnostic: "nothing but errors for 0.01 minutes: Reconnecting... unexpected status 429 Too Many Requests" });
    // One that gets on in between is only slow.
    const slow = await setup().run(codex, undefined, script(`echo '${retry}'; echo '{"type":"item.started","item":{"type":"command_execution"}}'`));
    expect(slow.turn.exit).toBe("ok");
  });

  it("does not end a turn that keeps printing", async () => {
    const { run } = setup();
    const { turn } = await run(sh("for i in 1 2 3 4 5 6 7 8; do echo $i; sleep 0.1; done", { silenceWarnMinutes: 0.005, silenceStopMinutes: 0.01 }));
    expect(turn).toMatchObject({ exit: "ok", silentSince: null });
  });

  it("gives its entries to whoever reads while it runs, each of them once, and says when it is over", async () => {
    const { start, outputs } = setup();
    const { claim, running } = start(sh("cat >/dev/null; for i in 1 2 3 4 5 6 7 8 9; do echo $i; sleep 0.02; done; echo last"));
    const seen: number[] = [];
    let ended = false;
    const done = running.done.then(() => (ended = true));
    for (let at = 0, over = false; !over; ) {
      over = ended;
      const page = await outputs.read(claim.turn.id, seen.at(-1) ?? 0, at, running.done);
      seen.push(...page.entries.map((e) => e.seq));
      at = page.at;
      if (page.entries.length) over = false;
    }
    await done;
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

/** A stand-in for Claude Code: prints what the real CLI prints in stream-json mode. */
const fakeClaude = (lines: object[], exit = 0): AgentConfig => ({
  adapter: "claude",
  command: "sh",
  // `sh -c <script> sh <claude's own arguments…>`: the arguments the adapter adds are ignored by the script.
  args: [],
  env: { FAKE_OUTPUT: lines.map((l) => JSON.stringify(l)).join("\n"), FAKE_EXIT: String(exit) },
});

describe("runTurn with an adapter", () => {
  const completed = {
    claude: { type: "result", subtype: "success", is_error: false },
    codex: { type: "turn.completed" },
  };
  const finalMessage = {
    claude: { type: "assistant", message: { content: [{ type: "text", text: "Ready to check." }] } },
    codex: { type: "item.completed", item: { type: "agent_message", text: "Ready to check." } },
  };
  const emit = (event: object) => `printf '%s\\n' '${JSON.stringify(event)}'`;
  const hanging = (...events: object[]): [string, string] => ["-c", ["cat >/dev/null", "sleep 30 &", ...events.map(emit), "wait"].join("\n")];
  const limits = { silenceWarnMinutes: 0.01, silenceStopMinutes: 0.025 };

  it.each(["claude", "codex"] as const)("%s applies a chosen wait after completion even with a process still running", async (adapter) => {
    const { start, result, engine, task } = setup();
    const until = new Date(Date.now() + 60_000).toISOString();
    const { claim, running } = start({ adapter, command: "sh", ...limits }, hanging(finalMessage[adapter], completed[adapter]));
    endWith(engine, claim.turn.id, { kind: "wait", reason: "Check later", notes: "Ready to check.", until });
    await running.done;
    expect(result(claim.turn.id)).toMatchObject({ turn: { exit: "ok", ending: { kind: "wait" } }, text: "Ready to check." });
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "time", until });
    expect(await markersOf(null)).not.toContain(markOf(claim));
  });

  it.each(["claude", "codex"] as const)("%s still times out after completion without a chosen ending", async (adapter) => {
    const { turn } = await setup().run({ adapter, command: "sh", ...limits }, undefined, hanging(finalMessage[adapter], completed[adapter]));
    expect(turn).toMatchObject({ exit: "failed", failure: { kind: "silence" } });
  });

  it("applies the ending when the CLI catches SIGTERM and exits with its shell status", async () => {
    const { start, result, engine, task } = setup();
    const [option, script] = hanging(finalMessage.claude, completed.claude);
    const { claim, running } = start({ adapter: "claude", command: "sh", ...limits }, [option, `trap 'exit 143' TERM\n${script}`]);
    endWith(engine, claim.turn.id, { kind: "done", result: "Checked." });
    await running.done;
    expect(result(claim.turn.id).turn.exit).toBe("ok");
    expect(engine.getTask(task.id).state).toBe("done");
  });

  it.each(["claude", "codex"] as const)("%s does not apply the ending if the CLI resumes work during cleanup and exits zero", async (adapter) => {
    const { start, result, engine, task } = setup();
    const resumed = adapter === "claude" ? { type: "assistant", message: { content: [{ type: "text", text: "Working again." }] } } : { type: "turn.started" };
    const [option, script] = hanging(finalMessage[adapter], completed[adapter]);
    const resumeOnTerm = "trap 'printf \"%s\\n\" \"$RESUMED\"; exit 0' TERM";
    const { claim, running } = start({ adapter, command: "sh", ...limits, env: { RESUMED: JSON.stringify(resumed) } }, [option, `${resumeOnTerm}\n${script}`]);
    endWith(engine, claim.turn.id, { kind: "done", result: "Checked." });
    await running.done;
    expect(result(claim.turn.id).turn).toMatchObject({ exit: "failed", failure: { kind: "error" } });
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "person" });
  });

  it("applies an ending saved after the CLI has reported completion", async () => {
    const { start, result, engine, task } = setup();
    const completionWithUsage = { ...completed.codex, usage: { input_tokens: 10, output_tokens: 2 } };
    const { claim, running } = start({ adapter: "codex", command: "sh", ...limits }, hanging(finalMessage.codex, completionWithUsage));
    await expect.poll(() => result(claim.turn.id).entries.some((entry) => entry.type === "usage"), { interval: 10 }).toBe(true);
    endWith(engine, claim.turn.id, { kind: "done", result: "Checked." });
    await running.done;
    expect(result(claim.turn.id).turn.exit).toBe("ok");
    expect(engine.getTask(task.id).state).toBe("done");
  });

  it("still times out if Claude goes back to work after reporting completion", async () => {
    const { start, result, engine } = setup();
    const resumed = { type: "assistant", message: { content: [{ type: "tool_use", id: "more", name: "Bash", input: { command: "echo working" } }] } };
    const { claim, running } = start({ adapter: "claude", command: "sh", ...limits }, hanging(finalMessage.claude, completed.claude, resumed));
    endWith(engine, claim.turn.id, { kind: "done", result: "Checked." });
    await running.done;
    expect(result(claim.turn.id).turn).toMatchObject({ exit: "failed", failure: { kind: "silence" } });
  });

  it("delivers an unread message before applying a chosen ending after cleanup", async () => {
    const { start, result, engine, task, dir } = setup();
    const { claim, running } = start({ adapter: "codex", command: "sh", ...limits }, hanging(finalMessage.codex, completed.codex));
    endWith(engine, claim.turn.id, { kind: "done", result: "Checked." });
    engine.message(task.id, "Please also verify the output.", jo, { holdSeconds: 0 });
    await running.done;
    expect(result(claim.turn.id).turn.exit).toBe("ok");
    expect(engine.getTask(task.id).state).toBe("queued");
    const next = engine.claim(task.id, { adapter: "codex", account: "acc", cwd: dir })!;
    expect(renderBrief(engine.briefs.of(next.turn.id))).toContain("Please also verify the output.");
  });

  const withScript = (agent: AgentConfig): AgentConfig => ({ ...agent, command: join(scriptDir, "fake-claude") });
  const scriptDir = mkdtempSync(join(tmpdir(), "tjorch-fake-"));
  it("stores the native session id at once, the entries and the usage of the turn", async () => {
    const { chmodSync } = await import("node:fs");
    writeFileSync(join(scriptDir, "fake-claude"), '#!/bin/sh\ncat >/dev/null\nprintf \'%s\\n\' "$FAKE_OUTPUT" | head -1\nsleep 0.3\nprintf \'%s\\n\' "$FAKE_OUTPUT" | tail -n +2\nexit $FAKE_EXIT\n');
    chmodSync(join(scriptDir, "fake-claude"), 0o755);
    const { start, engine, task, result } = setup();
    const { claim, running } = start(
      withScript(
        fakeClaude([
          { type: "system", subtype: "init", session_id: "sess-1" },
          { type: "assistant", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }], usage: { input_tokens: 10, cache_read_input_tokens: 4000, cache_creation_input_tokens: 990, output_tokens: 20 } } },
          { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] } },
          { type: "result", is_error: false, usage: { input_tokens: 30, cache_read_input_tokens: 9000, cache_creation_input_tokens: 970, output_tokens: 50 } },
        ]),
      ),
    );
    await sleep(200);
    expect(engine.currentSession(task.id)!.nativeId).toBe("sess-1"); // known while the turn still runs
    await running.done;
    const { turn, entries } = result(claim.turn.id);
    expect(turn.usage).toEqual({ inputTokens: 10_000, cachedTokens: 9000, outputTokens: 50, contextTokens: 5020 });
    expect(entries.map((e) => e.type)).toEqual(["text", "tool", "tool", "usage"]);
    expect(engine.currentSession(task.id)!.contextTokens).toBe(5020);
  });

  it("names a changed file from the directory the agent works in, one elsewhere in full", async () => {
    const { start, result, dir } = setup();
    const write = (id: string, file_path: string) => ({ type: "tool_use", id, name: "Write", input: { file_path, content: "x\n" } });
    const { claim, running } = start(
      withScript(
        fakeClaude([
          { type: "system", subtype: "init", session_id: "sess-1" },
          { type: "assistant", message: { content: [write("a", join(dir, "src/a.ts")), write("b", `${dir}-other/b.ts`), write("c", "c.ts")] } },
          { type: "user", message: { content: ["a", "b", "c"].map((id) => ({ type: "tool_result", tool_use_id: id, content: "ok" })) } },
        ]),
      ),
    );
    await running.done;
    const files = result(claim.turn.id).entries.flatMap((e) => (e.type === "patch" ? e.files.map((f) => f.path) : []));
    expect(files).toEqual(["src/a.ts", `${dir}-other/b.ts`, "c.ts"]);
  });

  it("does not write the tokens of every message of a talkative agent, but the last ones in any case", async () => {
    const { start, engine, result } = setup();
    let written = 0;
    const note = engine.noteProgress.bind(engine);
    engine.noteProgress = (...args) => (written++, note(...args));
    const messages = Array.from({ length: 300 }, (_, i) => ({ type: "assistant", message: { id: `m${i}`, content: [{ type: "text", text: "x" }], usage: { input_tokens: 1, output_tokens: 1 } } }));
    const { claim, running } = start(withScript(fakeClaude([{ type: "system", subtype: "init", session_id: "s" }, ...messages])));
    await running.done;
    expect(result(claim.turn.id).turn.usage).toMatchObject({ inputTokens: 300, outputTokens: 300 });
    expect(written).toBeLessThan(10);
  });

  it("fails the turn with the reset time when the agent reports a spent quota", async () => {
    const { run, engine, task } = setup();
    const { turn } = await run(withScript(fakeClaude([{ type: "system", subtype: "init", session_id: "sess-2" }, { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 4102444800 } }], 1)));
    expect(turn).toMatchObject({ exit: "failed", failure: { kind: "quota", resetAt: "2100-01-01T00:00:00.000Z" }, autoResumed: true });
    expect(engine.getTask(task.id).state).toBe("queued"); // for another account, or for this one in 2100
  });
});
