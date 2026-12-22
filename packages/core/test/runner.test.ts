import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine, openDb, runTurn, type AgentConfig } from "../src/index.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "tjorch-runner-"));
  const engine = new Engine(openDb(":memory:"));
  const task = engine.createTask({ goal: "say hello", workspace: dir, agent: "sh" });
  const run = async (agent: AgentConfig, during?: () => void) => {
    const claim = engine.claim(task.id, { adapter: "generic", cwd: dir })!;
    const logFile = join(dir, `${claim.turn.id}.log`);
    const done = runTurn(engine, claim, agent, { url: "http://127.0.0.1:0", logFile, pollMs: 20, killGraceMs: 200 });
    during?.();
    await done;
    return { turn: engine.getTurn(claim.turn.id), log: readFileSync(logFile, "utf8") };
  };
  return { engine, task, run, dir };
}
const sh = (script: string, extra: Partial<AgentConfig> = {}): AgentConfig => ({ command: "sh", args: ["-c", script], ...extra });

describe("runTurn", () => {
  it("passes the brief on stdin and the turn identity in the environment", async () => {
    const { run, task } = setup();
    const { turn, log } = await run(sh('cat; echo; echo "task=$TJORCH_TASK turn=$TJORCH_TURN token=${TJORCH_TOKEN:+set} cwd=$PWD"'));
    expect(turn.exit).toBe("ok");
    expect(log).toContain("## Goal\nsay hello");
    expect(log).toContain(`task=${task.id} turn=${turn.id} token=set cwd=`);
  });

  it("passes the brief as an argument when the config asks for {prompt}", async () => {
    const { run } = setup();
    const { log } = await run({ command: "printf", args: ["%s", "{prompt}"] });
    expect(log).toContain("How to end this turn");
  });

  it("records a failing exit with the last output line", async () => {
    const { run, engine, task } = setup();
    const { turn } = await run(sh("echo boom >&2; exit 3"));
    expect(turn.exit).toBe("failed");
    expect(turn.diagnostic).toBe("exit code 3 — boom");
    expect(engine.getTask(task.id).state).toBe("waiting");
  });

  it("records a program that cannot be started", async () => {
    const { run } = setup();
    const { turn } = await run({ command: "definitely-not-a-real-agent" });
    expect(turn.exit).toBe("failed");
    expect(turn.diagnostic).toContain("could not start");
  });

  it("stops the whole process tree on request", async () => {
    const { run, engine, task } = setup();
    const { turn } = await run(sh("sleep 30 & sleep 30"), () => setTimeout(() => engine.stop(task.id), 50));
    expect(turn.exit).toBe("stopped");
    expect(engine.activeWait(task.id)!.kind).toBe("human");
  });

  it("does not let a background helper that keeps the output open stretch a finished turn", async () => {
    const { run } = setup();
    const started = Date.now();
    const { turn } = await run(sh("sleep 30 & echo finished"));
    expect(turn.exit).toBe("ok");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("ends a turn that runs too long", async () => {
    const { run } = setup();
    const { turn } = await run(sh("sleep 30", { timeoutMinutes: 0.001 }));
    expect(turn.exit).toBe("failed");
    expect(turn.diagnostic).toContain("timed out");
  });
});
