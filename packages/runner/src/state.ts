import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StartOrder, TaskRef } from "@tjorch/core";
import { isHeld } from "./directory.js";
import { Identity, lookInto } from "./identity.js";
import { RunnerRecords } from "./records.js";

/** Held by the process of a runner by itself. */
export const RUNNER_LOCK = "runner.lock";

/** Something that runs at a runner, or has. */
export interface RunAt {
  purpose: StartOrder["purpose"];
  /** Null for a probe. */
  task: number | null;
}

/** A runner by itself, as its own machine sees it. */
export interface RunnerStatus {
  /** Null as long as no server has let it in. */
  server: string | null;
  running: boolean;
  /** When it was started last. */
  startedAt: string | null;
  /** Null while it does not run. `why` there is no connection is null while there is one. */
  connection: { since: string; why: string | null } | null;
  /** By when it stops, if somebody has asked it to and it has taken note. It takes nothing more then. */
  stopsBy: string | null;
  /** What has not ended. If the runner does not run, this was cut off, and its next start says so. */
  runs: RunAt[];
  /** What the server is not known to have: what has ended, and how many other records. Null while there is a connection. */
  undelivered: { ended: RunAt[]; others: number } | null;
}

/** A row of the table `state`. */
interface State {
  started: string;
  since: string;
  why: string | null;
  have: number;
  stop_by: number | null;
  stops_by: number | null;
}

const readState = (db: DatabaseSync) => db.prepare("select started, since, why, have, stop_by, stops_by from state").get() as unknown as State | undefined;

/** What the start of a runner by itself writes down for other processes of its machine, and what one of them asks of it. */
export class RunnerState {
  private now = "";
  private since = new Date().toISOString();
  private why: string | null = "it has only just been started";

  /** What the start before was asked is over; what the server has is not. */
  constructor(private readonly db: DatabaseSync) {
    db.prepare("insert into state (one, started, since, why) values (1, ?, ?, ?) on conflict (one) do update set started = excluded.started, since = excluded.since, why = excluded.why, stop_by = null, stops_by = null").run(this.since, this.since, this.why);
  }

  /** There is a connection now, or none, and why. */
  connected(why: string | null): void {
    this.since = new Date().toISOString();
    this.why = why;
    try {
      this.write(null);
    } catch {
      // The next exchange does it.
    }
  }

  private write(have: number | null): void {
    const now = JSON.stringify([this.since, this.why, have]);
    if (now !== this.now) this.db.prepare("update state set since = ?, why = ?, have = coalesce(?, have)").run(this.since, this.why, have);
    this.now = now;
  }

  /**
   * Writes down what has changed; `have` is the number of the latest record the server has, null if that has not said so yet.
   * Returns by when somebody wants the runner stopped, in ms. Whoever asked sees that it is known, so the caller takes
   * nothing more from then on. If the disk is full, others see for a while what was before.
   */
  exchange(have: number | null): number | null {
    try {
      this.write(have);
      const { stop_by, stops_by } = readState(this.db)!;
      if (stop_by !== stops_by) this.db.prepare("update state set stops_by = ?").run(stop_by);
      return stop_by;
    } catch {
      return null;
    }
  }
}

/** Looks at the runner of a data directory from another process. */
export function statusOf(dataDir: string): RunnerStatus {
  const running = isHeld(dataDir, RUNNER_LOCK);
  const status = lookInto(dataDir, (db): RunnerStatus => {
    const state = readState(db);
    const records = new RunnerRecords(db);
    const connected = running && state?.why === null;
    const above = records.above(state?.have ?? 0).map(({ kind, name }) => (kind === "run" ? records.read<Run>(kind, name)!.body : null));
    const ended = above.filter((run) => run?.phase === "ended") as Run[];
    return {
      server: new Identity(db).paired?.server ?? null,
      running,
      startedAt: state?.started ?? null,
      connection: running && state ? { since: state.since, why: state.why } : null,
      stopsBy: running && state?.stops_by ? new Date(state.stops_by).toISOString() : null,
      runs: records.open<Run>().map(({ body }) => runAt(body)),
      undelivered: connected ? null : { ended: ended.map(runAt), others: above.length - ended.length },
    };
  });
  return status ?? { server: null, running, startedAt: null, connection: null, stopsBy: null, runs: [], undelivered: null };
}

/** Asks the runner of a data directory to stop once nothing runs there any more, at `by` at the latest. Asked again, the new time counts. False if that start of it is over. */
export function askToStop(dataDir: string, startedAt: string, by: Date): boolean {
  const db = new DatabaseSync(join(dataDir, "runner.db"), { timeout: 5000 });
  try {
    return db.prepare("update state set stop_by = ? where started = ?").run(by.getTime(), startedAt).changes > 0;
  } finally {
    db.close();
  }
}

/** What matters here of a run as it is written down. */
interface Run {
  purpose: RunAt["purpose"];
  task: TaskRef | null;
  phase: string;
}

const runAt = ({ purpose, task }: Run): RunAt => ({ purpose, task: task?.id ?? null });
