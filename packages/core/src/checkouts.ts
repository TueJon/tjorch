import { execFile } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { ContextProvider } from "@tjorch/plugin-api";
import { CommandError, type Checkout, type Task, type Write, type WriteInput } from "./types.js";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]): Promise<string> => (await exec("git", args, { cwd })).stdout.trim();
const exists = (dir: string, ref: string): Promise<boolean> => git(dir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`).then(() => true, () => false);

/** The canonical path, so two spellings of one directory cannot be taken for two. */
export function canonicalDirectory(path: string): string {
  try {
    const real = realpathSync(path);
    if (!statSync(real).isDirectory()) throw new Error("not a directory");
    return real;
  } catch {
    throw new CommandError("invalid_input", `"${path}" is not an existing directory`);
  }
}

/** The built-in context: a directory. The agent CLI finds its instructions (`AGENTS.md` and the like) there by itself. */
export function directoryContext(directories: string[] = []): ContextProvider {
  return {
    id: "directory",
    async list() {
      return directories.filter((dir) => existsSync(dir)).map((dir) => ({ provider: "directory", ref: dir, title: basename(dir) }));
    },
    async open({ ref }) {
      return { directory: canonicalDirectory(ref) };
    },
    async command(cwd, request) {
      return { command: request.command, args: request.args, cwd: cwd!, env: {} };
    },
  };
}

/** As git sees it: a file that points to the repository, or a directory with a HEAD. Sandboxes leave empty `.git` directories behind. */
const isCheckout = (dir: string): boolean => existsSync(join(dir, ".git", "HEAD")) || (statSync(join(dir, ".git"), { throwIfNoEntry: false })?.isFile() ?? false);

/** The root of the git checkout a directory is in, or the directory itself outside of git. */
function checkoutOf(directory: string): { path: string; git: boolean } {
  for (let dir = directory; ; dir = dirname(dir)) {
    if (isCheckout(dir)) return { path: dir, git: true };
    if (dir === dirname(dir)) return { path: directory, git: false };
  }
}

/** Whether whoever writes in one of two checkouts may change the other. A repository within a repository is not part of it; a plain directory has all that lies in it. */
export function overlap(a: string, b: string): boolean {
  if (a === b) return true;
  const [outer, inner] = a.length < b.length ? [a, b] : [b, a];
  return inner.startsWith(outer.endsWith("/") ? outer : `${outer}/`) && !isCheckout(outer);
}

/**
 * Gives the writes of a task their stored shape. Two directories of one repository are one checkout,
 * because git's index and branch are shared. `context` is the directory of the task's context, or
 * null when only a plugin knows where that is.
 */
export function normalizeWrites(writes: WriteInput[] | undefined, context: string | null): Write[] {
  if (!writes && context === null) throw new CommandError("invalid_input", "say which checkouts the task writes, or that it writes none: its context has no directory tjorch knows");
  const result = (writes ?? [{ directory: "." }]).map((write): Write => {
    if (typeof write?.directory !== "string" || !write.directory.trim()) throw new CommandError("invalid_input", 'a write needs a directory; "." is the directory of the context');
    if (context === null && !isAbsolute(write.directory)) throw new CommandError("invalid_input", `"${write.directory}" says nothing here, because the context has no directory tjorch knows; name the checkout with its full path`);
    if (write.base && !write.worktree) throw new CommandError("invalid_input", "only a worktree has a base");
    const { path, git } = checkoutOf(canonicalDirectory(resolve(context ?? "/", write.directory)));
    if (write.worktree && !git) throw new CommandError("invalid_input", `${path} is not a git repository, so the task cannot get a worktree of its own`);
    return { directory: path, worktree: write.worktree === true, base: write.base?.trim() || null };
  });
  const twice = result.find((w, i) => result.findIndex((other) => other.directory === w.directory) !== i);
  if (twice) throw new CommandError("invalid_input", `the task names the checkout ${twice.directory} twice`);
  return result;
}

const branchOf = (taskId: number): string => `tjorch/task-${taskId}`;

/**
 * The checkouts tasks write in. A task works in a checkout itself, which is then locked for it, or
 * in a git worktree of its own, which needs no lock: `<root>/task-<id>/<name>` on the branch
 * `tjorch/task-<id>`.
 */
export class Checkouts {
  constructor(private readonly root: string) {}

  /** Where a task writes. Creates nothing. */
  of(task: Pick<Task, "id" | "writes">): Checkout[] {
    return task.writes.map(({ directory, worktree, base }, i) => {
      // Repositories may share a name; the number keeps their worktrees apart.
      const name = `${i ? `${i + 1}-` : ""}${basename(directory)}`;
      return worktree ? { checkout: directory, path: join(this.root, `task-${task.id}`, name), branch: branchOf(task.id), base } : { checkout: directory, path: directory, branch: null, base: null };
    });
  }

  /** Creates the worktrees that do not exist yet. Repeatable: called before every turn. */
  async prepare(task: Task): Promise<void> {
    for (const { checkout, path, branch, base } of this.of(task)) {
      if (branch === null) continue;
      if (existsSync(path)) {
        // A directory with the right name is not enough: it has to be this repository's worktree on this task's branch.
        const [head, common, own] = await Promise.all([git(path, "rev-parse", "--abbrev-ref", "HEAD"), git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"), git(checkout, "rev-parse", "--path-format=absolute", "--git-common-dir")]).catch(() => []);
        if (head !== branch || !common || common !== own) throw new Error(`${path} exists but is not the worktree of this task (branch ${branch} of ${checkout}); move it away`);
        continue;
      }
      // A reopened task finds its branch again.
      const from = (await exists(checkout, `refs/heads/${branch}`)) ? [path, branch] : ["-b", branch, path, await this.startOf(task, checkout, base)];
      await git(checkout, "worktree", "add", "--no-track", ...from);
    }
  }

  /**
   * The commit a task's branch starts from: the named base, else the branch of the task it was
   * created from, else the repository's default branch. Never what happens to be checked out in the
   * shared checkout: that may be somebody's half-done work.
   */
  private async startOf(task: Task, checkout: string, base: string | null): Promise<string> {
    if (base) {
      if (!base.startsWith("-") && (await exists(checkout, base))) return base;
      throw new Error(`${checkout} has no branch or commit "${base}" to start from`);
    }
    if (task.parentId !== null && (await exists(checkout, `refs/heads/${branchOf(task.parentId)}`))) return branchOf(task.parentId);
    for (const ref of ["refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"]) if (await exists(checkout, ref)) return ref;
    throw new Error(`${checkout} has no default branch (origin/HEAD, main or master); name the base of the worktree`);
  }

  /** Removes the task's worktrees. Not by force: one with uncommitted work stays, and git says why. The branches always stay. */
  async release(task: Task): Promise<void> {
    for (const { checkout, path, branch } of this.of(task)) if (branch !== null && existsSync(path)) await git(checkout, "worktree", "remove", path);
  }
}

/** Where the agent starts: the context's directory, or the same place in the worktree if that directory is one the task gets a worktree of. */
export function startDirectory(directory: string | null, checkouts: Checkout[]): string | null {
  if (directory === null) return null;
  const own = checkouts.find((c) => c.branch !== null && !relative(c.checkout, directory).startsWith(".."));
  return own ? join(own.path, relative(own.checkout, directory)) : directory;
}
