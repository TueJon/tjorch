import { dirname, resolve } from "node:path";
import { CommandError, type Task, type Write, type WriteInput } from "./types.js";

/** A directory somebody works in: the root of a git checkout, or a plain one, which has all that lies in it. */
export interface Place {
  path: string;
  git: boolean;
}

/** What the machine with the repositories has said about directories: the checkout each is in, or itself outside of git. */
export type Looked = ReadonlyMap<string, Place>;

/** Directories nobody has looked at yet, and the runner that can. */
export interface ToLookAt {
  runner: string;
  directories: string[];
  /** Whether it is to say anew what there is on its machine: what follows names something that may just have been made there. */
  machine?: boolean;
}

/** As it is stored. Before anybody has looked, `worktree: null` stands for "if there is git", which is then decided. */
export type StoredWrite = Omit<Write, "worktree"> & { worktree: boolean | null };

/** The writes somebody named, as absolute directories. `dock` is the directory of the entry dock. */
export function readWrites(writes: Array<WriteInput | Write> | undefined, dock: string): Array<WriteInput | Write> {
  if (writes !== undefined && !Array.isArray(writes)) throw new CommandError("invalid_input", "writes must be a list");
  return (writes ?? [{ directory: "." }]).map((write) => {
    if (typeof write?.directory !== "string" || !write.directory.trim()) throw new CommandError("invalid_input", 'a write needs a directory; "." is that of the entry dock');
    return { ...write, directory: resolve(dock, write.directory) };
  });
}

/** The directories nobody has looked at yet. */
export const unlooked = (writes: Array<WriteInput | Write | StoredWrite>): string[] => writes.filter((w) => !("git" in w) || typeof w.git !== "boolean").map((w) => w.directory);

/**
 * Gives the writes of a task their stored shape. Two directories of one repository are one checkout, because git's
 * index and branch are shared. `worktree` is what the space says: a write that says nothing itself gets a worktree
 * then, wherever there is git. What is not in `looked` stays as it was given until somebody looks.
 */
export function storeWrites(writes: Array<WriteInput | Write | StoredWrite>, worktree: boolean, looked: Looked = new Map()): StoredWrite[] {
  const result = writes.map((write): StoredWrite => {
    const own = write.worktree ?? (worktree ? null : false);
    const base = write.base?.trim() || null;
    if (base && own === false) throw new CommandError("invalid_input", "only a worktree has a base");
    const place = "git" in write && typeof write.git === "boolean" ? { path: write.directory, git: write.git } : looked.get(write.directory);
    if (!place) return { directory: write.directory, worktree: own, base, git: null };
    if (own && !place.git) throw new CommandError("invalid_input", `${place.path} is not a git repository, so the task cannot get a worktree of its own`);
    if (base && !place.git) throw new CommandError("invalid_input", "only a worktree has a base");
    return { directory: place.path, worktree: own ?? place.git, base, git: place.git };
  });
  const twice = result.find((w, i) => result.findIndex((other) => other.directory === w.directory) !== i);
  if (twice) throw new CommandError("invalid_input", `the task names the checkout ${twice.directory} twice`);
  return result;
}

/** The checkouts a task works in itself, which only one task may do at a time. Of what nobody has looked at, the worst is assumed. */
export const lockedPlaces = (task: Pick<Task, "writes">): Place[] => task.writes.filter((w) => !w.worktree).map((w) => ({ path: w.directory, git: w.git === true }));

/** Things that belong to checkouts, to be found by those that share files with one. */
export class PerCheckout<T> {
  private readonly at = new Map<string, Array<{ value: T; git: boolean }>>();
  private readonly below = new Map<string, T[]>();

  add({ path, git }: Place, value: T): void {
    const put = <V>(map: Map<string, V[]>, key: string, what: V) => void (map.get(key)?.push(what) ?? map.set(key, [what]));
    put(this.at, path, { value, git });
    for (let dir = path; dir !== dirname(dir); ) put(this.below, (dir = dirname(dir)), value);
  }

  /** What was added for a checkout or for one that whoever writes here may change. A repository within a repository is not part of it; a plain directory has all that lies in it. */
  near({ path, git }: Place): T[] {
    const found = (this.at.get(path) ?? []).map((there) => there.value);
    for (let dir = path; dir !== dirname(dir); ) for (const there of this.at.get((dir = dirname(dir))) ?? []) if (!there.git) found.push(there.value);
    return git ? found : [...found, ...(this.below.get(path) ?? [])];
  }
}
