import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { constants } from "node:os";
import { MARKER, userOf } from "@tjorch/core";
import { asUser, expendable, outputOf } from "./user.js";

/** What became of the processes with some markers. */
export interface Ended {
  killed: number;
  /** Markers of processes that may still be there: they could not be looked for, or did not die. */
  left: string[];
  /** Why, when something is left. */
  why?: string;
}

/** How a process went: `code`, or the `signal` that ended it, or the `error` that kept it from starting. */
export interface ProcessEnd {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
}

export interface Supervised {
  /** Writes a line to a program that was started with `talk`. */
  send(line: string): void;
  /** Tells such a program that nothing more will come. */
  hangUp(): void;
  /** SIGTERM to the process group, and SIGKILL to everything after the grace period. */
  stop(): void;
  /** Resolves when the process and everything it started are gone and its output has been read. Never rejects. */
  ended: Promise<ProcessEnd>;
}

export interface ProcessOptions {
  command: string;
  args: string[];
  cwd: string | null;
  env: Record<string, string>;
  stdin: string | null;
  /** Keeps stdin open for `send`, until `hangUp`. */
  talk?: boolean;
  /** Value of `TJORCH_RUN` in the process and all it starts. */
  marker: string;
  killGraceMs: number;
  /** Told, again and again, why the process does not count as ended although it has exited: something it started is still there. */
  onLeft?(why: string): void;
  /** For tests. */
  endProcesses?: typeof endMarked;
  onLine(line: string, stream: "stdout" | "stderr"): void;
  /** Asked after each piece of output. Nothing more is read until the promise it returns resolves, and a program that goes on printing has to wait. */
  full?(): Promise<void> | null;
}

/** A line longer than this is handed over in pieces, so no output can fill the memory. */
const MAX_LINE = 16_000_000;

/** Starts a program without a shell and sees to it that nothing it started outlives it. */
export function supervise(options: ProcessOptions): Supervised {
  const { stdin, marker } = options;
  const user = userOf(marker);
  const { command, args, cwd, env } = asUser(user, { ...options, env: { ...options.env, [MARKER]: marker } });
  let child: ReturnType<typeof spawn>;
  try {
    // Its own process group, so that a stop reaches what the program started in the usual way.
    child = spawn(command, args, { cwd, env, detached: true, stdio: [stdin === null ? "ignore" : "pipe", "pipe", "pipe"] });
  } catch (err) {
    // spawn can throw before a process exists, e.g. when the arguments are too long
    return { send() {}, hangUp() {}, stop() {}, ended: Promise.resolve({ code: null, signal: null, error: (err as Error).message }) };
  }
  expendable(child.pid);
  const readers = (["stdout", "stderr"] as const).map((name) => {
    const stream = child[name]!.setEncoding("utf8");
    // The beginning of a line that has not ended yet, in the pieces it came in: a long one is put together only once.
    let begun: string[] = [];
    let length = 0;
    const flush = () => {
      const line = begun.join("");
      (begun = []), (length = 0);
      if (line) options.onLine(line, name);
    };
    stream.on("data", (chunk: string) => {
      const lines = chunk.split("\n");
      const rest = lines.pop()!;
      if (lines.length) {
        begun.push(lines[0]!);
        lines[0] = begun.join("");
        (begun = []), (length = 0);
        for (const line of lines) options.onLine(line, name);
      }
      if (rest) begun.push(rest), (length += rest.length);
      if (length > MAX_LINE) flush();
      const full = options.full?.();
      if (full) stream.pause(), void full.then(() => stream.resume());
    });
    return flush;
  });
  child.stdin?.on("error", () => {}); // it closed stdin early or died; its exit code tells the story
  child.on("spawn", () => stdin !== null && !options.talk && child.stdin!.end(stdin));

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
      if (user === null) signalGroup("SIGKILL");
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
    send: (line) => void (child.stdin!.writable && child.stdin!.write(line + "\n")),
    hangUp: () => void child.stdin!.end(),
    stop() {
      if (force) return;
      if (user === null) signalGroup("SIGTERM");
      else void signalMarked(marker, "SIGTERM");
      force = setTimeout(() => (user === null ? signalGroup("SIGKILL") : void signalMarked(marker, "SIGKILL")), options.killGraceMs).unref();
    },
  };
}

/** The exit code a shell would report for a signal. */
export const signalExitCode = (signal: NodeJS.Signals): number => 128 + (constants.signals[signal] ?? 0);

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
      const users = [...new Set(left.map(userOf))];
      const found = (await Promise.all(users.map(marked))).flat().filter((p) => p.pid !== process.pid && left.includes(p.marker));
      left = left.filter((marker) => found.some((p) => p.marker === marker));
      for (const { pid, marker } of found) {
        if (await kill(pid, marker, "SIGKILL")) killed.add(pid);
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

/** Sends a signal to all processes with a marker, once. What it does not reach is ended by `endMarked`. */
export async function signalMarked(marker: string, signal: NodeJS.Signals): Promise<void> {
  const found = await marked(userOf(marker)).catch(() => []);
  await Promise.all(found.filter((p) => p.marker === marker).map(({ pid }) => kill(pid, marker, signal)));
}

/** Signals a process that still carries the marker; by now its number may belong to another one. */
async function kill(pid: number, marker: string, signal: NodeJS.Signals): Promise<boolean> {
  const user = userOf(marker);
  if (user !== null) {
    const same = LINUX ? 'grep -qzxF "$2" "/proc/$1/environ"' : 'ps eww -o command= -p "$1" | grep -qF "$2"';
    return outputOf(user, "/bin/sh", ["-c", `${same} && kill -s "$3" "$1"`, "sh", String(pid), `${MARKER}=${marker}`, signal.slice(3)]).then(() => true, () => false);
  }
  if ((await markerOf(pid)) !== marker) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false; // already gone, or not ours; the next look tells
  }
}

const LINUX = existsSync("/proc/self/environ");

/** The markers of all processes of a user, null for the runner's own. */
export const markersOf = async (user: string | null): Promise<string[]> => [...new Set((await marked(user)).map(({ marker }) => marker))];

/** All processes of a user, by default the runner's own, with a marker in the environment they were started with. */
async function marked(user: string | null): Promise<Array<{ pid: number; marker: string }>> {
  // Another user may not be set up yet. Then nothing can be asked as that user, and nothing runs either.
  return lookedAt(user).catch(async (err) => {
    if (user !== null && (await hasNoProcesses(user))) return [];
    throw err;
  });
}

const hasNoProcesses = (user: string) => outputOf(null, "ps", ["-U", user, "-o", "pid="]).then(() => false, (err: { code?: unknown }) => err.code === 1);

async function lookedAt(user: string | null): Promise<Array<{ pid: number; marker: string }>> {
  if (user !== null && LINUX) {
    // The last line tells a look that found nothing from one that did not happen.
    const found = await outputOf(user, "/bin/sh", ["-c", `cd /proc && grep -zH "^${MARKER}=" [0-9]*/environ 2>/dev/null | tr "\\0" "\\n"; echo looked`]);
    if (!found.endsWith("looked\n")) throw new Error(`the processes of ${user} were not looked at`);
    return found.split("\n").flatMap((line) => {
      const [, pid, marker] = /^(\d+)\/environ:\w+=(.+)$/.exec(line) ?? [];
      return pid ? [{ pid: Number(pid), marker: marker! }] : [];
    });
  }
  if (LINUX) {
    const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name)).map(Number);
    const markers = await Promise.all(pids.map(markerOf));
    return pids.flatMap((pid, i) => (markers[i] ? [{ pid, marker: markers[i] }] : []));
  }
  return (await outputOf(user, "ps", ["axeww", "-o", "pid=,command="])).split("\n").flatMap((line) => {
    const marker = markerIn(line.split(" "));
    return marker ? [{ pid: parseInt(line, 10), marker }] : [];
  });
}

/** The marker of one process; null when it has none, is gone, or belongs to somebody else. */
async function markerOf(pid: number): Promise<string | null> {
  if (LINUX) return readFile(`/proc/${pid}/environ`, "utf8").then((text) => markerIn(text.split("\0")), () => null);
  return outputOf(null, "ps", ["eww", "-o", "command=", "-p", String(pid)]).then((text) => markerIn(text.split(" ")), () => null);
}

const markerIn = (words: string[]): string | null => words.findLast((word) => word.startsWith(`${MARKER}=`))?.slice(MARKER.length + 1).trim() || null;
