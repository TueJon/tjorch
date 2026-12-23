import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { OutputParser } from "./adapters/types.js";
import type { ClaimedTurn, Engine } from "./engine.js";
import type { OutputHub } from "./output.js";
import type { Entry, Failure, TurnExit } from "./types.js";

/** The finished command line of a turn, as the adapter and the workspace provider built it. */
export interface Launch {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Text for the agent's stdin: the brief. Never part of the arguments unless the agent's configuration asks for it. */
  stdin: string | null;
  parser: OutputParser;
  timeoutMinutes?: number;
}

export interface RunContext {
  /** Base URL of the tjorch API the agent's `tjorch` commands talk to. */
  url: string;
  /** File the turn's entries are appended to. */
  outputFile: string;
  /** Directory that contains the `tjorch` executable; put first on the agent's PATH. */
  binDir?: string;
  /** Environment every agent gets, e.g. TJORCH_HOME so the agent's own `tjorch task …` calls find this server. */
  env?: Record<string, string>;
  /** Live watchers of the turn. */
  hub?: OutputHub;
  /** Grace period between SIGTERM and SIGKILL. Default 10000 ms. */
  killGraceMs?: number;
}

export interface RunningTurn {
  /** Resolves when the turn is settled in the engine. Never rejects. */
  done: Promise<void>;
  /** Ends the agent: SIGTERM to its process group, SIGKILL after the grace period. */
  interrupt(exit: TurnExit, why?: string, failure?: Failure): void;
}

/**
 * Runs one turn: starts the agent in its own process group, turns its output into entries, and
 * calls the engine's stop hook exactly once when the process is gone. Every failure, also one to
 * start at all, becomes the turn's outcome.
 */
export function runTurn(engine: Engine, claim: ClaimedTurn, launch: Launch, ctx: RunContext): RunningTurn {
  const { task, turn, token } = claim;
  let resolve!: () => void;
  const done = new Promise<void>((r) => (resolve = r));

  mkdirSync(dirname(ctx.outputFile), { recursive: true });
  const out = createWriteStream(ctx.outputFile, { flags: "a" });
  let outBroken = false;
  out.on("error", () => (outBroken = true)); // a full disk must not take the server down; the turn goes on unrecorded
  let seq = 0;
  let tail = "";
  const record = (bodies: ReturnType<OutputParser["line"]>) => {
    for (const body of bodies) {
      const entry = { seq: ++seq, at: new Date().toISOString(), ...body } as Entry;
      // Watchers hear of an entry only once it can be read from the file. Whoever connects reads the
      // file first and then listens, so no entry can fall between the two.
      if (outBroken) ctx.hub?.publish(turn.id, entry);
      else out.write(JSON.stringify(entry) + "\n", () => ctx.hub?.publish(turn.id, entry));
    }
  };
  /** Splits a stream into lines for the parser. Whatever arrives counts as activity, also beyond what is kept. */
  const reader = (stream: "stdout" | "stderr") => {
    let rest = "";
    const feed = (text: string) => {
      tail = (tail + text + "\n").slice(-400);
      record(launch.parser.line(text, stream));
      if (launch.parser.nativeId) engine.noteSession(turn.id, launch.parser.nativeId);
    };
    return {
      data: (chunk: Buffer) => {
        const lines = (rest + chunk.toString("utf8")).split("\n");
        rest = lines.pop()!;
        lines.forEach(feed);
      },
      flush: () => rest && feed(rest),
    };
  };
  const stdout = reader("stdout");
  const stderr = reader("stderr");

  let finished = false;
  let timeout: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  const finish = (exit: TurnExit, diagnostic?: string, failure?: Failure) => {
    if (finished) return; // `error` and `exit` can both fire for one process
    finished = true;
    clearTimeout(timeout);
    clearTimeout(killTimer); // the group is gone; its number may belong to somebody else by the time the timer would fire
    stdout.flush();
    stderr.flush();
    const result = launch.parser.finish();
    // The turn counts as ended only once its output is on disk, so whoever reads it next sees all of it.
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      ctx.hub?.publish(turn.id, null);
      // What the agent itself reported (a spent quota) explains the end better than the exit code.
      const reported = exit !== "stopped" && exit !== "interrupted" ? result.failure : undefined;
      engine.endTurn(turn.id, {
        exit: reported && exit === "ok" ? "failed" : exit,
        diagnostic: diagnostic ?? (reported ? "the agent's quota is used up" : undefined),
        failure: reported ?? failure,
        usage: result.usage ?? undefined,
        nativeTotals: result.nativeTotals,
      });
      resolve();
    };
    if (outBroken) return settle();
    out.once("error", settle);
    out.end(settle);
  };

  let ending: { exit: TurnExit; why?: string; failure?: Failure } | null = null;
  let child: ChildProcess | undefined;
  const killGroup = (signal: NodeJS.Signals) => {
    if (child?.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // already gone
    }
  };
  const interrupt = (exit: TurnExit, why?: string, failure?: Failure) => {
    if (ending || finished) return;
    ending = { exit, why, failure };
    killGroup("SIGTERM");
    killTimer = setTimeout(() => killGroup("SIGKILL"), ctx.killGraceMs ?? 10_000);
    killTimer.unref();
  };

  try {
    child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      detached: true, // own process group, so the whole tree can be stopped
      stdio: [launch.stdin === null ? "ignore" : "pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...ctx.env,
        ...launch.env,
        PATH: ctx.binDir ? `${ctx.binDir}:${process.env.PATH ?? ""}` : process.env.PATH,
        // The identity of the turn replaces whatever the server's own environment carried.
        TJORCH_URL: ctx.url,
        TJORCH_TASK: String(task.id),
        TJORCH_TURN: String(turn.id),
        TJORCH_TOKEN: token,
      },
    });
  } catch (err) {
    // spawn can throw before a process exists, e.g. when the arguments are too long
    finish("failed", `could not start "${launch.command}": ${(err as Error).message}`);
    return { done, interrupt };
  }

  child.on("error", (err) => finish("failed", `could not start "${launch.command}": ${err.message}`));
  // The process is written down in the same breath it was created in, so that a server dying right
  // after this line still leaves a record by which the next one finds and ends the agent.
  if (child.pid !== undefined) engine.setProcess(turn.id, child.pid, processStart(child.pid));
  child.on("spawn", () => {
    if (launch.stdin !== null) child.stdin!.end(launch.stdin);
  });
  child.stdin?.on("error", () => {}); // the agent closed stdin early or died; its exit code tells the story
  child.stdout!.on("data", stdout.data);
  child.stderr!.on("data", stderr.data);
  // The turn is over when the agent itself exits. Whatever it left running is killed, and its
  // output pipes are given a moment to drain; a helper holding them open cannot stretch the turn.
  child.on("exit", (code, signal) => {
    killGroup("SIGKILL");
    const settle = () => {
      if (ending) return finish(ending.exit, ending.why, ending.failure);
      if (code === 0) return finish("ok");
      const lastLine = tail.trim().split("\n").at(-1)?.slice(0, 200);
      // A signal nobody here sent is a kill from outside: not the task's fault.
      if (signal) return finish("failed", `killed from outside by ${signal} (exit ${128 + (SIGNALS[signal] ?? 0)})`, { kind: "killed", signal });
      finish("failed", `exit code ${code}${lastLine ? " — " + lastLine : ""}`);
    };
    child.once("close", settle);
    setTimeout(settle, 2000).unref();
  });

  const minutes = launch.timeoutMinutes ?? 120;
  timeout = setTimeout(() => interrupt("failed", `timed out after ${minutes} minutes`, { kind: "timeout" }), minutes * 60_000);
  return { done, interrupt };
}

const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };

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
export function killLeftovers(processes: Array<{ pid: number; startedAt: string | null }>): number {
  let killed = 0;
  for (const { pid, startedAt } of processes) {
    if (startedAt === null || processStart(pid) !== startedAt) continue;
    try {
      process.kill(-pid, "SIGKILL");
      killed++;
    } catch {
      // already gone
    }
  }
  return killed;
}
