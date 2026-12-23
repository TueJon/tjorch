import { execFile, spawn } from "node:child_process";
import { constants } from "node:os";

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
      await endMarked([marker]);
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

/**
 * Kills every process that carries one of the markers, wherever it moved: agents run their shell
 * commands in sessions of their own, which a process group does not reach. Also finds what a crashed
 * server left behind, because the marker is stored before anything is started. Returns how many it
 * killed. Never rejects.
 */
export async function endMarked(markers: string[]): Promise<number> {
  if (!markers.length) return 0;
  const wanted = new Set(markers);
  const killed = new Set<number>();
  // Looked for again until none is left: a process may start another one while it is being killed.
  for (let pass = 0; pass < 20; pass++) {
    const found = (await marked()).filter((p) => p.pid !== process.pid && p.markers.some((m) => wanted.has(m)));
    if (!found.length) break;
    for (const { pid } of found) {
      try {
        process.kill(pid, "SIGKILL");
        killed.add(pid);
      } catch {
        // already gone
      }
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  return killed.size;
}

/** All of this user's processes with the markers in their environment, as `ps` shows it on Linux and macOS. */
function marked(): Promise<Array<{ pid: number; markers: string[] }>> {
  return new Promise((resolve) =>
    execFile("ps", ["axeww", "-o", "pid=,command="], { maxBuffer: 512 * 1024 * 1024, timeout: 10_000 }, (_err, stdout) =>
      resolve(
        stdout.split("\n").flatMap((line) => {
          const markers = [...line.matchAll(/ TJORCH_RUN=([\w-]+)/g)].map((m) => m[1]!);
          return markers.length ? [{ pid: parseInt(line, 10), markers }] : [];
        }),
      ),
    ),
  );
}
