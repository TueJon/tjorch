import type { Stop } from "@tjorch/core";
import { supervise } from "./process.js";
import type { Outcome, Running } from "./runner.js";

/** What a probe may print, as it is sent. */
const MAX_PRINTED = 2_000_000;
/** What is kept of why it failed. */
const MAX_DIAGNOSTIC = 16_000;
/** What it gets between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 2000;

export interface Probe {
  command: string;
  args: string[];
  /** What all its processes carry. */
  marker: string;
  cwd: string | null;
  env: Record<string, string>;
  timeoutMs: number;
}

/** Runs the program of a probe. `left` is told why it does not count as ended although it has exited. */
export function runProbe({ timeoutMs, ...program }: Probe, left: (why: string) => void): Running {
  const said = { stdout: [] as string[], stderr: [] as string[] };
  let printed = 0;
  let stopped: Stop | null = null;
  const interrupt = (stop: Stop) => {
    stopped ??= stop;
    running.stop();
  };
  const fail = (why: string) => interrupt({ exit: "failed", why: `the probe was stopped: ${why}` });
  const running = supervise({
    ...program,
    stdin: null,
    killGraceMs: KILL_GRACE_MS,
    onLeft: left,
    onLine(line, stream) {
      if ((printed += Buffer.byteLength(JSON.stringify(line))) <= MAX_PRINTED) said[stream].push(line);
      else fail("it printed too much");
    },
  });
  const limit = setTimeout(() => fail("it ran too long"), timeoutMs);
  const done = running.ended.then(({ code, signal, error }): Outcome => {
    clearTimeout(limit);
    if (stopped) return { exit: stopped.exit, failure: stopped.failure, diagnostic: stopped.why };
    if (code === 0) return { exit: "ok", findings: said.stdout.join("\n") };
    const why = error ?? `${signal ? `ended from outside by ${signal}` : `exit code ${code}`}: ${said.stderr.join("\n").trim() || said.stdout.join("\n").trim() || "the probe printed nothing"}`;
    return { exit: "failed", diagnostic: why.slice(-MAX_DIAGNOSTIC) };
  });
  return { done, interrupt };
}
