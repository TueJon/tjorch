import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { outputOf } from "./user.js";
import { CommandError, type Checkout, type Task, type Write, type WriteInput } from "./types.js";

/** Git in a directory, run by the user the agent runs as: what it creates belongs to them. */
type Git = (dir: string, ...args: string[]) => Promise<string>;
const gitOf = (user: string | null): Git => async (dir, ...args) => (await outputOf(user, "git", ["-C", dir, ...args])).trim();
/** Whether something is at a path, also one the server itself is not allowed into. */
const isThere = (git: Git, path: string): Promise<boolean> => git(path, "rev-parse", "--git-dir").then(() => true, () => existsSync(path));
const exists = (git: Git, dir: string, ref: string): Promise<boolean> => git(dir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`).then(() => true, () => false);

/** The canonical path, so two spellings of one directory cannot be taken for two. */
export function canonicalDirectory(path: string): string {
  try {
    const real = realpathSync(path);
    if (!statSync(real).isDirectory()) throw new Error("not a directory");
    return real;
  } catch (err) {
    throw new CommandError("invalid_input", (err as NodeJS.ErrnoException).code === "EACCES" ? `the server is not allowed into "${path}"` : `"${path}" is not an existing directory`);
  }
}

/** As git sees it: a file that points to the repository, or a directory with a HEAD. Sandboxes leave empty `.git` directories behind. */
function isCheckout(dir: string): boolean {
  const git = join(dir, ".git");
  try {
    const found = statSync(git, { throwIfNoEntry: false });
    if (!found?.isDirectory()) return !!found;
    accessSync(git, constants.X_OK);
  } catch {
    // Guessing "no" would lock the wrong directory.
    throw new CommandError("invalid_input", `the server is not allowed into ${git}, so it cannot tell which checkout this is`);
  }
  return existsSync(join(git, "HEAD"));
}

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
 * because git's index and branch are shared. `dock` is the directory of the task's entry dock. A
 * directory that does not exist is refused now, not when the task starts. `worktree` is what the space says:
 * a write that says nothing itself gets a worktree then, wherever there is git.
 */
export function normalizeWrites(writes: WriteInput[] | undefined, dock: string, worktree = false): Write[] {
  if (writes !== undefined && !Array.isArray(writes)) throw new CommandError("invalid_input", "writes must be a list");
  const result = (writes ?? [{ directory: "." }]).map((write): Write => {
    if (typeof write?.directory !== "string" || !write.directory.trim()) throw new CommandError("invalid_input", 'a write needs a directory; "." is that of the entry dock');
    const { path, git } = checkoutOf(canonicalDirectory(resolve(dock, write.directory)));
    const own = write.worktree ?? (worktree && git);
    if (write.base && !own) throw new CommandError("invalid_input", "only a worktree has a base");
    if (write.worktree && !git) throw new CommandError("invalid_input", `${path} is not a git repository, so the task cannot get a worktree of its own`);
    return { directory: path, worktree: own === true, base: write.base?.trim() || null };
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
  /** What went wrong when the worktrees at these paths were made; their agents have to know. */
  private readonly outdated = new Map<string, string>();
  private readonly fetches = new Map<string, Promise<string | null>>();

  /** `fetchMs` is how long a remote may take. A start that waits for it keeps no other from starting. */
  constructor(private readonly root: string, private readonly fetchMs = 20_000) {}

  /** Where a task writes. Creates nothing. */
  of(task: Pick<Task, "id" | "writes">): Checkout[] {
    return task.writes.map(({ directory, worktree, base }, i) => {
      // Repositories may share a name; the number keeps their worktrees apart.
      const name = `${i ? `${i + 1}-` : ""}${basename(directory)}`;
      return worktree ? { checkout: directory, path: join(this.root, `task-${task.id}`, name), branch: branchOf(task.id), base } : { checkout: directory, path: directory, branch: null, base: null };
    }).map((c) => ({ ...c, outdated: this.outdated.get(c.path) ?? null }));
  }

  /** Creates the worktrees that do not exist yet. Repeatable: called before every turn. */
  async prepare(task: Task, user: string | null = null): Promise<void> {
    const git = gitOf(user);
    // Another user creates its worktrees itself, in a directory that is open to all like that for temporary files.
    if (user !== null && task.writes.some((w) => w.worktree)) mkdirSync(this.root, { recursive: true }), chmodSync(this.root, 0o1777);
    for (const { checkout, path, branch, base } of this.of(task)) {
      if (branch === null) continue;
      if (await isThere(git, path)) {
        // A directory with the right name is not enough: it has to be this repository's worktree on this task's branch.
        const [head, common, own] = await Promise.all([git(path, "rev-parse", "--abbrev-ref", "HEAD"), git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"), git(checkout, "rev-parse", "--path-format=absolute", "--git-common-dir")]).catch(() => []);
        if (head !== branch || !common || common !== own) throw new Error(`${path} exists but is not the worktree of this task (branch ${branch} of ${checkout}); move it away`);
        continue;
      }
      // A reopened task finds its branch again.
      const from = (await exists(git, checkout, `refs/heads/${branch}`)) ? [path, branch] : ["-b", branch, path, await this.startOf(git, task, checkout, base, () => this.fetch(user, checkout, path))];
      await git(checkout, "worktree", "add", "--no-track", ...from);
    }
  }

  /**
   * The commit a task's branch starts from: the named base, else the branch of the task it was
   * created from, else the repository's default branch. Never what happens to be checked out in the
   * shared checkout: that may be somebody's half-done work.
   */
  private async startOf(git: Git, task: Task, checkout: string, base: string | null, fetch: () => Promise<void>): Promise<string> {
    if (base) {
      await fetch();
      if (!base.startsWith("-") && (await exists(git, checkout, base))) return base;
      throw new Error(`${checkout} has no branch or commit "${base}" to start from`);
    }
    if (task.parentId !== null && (await exists(git, checkout, `refs/heads/${branchOf(task.parentId)}`))) return branchOf(task.parentId);
    await fetch();
    const main = await this.mainOf(git, checkout);
    if (main) return main;
    throw new Error(`${checkout} has no default branch (origin/HEAD, main or master); name the base of the worktree`);
  }

  /**
   * Gets what is new at `origin`, so that a task does not start from what the repository knew last week. A remote that
   * cannot be reached stops nobody: the worktree at `path` starts from what is there, and its agent is told.
   */
  private async fetch(user: string | null, checkout: string, path: string): Promise<void> {
    // Two at a time in one repository get into each other's way; both want the same.
    const running = this.fetches.get(checkout) ?? this.fetchOrigin(user, checkout).finally(() => this.fetches.delete(checkout));
    this.fetches.set(checkout, running);
    const problem = await running;
    if (problem !== null) this.outdated.set(path, problem);
  }

  private async fetchOrigin(user: string | null, checkout: string): Promise<string | null> {
    const git = (args: string[], timeout?: number) => outputOf(user, "env", ["GIT_TERMINAL_PROMPT=0", "git", "-C", checkout, ...args], { timeout });
    if (!(await git(["remote"])).split("\n").includes("origin")) return null;
    try {
      await git(["fetch", "--quiet", "origin"], this.fetchMs);
      return null;
    } catch (err) {
      const { killed, stderr, message } = err as { killed?: boolean; stderr?: string; message: string };
      if (killed) return `no answer within ${this.fetchMs / 1000} seconds`;
      return (stderr?.trim() || message).split("\n")[0]!.replace(/\/\/[^/@\s]*@/, "//").slice(0, 200); // no login that stands in the address
    }
  }

  /** The branch or commit the work of the repository comes together in; null if there is none. */
  private async mainOf(git: Git, checkout: string): Promise<string | null> {
    for (const ref of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master", "refs/heads/main", "refs/heads/master"]) if (await exists(git, checkout, ref)) return ref;
    return null;
  }

  /**
   * Removes the branches of finished tasks whose commits are all in the default branch by now. What was squashed
   * there is another commit to git, so such a branch stays. So does one whose worktree is still there.
   */
  async forgetMerged(checkout: string, isFinished: (taskId: number) => boolean, user: string | null = null): Promise<void> {
    const git = gitOf(user);
    const main = await this.mainOf(git, checkout);
    if (!main) return;
    const merged = await git(checkout, "for-each-ref", `--merged=${main}`, "--format=%(refname:short)%(worktreepath)", "refs/heads/tjorch/");
    for (const branch of merged.split("\n")) {
      const id = /^tjorch\/task-(\d+)$/.exec(branch)?.[1];
      if (id && isFinished(Number(id))) await git(checkout, "branch", "-D", branch);
    }
  }

  /** The tasks that have worktrees on this machine. */
  tasksWithWorktrees(): number[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root).flatMap((name) => /^task-(\d+)$/.exec(name)?.[1] ?? []).map(Number).sort((a, b) => a - b);
  }

  /** The worktrees of a task that are there, with the number of files that are not committed. */
  async worktrees(task: Pick<Task, "id" | "writes">, user: string | null = null): Promise<Array<{ path: string; branch: string; uncommitted: number }>> {
    const git = gitOf(user);
    const found = [];
    for (const { path, branch } of this.of(task)) if (branch !== null && (await isThere(git, path))) found.push({ path, branch, uncommitted: (await git(path, "status", "--porcelain")).split("\n").filter(Boolean).length });
    return found;
  }

  /** Removes the task's worktrees. Not by force: one with uncommitted work stays, and git says why. */
  async release(task: Task, user: string | null = null): Promise<void> {
    const git = gitOf(user);
    const dir = join(this.root, `task-${task.id}`);
    if (!existsSync(dir)) return;
    for (const { checkout, path, branch } of this.of(task)) {
      if (branch !== null && (await isThere(git, path))) await git(checkout, "worktree", "remove", path);
      this.outdated.delete(path);
    }
    await outputOf(user, "rmdir", [dir]);
  }
}

/** Where the agent starts: the directory of its dock, or the same place in the worktree if that directory is one the task gets a worktree of. */
export function startDirectory(directory: string, checkouts: Checkout[]): string {
  const own = checkouts.find((c) => c.branch !== null && !relative(c.checkout, directory).startsWith(".."));
  return own ? join(own.path, relative(own.checkout, directory)) : directory;
}
