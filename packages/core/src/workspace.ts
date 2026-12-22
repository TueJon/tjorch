import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { canonicalDirectory, type Lease } from "./engine.js";
import type { Task, WorkspaceInfo } from "./types.js";

const exec = promisify(execFile);

/** What a provider is asked to start: the agent and its arguments, not a finished command line. */
export interface CommandRequest {
  /** Id of the agent's adapter: `claude`, `codex`, `generic`. */
  agent: string;
  /** The agent's program as configured. */
  command: string;
  args: string[];
  /** A headless turn, or a terminal a person sits at. */
  mode: "headless" | "terminal";
  taskId: number;
  sessionId: number;
}

export interface Argv {
  command: string;
  args: string[];
  cwd: string;
  /** Added to the environment of the process. */
  env: Record<string, string>;
}

/**
 * Where tasks run. tjorch asks a provider for a place (`acquire`), for the command line that
 * starts an agent there (`command`), and gives the place back when the task is done (`release`).
 * `directory` is built in; plugins register others.
 */
export interface WorkspaceProvider {
  id: string;
  /** The workspaces a person can choose from. */
  list(actor: string): Promise<WorkspaceInfo[]>;
  /** The place for this task. Called before each turn of a task that holds no lease, so it must be repeatable. */
  acquire(ref: string, task: Task): Promise<Lease>;
  /** Headless turns and terminals both go through here, so both get the same rules and environment. */
  command(lease: Lease, request: CommandRequest): Promise<Argv>;
  release(lease: Lease): Promise<void>;
}

export interface DirectoryProviderOptions {
  /** Directories offered by `list`. Any existing directory can be used, listed or not. */
  directories?: string[];
  /** Where per-task git worktrees are created. */
  worktreeRoot: string;
}

/**
 * The built-in provider: a workspace is a directory. With the task's workspace option
 * `worktree: true` every task gets its own git worktree on its own branch, so several tasks can
 * work on one repository at the same time.
 */
export function directoryProvider(options: DirectoryProviderOptions): WorkspaceProvider {
  const git = (cwd: string, ...args: string[]) => exec("git", args, { cwd });
  return {
    id: "directory",
    async list() {
      return (options.directories ?? []).filter((dir) => existsSync(dir)).map((dir) => ({ provider: "directory", ref: dir, title: basename(dir), path: dir }));
    },
    async acquire(ref, task) {
      const dir = canonicalDirectory(ref);
      if (task.workspaceOptions.worktree !== true) return { cwd: dir, lockKey: dir };
      const path = join(options.worktreeRoot, `task-${task.id}`);
      const branch = `tjorch/task-${task.id}`;
      if (!existsSync(path)) {
        await git(dir, "rev-parse", "--git-dir").catch(() => {
          throw new Error(`${dir} is not a git repository, so the task cannot get its own worktree`);
        });
        // A reopened task finds its branch again; a new one branches off the current commit.
        const known = await git(dir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).then(() => true, () => false);
        await git(dir, "worktree", "add", ...(known ? [path, branch] : ["-b", branch, path]));
      }
      return { cwd: path, lockKey: path, data: { repository: dir, worktree: path } };
    },
    async command(lease, request) {
      return { command: request.command, args: request.args, cwd: lease.cwd, env: {} };
    },
    async release(lease) {
      if (typeof lease.data?.worktree !== "string" || typeof lease.data.repository !== "string") return;
      // Without --force: a worktree with uncommitted work stays, and git says why. The branch always stays.
      await git(lease.data.repository, "worktree", "remove", lease.data.worktree);
    },
  };
}
