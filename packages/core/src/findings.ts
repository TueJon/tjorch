import { TJORCH } from "./actors.js";
import type { Engine } from "./engine.js";
import { page, type PageRequest } from "./lists.js";
import { finished } from "./records.js";
import type { Row } from "./rows.js";
import { blank } from "./store.js";
import type { Automation, Finding, Page, Task } from "./types.js";

/** What a probe reports: one JSON object per line. */
export interface Report {
  key: string;
  title: string;
  body: string;
  settleMinutes: number;
}

/** Reads what a probe printed. Anything that is not a finding is a mistake of the probe, never skipped. */
export function parseReports(output: string): Report[] {
  const seen = new Set<string>();
  return output.split("\n").flatMap((line, i): Report[] => {
    if (!line.trim()) return [];
    const wrong = (why: string) => new Error(`line ${i + 1} of the probe's output is not a finding: ${why}. Expected {"key": …, "title": …, "body": …}`);
    let value: Partial<Report> | null;
    try {
      value = JSON.parse(line) as Partial<Report> | null;
    } catch {
      throw wrong("it is no JSON");
    }
    if (typeof value !== "object" || typeof value?.key !== "string" || blank(value.key)) throw wrong("it has no key");
    if (typeof value.title !== "string" || blank(value.title)) throw wrong("it has no title");
    if (seen.has(value.key)) throw wrong(`the key ${value.key} was already reported`);
    if (value.settleMinutes !== undefined && !(typeof value.settleMinutes === "number" && value.settleMinutes >= 0)) throw wrong("settleMinutes must be a number, 0 or more");
    seen.add(value.key);
    return [{ key: value.key, title: value.title.trim(), body: typeof value.body === "string" ? value.body.trim() : value.body === undefined ? "" : JSON.stringify(value.body), settleMinutes: value.settleMinutes ?? 0 }];
  });
}

const after = (from: string, ms: number): string => new Date(Date.parse(from) + ms).toISOString();

/**
 * The memory of an automation: what its probe reports, by key. A key gets one task. While that task
 * is at work nothing else is started for the key. When it is finished and the probe still reports
 * the key, it comes back after `remindAfterHours`. When the probe stops reporting it, the finding is
 * gone, and the next report of the key is a new one. `settleMinutes` of a report keeps flickering
 * out of this: only what was reported, or missing, for that long without a break counts.
 */
export class Findings {
  constructor(private readonly engine: Engine) {}

  /**
   * Takes in the reports of one complete look and returns the findings that need a task now, in
   * the order they get one. Call `handOver` for those that get one; the others are returned again by the next look.
   */
  look(a: Automation, reports: Report[]): Finding[] {
    const { engine } = this;
    return engine.tx(() => {
      const now = engine.stamp();
      for (const r of reports) {
        const row = engine.one("select * from findings where automation_id = ? and key = ?", a.id, r.key);
        if (row && row.gone_at === null) {
          engine.run("update findings set title = ?, body = ?, settle_minutes = ?, reported_at = ?, missing_since = null where id = ?", r.title, r.body, r.settleMinutes, now, row.id as number);
          continue;
        }
        // A key that comes back while its last task is still at work belongs to that task.
        const task = row?.task_id != null && !finished(engine.getTask(row.task_id as number)) ? (row.task_id as number) : null;
        engine.run(
          `insert into findings (automation_id, key, title, body, settle_minutes, since, reported_at, task_id) values (?, ?, ?, ?, ?, ?, ?, ?)
           on conflict (automation_id, key) do update set title = excluded.title, body = excluded.body, settle_minutes = excluded.settle_minutes, since = excluded.since,
             reported_at = excluded.reported_at, task_id = excluded.task_id, missing_since = null, gone_at = null`,
          a.id, r.key, r.title, r.body, r.settleMinutes, now, now, task,
        );
      }
      for (const row of engine.all("select * from findings where automation_id = ? and gone_at is null and reported_at < ?", a.id, now)) this.missing(row, now);
      return this.due(a);
    });
  }

  private missing(row: Row, now: string): void {
    const { engine } = this;
    const since = (row.missing_since as string | null) ?? now;
    // One that nobody has seen yet starts over; one that was handed over has to be missing for as long as it had to last.
    const gone = row.task_id === null || after(since, (row.settle_minutes as number) * 60_000) <= now;
    engine.run("update findings set missing_since = ?, gone_at = ? where id = ?", since, gone ? now : null, row.id as number);
    if (!gone) return;
    const taskId = row.task_id as number | null;
    engine.emit(taskId, null, TJORCH, "finding.gone", { automationId: row.automation_id, key: row.key });
    if (taskId !== null && !finished(engine.getTask(taskId))) engine.message(taskId, `The probe no longer reports "${row.title}" (${row.key}). Check whether anything is left to do.`, TJORCH, { holdSeconds: 0 });
  }

  handOver(finding: Finding, taskId: number): void {
    this.engine.run("update findings set task_id = ? where id = ?", taskId, finding.id);
    this.engine.emit(taskId, null, TJORCH, "finding.handed_over", { automationId: finding.automationId, key: finding.key });
  }

  /** What is known, the latest first. */
  page(a: Automation, request: PageRequest): Page<Finding> {
    return page(this.engine, { select: "select * from findings", where: [["automation_id = ?", a.id]], order: ["reported_at", "id"], row: (r) => this.toFinding(r, a) }, request);
  }

  /** What needs a task now, first what has needed one the longest, so that each has its turn. */
  private due(a: Automation): Finding[] {
    const now = this.engine.stamp();
    const reported = this.engine.all("select * from findings where automation_id = ? and gone_at is null and missing_since is null order by id", a.id).map((r) => this.toFinding(r, a));
    return reported.filter((f) => f.startsAt !== null && f.startsAt <= now).sort((x, y) => x.startsAt!.localeCompare(y.startsAt!) || Number(x.taskId !== null) - Number(y.taskId !== null) || x.id - y.id);
  }

  private toFinding(r: Row, a: Automation): Finding {
    const task: Task | null = r.task_id === null ? null : this.engine.getTask(r.task_id as number);
    const state = r.gone_at !== null ? "gone" : task === null ? "new" : finished(task) ? "handled" : "open";
    return {
      id: r.id as number,
      automationId: a.id,
      key: r.key as string,
      title: r.title as string,
      body: r.body as string,
      state,
      since: r.since as string,
      reportedAt: r.reported_at as string,
      taskId: task?.id ?? null,
      startsAt: state === "new" ? after(r.since as string, (r.settle_minutes as number) * 60_000) : state === "handled" ? after(task!.finishedAt!, a.remindAfterHours * 3_600_000) : null,
    };
  }
}
