import type { DatabaseSync } from "node:sqlite";
import type { RunnerRecord } from "@tjorch/core";

type Kind = RunnerRecord["kind"];

/** So many of the starts of a runner before the last record the server has are kept: a copy the server is brought back to may be that old. */
const BOOTS = 200;

/**
 * What a runner writes down: the latest state of every run, of each account and of its machine. A change takes the
 * next number, and the one before it is gone. So the server never needs more than what is above its number.
 */
export class RunnerRecords {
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

  /** Returns its number. */
  write(kind: Kind, name: string, body: object): number {
    const row = this.db
      .prepare("insert into runner_records (kind, name, rev, body) values (?, ?, (select coalesce(max(rev), 0) + 1 from runner_records), ?) on conflict (kind, name) do update set rev = excluded.rev, body = excluded.body returning rev")
      .get(kind, name, JSON.stringify(body));
    return Number(row!.rev);
  }

  above(rev: number): Array<{ kind: Kind; name: string; rev: number }> {
    return this.db.prepare("select kind, name, rev from runner_records where rev > ? order by rev").all(rev).map((row) => ({ kind: row.kind as Kind, name: String(row.name), rev: Number(row.rev) }));
  }

  /** The runs that had not ended when they were written down last. */
  open<T>(): Array<{ name: string; body: T }> {
    return this.db.prepare("select name, body from runner_records where kind = 'run' and body ->> 'phase' in ('accepted', 'begun') order by rev").all().map((row) => ({ name: String(row.name), body: JSON.parse(String(row.body)) as T }));
  }

  /** What ended before a time is reduced to that there was such a run: its name must not be taken for a new one, and what it has worked on is of interest to a server that is brought back. */
  forgetRuns(before: number): void {
    this.db.prepare("update runner_records set body = json_object('phase', 'forgotten', 'task', iif(body ->> '$.outcome.unstarted', null, json(body -> 'task')), 'at', body -> 'at') where kind = 'run' and body ->> 'phase' = 'ended' and body ->> 'at' < ?").run(before);
  }
}
