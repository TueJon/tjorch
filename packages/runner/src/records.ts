import type { DatabaseSync } from "node:sqlite";
import type { RunnerRecord, TaskRef, TreeRecord } from "@tjorch/core";

type Kind = RunnerRecord["kind"];

/** A worktree as it is written down. */
export type Tree = Omit<TreeRecord, "kind"> & {
  /** Written beside the branches made for it, in the configuration of the repository, where another installation sees it. */
  mark: string;
  /** The user whose git made it, if that is not the server's. */
  user: string | null;
};

/** So many of the starts of a runner before the last record the server has are kept: a copy the server is brought back to may be that old. */
const BOOTS = 200;

/**
 * What a runner writes down: the latest state of every run and worktree, of each account and of its machine. A change takes the
 * next number, and the one before it is gone. So the server never needs more than what is above its number.
 */
export class RunnerRecords {
  /** Called with what has been written. */
  onWrite: (record: { kind: Kind; name: string; rev: number }) => void = () => {};

  constructor(private readonly db: DatabaseSync) {}

  /** The number of the latest record. */
  get rev(): number {
    return Number(this.db.prepare("select coalesce(max(rev), 0) rev from runner_records").get()!.rev);
  }

  /** Whatever is written from now on, this start of the runner wrote. One that wrote nothing leaves no trace. */
  begin(boot: string): void {
    this.db.prepare("insert into runner_boots (first, boot) values (?, ?) on conflict (first) do update set boot = excluded.boot").run(this.rev + 1, boot);
  }

  /** Which start wrote from which number on. */
  boots(): Array<[boot: string, from: number]> {
    return this.db.prepare("select boot, first from runner_boots order by first").all().map((row) => [String(row.boot), Number(row.first)]);
  }

  forgetBoots(rev: number): void {
    this.db.prepare("delete from runner_boots where first < (select first from runner_boots where first <= ? order by first desc limit 1 offset ?)").run(rev, BOOTS);
  }

  read<T>(kind: Kind, name: string): { rev: number; body: T } | null {
    const row = this.db.prepare("select rev, body from runner_records where kind = ? and name = ?").get(kind, name);
    return row ? { rev: Number(row.rev), body: JSON.parse(String(row.body)) as T } : null;
  }

  /** The dock this machine has named as its first one. */
  get dock(): string | undefined {
    return this.read<{ dock: string }>("machine", "")?.body.dock;
  }

  write(kind: Kind, name: string, body: object): void {
    const row = this.db
      .prepare("insert into runner_records (kind, name, rev, body) values (?, ?, (select coalesce(max(rev), 0) + 1 from runner_records), ?) on conflict (kind, name) do update set rev = excluded.rev, body = excluded.body returning rev")
      .get(kind, name, JSON.stringify(body));
    this.onWrite({ kind, name, rev: Number(row!.rev) });
  }

  above(rev: number): Array<{ kind: Kind; name: string; rev: number }> {
    return this.db.prepare("select kind, name, rev from runner_records where rev > ? order by rev").all(rev).map((row) => ({ kind: row.kind as Kind, name: String(row.name), rev: Number(row.rev) }));
  }

  /** The runs that had not ended when they were written down last. */
  open<T>(): Array<{ name: string; body: T }> {
    return this.db.prepare("select name, body from runner_records where kind = 'run' and body ->> 'phase' in ('accepted', 'begun') order by rev").all().map((row) => ({ name: String(row.name), body: JSON.parse(String(row.body)) as T }));
  }

  writeTree(tree: Tree): void {
    this.write("tree", `${tree.task.key}/${tree.checkout}`, { ...tree, at: Date.now() });
  }

  /** The worktrees of a task. One whose branch has gone where it belongs is history; it is a record only because no number may vanish. */
  trees(key: string): Tree[] {
    return this.treesWhere("name > ? and name < ?", `${key}/`, `${key}0`);
  }

  /** The one at a path below the directory for worktrees. */
  treeAt(path: string): Tree | undefined {
    return this.treesWhere("body ->> '$.path' = ? and body ->> '$.state' <> 'gone'", path)[0];
  }

  /** Those of all tasks that go by one number. */
  treesOfNumber(id: number): Tree[] {
    return this.treesWhere("body ->> '$.task.id' = ?", id);
  }

  /** Those of a task that is over, or of all that are. */
  treesOver(key?: string): Tree[] {
    const over = "body ->> 'over' = 1";
    return key === undefined ? this.treesWhere(over) : this.treesWhere(`name > ? and name < ? and ${over}`, `${key}/`, `${key}0`);
  }

  /** The tasks that have worktrees and are not known to be over. */
  tasksWithTrees(): TaskRef[] {
    return this.db.prepare("select distinct body ->> '$.task.id' id, body ->> '$.task.key' key from runner_records where kind = 'tree' and body ->> 'over' = 0 order by name").all().map((row) => ({ id: Number(row.id), key: String(row.key) }));
  }

  private treesWhere(where: string, ...values: Array<string | number>): Tree[] {
    return this.db.prepare(`select body from runner_records where kind = 'tree' and body ->> 'state' != 'merged' and ${where} order by name`).all(...values).map((row) => JSON.parse(String(row.body)) as Tree);
  }

  /**
   * The server has everything up to a number, so nobody needs any longer what a probe has found, or that there was one, and the
   * same goes for a terminal. Only the highest number stays where it is, since the next one is counted from there.
   */
  forgetOthers(have: number): void {
    const over = "kind = 'run' and body ->> 'purpose' <> 'turn' and body ->> 'phase' in ('ended', 'forgotten')";
    this.db.prepare(`delete from runner_records where ${over} and rev < min(?, (select max(rev) from runner_records))`).run(have);
    this.db.prepare(`update runner_records set body = json_object('phase', 'forgotten', 'purpose', body -> 'purpose', 'task', null, 'at', body -> 'at') where ${over} and rev <= ? and body ->> 'phase' = 'ended'`).run(have);
  }

  /**
   * The server has everything up to a number. What it has had since before a time is reduced to that there was such a run: its
   * name must not be taken for a new one, and what it has worked on is of interest to a server that is brought back.
   */
  forgetRuns(have: number, before: number): void {
    this.db.prepare("update runner_records set body = json_set(body, '$.heardAt', ?) where kind = 'run' and rev <= ? and body ->> 'phase' = 'ended' and body ->> 'heardAt' is null").run(Date.now(), have);
    this.db.prepare("update runner_records set body = json_object('phase', 'forgotten', 'task', iif(body ->> '$.outcome.unstarted', null, json(body -> 'task')), 'at', body -> 'at') where kind = 'run' and body ->> 'phase' = 'ended' and rev <= ? and body ->> 'heardAt' < ?").run(have, before);
  }
}
