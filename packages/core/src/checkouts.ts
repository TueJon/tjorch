import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Row } from "./rows.js";
import type { Store } from "./store.js";
import { outputOf } from "./user.js";
import { CommandError, type Checkout, type Task, type Write, type WriteInput } from "./types.js";

/** Git in a directory, run by the user the agent runs as: what it creates belongs to them. */
type Git = (dir: string, ...args: string[]) => Promise<string>;
const gitOf = (user: string | null): Git => async (dir, ...args) => (await outputOf(user, "git", ["-C", dir, ...args])).trim();
/** Whether something is at a path, also one the server itself is not allowed into. */
const isThere = (git: Git, path: string): Promise<boolean> => git(path, "rev-parse", "--git-dir").then(() => true, () => existsSync(path));
/** The commit a name stands for, or null if there is none. */
const commitOf = (git: Git, dir: string, name: string): Promise<string | null> => git(dir, "rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`).catch(() => null);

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

/** Things that belong to checkouts, to be found by those that share files with one. */
export class PerCheckout<T> {
  private readonly at = new Map<string, T[]>();
  private readonly below = new Map<string, T[]>();
  private readonly plain = new Map<string, boolean>();

  add(path: string, value: T): void {
    const put = (map: Map<string, T[]>, key: string) => void (map.get(key)?.push(value) ?? map.set(key, [value]));
    put(this.at, path);
    for (let dir = path; dir !== dirname(dir); ) put(this.below, (dir = dirname(dir)));
  }

  /** What was added for a checkout or for one that whoever writes here may change. A repository within a repository is not part of it; a plain directory has all that lies in it. */
  near(path: string): T[] {
    const found = [...(this.at.get(path) ?? [])];
    for (let dir = path; dir !== dirname(dir); ) if (this.at.has((dir = dirname(dir))) && this.isPlain(dir)) found.push(...this.at.get(dir)!);
    if (this.below.has(path) && this.isPlain(path)) found.push(...this.below.get(path)!);
    return found;
  }

  private isPlain(path: string): boolean {
    let plain = this.plain.get(path);
    if (plain === undefined) this.plain.set(path, (plain = !isCheckout(path)));
    return plain;
  }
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

/** A worktree as the database knows it. Only that says whose a directory and a branch are; their names say nothing. */
interface Owned {
  id: number;
  taskId: number;
  checkout: string;
  /** Within the directory of all worktrees. */
  path: string;
  /** Where the task goes on: the branch that was checked out last. */
  branch: string;
  /** The commit it began from; null for one from before that was written down. */
  base: string | null;
  /** Written beside the branches made for it, in the configuration of the repository, where another installation sees it. */
  mark: string;
  /** The user whose git made it, if that is not the server's. */
  user: string | null;
  /** `making` until git is through with it: what a crash leaves then holds nobody's work. */
  state: "making" | "there" | "gone";
  outdated: string | null;
}
const rowToOwned = (r: Row): Owned => ({ ...(r as unknown as Owned), taskId: r.task_id as number });

/**
 * What tools make again from what is committed. It keeps no worktree. Everything else that git ignores does: a
 * report, a key somebody has typed, a local database. docs/operation.md has this list as well.
 */
const MADE_AGAIN = [
  "node_modules", "bower_components", "vendor", ".venv", "venv", "__pycache__", "*.pyc", "*.egg-info", ".tox", ".nox", ".gradle", ".terraform",
  "dist", "build", "target", "bin", "obj", "*.o", "*.class", "*.tsbuildinfo", ".next", ".nuxt", ".svelte-kit", ".astro", ".turbo", ".vite",
  ".*cache", "coverage", ".nyc_output", ".coverage", "*.log", ".DS_Store",
];
const madeAgain = new RegExp(`(^|/)(${MADE_AGAIN.map((name) => name.replaceAll(".", "\\.").replaceAll("*", "[^/]*")).join("|")})(/|$)`);

/** Prints which of some files or directories in $1 are nowhere else: no link, not empty, and not the same as in the shared checkout, $2. */
const ONLY_HERE = 'cd "$1" || exit 1; shared=$2; shift 2; for p; do [ -L "${p%/}" ] || [ -z "$(find "$p" ! -type d | head -n 1)" ] || diff -rq -- "$p" "$shared/$p" >/dev/null 2>&1 || printf "%s\\0" "$p"; done';

/** What a worktree holds that would be lost with it. */
export interface Held {
  /** How many files are not committed. */
  uncommitted: number;
  /** Why it cannot go, in words; null if it can. */
  why: string | null;
}

const listed = (names: string[]): string => `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`;

/**
 * The checkouts tasks write in. A task works in a checkout itself, which is then locked for it, or
 * in a git worktree of its own, which needs no lock: `<root>/task-<id>/<name>`, on the branch `tjorch/task-<id>`
 * at first. The agent may go on with other branches, or none; it stays the task's worktree, and nothing in it is
 * thrown away unless it is somewhere else as well.
 */
export class Checkouts {
  private readonly fetches = new Map<string, Promise<string | null>>();
  private readonly order = new Map<string, Promise<unknown>>();

  /** `fetchMs` is how long a remote may take. A start that waits for it keeps no other from starting. */
  constructor(private readonly store: Store, private readonly root: string, private readonly fetchMs = 20_000) {}

  /** Where a task writes. Creates nothing. */
  of(task: Pick<Task, "id" | "writes">): Checkout[] {
    const taken = new Set(this.store.all("select path from worktrees where task_id = ?", task.id).map((r) => r.path as string));
    return task.writes.map(({ directory, worktree, base }, i) => {
      if (!worktree) return { checkout: directory, path: directory, branch: null, base: null, outdated: null };
      const own = this.owned(task.id, directory);
      if (own) return { checkout: directory, path: join(this.root, own.path), branch: own.branch, base: own.base ?? base, outdated: own.outdated };
      // Repositories may share a name; a number keeps their worktrees apart.
      let path = "";
      for (let n = i + 1; !path || taken.has(path); n++) path = join(`task-${task.id}`, `${n > 1 ? `${n}-` : ""}${basename(directory)}`);
      taken.add(path);
      return { checkout: directory, path: join(this.root, path), branch: `tjorch/task-${task.id}`, base, outdated: null };
    });
  }

  private owned(taskId: number, checkout: string): Owned | null {
    const row = this.store.one("select * from worktrees where task_id = ? and checkout = ?", taskId, checkout);
    return row ? rowToOwned(row) : null;
  }

  /** The worktrees of a task that are there, also of checkouts it does not write in any more. */
  private present(taskId: number): Owned[] {
    return this.store.all("select * from worktrees where task_id = ? and state != 'gone' order by id", taskId).map(rowToOwned);
  }

  private set(own: Owned, change: Partial<Pick<Owned, "branch" | "base" | "state" | "outdated">>): void {
    Object.assign(own, change);
    this.store.run("update worktrees set branch = ?, base = ?, state = ?, outdated = ? where id = ?", own.branch, own.base, own.state, own.outdated, own.id);
  }

  /** One after the other: what is done to one task's worktrees, and what changes the branches of one repository. */
  private inOrder<T>(about: string, work: () => Promise<T>): Promise<T> {
    const mine = (this.order.get(about) ?? Promise.resolve()).then(work);
    const over = mine.catch(() => {}).then(() => void (this.order.get(about) === over && this.order.delete(about)));
    this.order.set(about, over);
    return mine;
  }

  /** Creates the worktrees that do not exist yet. Repeatable: called before every turn. */
  async prepare(task: Task, user: string | null = null): Promise<void> {
    if (!task.writes.some((w) => w.worktree)) return;
    // Another user creates its worktrees itself, in a directory that is open to all like that for temporary files.
    mkdirSync(this.root, { recursive: true });
    if (user !== null) chmodSync(this.root, 0o1777);
    await this.inOrder(`task ${task.id}`, async () => {
      for (const { checkout, path, branch } of this.of(task)) if (branch !== null) await this.ready(task, checkout, path, user);
    });
  }

  private async ready(task: Task, checkout: string, path: string, user: string | null): Promise<void> {
    const git = gitOf(user);
    let own = this.owned(task.id, checkout);
    if (own?.state === "making") await this.discard(git, own);
    if (own?.state === "there" && own.user !== user && (await isThere(gitOf(own.user), path))) {
      const as = (name: string | null) => (name === null ? "the user of the server" : `the user "${name}"`);
      throw new Error(`an agent that runs as ${as(own.user)} has worked on this task in ${path}, and one that runs as ${as(user)} cannot go on there. Give the task to an agent that runs as ${as(own.user)}. Or, as ${as(own.user)}, commit what is in it, remove it with \`git -C ${checkout} worktree remove ${path}\`, and send the task back to work; it goes on from the same branch then`);
    }
    if (await isThere(git, path)) {
      if (own?.state !== "there") throw new Error(`${path} exists but is not the worktree of this task; move it away`);
      // The agent may have made a branch of its own, or have been cut off in the middle of a rebase: whatever is checked out, it is the task's.
      const [at, common] = await Promise.all([path, checkout].map((dir) => git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-cdup"))).catch(() => []);
      if (!at || at !== common?.split("\n")[0]) throw new Error(`${path} exists but is not a worktree of ${checkout} any more; move it away`);
      const branch = await git(path, "symbolic-ref", "--quiet", "--short", "HEAD").catch(() => own!.branch);
      if (branch !== own.branch) this.set(own, { branch });
      return;
    }
    const before = own;
    const goOn = before && (await this.inOrder(checkout, async () => (await this.unregister(git, before), this.whereToGoOn(git, before))));
    const start = goOn ? { from: goOn.commit, outdated: null } : await this.startOf(git, task, checkout, task.writes.find((w) => w.directory === checkout)!.base, user);
    await this.inOrder(checkout, async () => {
      const branch = goOn?.branch ?? (await this.freeName(git, task.id, checkout));
      if (own) this.set(own, { branch, base: goOn ? own.base : start.from, state: "making", outdated: start.outdated });
      else {
        this.store.run("insert into worktrees (task_id, checkout, path, branch, base, mark, user, state, outdated) values (?, ?, ?, ?, ?, ?, ?, 'making', ?)", task.id, checkout, relative(this.root, path), branch, start.from, randomBytes(8).toString("hex"), user, start.outdated);
        own = this.owned(task.id, checkout)!;
      }
      if (own.user !== user) this.store.run("update worktrees set user = ? where id = ?", user, own.id);
      if (!goOn?.branch) await this.create(git, own, branch, start.from);
      await git(checkout, "worktree", "add", path, branch);
      this.set(own, { state: "there" });
    });
  }

  /** Makes a branch and writes beside it for whom. */
  private async create(git: Git, own: Owned, branch: string, commit: string): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        await git(own.checkout, "config", `branch.${branch}.tjorch`, own.mark);
        break;
      } catch (err) {
        // An agent may be changing the same file in this moment, and git does not wait for that.
        if (tries === 5 || !String((err as Error).message).includes("could not lock")) throw err;
        await new Promise((r) => setTimeout(r, 100 * tries));
      }
    }
    await git(own.checkout, "branch", "--no-track", branch, commit);
  }

  /** Whose the branches of a repository are, as far as somebody has written it down. */
  private async marks(git: Git, checkout: string): Promise<Map<string, string>> {
    const lines = await git(checkout, "config", "--get-regexp", "^branch\\..*\\.tjorch$").catch(() => ""); // none
    return new Map(lines.split("\n").map((line) => /^branch\.(.*)\.tjorch (.*)$/.exec(line)).filter((m) => m !== null).map((m) => [m[1]!, m[2]!]));
  }

  /** A name for a new branch of a task. One that exists belongs to somebody else, for instance to a data directory from before. */
  private async freeName(git: Git, taskId: number, checkout: string): Promise<string> {
    const taken = new Set((await git(checkout, "for-each-ref", "--format=%(refname:short)", "refs/heads/tjorch/")).split("\n"));
    for (let n = 1; ; n++) {
      const name = `tjorch/task-${taskId}${n > 1 ? `-${n}` : ""}`;
      if (!taken.has(name)) return name;
    }
  }

  /**
   * Where a task goes on whose worktree is gone: on its branch, or on a new one from the same commit if somebody has
   * checked that out elsewhere. Null if the branch is gone, because it was merged, or if there is one of the same name
   * by now that is somebody else's: then the task starts anew.
   */
  private async whereToGoOn(git: Git, own: Owned): Promise<{ branch: string | null; commit: string } | null> {
    const commit = await commitOf(git, own.checkout, `refs/heads/${own.branch}`);
    if (commit === null || ((await this.marks(git, own.checkout)).get(own.branch) ?? own.mark) !== own.mark) return null;
    const elsewhere = await git(own.checkout, "for-each-ref", "--format=%(worktreepath)", `refs/heads/${own.branch}`);
    return { branch: elsewhere ? null : own.branch, commit };
  }

  /**
   * The commit a task's branch starts from: the named base, else where the worktree of the task stands it was
   * created from, else the repository's default branch. Never what happens to be checked out in the
   * shared checkout: that may be somebody's half-done work.
   */
  private async startOf(git: Git, task: Task, checkout: string, base: string | null, user: string | null): Promise<{ from: string; outdated: string | null }> {
    if (base) {
      const outdated = await this.fetch(user, checkout);
      const from = await commitOf(git, checkout, base);
      if (from) return { from, outdated };
      throw new Error(`${checkout} has no branch or commit "${base}" to start from`);
    }
    const parent = task.parentId === null ? null : this.owned(task.parentId, checkout);
    if (parent) {
      const from = (parent.state === "there" && (await commitOf(git, join(this.root, parent.path), "HEAD"))) || (await this.inOrder(checkout, () => this.whereToGoOn(git, parent)))?.commit;
      if (from) return { from, outdated: null };
    }
    const outdated = await this.fetch(user, checkout);
    const main = await this.mainOf(git, checkout);
    if (main) return { from: (await commitOf(git, checkout, main))!, outdated };
    throw new Error(`${checkout} has no default branch (origin/HEAD, main or master); name the base of the worktree`);
  }

  /**
   * Gets what is new at `origin`, so that a task does not start from what the repository knew last week. A remote that
   * cannot be reached stops nobody: the worktree starts from what is there, and its agent is told what was wrong.
   */
  private fetch(user: string | null, checkout: string): Promise<string | null> {
    // Two at a time in one repository get into each other's way; both want the same.
    const running = this.fetches.get(checkout) ?? this.fetchOrigin(user, checkout).finally(() => this.fetches.delete(checkout));
    this.fetches.set(checkout, running);
    return running;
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

  /** The branch the work of the repository comes together in; null if there is none. */
  private async mainOf(git: Git, checkout: string): Promise<string | null> {
    for (const ref of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master", "refs/heads/main", "refs/heads/master"]) if (await commitOf(git, checkout, ref)) return ref;
    return null;
  }

  /**
   * Removes the branches made for finished tasks whose commits are all in the default branch by now. What was squashed
   * there is another commit to git, so such a branch stays. So does one that is checked out somewhere, and every one
   * that an agent or a person has made.
   */
  async forgetMerged(checkout: string): Promise<void> {
    await this.inOrder(checkout, async () => {
      const gone = this.store.all("select w.* from worktrees w join tasks t on t.id = w.task_id where w.checkout = ? and w.state = 'gone' and t.finished_at is not null", checkout).map(rowToOwned);
      for (const user of new Set(gone.map((own) => own.user))) {
        const git = gitOf(user);
        const main = await this.mainOf(git, checkout);
        if (!main) return;
        const marks = await this.marks(git, checkout);
        const free = await git(checkout, "for-each-ref", `--merged=${main}`, "--format=%(if)%(worktreepath)%(then)%(else)%(refname:short)%(end)", "refs/heads/tjorch/");
        // Those from before there were marks are known by their names.
        for (const branch of free.split("\n").filter(Boolean)) if (gone.some((own) => (marks.get(branch) ?? (own.branch === branch ? own.mark : null)) === own.mark)) await git(checkout, "branch", "-D", branch);
        const left = new Set((await git(checkout, "for-each-ref", "--format=%(refname:short)", "refs/heads/")).split("\n"));
        for (const own of gone) if (own.user === user && !left.has(own.branch)) this.store.run("delete from worktrees where id = ?", own.id);
      }
    });
  }

  /** The worktrees of a task that are there, with what would be lost with them. */
  async worktrees({ id }: Pick<Task, "id">): Promise<Array<{ path: string; branch: string } & Held>> {
    const found = [];
    for (const own of this.present(id)) {
      const [git, path] = [gitOf(own.user), join(this.root, own.path)];
      if (await isThere(git, path)) found.push({ path, branch: own.branch, ...(await this.heldBy(git, own).catch((err: Error) => ({ uncommitted: 0, why: `git cannot say what is in it: ${err.message.trim()}` }))) });
    }
    return found;
  }

  /** Removes the task's worktrees. One that holds what is nowhere else stays, and the error says what that is. */
  async release({ id }: Pick<Task, "id">): Promise<void> {
    await this.inOrder(`task ${id}`, async () => {
      const stays: string[] = [];
      for (const own of this.present(id)) await this.takeBack(own).catch((err: Error) => stays.push(err.message.trim()));
      if (stays.length) throw new Error(stays.join("; "));
    });
  }

  private async takeBack(own: Owned): Promise<void> {
    const [git, path] = [gitOf(own.user), join(this.root, own.path)];
    if (own.state === "making") return this.discard(git, own);
    if (await isThere(git, path)) {
      const { why } = await this.heldBy(git, own);
      if (why) throw new Error(`${path}: ${why}`);
    } else if (!(await isThere(git, own.checkout))) return this.set(own, { state: "gone" }); // the repository is gone as well
    await this.inOrder(own.checkout, () => this.unregister(git, own));
    this.set(own, { state: "gone", outdated: null });
    await outputOf(own.user, "rmdir", [dirname(path)]).catch(() => {}); // another one is still in it
  }

  /** Removes what git had not finished making. */
  private async discard(git: Git, own: Owned): Promise<void> {
    const path = join(this.root, own.path);
    await outputOf(own.user, "rm", ["-rf", path]);
    await this.inOrder(own.checkout, () => git(own.checkout, "worktree", "remove", "--force", path).catch(() => "")); // git may not know it yet
    this.set(own, { state: "gone" });
  }

  /**
   * Takes a worktree away from git, and its directory if that is still there. What was checked out is kept: the
   * task goes on there when it is reopened. Commits on no branch get one, or git would delete them, unless the
   * task's own or the default branch has them.
   */
  private async unregister(git: Git, own: Owned): Promise<void> {
    const { checkout } = own;
    const path = join(existsSync(this.root) ? realpathSync(this.root) : this.root, own.path);
    const entry = (await git(checkout, "worktree", "list", "--porcelain")).split("\n\n").map((text) => text.split("\n")).find(([first]) => first === `worktree ${path}`);
    if (!entry) return;
    const said = (word: string) => entry.find((line) => line.startsWith(`${word} `))?.slice(word.length + 1);
    let branch = said("branch")?.replace("refs/heads/", "");
    if (!branch) {
      const commit = said("HEAD")!;
      const isIn = async (ref: string | null) => ref !== null && (await git(checkout, "merge-base", "--is-ancestor", commit, ref).then(() => true, () => false));
      if (!(await isIn(`refs/heads/${own.branch}`)) && !(await isIn(await this.mainOf(git, checkout)))) await this.create(git, own, (branch = await this.freeName(git, own.taskId, checkout)), commit);
    }
    if (branch) this.set(own, { branch });
    // Git removes none with submodules without this; that nothing is lost has been seen to.
    await git(checkout, "worktree", "remove", "--force", path);
  }

  /** What is in a worktree and nowhere else: files that are not committed, or that git ignores and nothing makes again, and commits in submodules, whose repositories go with it. */
  private async heldBy(git: Git, own: Owned): Promise<Held> {
    const path = join(this.root, own.path);
    const submodules = (await git(path, "submodule", "--quiet", "foreach", "--recursive", "printf '%s\\n' \"$displaypath\"")).split("\n").filter(Boolean);
    const ignored: string[] = [];
    const unpushed: string[] = [];
    let uncommitted = 0;
    for (const inner of ["", ...submodules]) {
      const dir = join(path, inner);
      const files = (await git(dir, "status", "--porcelain", "-z", "--no-renames", "--ignored=matching", "--ignore-submodules=none")).split("\0").filter(Boolean);
      if (!inner) uncommitted = files.filter((file) => !file.startsWith("!!")).length;
      const local = files.filter((file) => file.startsWith("!!")).map((file) => file.slice(3)).filter((file) => !madeAgain.test(file));
      // The arguments of a program are limited, and more than this nobody reads.
      if (local.length) ignored.push(...(await outputOf(own.user, "/bin/sh", ["-c", ONLY_HERE, "sh", dir, join(own.checkout, inner), ...local.slice(0, 1000)])).split("\0").filter(Boolean).map((file) => join(inner, file)));
      if (inner && (await git(dir, "rev-list", "--max-count=1", "HEAD", "--branches", "--glob=refs/stash", "--not", "--remotes"))) unpushed.push(inner);
    }
    const why = [
      uncommitted && `${uncommitted} file${uncommitted === 1 ? " is" : "s are"} not committed`,
      ignored.length && `git ignores ${listed(ignored)}, so ${ignored.length === 1 ? "it is" : "they are"} nowhere else`,
      unpushed.length && `commits in the submodule${unpushed.length === 1 ? "" : "s"} ${listed(unpushed)} are at no remote`,
    ].filter(Boolean);
    return { uncommitted, why: why.join(", ") || null };
  }
}

/** Where the agent starts: the directory of its dock, or the same place in the worktree if that directory is one the task gets a worktree of. */
export function startDirectory(directory: string, checkouts: Checkout[]): string {
  if (checkouts.every((c) => c.branch === null)) return directory;
  const real = canonicalDirectory(directory);
  const { path } = checkoutOf(real);
  const own = checkouts.find((c) => c.branch !== null && c.checkout === path);
  return own ? join(own.path, relative(path, real)) : directory;
}
