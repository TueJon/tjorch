import type * as Pty from "node-pty";
import { MARKER, type Argv, type Stop } from "@tjorch/core";
import { endMarked, insistEnded, signalMarked } from "./process.js";
import type { Outcome, Running } from "./runner.js";
import type { Screen } from "./screens.js";
import { asUser, expendable } from "./user.js";

export interface TerminalProgram extends Argv {
  user: string | null;
  /** Marks its processes, and says whose they are. */
  marker: string;
  /** Time between asking it to end and killing it. Default 3000 ms. */
  killGraceMs?: number;
}

/**
 * What gives a program a screen of its own: the only part of tjorch that has to be compiled. An installation may be without
 * it, for lack of a compiler or because no agents work there; then this is null, and everything else works.
 */
export const loadPty = (): Promise<typeof Pty | null> => import("node-pty").then(({ default: pty }) => pty, () => null);

/** Runs the program of an agent for a person, on a screen of its own, until it ends by itself or is ended. It has ended when nothing it started is left. */
export function runTerminal(pty: typeof Pty, { user, marker, killGraceMs = 3000, ...argv }: TerminalProgram, left: (why: string) => void): Running & { screen: Screen } {
  const program = asUser(user, { ...argv, env: { ...argv.env, [MARKER]: marker } });
  const child = pty.spawn(program.command, program.args, { name: "xterm-256color", cwd: program.cwd ?? undefined, env: program.env, cols: 120, rows: 40 });
  expendable(child.pid);
  let over = false;
  let stopped: Stop | null = null;
  let kill: NodeJS.Timeout | undefined;
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-child.pid, name);
    } catch {
      // It is gone already, or belongs to another user.
    }
    if (user !== null) void signalMarked(marker, name);
  };
  const exited = new Promise<void>((resolve) => child.onExit(() => resolve()));
  const done = exited.then(async (): Promise<Outcome> => {
    over = true;
    clearTimeout(kill);
    await insistEnded(marker, endMarked, left);
    return stopped ? { exit: stopped.exit, failure: stopped.failure, diagnostic: stopped.why } : { exit: "ok" };
  });
  return {
    done,
    interrupt(stop) {
      if (stopped || over) return;
      stopped = stop;
      signal("SIGHUP");
      kill = setTimeout(() => signal("SIGKILL"), killGraceMs);
    },
    screen: {
      size: () => ({ cols: child.cols, rows: child.rows }),
      onData: (listener) => void child.onData(listener),
      write: (data) => over || child.write(data),
      resize: ({ cols, rows }) => over || child.resize(cols, rows),
      pause: () => child.pause(),
      resume: () => child.resume(),
    },
  };
}
