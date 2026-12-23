import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { Task, WorkspaceProvider } from "@tjorch/plugin-api";
import { canonicalDirectory } from "./engine.js";

const exec = promisify(execFile);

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
  const exists = (dir: string, ref: string) => git(dir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`).then(() => true, () => false);

  /**
   * The commit a task's branch starts from: the option `base`, else the branch of the task it was
   * created from, else the repository's default branch. Never what happens to be checked out in the
   * shared directory: that may be somebody's half-done work.
   */
  const startOf = async (dir: string, task: Task): Promise<string> => {
    const { base } = task.workspaceOptions;
    if (typeof base === "string" && base) {
      if (!base.startsWith("-") && (await exists(dir, base))) return base;
      throw new Error(`${dir} has no branch or commit "${base}" to start from`);
    }
    if (task.parentId !== null && (await exists(dir, `refs/heads/tjorch/task-${task.parentId}`))) return `tjorch/task-${task.parentId}`;
    for (const ref of ["refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"]) if (await exists(dir, ref)) return ref;
    throw new Error(`${dir} has no default branch (origin/HEAD, main or master); name one with the workspace option "base"`);
  };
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
      if (existsSync(path)) {
        // A directory with the right name is not enough: it has to be this repository's worktree on this task's branch.
        const [head, common, own] = await Promise.all([git(path, "rev-parse", "--abbrev-ref", "HEAD"), git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"), git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")]).then(
          (results) => results.map((r) => r.stdout.trim()),
          () => [],
        );
        if (head !== branch || !common || common !== own) throw new Error(`${path} exists but is not the worktree of this task (branch ${branch} of ${dir}); move it away`);
      } else {
        await git(dir, "rev-parse", "--git-dir").catch(() => {
          throw new Error(`${dir} is not a git repository, so the task cannot get its own worktree`);
        });
        // A reopened task finds its branch again.
        const known = await git(dir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).then(() => true, () => false);
        await git(dir, "worktree", "add", "--no-track", ...(known ? [path, branch] : ["-b", branch, path, await startOf(dir, task)]));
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
