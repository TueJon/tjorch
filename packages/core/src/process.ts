import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { constants } from "node:os";
import { promisify } from "node:util";

/** Environment variable that marks every process started for a turn or a terminal. */
export const MARKER = "TJORCH_RUN";

/** How a process went: `code`, or the `signal` that ended it, or the `error` that kept it from starting. */
export interface ProcessEnd {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
}

export interface Supervised {
  /** SIGTERM to the process group, and SIGKILL to everything after the grace period. */
  stop(): void;
  /** Resolves when the process and everything it started are gone and its output has been read. Never rejects. */
  ended: Promise<ProcessEnd>;
}

export interface ProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string | null;
  /** Value of `TJORCH_RUN` in the process and all it starts. */
  marker: string;
  killGraceMs: number;
  /** Told, again and again, why the process does not count as ended although it has exited: something it started is still there. */
  onLeft?(why: string): void;
  /** For tests. */
  endProcesses?: typeof endMarked;
  onLine(line: string, stream: "stdout" | "stderr"): void;
}

/** A line longer than this is handed over in pieces, so no output can fill the memory. */
const MAX_LINE = 16_000_000;

/** Starts a program without a shell and sees to it that nothing it started outlives it. */
export function supervise(options: ProcessOptions): Supervised {
  const { command, args, cwd, env, stdin, marker } = options;
  let child: ReturnType<typeof spawn>;
  try {
    // Its own process group, so that a stop reaches what the program started in the usual way.
    child = spawn(command, args, { cwd, env: { ...env, [MARKER]: marker }, detached: true, stdio: [stdin === null ? "ignore" : "pipe", "pipe", "pipe"] });
  } catch (err) {
    // spawn can throw before a process exists, e.g. when the arguments are too long
    return { stop() {}, ended: Promise.resolve({ code: null, signal: null, error: (err as Error).message }) };
  }
  const readers = (["stdout", "stderr"] as const).map((name) => {
    let rest = "";
    child[name]!.setEncoding("utf8").on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      if (rest.length > MAX_LINE) lines.push(rest), (rest = "");
      for (const line of lines) options.onLine(line, name);
    });
    return () => rest && options.onLine(rest, name);
  });
  child.stdin?.on("error", () => {}); // it closed stdin early or died; its exit code tells the story
  child.on("spawn", () => stdin !== null && child.stdin!.end(stdin));

  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, signal);
    } catch {
      // already gone
    }
  };
  let force: NodeJS.Timeout | undefined;
  const ended = new Promise<ProcessEnd>((resolve) => {
    child.on("error", (err) => resolve({ code: null, signal: null, error: err.message }));
    // It is over when the program itself exits. A helper that holds its output open cannot stretch it.
    child.on("exit", async (code, signal) => {
      clearTimeout(force);
      const closed = new Promise((r) => child.once("close", r));
      signalGroup("SIGKILL");
      await insistEnded(marker, options.endProcesses ?? endMarked, (why) => options.onLeft?.(why));
      await Promise.race([closed, new Promise((r) => setTimeout(r, 2000))]);
      resolve({ code, signal });
    });
  }).then((end) => {
    readers.forEach((flush) => flush());
    return end;
  });
  return {
    ended,
    stop() {
      signalGroup("SIGTERM");
      force ??= setTimeout(() => signalGroup("SIGKILL"), options.killGraceMs).unref();
    },
  };
}

/** The exit code a shell would report for a signal. */
export const signalExitCode = (signal: NodeJS.Signals): number => 128 + (constants.signals[signal] ?? 0);

/** What became of the processes with some markers. */
export interface Ended {
  killed: number;
  /** Markers of processes that may still be there: they could not be looked for, or did not die. */
  left: string[];
  /** Why, when something is left. */
  why?: string;
}

/**
 * Kills every process that carries one of the markers, wherever it moved: agents run their shell
 * commands in sessions of their own, which a process group does not reach. Also finds what a crashed
 * server left behind, because the marker is stored before anything is started. Says honestly what is
 * left: whoever goes on although something is may have two writers in one checkout. Never rejects.
 */
export async function endMarked(markers: string[]): Promise<Ended> {
  const killed = new Set<number>();
  let left = markers;
  let why = "";
  // Looked for again until none is left: a process may start another one while it is being killed.
  for (let pass = 0; left.length && pass < 40; pass++) {
    if (pass) await new Promise((r) => setTimeout(r, Math.min(10 * pass, 100)));
    try {
      const found = (await marked()).filter((p) => p.pid !== process.pid && left.includes(p.marker));
      left = left.filter((marker) => found.some((p) => p.marker === marker));
      for (const { pid, marker } of found) {
        if (await kill(pid, marker)) killed.add(pid);
      }
      why = `the processes ${found.map((p) => p.pid).join(", ")} do not end`;
    } catch (err) {
      why = `the running processes cannot be listed: ${(err as Error).message}`;
    }
  }
  return { killed: killed.size, left, ...(left.length ? { why } : {}) };
}

/** Ends the processes with a marker, however long that takes. */
export async function insistEnded(marker: string, end: typeof endMarked, waiting: (why: string) => void): Promise<void> {
  for (let wait = 250; ; wait = Math.min(wait * 2, 10_000)) {
    const { left, why } = await end([marker]);
    if (!left.length) return;
    waiting(why!);
    await new Promise((r) => setTimeout(r, wait).unref());
  }
}

/** Kills a process that still carries the marker; by now its number may belong to another one. */
async function kill(pid: number, marker: string): Promise<boolean> {
  if ((await markerOf(pid)) !== marker) return false;
  try {
    process.kill(pid, "SIGKILL");
    return true;
  } catch {
    return false; // already gone, or not ours; the next look tells
  }
}

const LINUX = existsSync("/proc/self/environ");

/** All of this user's processes with a marker in the environment they were started with. */
async function marked(): Promise<Array<{ pid: number; marker: string }>> {
  if (LINUX) {
    const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name)).map(Number);
    const markers = await Promise.all(pids.map(markerOf));
    return pids.flatMap((pid, i) => (markers[i] ? [{ pid, marker: markers[i] }] : []));
  }
  return (await ps("axeww", "-o", "pid=,command=")).split("\n").flatMap((line) => {
    const marker = markerIn(line.split(" "));
    return marker ? [{ pid: parseInt(line, 10), marker }] : [];
  });
}

/** The marker of one process; null when it has none, is gone, or belongs to somebody else. */
async function markerOf(pid: number): Promise<string | null> {
  if (LINUX) return readFile(`/proc/${pid}/environ`, "utf8").then((text) => markerIn(text.split("\0")), () => null);
  return ps("eww", "-o", "command=", "-p", String(pid)).then((text) => markerIn(text.split(" ")), () => null);
}

const markerIn = (words: string[]): string | null => words.findLast((word) => word.startsWith(`${MARKER}=`))?.slice(MARKER.length + 1).trim() || null;

const ps = async (...args: string[]): Promise<string> => (await promisify(execFile)("ps", args, { maxBuffer: 512 * 1024 * 1024, timeout: 10_000 })).stdout;
