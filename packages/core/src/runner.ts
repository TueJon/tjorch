import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { renderBrief } from "./brief.js";
import type { ClaimedTurn, Engine } from "./engine.js";
import type { TurnExit } from "./types.js";

/**
 * An agent is configuration: a program and its arguments. The turn brief is passed on stdin, or
 * in place of `{prompt}` if an argument contains it. Nothing is parsed from the agent's output —
 * the agent reports back by running `tjorch turn …`.
 */
export interface AgentConfig {
  command: string;
  args?: string[];
  /** Extra environment for the agent process. */
  env?: Record<string, string>;
  /** The turn is ended as failed after this long. Default 120. */
  timeoutMinutes?: number;
}

export interface RunContext {
  /** Base URL of the tjorch API the agent's `tjorch` commands talk to. */
  url: string;
  /** File the agent's stdout and stderr are appended to. */
  logFile: string;
  /** Directory that contains the `tjorch` executable; put first on the agent's PATH. */
  binDir?: string;
  /** Environment every agent gets, e.g. TJORCH_HOME so the agent's own `tjorch task …` calls find this server. */
  env?: Record<string, string>;
  /** How often to check for a stop request. Default 1000 ms. */
  pollMs?: number;
  /** Grace period between SIGTERM and SIGKILL. Default 10000 ms. */
  killGraceMs?: number;
}

/**
 * Runs one turn: starts the agent, waits until its whole process group is gone, then calls the
 * engine's stop hook exactly once. Never throws; every failure becomes the turn's outcome.
 */
export function runTurn(engine: Engine, claim: ClaimedTurn, agent: AgentConfig, ctx: RunContext): Promise<void> {
  return new Promise((resolve) => {
    const { task, turn, token } = claim;
    const brief = renderBrief(engine.briefData(turn.id));
    const promptAsArg = (agent.args ?? []).some((a) => a.includes("{prompt}"));
    const args = (agent.args ?? []).map((a) => a.replaceAll("{prompt}", brief));

    let finished = false;
    const finish = (exit: TurnExit, diagnostic?: string) => {
      if (finished) return;
      finished = true;
      clearInterval(poll);
      clearTimeout(timeout);
      // The turn counts as ended only once its log is on disk, so whoever reads it next sees all of it.
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        engine.endTurn(turn.id, { exit, diagnostic });
        resolve();
      };
      if (logBroken) return settle();
      log.once("error", settle);
      log.end(settle);
    };

    mkdirSync(dirname(ctx.logFile), { recursive: true });
    const log = createWriteStream(ctx.logFile, { flags: "a" });
    let logBroken = false;
    log.on("error", () => (logBroken = true)); // a full disk must not take the server down; the turn goes on unlogged
    let tail = "";
    const capture = (chunk: Buffer) => {
      if (!logBroken) log.write(chunk);
      tail = (tail + chunk.toString("utf8")).slice(-400);
    };

    let ending: TurnExit | null = null;
    let endingWhy: string | undefined;
    let poll: NodeJS.Timeout | undefined;
    let timeout: NodeJS.Timeout | undefined;

    const child = spawn(agent.command, args, {
      cwd: task.workspace,
      detached: true, // own process group, so the whole tree can be stopped
      stdio: [promptAsArg ? "ignore" : "pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...ctx.env,
        ...agent.env,
        PATH: ctx.binDir ? `${ctx.binDir}:${process.env.PATH ?? ""}` : process.env.PATH,
        TJORCH_URL: ctx.url,
        TJORCH_TASK: String(task.id),
        TJORCH_TURN: String(turn.id),
        TJORCH_TOKEN: token,
      },
    });

    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // already gone
      }
    };
    const end = (exit: TurnExit, why?: string) => {
      if (ending) return;
      ending = exit;
      endingWhy = why;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), ctx.killGraceMs ?? 10_000).unref();
    };

    child.on("error", (err) => finish("failed", `could not start "${agent.command}": ${err.message}`));
    child.on("spawn", () => {
      if (child.pid !== undefined) engine.setProcess(turn.id, child.pid, processStart(child.pid));
      if (!promptAsArg) child.stdin!.end(brief);
    });
    child.stdin?.on("error", () => {}); // agent closed stdin early; its exit code tells the story
    child.stdout!.on("data", capture);
    child.stderr!.on("data", capture);
    // The turn is over when the agent itself exits. Whatever it left running is killed, and its
    // output pipes are given a moment to drain; a helper holding them open cannot stretch the turn.
    child.on("exit", (code, signal) => {
      killGroup("SIGKILL");
      const settle = () => {
        if (ending) return finish(ending, endingWhy);
        if (code === 0) return finish("ok");
        const lastLine = tail.trim().split("\n").at(-1)?.slice(0, 200);
        finish("failed", `${signal ? "killed by " + signal : "exit code " + code}${lastLine ? " — " + lastLine : ""}`);
      };
      child.once("close", settle);
      setTimeout(settle, 2000).unref();
    });

    poll = setInterval(() => {
      if (engine.getTurn(turn.id).stopRequested) end("stopped");
    }, ctx.pollMs ?? 1000);
    const minutes = agent.timeoutMinutes ?? 120;
    timeout = setTimeout(() => end("failed", `timed out after ${minutes} minutes`), minutes * 60_000);
  });
}

/** When the process `pid` was started, as the OS reports it; null if it is gone or cannot be asked. */
export function processStart(pid: number): string | null {
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Kills agent process groups left behind by a previous server process. A process is only killed if
 * it is provably the one we started: same id and same start time. Call before `engine.recover()`.
 */
export function killLeftovers(processes: Array<{ pid: number; startedAt: string | null }>): void {
  for (const { pid, startedAt } of processes) {
    if (startedAt === null || processStart(pid) !== startedAt) continue;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}
