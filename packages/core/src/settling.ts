import { TJORCH } from "./actors.js";
import { refillStoppedBudget } from "./budgets.js";
import type { Engine } from "./engine.js";
import { NEEDS_PERSON } from "./records.js";
import type { Wait, WakeCause } from "./types.js";

const PERSON = NEEDS_PERSON.map((kind) => `'${kind}'`).join(", ");

/** Ends waits: when a message arrives, when what they are for has happened, and when their time is over. */
export class Settling {
  constructor(private readonly engine: Engine, private readonly personWaitHours: number) {}

  /**
   * Messages of people whose hold is over end what the task waits for, except a question and a take-over; so do those
   * of the task it waits for. What others say is read in the next turn; it is not the go-ahead that was waited for. Neither is what was said
   * before the wait began: a message that a stopped or failed turn had got is queued again, and would start the task
   * anew by itself.
   */
  messages(): void {
    const { engine } = this;
    const due = engine.all(
      `select m.id message, w.id wait, w.task_id task from messages m join waits w on w.task_id = m.task_id and w.closed_at is null and w.kind not in ('decision', 'takeover')
       where m.state = 'queued' and m.wake = 1 and m.effective_at <= ? and m.id > w.after_message and (m.actor like 'person:%' or (w.kind = 'task' and m.actor = 'agent:' || w.for_task)) order by m.id`,
      engine.stamp(),
    );
    for (const row of due) {
      engine.about(row.task as number, () => {
        const wait = engine.getWait(row.wait as number);
        if (wait.closedAt !== null) return;
        const { from } = engine.getMessage(row.message as number);
        refillStoppedBudget(engine, wait, from);
        engine.wake(wait, from, "message");
      });
    }
  }

  /** Ends the waits that are over. The database says which could be, all at once; only those are looked at. */
  waits(): number {
    const { engine } = this;
    const now = engine.stamp();
    let woken = 0;
    const due = engine.all(
      `select w.id, w.task_id from waits w where w.closed_at is null and (w.until <= ?
         or (w.kind = 'task' and exists (select 1 from tasks t where t.id = w.for_task and (t.finished_at is not null or exists (select 1 from waits o where o.task_id = t.id and o.closed_at is null and o.kind in (${PERSON})))))
         or (w.kind = 'children' and (not exists (select 1 from tasks t where t.parent_id = w.task_id and t.finished_at is null) or exists (select 1 from tasks t where t.parent_id = w.task_id and (t.state = 'closed' or (t.state = 'waiting' and exists (select 1 from waits o where o.task_id = t.id and o.closed_at is null and o.kind in (${PERSON}))))))))
       order by w.id`,
      now,
    );
    for (const { id, task_id } of due) {
      engine.about(task_id as number, () => {
        const wait = engine.getWait(id as number);
        if (wait.closedAt !== null) return;
        const end = this.endOf(wait, now);
        if (!end) return;
        if (end.cause === "deadline" && (wait.kind === "person" || wait.kind === "takeover")) {
          // Only a person can go on here. They are reminded, and again after the same time.
          engine.run("update waits set until = ? where id = ?", engine.hoursFromNow(this.personWaitHours), wait.id);
          return engine.emit(wait.taskId, null, TJORCH, "wait.overdue", { waitId: wait.id, since: wait.createdAt, person: engine.getTask(wait.taskId).person });
        }
        if (wait.kind === "decision") {
          if (engine.getDecision(wait.decisionId!).answer) return; // answered in time; it takes effect in a moment
          engine.decisions.withdraw(wait.taskId, TJORCH, "nobody answered in time");
        }
        engine.wake(wait, TJORCH, end.cause, end.note);
        woken++;
      });
    }
    return woken;
  }

  /** Whether a wait is over, and why. */
  private endOf(wait: Wait, now: string): { cause: WakeCause; note?: string } | null {
    if (wait.kind === "task" || wait.kind === "children") {
      const stuck = this.stuck(wait);
      if (stuck.length) return { cause: "stuck", note: stuck.join("\n") };
      const open = this.engine.one(`select 1 from tasks where ${wait.kind === "task" ? "id" : "parent_id"} = ? and finished_at is null`, wait.forTask ?? wait.taskId);
      if (!open) return { cause: "due" };
    }
    if (wait.until > now) return null;
    return { cause: wait.kind === "time" ? "due" : "deadline" };
  }

  /**
   * What keeps the tasks somebody waits for from finishing by themselves, if that began after the turn did which chose
   * to wait: they need a person, or ended without a result. A waiter that has been told and waits again is
   * not told again about the same thing. Why it is so stays in the space of the task. What counts is the order of the records, not the clock, which can be set back.
   */
  private stuck(wait: Wait): string[] {
    const { engine } = this;
    const turn = engine.one("select id, brief_wait from turns where task_id = ? order by seq desc limit 1", wait.taskId);
    const began = (engine.one("select max(id) id from events where turn_id = ? and kind = 'turn.started'", (turn?.id as number | undefined) ?? 0)!.id as number | null) ?? 0;
    // Nobody can choose to wait for a single task that is closed already.
    const [which, closed] = wait.kind === "task" ? ["t.id", "1"] : ["t.parent_id", `exists (select 1 from events e where e.task_id = t.id and e.kind = 'task.closed' and e.id > ${began})`];
    return engine
      .all(
        `select t.id, o.id wait, t.space_id = (select space_id from tasks where id = ?) here from tasks t left join waits o on o.task_id = t.id and o.closed_at is null and o.kind in (${PERSON}) and o.id > ?
         where ${which} = ? and (o.id is not null or (t.state = 'closed' and ${closed})) order by t.id`,
        wait.taskId, (turn?.brief_wait as number | undefined) ?? 0, wait.forTask ?? wait.taskId,
      )
      .flatMap(({ id, wait: own, here }) => {
        const because = (reason: string | null) => (here && reason ? `: ${reason}` : "");
        if (own !== null) {
          const { kind, decisionId, reason } = engine.getWait(own as number);
          return kind === "decision" && engine.getDecision(decisionId!).answer ? [] : [`task ${id} needs a person${because(reason)}`];
        }
        const { cause, reason } = engine.getTask(id as number).closed!;
        return [`task ${id} was ${cause === "rejected" ? "rejected" : "closed without a result"}${because(reason)}`];
      });
  }
}
