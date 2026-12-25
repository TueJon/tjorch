import { inSpaces } from "./lists.js";
import type { Prepare, TaskRef } from "./protocol.js";
import { rowToDecision, rowToEvent, rowToMessage, rowToSession, rowToTask, rowToTurn, rowToWait, type Row } from "./rows.js";
import { Store } from "./store.js";
import { CommandError, type CheckRef, type Decision, type Message, type Session, type Task, type TaskEvent, type TaskState, type Turn, type Wait, type WaitGroup } from "./types.js";
import { checkKey, waitKey } from "./waits.js";

/** What tasks and put-off questions of one space ask of one check. */
export interface OpenCheck {
  /** The same for all spaces and machines. */
  key: string;
  check: CheckRef;
  space: string;
  /** The machine it is meant on, if it is about one. */
  runner: string;
  waits: number[];
  decisions: number[];
}

/** SQL for the tasks that are not finished. */
const UNFINISHED = "state not in ('done', 'closed')";
/** Waits that only a person can end. */
export const NEEDS_PERSON = ["decision", "person", "takeover"];

/** SQL for what some turns have used. A turn whose account was refused has done nothing and is not counted. */
export const USED = "coalesce(sum(unstarted = 0 and coalesce(failure ->> '$.kind', '') != 'account'), 0) turns, coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0) tokens";

export const finished = (task: Pick<Task, "state">): boolean => task.state === "done" || task.state === "closed";

/** Reads the records. Nothing here changes anything. */
export class Records extends Store {
  protected row(table: "tasks" | "turns" | "waits" | "decisions" | "sessions" | "messages", id: number): Row {
    const row = this.one(`select * from ${table} where id = ?`, id);
    if (!row) throw new CommandError("not_found", `${table.slice(0, -1)} ${id} does not exist`);
    return row;
  }

  getTask(id: number): Task {
    return rowToTask(this.row("tasks", id));
  }

  /** Tasks, newest first. For the lists of clients see `Lists`, which hands them out in pages. */
  listTasks(filter: { state?: TaskState; parentId?: number; automationId?: number } = {}): Task[] {
    const where: string[] = ["1"];
    const args: Array<string | number> = [];
    if (filter.state) (where.push("state = ?"), args.push(filter.state));
    if (filter.parentId !== undefined) (where.push("parent_id = ?"), args.push(filter.parentId));
    if (filter.automationId !== undefined) (where.push("automation_id = ?"), args.push(filter.automationId));
    return this.all(`select * from tasks where ${where.join(" and ")} order by id desc`, ...args).map(rowToTask);
  }

  unfinishedChildren(taskId: number): Task[] {
    return this.all(`select * from tasks where parent_id = ? and ${UNFINISHED} order by id`, taskId).map(rowToTask);
  }

  /** The unfinished tasks created from a task, and from those, whatever has become of the ones between. */
  unfinishedDescendants(taskId: number): Task[] {
    return this.all(`with recursive below(id) as (select id from tasks where parent_id = ? union select t.id from tasks t join below b on t.parent_id = b.id) select * from tasks where id in (select id from below) and ${UNFINISHED} order by id`, taskId).map(rowToTask);
  }

  getTurn(id: number): Turn {
    return rowToTurn(this.row("turns", id));
  }

  listTurns(taskId: number): Turn[] {
    return this.all("select * from turns where task_id = ? order by seq", taskId).map(rowToTurn);
  }

  activeTurn(taskId: number): Turn | null {
    const row = this.one("select * from turns where task_id = ? and ended_at is null", taskId);
    return row ? rowToTurn(row) : null;
  }

  lastTurn(taskId: number): Turn | null {
    const row = this.one("select * from turns where task_id = ? order by seq desc limit 1", taskId);
    return row ? rowToTurn(row) : null;
  }

  /** The turn before one with this number, for what follows from it. One whose agent never started has left nothing behind. */
  turnBefore(taskId: number, seq = Number.MAX_SAFE_INTEGER): Turn | null {
    const row = this.one("select * from turns where task_id = ? and seq < ? and unstarted = 0 order by seq desc limit 1", taskId, seq);
    return row ? rowToTurn(row) : null;
  }

  /** The runner spaces get that name none: of those that are let in the one an operator has chosen, or else the one that was there first. */
  firstRunner(): string {
    return this.one("select id from runners order by revoked_at is not null, id = (select value from meta where key = 'default_runner') desc, rowid limit 1")!.id as string;
  }

  /** The runner within this server. If it has none, that is an empty place, which the first machine takes; null once it has. */
  ownRunner(): string | null {
    return (this.one("select value from meta where key = 'runner'")?.value as string | undefined) ?? null;
  }

  refOf(taskId: number): TaskRef {
    const { id, key } = this.row("tasks", taskId);
    return { id: id as number, key: key as string };
  }

  /** What a runner has to know of a task to make its place ready. */
  placeOf({ id, parentId, writes, agent, dock, docks }: Task): Prepare {
    return { task: this.refOf(id), parent: parentId === null ? null : this.refOf(parentId), writes, agent, dock, docks };
  }

  /** Where the turns of a space run. */
  runnerOf(space: string): string {
    const row = this.one("select runner_id from spaces where id = ?", space);
    if (!row) throw new Error(`there is no space "${space}"`);
    return row.runner_id as string;
  }

  /** The machine a task was on at a time: its space may have gone to another since, and what was said of a directory was said of that one. */
  runnerAt(taskId: number, at: string): string {
    const turn = this.one("select runner_id from turns where task_id = ? and started_at <= ? order by seq desc limit 1", taskId, at);
    return (turn?.runner_id as string | undefined) ?? this.runnerOf(this.row("tasks", taskId).space_id as string);
  }

  activeWait(taskId: number): Wait | null {
    const row = this.one("select * from waits where task_id = ? and closed_at is null", taskId);
    return row ? rowToWait(row) : null;
  }

  getWait(id: number): Wait {
    return rowToWait(this.row("waits", id));
  }

  getDecision(id: number): Decision {
    return rowToDecision(this.row("decisions", id));
  }

  /** The decision a task waits for, answered ones included until the answer takes effect. */
  activeDecision(taskId: number): Decision | null {
    const row = this.one("select * from decisions where task_id = ? and closed_at is null", taskId);
    return row ? rowToDecision(row) : null;
  }

  /** Decisions that are not closed, oldest first. */
  openDecisions(): Decision[] {
    return this.all("select * from decisions where closed_at is null order by id").map(rowToDecision);
  }

  /** What tasks hang on right now: one entry per condition, with every task that waits for it. */
  waitGroups(filter: { person?: string; spaces?: string[] } = {}): WaitGroup[] {
    const groups = new Map<string, WaitGroup>();
    const where = [filter.person !== undefined && ["t.person = ?", filter.person], inSpaces("t.space_id", filter.spaces)].filter((w) => w !== false);
    const waits = this.all(`select w.* from waits w join tasks t on t.id = w.task_id where ${["w.closed_at is null", ...where.map(([sql]) => sql)].join(" and ")} order by w.id`, ...where.map(([, value]) => value!));
    for (const wait of waits.map(rowToWait)) {
      const key = waitKey(wait);
      const group = groups.get(key) ?? { key, sentence: wait.sentence, since: wait.createdAt, tasks: [] };
      group.tasks.push(wait.taskId);
      groups.set(key, group);
    }
    return [...groups.values()];
  }

  /**
   * The conditions somebody waits for: tasks through their check waits, people through questions they
   * put off. One entry per distinct check, arguments, space and machine, however many hang on it.
   */
  openChecks(): OpenCheck[] {
    const open = new Map<string, OpenCheck>();
    const entry = (check: CheckRef, { task_id, space_id }: Row, at: string) => {
      const [key, space, runner] = [checkKey(check), space_id as string, this.runnerAt(task_id as number, at)];
      const own = JSON.stringify([space, runner, key]);
      if (!open.has(own)) open.set(own, { key, check, space, runner, waits: [], decisions: [] });
      return open.get(own)!;
    };
    for (const row of this.all("select w.*, t.space_id from waits w join tasks t on t.id = w.task_id where w.closed_at is null and w.kind = 'check' order by w.id")) entry(rowToWait(row).check!, row, row.created_at as string).waits.push(row.id as number);
    for (const row of this.all("select d.*, t.space_id from decisions d join tasks t on t.id = d.task_id where d.closed_at is null and d.snooze is not null and d.answer is null order by d.id")) {
      const { snooze } = rowToDecision(row);
      if (snooze?.check) entry(snooze.check, row, snooze.at).decisions.push(row.id as number);
    }
    return [...open.values()];
  }

  getMessage(id: number): Message {
    return rowToMessage(this.row("messages", id));
  }

  listMessages(taskId: number): Message[] {
    return this.all("select * from messages where task_id = ? order by id", taskId).map(rowToMessage);
  }

  getSession(id: number): Session {
    return this.toSession(this.row("sessions", id));
  }

  /** The session the task's next turn would continue, if any. */
  currentSession(taskId: number): Session | null {
    const row = this.one("select * from sessions where task_id = ? order by id desc limit 1", taskId);
    return row ? this.toSession(row) : null;
  }

  /** Whose session it is: a task may have gone to another agent since its last turn. */
  agentOfSession({ id, taskId }: Session): string {
    return this.one("select agent from turns where task_id = ? and session_id = ? order by seq desc limit 1", taskId, id)!.agent as string;
  }

  private toSession(row: Row): Session {
    return rowToSession(row, this.one("select 1 from terminals where session_id = ?", row.id as number) !== undefined);
  }

  /** Turns and tokens used by a task and every task created from it. */
  subtreeUsage(taskId: number): { turns: number; tokens: number } {
    return this.one(
      `with recursive tree(id) as (select ? union all select t.id from tasks t join tree on t.parent_id = tree.id)
       select ${USED} from turns where task_id in (select id from tree)`,
      taskId,
    ) as { turns: number; tokens: number };
  }

  /** The newest event; what comes after it is new. */
  lastEventId(): number {
    return this.one("select coalesce(max(id), 0) id from events")!.id as number;
  }

  /** Events after `after`, oldest first. Clients and plugins keep the last id they handled as their cursor. */
  events(filter: { after?: number; taskId?: number; limit?: number; spaces?: string[] } = {}): TaskEvent[] {
    const where = ["id > ?"];
    const args: Array<number | string> = [filter.after ?? 0];
    if (filter.taskId !== undefined) (where.push("task_id = ?"), args.push(filter.taskId));
    if (filter.spaces !== undefined) {
      // What belongs to no task names its space, or concerns everybody. That of a reference was not noted at first; those old ones are for nobody.
      const mine = (space: string) => `${space} in (select value from json_each(?))`;
      where.push(`case when task_id is not null then exists (select 1 from tasks t where t.id = events.task_id and ${mine("t.space_id")})
        when kind != 'reference.changed' and payload ->> '$.space' is null then 1
        else ${mine("payload ->> '$.space'")} end`);
      args.push(...Array<string>(2).fill(JSON.stringify(filter.spaces)));
    }
    return this.all(`select * from events where ${where.join(" and ")} order by id limit ?`, ...args, filter.limit ?? 500).map(rowToEvent);
  }

  /** The last event a plugin has dealt with; null for a plugin that was never here. */
  pluginCursor(plugin: string): number | null {
    return (this.one("select last_event_id from plugin_cursors where plugin = ?", plugin)?.last_event_id as number | undefined) ?? null;
  }
}
