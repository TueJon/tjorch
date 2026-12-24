import type { StatusRunner, Warning } from "@tjorch/client";
import type { Engine, Runners } from "@tjorch/core";
import { Level } from "./level.js";

const NOTE_EVERY_MS = 60_000;
/** After this time a machine is missed. */
const MISSED_MS = 10 * 60_000;
/** One with a battery is often away. It is missed when a turn has been open on it for as long as this. */
const LONG_MS = 24 * 60 * 60_000;

const several = (count: number, one: string, more: string): string => `${count} ${count === 1 ? one : more}`;

/** The machines of the spaces: which are there, and those that are missed. Of each people are told once, not for every task that waits for it. */
export class Absences {
  private readonly levels = new Map<string, Level>();
  private notedAt = 0;

  constructor(private readonly engine: Engine, private readonly runners: Runners, private readonly log: (message: string) => void) {}

  look(): void {
    const { engine, runners } = this;
    if (Date.now() - this.notedAt > NOTE_EVERY_MS) {
      this.notedAt = Date.now();
      runners.note();
    }
    for (const { id } of engine.all("select id from runners")) {
      const runner = id as string;
      this.level(runner).set(this.missed(runner) ? this.text(runner) : null, { runner });
    }
  }

  /** For somebody who sees these spaces; undefined is all of them. */
  warnings(spaces?: string[]): Warning[] {
    return this.list(spaces).flatMap(({ id, connected, seenAt, spaces: on }) => {
      const warning = connected ? null : this.level(id).warning;
      return warning ? [{ ...warning, text: this.text(id, on), since: seenAt ?? warning.since }] : [];
    });
  }

  /** The machines these spaces are on. */
  list(spaces?: string[]): StatusRunner[] {
    const { engine, runners } = this;
    const seen = spaces === undefined ? null : JSON.stringify(spaces);
    const rows = engine.all("select r.id, r.name, r.seen_at, r.revoked_at, json_group_array(s.id order by s.id) spaces from runners r join spaces s on s.runner_id = r.id where ? is null or s.id in (select value from json_each(?)) group by r.id order by r.rowid", seen, seen);
    return rows.map((row) => ({ id: row.id as string, name: row.name as string, connected: runners.connection(row.id as string).connected, seenAt: row.seen_at as string | null, revokedAt: row.revoked_at as string | null, spaces: JSON.parse(row.spaces as string) as string[] }));
  }

  private level(runner: string): Level {
    let level = this.levels.get(runner);
    if (!level) this.levels.set(runner, (level = new Level(this.engine, "runner", "runner.away", "runner.ok", this.log, runner)));
    return level;
  }

  /** Once that is said, it stays until something about it has changed: after a restart this server cannot know at once who is missing. */
  private missed(runner: string): boolean {
    const { engine, runners } = this;
    const awayMs = runners.awayMs(runner);
    if (awayMs === null) return false;
    const row = engine.one("select seen_at, revoked_at is not null revoked, (select count(*) from turns where runner_id = r.id and ended_at is null) turns, exists (select 1 from spaces where runner_id = r.id) used from runners r where id = ?", runner)!;
    if (row.revoked || !row.used) return false;
    const told = this.level(runner).warning !== null;
    if (runners.connection(runner).refused !== null || !engine.machines.of(runner)?.battery) return told || awayMs > MISSED_MS;
    return (row.turns as number) > 0 && (told || engine.now().getTime() - Date.parse(row.seen_at as string) > LONG_MS);
  }

  private text(runner: string, spaces?: string[]): string {
    const { engine, runners } = this;
    const seen = spaces === undefined ? null : JSON.stringify(spaces);
    const count = (of: string) => engine.one(`select count(*) n from ${of} and (? is null or space_id in (select value from json_each(?)))`, runner, seen, seen)!.n as number;
    const turns = count("turns join tasks on tasks.id = turns.task_id where turns.runner_id = ? and turns.ended_at is null");
    const tasks = count("tasks where state = 'queued' and space_id in (select id from spaces where runner_id = ?)");
    const { refused } = runners.connection(runner);
    const what = [turns > 0 ? several(turns, "turn was running", "turns were running") : "", tasks > 0 ? several(tasks, "task waits for it", "tasks wait for it") : ""].filter(Boolean).join(", ");
    const name = engine.one("select name from runners where id = ?", runner)!.name as string;
    return `The machine "${name}" is ${refused ? `not let in: ${refused.text}` : "not connected"}.${what && ` ${what}.`}`;
  }
}
