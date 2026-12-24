import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";

/**
 * Agents can run as an OS user of their own (`user` in their configuration). That is the only thing
 * that keeps the server's files from them: whoever runs as the same user can read what it can read.
 * Everything about such an agent goes through `sudo` as that user: its turns and terminals, its git
 * worktrees, and finding and ending what it left behind. docs/separate-user.md has the setup.
 */

export interface Program {
  command: string;
  args: string[];
  /** Null for the root directory. */
  cwd: string | null;
  env: Record<string, string>;
}

const own = (() => {
  try {
    return Number(readFileSync("/proc/self/oom_score_adj", "utf8"));
  } catch {
    return 0; // not Linux
  }
})();
/** When memory runs out, the kernel ends the process with the highest score. That has to be something an agent has started, never the server with all the turns it looks after. */
const FIRST_TO_GO = Math.min(1000, own + 500);

/** Lets the kernel end a process, and all it starts from now on, before the server. One of another user says so itself, in `START`. */
export function expendable(pid: number | undefined): void {
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, String(FIRST_TO_GO), { flag: "r+" });
  } catch {
    // not Linux, or it has already ended
  }
}

/** sudo sets a PATH of its own, and the server may not even be allowed into the directory. So the user's shell does both, and then becomes the program. */
const START = `{ echo ${FIRST_TO_GO} > /proc/self/oom_score_adj; } 2>/dev/null; ` + 'PATH=$TJORCH_PATH; export PATH; unset TJORCH_PATH; cd "$1" || exit 126; shift; exec "$@"';

/** The same program, run by another user. Its environment is what `env` says, and what sudo says about the user. No value gets into the arguments, which everybody on the machine can read. sudo itself is found by the runner's PATH, not by the agent's. */
export function asUser(user: string | null, program: Program): Program & { cwd: string } {
  const { command, args, cwd, env } = program;
  if (user === null) return { command, args, cwd: cwd ?? "/", env };
  const { PATH = "/usr/local/bin:/usr/bin:/bin", ...others } = env;
  const passed: Record<string, string> = { ...others, TJORCH_PATH: PATH };
  return { command: "sudo", args: ["-n", "-H", "-u", user, `--preserve-env=${Object.keys(passed).join(",")}`, "--", "/bin/sh", "-c", START, "sh", cwd ?? "/", command, ...args], cwd: "/", env: { ...passed, PATH: process.env.PATH ?? PATH } };
}

/** Runs a short program to its end and returns what it printed. */
export async function outputOf(user: string | null, command: string, args: string[], { cwd = null, timeout = 60_000, env = {} }: { cwd?: string | null; timeout?: number; env?: Record<string, string> } = {}): Promise<string> {
  const program = asUser(user, { command, args, cwd, env: { PATH: process.env.PATH ?? "", ...env } });
  // Without another user nothing is different from any other call: the environment stays as it is.
  const options = { cwd: program.cwd, maxBuffer: 512 * 1024 * 1024, timeout, env: user === null ? { ...process.env, ...env } : program.env };
  return (await promisify(execFile)(program.command, program.args, options)).stdout;
}

/**
 * Makes sure that a user can run agents and cannot read the runner's secrets, and returns the user's
 * home directory. Nothing is started for a user of whom that is not certain: a wall with a hole is
 * worse than none, because somebody relies on it.
 */
export async function checkUser(user: string, secrets: string[], program: string | null): Promise<{ home: string }> {
  const look = 'p=$1; shift; echo "home $HOME"; for f; do [ -r "$f" ] && echo "reads $f"; done; [ -z "$p" ] || [ -x "$p" ] || echo "lacks $p"; id -u';
  let lines: string[];
  let own: string;
  try {
    lines = (await outputOf(user, "/bin/sh", ["-c", look, "sh", program ?? "", ...secrets])).trim().split("\n");
    own = (await outputOf(null, "id", ["-u"])).trim();
  } catch (err) {
    throw new Error(`nothing can be run as the user "${user}"; see docs/separate-user.md: ${((err as { stderr?: string }).stderr || (err as Error).message).trim()}`);
  }
  const said = (word: string) => lines.filter((line) => line.startsWith(`${word} `)).map((line) => line.slice(word.length + 1));
  if (lines.at(-1) === own) throw new Error(`"${user}" is the user tjorch itself runs as, so nothing is kept from the agent`);
  if (said("reads").length) throw new Error(`the user "${user}" can read ${said("reads").join(" and ")}`);
  if (said("lacks").length) throw new Error(`the user "${user}" cannot run ${said("lacks")[0]}, without which no turn can end`);
  return { home: said("home")[0] ?? "/" };
}
