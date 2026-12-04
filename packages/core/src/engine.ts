import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  CommandError,
  type Disposition,
  type NewTask,
  type Task,
  type TaskEvent,
  type Turn,
  type TurnExit,
  type Wait,
  type WaitKind,
} from "./types.js";

export interface EngineOptions {
  /** A task that has used this many turns is handed back to the human instead of running again. */
  turnBudget?: number;
  /** Clock, injectable for tests. */
  now?: () => Date;
}

export interface ClaimedTurn {
  task: Task;
  turn: Turn;
  /** Secret the agent presents to end this turn. Only returned here, stored hashed. */
  token: string;
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * The task state machine. Every change to a task goes through one of these commands, each in one
 * transaction, each leaving an event. Nothing outside this class writes task state.
 */
export class Engine {
  private readonly turnBudget: number;
  private readonly now: () => Date;
  private listeners: Array<(event: TaskEvent) => void> = [];

  constructor(private readonly db: DatabaseSync, options: EngineOptions = {}) {
    this.turnBudget = options.turnBudget ?? 50;
    this.now = options.now ?? (() => new Date());
  }

  /** Called after each committed event. Listener errors never affect the command. */
  onEvent(listener: (event: TaskEvent) => void): void {
    this.listeners.push(listener);
  }

  // ---------------------------------------------------------------- commands (human / client)

  createTask(input: NewTask): Task {
    const actor = input.createdBy ?? "local";
    if (!input.goal.trim()) throw new CommandError("invalid_input", "goal must not be empty");
    return this.tx(() => {
      if (input.requestId) {
        const seen = this.db.prepare("select result from receipts where actor = ? and request_id = ?").get(actor, input.requestId) as
          | { result: string }
          | undefined;
        if (seen) return this.getTask(Number(seen.result));
      }
      if (input.parentId !== undefined) this.getTask(input.parentId);
      const at = this.stamp();
      const title = input.title?.trim() || input.goal.trim().split("\n")[0]!.slice(0, 80);
      const res = this.db
        .prepare(
          `insert into tasks (title, goal, workspace, agent, agent_options, parent_id, state, created_by, created_at, updated_at, queued_at)
           values (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
        )
        .run(title, input.goal, input.workspace, input.agent, JSON.stringify(input.agentOptions ?? {}), input.parentId ?? null, actor, at, at, at);
      const id = Number(res.lastInsertRowid);
      if (input.requestId) {
        this.db.prepare("insert into receipts (actor, request_id, result, at) values (?, ?, ?, ?)").run(actor, input.requestId, String(id), at);
      }
      this.emit(id, null, actor, "task.created", { parentId: input.parentId ?? null });
      return this.getTask(id);
    });
  }

  /** A note from a human. Delivered in the next turn's brief; resumes a task that waits for the human. */
  message(taskId: number, text: string, actor = "local"): Task {
    if (!text.trim()) throw new CommandError("invalid_input", "message must not be empty");
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (task.state === "done") throw new CommandError("invalid_state", "task is done; reopen it to continue");
      this.emit(taskId, null, actor, "message", { text });
      const wait = this.activeWait(taskId);
      if (wait?.kind === "human") this.wake(taskId, wait, actor, "message");
      return this.getTask(taskId);
    });
  }

  /** Answers the task's open decision. `waitId` must be the current one, so a late answer cannot hit a new question. */
  answer(taskId: number, waitId: number, answer: string, actor = "local"): Task {
    return this.tx(() => {
      const wait = this.activeWait(taskId);
      if (!wait || wait.kind !== "decision" || wait.id !== waitId) {
        throw new CommandError("invalid_state", "this decision is no longer open");
      }
      if (!answer.trim()) throw new CommandError("invalid_input", "answer must not be empty");
      this.db.prepare("update waits set answer = ? where id = ?").run(answer, wait.id);
      this.emit(taskId, null, actor, "decision.answered", { waitId, answer });
      this.wake(taskId, wait, actor, "answer");
      return this.getTask(taskId);
    });
  }

  /** Puts a waiting task back in the queue, whatever it was waiting for. */
  resume(taskId: number, actor = "local"): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      const wait = this.activeWait(taskId);
      if (task.state !== "waiting" || !wait) throw new CommandError("invalid_state", `task is ${task.state}, not waiting`);
      this.wake(taskId, wait, actor, "resume");
      return this.getTask(taskId);
    });
  }

  /** Asks the running turn to stop, or takes a queued task out of the queue. The human owns the next move. */
  stop(taskId: number, actor = "local"): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (task.state === "running") {
        this.db.prepare("update turns set stop_requested = 1 where task_id = ? and ended_at is null").run(taskId);
        this.emit(taskId, this.activeTurn(taskId)?.id ?? null, actor, "turn.stop_requested", {});
      } else if (task.state === "queued") {
        this.park(taskId, "human", { reason: "stopped by " + actor }, actor);
      } else {
        throw new CommandError("invalid_state", `task is ${task.state}; nothing to stop`);
      }
      return this.getTask(taskId);
    });
  }

  /** Continues a finished task with new instructions. */
  reopen(taskId: number, instructions: string, actor = "local"): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (task.state !== "done") throw new CommandError("invalid_state", `task is ${task.state}, not done`);
      if (!instructions.trim()) throw new CommandError("invalid_input", "instructions must not be empty");
      this.emit(taskId, null, actor, "message", { text: instructions });
      this.setState(taskId, "queued", { result: null });
      this.emit(taskId, null, actor, "task.reopened", {});
      return this.getTask(taskId);
    });
  }

  // ---------------------------------------------------------------- commands (dispatcher / runner)

  /** Takes the oldest queued task and opens a turn on it. Returns null when nothing is runnable. */
  claimNext(): ClaimedTurn | null {
    return this.tx(() => {
      for (;;) {
        const row = this.db.prepare("select id from tasks where state = 'queued' order by queued_at, id limit 1").get() as { id: number } | undefined;
        if (!row) return null;
        const task = this.getTask(row.id);
        const used = (this.db.prepare("select count(*) n from turns where task_id = ?").get(task.id) as { n: number }).n;
        if (used >= this.turnBudget) {
          this.park(task.id, "human", { reason: `turn budget of ${this.turnBudget} used up` }, "tjorch");
          continue;
        }
        const last = this.db.prepare("select * from turns where task_id = ? order by seq desc limit 1").get(task.id) as Record<string, unknown> | undefined;
        const lastTurn = last ? rowToTurn(last) : null;
        const reminder = lastTurn !== null && lastTurn.exit === "ok" && lastTurn.disposition === null && !lastTurn.reminder;
        const token = randomBytes(24).toString("base64url");
        const at = this.stamp();
        const res = this.db
          .prepare("insert into turns (task_id, seq, agent, token_hash, session_ref, started_at, reminder) values (?, ?, ?, ?, ?, ?, ?)")
          .run(task.id, used + 1, task.agent, hash(token), lastTurn?.sessionRef ?? null, at, reminder ? 1 : 0);
        const turnId = Number(res.lastInsertRowid);
        this.setState(task.id, "running");
        this.emit(task.id, turnId, "tjorch", "turn.started", { seq: used + 1, reminder });
        return { task: this.getTask(task.id), turn: this.getTurn(turnId), token };
      }
    });
  }

  /**
   * Records what the agent wants to happen after this turn. Only the running turn may call it, with
   * its token. The last call before the process exits counts. It takes effect in `endTurn`.
   */
  setDisposition(turnId: number, token: string, disposition: Disposition): void {
    this.tx(() => {
      const turn = this.getTurn(turnId);
      const stored = this.db.prepare("select token_hash from turns where id = ?").get(turnId) as { token_hash: string };
      if (stored.token_hash !== hash(token)) throw new CommandError("forbidden", "wrong turn token");
      if (turn.endedAt !== null) throw new CommandError("invalid_state", "this turn has already ended");
      validateDisposition(disposition);
      if (disposition.kind === "wait" && disposition.forTask !== undefined) {
        if (disposition.forTask === turn.taskId) throw new CommandError("invalid_input", "a task cannot wait for itself");
        this.getTask(disposition.forTask);
      }
      this.db.prepare("update turns set disposition = ? where id = ?").run(JSON.stringify(disposition), turnId);
      this.emit(turn.taskId, turnId, "agent", "turn.disposition", { disposition });
    });
  }

  /** Lets the runner store the agent's own session reference so the next turn can resume it. */
  setSessionRef(turnId: number, sessionRef: string): void {
    this.db.prepare("update turns set session_ref = ? where id = ? and ended_at is null").run(sessionRef, turnId);
  }

  /**
   * The stop hook. Called exactly once when the agent process of a turn is gone. Applies the
   * disposition, or decides deterministically what happens without one.
   */
  endTurn(turnId: number, outcome: { exit: TurnExit; diagnostic?: string }): Task {
    return this.tx(() => {
      const turn = this.getTurn(turnId);
      if (turn.endedAt !== null) return this.getTask(turn.taskId);
      this.db.prepare("update turns set ended_at = ?, exit = ?, diagnostic = ? where id = ?").run(this.stamp(), outcome.exit, outcome.diagnostic ?? null, turnId);
      this.emit(turn.taskId, turnId, "tjorch", "turn.ended", { exit: outcome.exit, diagnostic: outcome.diagnostic ?? null });

      const taskId = turn.taskId;
      const d = turn.disposition;
      if (outcome.exit === "stopped") {
        this.park(taskId, "human", { reason: "stopped" }, "tjorch");
      } else if (d) {
        this.applyDisposition(taskId, d);
      } else if (outcome.exit === "ok" && !turn.reminder) {
        // One follow-up turn that only asks for the missing disposition.
        this.setState(taskId, "queued");
      } else {
        const why =
          outcome.exit === "ok" ? "the agent ended twice without choosing a next action" : `the turn ${outcome.exit}${outcome.diagnostic ? ": " + outcome.diagnostic : ""}`;
        this.park(taskId, "human", { reason: why }, "tjorch");
      }
      return this.getTask(taskId);
    });
  }

  /** Startup recovery: every turn still open belongs to a process that no longer exists. */
  recover(): number {
    const open = this.db.prepare("select id from turns where ended_at is null").all() as Array<{ id: number }>;
    for (const { id } of open) this.endTurn(id, { exit: "interrupted", diagnostic: "server restarted during the turn" });
    return open.length;
  }

  /** Wakes waits whose condition is met. Safe to call often; the dispatcher calls it on every tick. */
  tick(): number {
    return this.tx(() => {
      let woken = 0;
      const now = this.stamp();
      const waits = (this.db.prepare("select * from waits where closed_at is null and kind in ('time','task','children')").all() as Array<Record<string, unknown>>).map(rowToWait);
      for (const wait of waits) {
        let due = false;
        if (wait.wakeAt !== null && wait.wakeAt <= now) due = true;
        else if (wait.kind === "task" && wait.forTask !== null) due = this.getTask(wait.forTask).state === "done";
        else if (wait.kind === "children") {
          const open = (this.db.prepare("select count(*) n from tasks where parent_id = ? and state != 'done'").get(wait.taskId) as { n: number }).n;
          due = open === 0;
        }
        if (due) {
          this.wake(wait.taskId, wait, "tjorch", wait.kind);
          woken++;
        }
      }
      return woken;
    });
  }

  // ---------------------------------------------------------------- queries

  getTask(id: number): Task {
    const row = this.db.prepare("select * from tasks where id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new CommandError("not_found", `task ${id} does not exist`);
    return rowToTask(row);
  }

  listTasks(filter: { state?: Task["state"]; parentId?: number } = {}): Task[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter.state) (where.push("state = ?"), args.push(filter.state));
    if (filter.parentId !== undefined) (where.push("parent_id = ?"), args.push(filter.parentId));
    const sql = `select * from tasks ${where.length ? "where " + where.join(" and ") : ""} order by id desc`;
    return (this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>).map(rowToTask);
  }

  getTurn(id: number): Turn {
    const row = this.db.prepare("select * from turns where id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new CommandError("not_found", `turn ${id} does not exist`);
    return rowToTurn(row);
  }

  listTurns(taskId: number): Turn[] {
    return (this.db.prepare("select * from turns where task_id = ? order by seq").all(taskId) as Array<Record<string, unknown>>).map(rowToTurn);
  }

  activeTurn(taskId: number): Turn | null {
    const row = this.db.prepare("select * from turns where task_id = ? and ended_at is null").get(taskId) as Record<string, unknown> | undefined;
    return row ? rowToTurn(row) : null;
  }

  activeWait(taskId: number): Wait | null {
    const row = this.db.prepare("select * from waits where task_id = ? and closed_at is null").get(taskId) as Record<string, unknown> | undefined;
    return row ? rowToWait(row) : null;
  }

  /** Events after `cursor`, oldest first. Plugins keep the last id they handled as their cursor. */
  events(filter: { after?: number; taskId?: number; limit?: number } = {}): TaskEvent[] {
    const where = ["id > ?"];
    const args: number[] = [filter.after ?? 0];
    if (filter.taskId !== undefined) (where.push("task_id = ?"), args.push(filter.taskId));
    const sql = `select * from events where ${where.join(" and ")} order by id limit ?`;
    return (this.db.prepare(sql).all(...args, filter.limit ?? 500) as Array<Record<string, unknown>>).map(rowToEvent);
  }

  /**
   * The start hook: everything the agent needs for this turn, built from stored state only, so a task
   * never depends on the agent remembering anything.
   */
  buildBrief(turnId: number): string {
    const turn = this.getTurn(turnId);
    const task = this.getTask(turn.taskId);
    const prev = this.db.prepare("select started_at from turns where task_id = ? and seq = ?").get(task.id, turn.seq - 1) as { started_at: string } | undefined;
    const since = prev?.started_at ?? "";
    const news = this.events({ taskId: task.id, limit: 10_000 }).filter((e) => e.at >= since && (e.kind === "message" || e.kind === "decision.answered"));
    const lastWait = this.db.prepare("select * from waits where task_id = ? order by id desc limit 1").get(task.id) as Record<string, unknown> | undefined;
    const parts: string[] = [`# Task ${task.id}: ${task.title}`, "", "## Goal", task.goal];
    if (task.handover) parts.push("", "## Handover from the previous turn", task.handover);
    if (lastWait && turn.seq > 1) {
      const w = rowToWait(lastWait);
      if (w.kind === "decision" && w.answer !== null) parts.push("", "## Decision", `Question: ${w.question}`, `Answer: ${w.answer}`);
      else if (w.closedAt !== null) parts.push("", "## You were waiting", `${w.reason} — that wait is over.`);
    }
    const messages = news.filter((e) => e.kind === "message");
    if (messages.length) parts.push("", "## New messages from the human", ...messages.map((e) => `- ${String(e.payload.text)}`));
    if (turn.reminder) {
      parts.push("", "## Your previous turn ended without a next action", "Do not redo the work. Choose the next action now with one of the commands below.");
    }
    parts.push("", PROTOCOL);
    return parts.join("\n");
  }

  // ---------------------------------------------------------------- internals

  private applyDisposition(taskId: number, d: Disposition): void {
    switch (d.kind) {
      case "next":
        this.setState(taskId, "queued", { handover: d.handover });
        break;
      case "done":
        this.setState(taskId, "done", { result: d.result });
        this.emit(taskId, null, "agent", "task.done", {});
        break;
      case "ask":
        this.park(taskId, "decision", { reason: d.question, question: d.question, options: d.options ?? null }, "agent");
        break;
      case "handback":
        this.park(taskId, "human", { reason: d.reason }, "agent");
        break;
      case "wait":
        if (d.forTask !== undefined) this.park(taskId, "task", { reason: d.reason, forTask: d.forTask, wakeAt: d.until ?? null }, "agent");
        else if (d.forChildren) this.park(taskId, "children", { reason: d.reason, wakeAt: d.until ?? null }, "agent");
        else this.park(taskId, "time", { reason: d.reason, wakeAt: d.until! }, "agent");
        break;
    }
  }

  private park(
    taskId: number,
    kind: WaitKind,
    w: { reason: string; wakeAt?: string | null; forTask?: number | null; question?: string | null; options?: string[] | null },
    actor: string,
  ): void {
    const res = this.db
      .prepare("insert into waits (task_id, kind, reason, wake_at, for_task, question, options, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(taskId, kind, w.reason, w.wakeAt ?? null, w.forTask ?? null, w.question ?? null, w.options ? JSON.stringify(w.options) : null, this.stamp());
    this.setState(taskId, "waiting");
    this.emit(taskId, null, actor, "task.waiting", { waitId: Number(res.lastInsertRowid), kind, reason: w.reason });
  }

  private wake(taskId: number, wait: Wait, actor: string, cause: string): void {
    this.db.prepare("update waits set closed_at = ? where id = ?").run(this.stamp(), wait.id);
    this.setState(taskId, "queued");
    this.emit(taskId, null, actor, "task.woken", { waitId: wait.id, cause });
  }

  private setState(taskId: number, state: Task["state"], extra: { handover?: string; result?: string | null } = {}): void {
    const at = this.stamp();
    this.db
      .prepare(
        `update tasks set state = ?, updated_at = ?, revision = revision + 1,
           queued_at = case when ? = 'queued' then ? else queued_at end,
           handover = coalesce(?, handover),
           result = case when ? then ? else result end
         where id = ?`,
      )
      .run(state, at, state, at, extra.handover ?? null, "result" in extra ? 1 : 0, extra.result ?? null, taskId);
  }

  private pending: TaskEvent[] = [];

  private emit(taskId: number, turnId: number | null, actor: string, kind: string, payload: Record<string, unknown>): void {
    const at = this.stamp();
    const res = this.db.prepare("insert into events (task_id, turn_id, actor, kind, payload, at) values (?, ?, ?, ?, ?, ?)").run(taskId, turnId, actor, kind, JSON.stringify(payload), at);
    this.pending.push({ id: Number(res.lastInsertRowid), taskId, turnId, actor, kind, payload, at });
  }

  private depth = 0;

  /** Runs `fn` in one transaction and delivers its events to listeners only after commit. */
  private tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.depth++;
    this.db.exec("begin immediate");
    let result: T;
    try {
      result = fn();
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      this.pending = [];
      throw err;
    } finally {
      this.depth--;
    }
    const events = this.pending;
    this.pending = [];
    for (const event of events) {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // A listener must never break a committed command.
        }
      }
    }
    return result;
  }

  private stamp(): string {
    return this.now().toISOString();
  }
}

/** The disposition protocol, appended to every brief. */
export const PROTOCOL = `## How to end this turn
End every turn with exactly one of these commands. A turn without one is incomplete.
- \`tjorch next "<what you did and what comes next>"\` — you need another turn
- \`tjorch ask "<question>" [--option "<a>" --option "<b>"]\` — you need a decision from the human
- \`tjorch wait --until <ISO time> "<reason>"\` | \`--for-task <id> "<reason>"\` | \`--for-children "<reason>"\` — park until then
- \`tjorch handback "<reason>"\` — you cannot continue; the human decides
- \`tjorch done "<result>"\` — the goal is reached`;

function validateDisposition(d: Disposition): void {
  const need = (text: string, what: string) => {
    if (!text?.trim()) throw new CommandError("invalid_input", `${what} must not be empty`);
  };
  switch (d.kind) {
    case "next":
      return need(d.handover, "handover");
    case "done":
      return need(d.result, "result");
    case "handback":
      return need(d.reason, "reason");
    case "ask":
      return need(d.question, "question");
    case "wait": {
      need(d.reason, "reason");
      const targets = [d.until !== undefined && d.forTask === undefined && !d.forChildren, d.forTask !== undefined, d.forChildren === true].filter(Boolean).length;
      if (targets !== 1) throw new CommandError("invalid_input", "wait needs exactly one of: until, forTask, forChildren");
      if (d.until !== undefined && Number.isNaN(Date.parse(d.until))) throw new CommandError("invalid_input", "until must be an ISO time");
      return;
    }
    default:
      throw new CommandError("invalid_input", "unknown disposition");
  }
}

function rowToTask(r: Record<string, unknown>): Task {
  return {
    id: r.id as number,
    title: r.title as string,
    goal: r.goal as string,
    workspace: r.workspace as string,
    agent: r.agent as string,
    agentOptions: JSON.parse(r.agent_options as string),
    parentId: (r.parent_id as number | null) ?? null,
    state: r.state as Task["state"],
    handover: (r.handover as string | null) ?? null,
    result: (r.result as string | null) ?? null,
    createdBy: r.created_by as string,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
    revision: r.revision as number,
  };
}

function rowToTurn(r: Record<string, unknown>): Turn {
  return {
    id: r.id as number,
    taskId: r.task_id as number,
    seq: r.seq as number,
    agent: r.agent as string,
    sessionRef: (r.session_ref as string | null) ?? null,
    startedAt: r.started_at as string,
    endedAt: (r.ended_at as string | null) ?? null,
    exit: (r.exit as TurnExit | null) ?? null,
    disposition: r.disposition ? (JSON.parse(r.disposition as string) as Disposition) : null,
    diagnostic: (r.diagnostic as string | null) ?? null,
    reminder: r.reminder === 1,
    stopRequested: r.stop_requested === 1,
  };
}

function rowToWait(r: Record<string, unknown>): Wait {
  return {
    id: r.id as number,
    taskId: r.task_id as number,
    kind: r.kind as WaitKind,
    reason: r.reason as string,
    wakeAt: (r.wake_at as string | null) ?? null,
    forTask: (r.for_task as number | null) ?? null,
    question: (r.question as string | null) ?? null,
    options: r.options ? (JSON.parse(r.options as string) as string[]) : null,
    answer: (r.answer as string | null) ?? null,
    createdAt: r.created_at as string,
    closedAt: (r.closed_at as string | null) ?? null,
  };
}

function rowToEvent(r: Record<string, unknown>): TaskEvent {
  return {
    id: r.id as number,
    taskId: r.task_id as number,
    turnId: (r.turn_id as number | null) ?? null,
    actor: r.actor as string,
    kind: r.kind as string,
    payload: JSON.parse(r.payload as string),
    at: r.at as string,
  };
}
