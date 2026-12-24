import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { CommandError, passes, untilStored, type Checkout, type LeftBehind, type Looked, type NamedCommit, type Place, type Prepare, type TaskRef, type Write } from "@tjorch/core";
import type { RunnerRecords, Tree } from "./records.js";
import { outputOf } from "./user.js";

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
    const real = realpathSync.native(path);
    if (!statSync(real).isDirectory()) throw new Error("not a directory");
    return real;
  } catch (err) {
    throw new CommandError("invalid_input", (err as NodeJS.ErrnoException).code === "EACCES" ? `the server is not allowed into "${path}"` : `"${path}" is not an existing directory`);
  }
}

/** Where a path leads, whatever links there are on the way, and as far as that can be seen from here. */
function endOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const above = dirname(path);
    return above === path ? path : join(endOf(above), basename(path));
  }
}

/** Whether a path leads to a directory or into it. */
export function leadsInto(path: string, directory: string): boolean {
  const way = relative(endOf(directory), endOf(path));
  return way !== ".." && !way.startsWith(`..${sep}`);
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
function checkoutOf(directory: string): Place {
  for (let dir = directory; ; dir = dirname(dir)) {
    if (isCheckout(dir)) return { path: dir, git: true };
    if (dir === dirname(dir)) return { path: directory, git: false };
  }
}

/** Which checkout a directory is in. One that does not exist is refused. */
export const checkoutAt = (directory: string): Place => checkoutOf(canonicalDirectory(directory));

/** The same of several, as the machine answers it. */
export const lookAt = async (directories: string[]): Promise<Looked> => new Map(directories.map((directory) => [directory, checkoutAt(directory)]));

/** The checkout a path is in, whether it exists or not. */
export const rootOf = (path: string): string => checkoutOf(endOf(path)).path;

/** Git gets no object it lacks from anywhere: the settings of a repository say which program does that. */
const HERE_ONLY = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };

/** The commit a name stands for. The repository may belong to the user the agents run as, and the runner looks into it itself: nothing that lies there may run. */
export const commitNamed = async ({ directory, ref }: NamedCommit): Promise<string> =>
  (await outputOf(null, "git", ["-c", "safe.directory=*", "-C", directory, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { env: HERE_ONLY })).trim();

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

/** Prints which files in $1 git has been told to overlook (`--assume-unchanged`, `--skip-worktree`) although they are not as it knows them. Those a sparse checkout leaves out do not exist. */
const OVERLOOKED = `cd "$1" || exit 1; git -c core.quotePath=false ls-files -v | LC_ALL=C sed -n 's/^[a-zS] //p' | while IFS= read -r file; do case $file in '"'*) ;; *) [ -e "$file" ] || [ -L "$file" ] || continue; [ "$(git hash-object -- "$file")" = "$(git rev-parse ":./$file")" ] && continue ;; esac; printf '%s\\n' "$file"; done`;
const overlooked = async (user: string | null, dir: string): Promise<string[]> => (await outputOf(user, "/bin/sh", ["-c", OVERLOOKED, "sh", dir])).split("\n").filter(Boolean);

/** The settings of a repository may hide new files from its status. */
const CHANGES = ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=normal"];

const GONE = { state: "gone", outdated: null, uncommitted: 0, why: null } as const;

const listed = (names: string[]): string => `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`;

/**
 * The checkouts tasks write in. A task works in a checkout itself, which is then locked for it, or
 * in a git worktree of its own, which needs no lock: `<root>/task-<id>/<name>`, on the branch `tjorch/task-<id>`
 * at first. The agent may go on with other branches, or none; it stays the task's worktree, and nothing in it is
 * thrown away unless it is somewhere else as well. Only what is written down says whose a directory and a branch are;
 * their names say nothing.
 */
export class Checkouts {
  private readonly fetches = new Map<string, Promise<string | null>>();
  private readonly order = new Map<string, Promise<unknown>>();

  /** `fetchMs` is how long a remote may take. A start that waits for it keeps no other from starting. */
  constructor(private readonly records: RunnerRecords, readonly root: string, private readonly log: (message: string) => void = () => {}, private readonly fetchMs = 20_000) {}

  private at(own: Tree): string {
    return join(this.root, own.path);
  }

  private set(own: Tree, change: Partial<Tree>): void {
    Object.assign(own, change);
    this.records.writeTree(own);
  }

  /** One after the other: what is done to one task's worktrees, and what changes the branches of one repository. */
  private inOrder<T>(about: string, work: () => Promise<T>): Promise<T> {
    const mine = (this.order.get(about) ?? Promise.resolve()).then(work);
    const over = mine.catch(() => {}).then(() => void (this.order.get(about) === over && this.order.delete(about)));
    this.order.set(about, over);
    return mine;
  }

  /** Creates the worktrees of a task that do not exist yet, and says where it writes. Repeatable: called before every turn. */
  async prepare({ task, parent, writes }: Pick<Prepare, "task" | "parent" | "writes">, user: string | null = null): Promise<Checkout[]> {
    const itself = ({ directory }: Write): Checkout => ({ checkout: directory, path: directory, branch: null, base: null, outdated: null });
    if (!writes.some((w) => w.worktree)) return writes.map(itself);
    // Another user creates its worktrees itself, in a directory that is open to all like that for temporary files.
    mkdirSync(this.root, { recursive: true });
    if (user !== null) chmodSync(this.root, 0o1777);
    return this.inOrder(`task ${task.key}`, async () => {
      for (const own of this.records.trees(task.key)) if (own.over) this.set(own, { over: false, uncommitted: 0, why: null });
      const checkouts: Checkout[] = [];
      for (const [i, write] of writes.entries()) {
        if (!write.worktree) checkouts.push(itself(write));
        else {
          const own = await this.ready(task, parent, write, i, user);
          checkouts.push({ checkout: own.checkout, path: this.at(own), branch: own.branch, base: own.base, outdated: own.outdated });
        }
      }
      return checkouts;
    });
  }

  /** Where the worktree of a checkout belongs that has none yet. */
  private placeOf(task: TaskRef, checkout: string, index: number): string {
    const own = this.records.trees(task.key).map((tree) => tree.path);
    // A server that was brought back from a copy gives a number a second time. The task that had it keeps its directory.
    const others = new Set(this.records.treesOfNumber(task.id).filter((tree) => tree.task.key !== task.key).map((tree) => dirname(tree.path)));
    let dir = own[0] && dirname(own[0]);
    for (let n = 1; !dir || others.has(dir); n++) dir = `task-${task.id}${n > 1 ? `-${n}` : ""}`;
    // Repositories may share a name; a number keeps their worktrees apart.
    let path = "";
    for (let n = index + 1; !path || own.includes(path); n++) path = join(dir, `${n > 1 ? `${n}-` : ""}${basename(checkout)}`);
    return path;
  }

  private async ready(task: TaskRef, parent: TaskRef | null, { directory: checkout, base }: Write, index: number, user: string | null): Promise<Tree> {
    const git = gitOf(user);
    const before = this.records.trees(task.key).find((tree) => tree.checkout === checkout) ?? null;
    if (before?.state === "making") await this.discard(git, before);
    const path = join(this.root, before?.path ?? this.placeOf(task, checkout, index));
    if (before?.state === "there" && before.user !== user && (await isThere(gitOf(before.user), path))) {
      const as = (name: string | null) => (name === null ? "the user tjorch itself runs as" : `the user "${name}"`);
      throw new Error(`an agent that runs as ${as(before.user)} has worked on this task in ${path}, and one that runs as ${as(user)} cannot go on there. Give the task to an agent that runs as ${as(before.user)}. Or, as ${as(before.user)}, commit what is in it, remove it with \`git -C ${checkout} worktree remove ${path}\`, and send the task back to work; it goes on from the same branch then`);
    }
    if (await isThere(git, path)) {
      if (before?.state !== "there") throw new Error(`${path} exists but is not the worktree of this task; move it away`);
      // The agent may have made a branch of its own, or have been cut off in the middle of a rebase: whatever is checked out, it is the task's.
      const [at, common] = await Promise.all([path, checkout].map((dir) => git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-cdup"))).catch(() => []);
      if (!at || at !== common?.split("\n")[0]) throw new Error(`${path} exists but is not a worktree of ${checkout} any more; move it away`);
      const branch = await git(path, "symbolic-ref", "--quiet", "--short", "HEAD").catch(() => before.branch);
      if (branch !== before.branch) this.set(before, { branch });
      return before;
    }
    const goOn = before && (await this.inOrder(checkout, async () => (await this.unregister(git, before), this.whereToGoOn(git, before))));
    const start = goOn ? { from: goOn.commit, outdated: null } : await this.startOf(git, parent, checkout, base, user);
    return this.inOrder(checkout, async () => {
      const branch = goOn?.branch ?? (await this.freeName(git, task.id, checkout));
      const own: Tree = before ?? { task, checkout, path: relative(this.root, path), branch, base: null, outdated: null, mark: randomBytes(8).toString("hex"), user, state: "making", over: false, uncommitted: 0, why: null };
      this.set(own, { branch, base: goOn ? own.base : start.from, state: "making", outdated: start.outdated, user });
      if (!goOn?.branch) await this.create(git, own, branch, start.from);
      await git(checkout, "worktree", "add", path, branch);
      this.set(own, { state: "there" });
      return own;
    });
  }

  /** Makes a branch and writes beside it for whom. */
  private async create(git: Git, own: Tree, branch: string, commit: string): Promise<void> {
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
  private async whereToGoOn(git: Git, own: Tree): Promise<{ branch: string | null; commit: string } | null> {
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
  private async startOf(git: Git, parent: TaskRef | null, checkout: string, base: string | null, user: string | null): Promise<{ from: string; outdated: string | null }> {
    if (base) {
      const outdated = await this.fetch(user, checkout);
      const from = await commitOf(git, checkout, base);
      if (from) return { from, outdated };
      throw new Error(`${checkout} has no branch or commit "${base}" to start from`);
    }
    const above = parent && this.records.trees(parent.key).find((tree) => tree.checkout === checkout);
    if (above) {
      const from = (above.state === "there" && (await commitOf(git, this.at(above), "HEAD"))) || (await this.inOrder(checkout, () => this.whereToGoOn(git, above)))?.commit;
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
  private async forgetMerged(checkout: string): Promise<void> {
    await this.inOrder(checkout, async () => {
      const gone = this.records.treesOver().filter((own) => own.checkout === checkout && own.state === "gone");
      for (const user of new Set(gone.map((own) => own.user))) {
        const git = gitOf(user);
        const main = await this.mainOf(git, checkout);
        if (!main) return;
        const marks = await this.marks(git, checkout);
        const free = await git(checkout, "for-each-ref", `--merged=${main}`, "--format=%(if)%(worktreepath)%(then)%(else)%(refname:short)%(end)", "refs/heads/tjorch/");
        // Those from before there were marks are known by their names.
        for (const branch of free.split("\n").filter(Boolean)) if (gone.some((own) => (marks.get(branch) ?? (own.branch === branch ? own.mark : null)) === own.mark)) await git(checkout, "branch", "-D", branch);
        const left = new Set((await git(checkout, "for-each-ref", "--format=%(refname:short)", "refs/heads/")).split("\n"));
        for (const own of gone) if (own.user === user && !left.has(own.branch)) this.set(own, { state: "merged" });
      }
    });
  }

  /**
   * A task is over: its worktrees go. They stay while an agent of it still works, which `busy` says of the key of a task,
   * and as long as they hold what is nowhere else. `tidy` looks again.
   */
  async release({ id, key }: TaskRef, busy: (key: string) => boolean): Promise<void> {
    // Nobody says so again while the connection holds.
    await this.inOrder(`task ${key}`, () => untilStored(`that task ${id} is over could not be written down`, () => {
      for (const own of this.records.trees(key)) if (!own.over) this.set(own, { over: true });
    }, this.log));
    await this.tidy(busy, key);
  }

  /** Removes what the task, or every one, has left that is over. */
  async tidy(busy: (key: string) => boolean, key?: string): Promise<void> {
    const over = () => this.records.treesOver(key);
    for (const each of new Set(over().map((own) => own.task.key))) {
      await this.inOrder(`task ${each}`, async () => {
        for (const own of this.records.treesOver(each)) if (own.state !== "gone" && !busy(each)) await this.takeBack(own);
      });
    }
    for (const checkout of new Set(over().filter((own) => own.state === "gone" && existsSync(own.checkout)).map((own) => own.checkout))) {
      await this.forgetMerged(checkout).catch((err: Error) => this.log(`merged branches of ${checkout} stay: ${err.message.trim()}`));
    }
  }

  /** Removes a worktree. One that holds what is nowhere else stays, and it is written down what that is. */
  private async takeBack(own: Tree): Promise<void> {
    const [git, path] = [gitOf(own.user), this.at(own)];
    const stays = (why: string, uncommitted = 0) => {
      if (why === own.why && uncommitted === own.uncommitted) return;
      this.log(`the worktree ${path} stays: ${why}`);
      this.set(own, { uncommitted, why });
    };
    try {
      if (own.state === "making") return await this.discard(git, own);
      if (await isThere(git, path)) {
        const { why, uncommitted } = await this.heldBy(git, own);
        if (why) return stays(why, uncommitted);
      } else if (!(await isThere(git, own.checkout))) return this.set(own, GONE); // the repository is gone as well
      await this.inOrder(own.checkout, () => this.unregister(git, own));
      this.set(own, GONE);
      await outputOf(own.user, "rmdir", [dirname(path)]).catch(() => {}); // another one is still in it
    } catch (err) {
      if (passes(err)) throw err;
      stays(`git cannot remove it: ${(err as Error).message.trim()}`);
    }
  }

  /** Removes what git had not finished making. */
  private async discard(git: Git, own: Tree): Promise<void> {
    const path = this.at(own);
    await outputOf(own.user, "rm", ["-rf", path]);
    await this.inOrder(own.checkout, () => git(own.checkout, "worktree", "remove", "--force", path).catch(() => "")); // git may not know it yet
    this.set(own, GONE);
  }

  /**
   * Takes a worktree away from git, and its directory if that is still there. What was checked out is kept: the
   * task goes on there when it is reopened. Commits on no branch get one, or git would delete them, unless the
   * task's own or the default branch has them.
   */
  private async unregister(git: Git, own: Tree): Promise<void> {
    const { checkout } = own;
    const path = join(existsSync(this.root) ? realpathSync(this.root) : this.root, own.path);
    const entry = (await git(checkout, "worktree", "list", "--porcelain")).split("\n\n").map((text) => text.split("\n")).find(([first]) => first === `worktree ${path}`);
    if (!entry) return;
    const said = (word: string) => entry.find((line) => line.startsWith(`${word} `))?.slice(word.length + 1);
    let branch = said("branch")?.replace("refs/heads/", "");
    if (!branch) {
      const commit = said("HEAD")!;
      const isIn = async (ref: string | null) => ref !== null && (await git(checkout, "merge-base", "--is-ancestor", commit, ref).then(() => true, () => false));
      if (!(await isIn(`refs/heads/${own.branch}`)) && !(await isIn(await this.mainOf(git, checkout)))) await this.create(git, own, (branch = await this.freeName(git, own.task.id, checkout)), commit);
    }
    if (branch) this.set(own, { branch });
    // Git removes none with submodules without this; that nothing is lost has been seen to.
    await git(checkout, "worktree", "remove", "--force", path);
  }

  /**
   * What checkouts have that is at no remote. A worktree is looked at by the user it belongs to, any other checkout by the
   * one who has worked there; undefined if nobody knows any more who that was. What is gone is left out, and what git does
   * not say, or nobody could look at, is not known.
   */
  async unpushed(directories: string[], user: string | null | undefined): Promise<LeftBehind[]> {
    const found: LeftBehind[] = [];
    for (const directory of directories) {
      const own = this.records.treeAt(relative(this.root, directory));
      const by = own ? own.user : user;
      if (by === undefined) {
        if (existsSync(directory)) found.push({ directory, branch: null, uncommitted: null, unpushed: null });
        continue;
      }
      const git = gitOf(by);
      if (!(await isThere(git, directory))) continue;
      const [branch, uncommitted, unpushed] = await Promise.all([
        git(directory, "symbolic-ref", "--quiet", "--short", "HEAD").catch(() => null),
        Promise.all([git(directory, "--no-optional-locks", ...CHANGES), overlooked(by, directory)]).then(([files, others]) => files.split("\0").filter(Boolean).length + others.length, () => null),
        git(directory, "rev-list", "--count", "HEAD", "--not", "--remotes").then(Number, () => null),
      ]);
      found.push({ directory, branch, uncommitted, unpushed });
    }
    return found;
  }

  /** What is in a worktree and nowhere else: files that are not committed, or that git ignores and nothing makes again, and commits in submodules, whose repositories go with it. */
  private async heldBy(git: Git, own: Tree): Promise<{ uncommitted: number; why: string | null }> {
    const path = this.at(own);
    const submodules = (await git(path, "submodule", "--quiet", "foreach", "--recursive", "printf '%s\\n' \"$displaypath\"")).split("\n").filter(Boolean);
    const ignored: string[] = [];
    const unpushed: string[] = [];
    const hidden: string[] = [];
    let uncommitted = 0;
    for (const inner of ["", ...submodules]) {
      const dir = join(path, inner);
      const files = (await git(dir, ...CHANGES, "--ignored=matching", "--ignore-submodules=none")).split("\0").filter(Boolean);
      if (!inner) uncommitted = files.filter((file) => !file.startsWith("!!")).length;
      const local = files.filter((file) => file.startsWith("!!")).map((file) => file.slice(3)).filter((file) => !madeAgain.test(file));
      // The arguments of a program are limited, and more than this nobody reads.
      if (local.length) ignored.push(...(await outputOf(own.user, "/bin/sh", ["-c", ONLY_HERE, "sh", dir, join(own.checkout, inner), ...local.slice(0, 1000)])).split("\0").filter(Boolean).map((file) => join(inner, file)));
      hidden.push(...(await overlooked(own.user, dir)).map((file) => join(inner, file)));
      if (inner && (await git(dir, "rev-list", "--max-count=1", "HEAD", "--branches", "--glob=refs/stash", "--not", "--remotes"))) unpushed.push(inner);
    }
    const why = [
      uncommitted && `${uncommitted} file${uncommitted === 1 ? " is" : "s are"} not committed`,
      ignored.length && `git ignores ${listed(ignored)}, so ${ignored.length === 1 ? "it is" : "they are"} nowhere else`,
      hidden.length && `git has been told to overlook the changes of ${listed(hidden)}`,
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
  return own ? join(own.path!, relative(path, real)) : directory;
}
