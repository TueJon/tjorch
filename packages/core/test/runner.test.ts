import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine, OutputHub, adapterOf, killLeftovers, openDb, processStart, readEntries, renderBrief, runTurn, type AgentConfig, type Entry, type RunningTurn } from "../src/index.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "tjorch-runner-"));
  const engine = new Engine(openDb(":memory:"));
  const task = engine.createTask({ goal: "say hello", workspace: dir, agent: "sh" });
  const hub = new OutputHub();
  const start = (agent: AgentConfig, extra: { timeoutMinutes?: number } = {}) => {
    const adapter = adapterOf(agent)!;
    const claim = engine.claim(task.id, { adapter: adapter.id, cwd: dir })!;
    const headless = adapter.headless(agent, renderBrief(engine.briefData(claim.turn.id)), null);
    const running = runTurn(
      engine,
      claim,
      { command: agent.command, args: headless.args, cwd: dir, env: agent.env ?? {}, stdin: headless.stdin, parser: adapter.parser(claim.nativeTotals), ...extra },
      { url: "http://127.0.0.1:0", outputFile: join(dir, "turns", `${claim.turn.id}.jsonl`), killGraceMs: 200, hub },
    );
    return { claim, running };
  };
  const result = (turnId: number) => ({ turn: engine.getTurn(turnId), entries: readEntries(dir, turnId), text: readEntries(dir, turnId).map((e) => ("text" in e ? e.text : "")).join("\n") });
  const run = async (agent: AgentConfig, during?: (running: RunningTurn) => void) => {
    const { claim, running } = start(agent);
    during?.(running);
    await running.done;
    return result(claim.turn.id);
  };
  return { engine, task, run, start, result, dir, hub };
}
const sh = (script: string, extra: Partial<AgentConfig> = {}): AgentConfig => ({ command: "sh", args: ["-c", script], ...extra });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("runTurn", () => {
  it("passes the brief on stdin, never in the arguments, and the turn identity in the environment", async () => {
    const { run, task } = setup();
    process.env.TJORCH_TOKEN = "left over from the server's own environment";
    const { turn, text } = await run(sh('cat; echo; echo "task=$TJORCH_TASK turn=$TJORCH_TURN token=$TJORCH_TOKEN args=$#"'));
    delete process.env.TJORCH_TOKEN;
    expect(turn.exit).toBe("ok");
    expect(text).toContain("## Goal\nsay hello");
    expect(text).toMatch(new RegExp(`task=${task.id} turn=${turn.id} token=[\\w-]{32} args=0`));
  });

  it("passes the brief as an argument only when the configuration asks for {prompt}", async () => {
    const { run } = setup();
    const { text } = await run({ command: "printf", args: ["%s", "{prompt}"] });
    expect(text).toContain("How to end this turn");
  });

  it("records a failing exit with the last output line", async () => {
    const { run, engine, task } = setup();
    const { turn, entries } = await run(sh("echo boom >&2; exit 3"));
    expect(turn).toMatchObject({ exit: "failed", diagnostic: "exit code 3 — boom", failure: { kind: "error" } });
    expect(entries).toMatchObject([{ seq: 1, type: "text", text: "boom", stream: "stderr" }]);
    expect(engine.activeWait(task.id)!.kind).toBe("person");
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
    engine.stop(task.id, "jo");
    const began = Date.now();
    running.interrupt("stopped", "stopped on request");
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
    const timed = other.start(sh("sleep 30"), { timeoutMinutes: 0.002 });
    await timed.running.done;
    expect(other.engine.getTurn(timed.claim.turn.id)).toMatchObject({ exit: "failed", diagnostic: "timed out after 0.002 minutes", failure: { kind: "timeout" } });
  });

  it("ends a turn as interrupted by a restart when the server stops", async () => {
    const { run } = setup();
    const { turn } = await run(sh("sleep 30"), (running) => setTimeout(() => running.interrupt("interrupted", "the server stopped during the turn", { kind: "restart" }), 50));
    expect(turn).toMatchObject({ exit: "interrupted", failure: { kind: "restart" } });
  });

  it("records the agent's process so leftovers can be found by pid and start time", async () => {
    const { start, engine } = setup();
    const { running } = start(sh("sleep 30"));
    await sleep(150);
    const [left] = engine.leftoverProcesses();
    expect(left!.startedAt).toBe(processStart(left!.pid));
    // A process with the same pid but another start time is somebody else's and is left alone.
    expect(killLeftovers([{ pid: left!.pid, startedAt: "Thu Jan  1 00:00:00 1970" }, { pid: left!.pid, startedAt: null }])).toBe(0);
    expect(alive(left!.pid)).toBe(true);
    expect(killLeftovers([left!])).toBe(1);
    await running.done;
  });

  it("shows a watcher an entry only once it can also be read from the file", async () => {
    const { start, hub, dir } = setup();
    const { claim, running } = start(sh("cat >/dev/null; echo one; echo two; sleep 0.2"));
    const missing: number[] = [];
    // Whoever connects at any moment reads the file and then listens; no entry may fall between the two.
    hub.subscribe(claim.turn.id, (entry) => {
      if (entry && !readEntries(dir, claim.turn.id).some((e) => e.seq === entry.seq)) missing.push(entry.seq);
    });
    await running.done;
    expect(missing).toEqual([]);
    expect(readEntries(dir, claim.turn.id)).toHaveLength(2);
  });

  it("streams entries to watchers while the turn runs and says when it is over", async () => {
    const { start, hub } = setup();
    const { claim, running } = start(sh("cat >/dev/null; echo one; sleep 0.1; echo two"));
    const seen: Array<Entry | null> = [];
    hub.subscribe(claim.turn.id, (entry) => seen.push(entry));
    await running.done;
    expect(seen.map((e) => (e && "text" in e ? `${e.seq}:${e.text}` : e))).toEqual(["1:one", "2:two", null]);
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
  const withScript = (agent: AgentConfig): AgentConfig => ({ ...agent, command: join(scriptDir, "fake-claude") });
  const scriptDir = mkdtempSync(join(tmpdir(), "tjorch-fake-"));
  it("stores the native session id at once, the entries and the usage of the turn", async () => {
    const { writeFileSync, chmodSync } = await import("node:fs");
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

  it("fails the turn with the reset time when the agent reports a spent quota", async () => {
    const { run, engine, task } = setup();
    const { turn } = await run(withScript(fakeClaude([{ type: "system", subtype: "init", session_id: "sess-2" }, { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 4102444800 } }], 1)));
    expect(turn).toMatchObject({ exit: "failed", failure: { kind: "quota", resetAt: "2100-01-01T00:00:00.000Z" }, autoResumed: true });
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "time", wakeAt: "2100-01-01T00:00:00.000Z" });
  });
});
