import { createHash, randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { cronMatches, parseCron } from "./cron.js";
import {
  CommandError,
  type Automation,
  type NewAutomation,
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
      // The canonical path, so two spellings of one directory cannot run two agents in it at once.
      let workspace: string;
      try {
        workspace = realpathSync(input.workspace);
        if (!statSync(workspace).isDirectory()) throw new Error("not a directory");
      } catch {
        throw new CommandError("invalid_input", `workspace "${input.workspace}" is not an existing directory`);
      }
      const at = this.stamp();
      const title = input.title?.trim() || input.goal.trim().split("\n")[0]!.slice(0, 80);
      const res = this.db
        .prepare(
          `insert into tasks (title, goal, workspace, agent, agent_options, parent_id, state, created_by, created_at, updated_at, queued_at)
           values (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
        )
        .run(title, input.goal, workspace, input.agent, JSON.stringify(input.agentOptions ?? {}), input.parentId ?? null, actor, at, at, at);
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
      this.refillBudget(taskId);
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
        // Oldest queued task whose workspace no other agent is working in right now.
        const row = this.db
          .prepare(
            `select id, budget_from_seq from tasks t where state = 'queued'
               and not exists (select 1 from tasks r where r.state = 'running' and r.workspace = t.workspace)
             order by queued_at, id limit 1`,
          )
          .get() as { id: number; budget_from_seq: number } | undefined;
        if (!row) return null;
        const task = this.getTask(row.id);
        const used = (this.db.prepare("select count(*) n from turns where task_id = ?").get(task.id) as { n: number }).n;
        if (used - row.budget_from_seq >= this.turnBudget) {
          this.park(task.id, "human", { reason: `turn budget of ${this.turnBudget} used up` }, "tjorch");
          continue;
        }
        const last = this.db.prepare("select * from turns where task_id = ? order by seq desc limit 1").get(task.id) as Record<string, unknown> | undefined;
        const lastTurn = last ? rowToTurn(last) : null;
        const reminder = lastTurn !== null && lastTurn.exit === "ok" && lastTurn.disposition === null && !lastTurn.reminder;
        const token = randomBytes(24).toString("base64url");
        const at = this.stamp();
        const res = this.db
          .prepare("insert into turns (task_id, seq, agent, token_hash, started_at, reminder, brief_through) values (?, ?, ?, ?, ?, ?, ?)")
          .run(task.id, used + 1, task.agent, hash(token), at, reminder ? 1 : 0, this.lastEventId());
        const turnId = Number(res.lastInsertRowid);
        this.setState(task.id, "running");
        this.emit(task.id, turnId, "tjorch", "turn.started", { seq: used + 1, reminder });
        return { task: this.getTask(task.id), turn: this.getTurn(turnId), token };
      }
    });
  }

  /**
   * Records what the agent wants to happen after this turn. Only the running turn may call it, with
   * its token. The first one counts: repeating it is fine, changing it is refused. It takes effect in
   * `endTurn`, and only if the agent process then exits cleanly.
   */
  setDisposition(turnId: number, token: string, disposition: Disposition): void {
    this.tx(() => {
      const turn = this.authorizeTurn(turnId, token);
      validateDisposition(disposition);
      if (disposition.kind === "wait" && disposition.forTask !== undefined) {
        if (disposition.forTask === turn.taskId) throw new CommandError("invalid_input", "a task cannot wait for itself");
        this.getTask(disposition.forTask);
      }
      if (turn.disposition !== null) {
        if (JSON.stringify(turn.disposition) === JSON.stringify(disposition)) return;
        throw new CommandError("invalid_state", `this turn already ended with "${turn.disposition.kind}"; it cannot be changed`);
      }
      if (disposition.kind === "wait" && disposition.forTask !== undefined && this.waitsFor(disposition.forTask, turn.taskId)) {
        throw new CommandError("invalid_input", `task ${disposition.forTask} is itself waiting for this task`);
      }
      this.db.prepare("update turns set disposition = ? where id = ?").run(JSON.stringify(disposition), turnId);
      this.emit(turn.taskId, turnId, "agent", "turn.disposition", { disposition });
    });
  }

  /** Creates a child of the task a running turn belongs to. The only way an agent creates tasks. */
  createChildTask(turnId: number, token: string, input: Pick<NewTask, "goal" | "title" | "agent" | "workspace">): Task {
    return this.tx(() => {
      const turn = this.authorizeTurn(turnId, token);
      const parent = this.getTask(turn.taskId);
      return this.createTask({
        goal: input.goal,
        title: input.title,
        agent: input.agent ?? parent.agent,
        workspace: input.workspace ?? parent.workspace,
        parentId: parent.id,
        createdBy: `task ${parent.id}`,
      });
    });
  }

  /** Checks that `token` belongs to the turn and that the turn is still running. */
  private authorizeTurn(turnId: number, token: string): Turn {
    const stored = this.db.prepare("select token_hash from turns where id = ?").get(turnId) as { token_hash: string } | undefined;
    if (!stored || stored.token_hash !== hash(token)) throw new CommandError("forbidden", "wrong turn token");
    const turn = this.getTurn(turnId);
    if (turn.endedAt !== null) throw new CommandError("invalid_state", "this turn has already ended");
    return turn;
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
      // A stop the human asked for wins, even if the agent managed to exit cleanly first.
      const exit: TurnExit = turn.stopRequested ? "stopped" : outcome.exit;
      if (exit !== outcome.exit) this.db.prepare("update turns set exit = ? where id = ?").run(exit, turnId);
      if (exit === "ok" && d && this.wouldWaitInCircle(taskId, d)) {
        this.park(taskId, "human", { reason: "the agent chose to wait for a task that is itself waiting for this one" }, "tjorch");
      } else if (exit === "ok" && d) {
        this.applyDisposition(taskId, d);
      } else if (exit === "ok" && !turn.reminder) {
        // One follow-up turn that only asks for the missing next action.
        this.setState(taskId, "queued");
      } else {
        // Anything else is the human's call. What the agent wanted is kept on the turn and named here.
        const what = exit === "ok" ? "the agent ended twice without choosing a next action" : `the turn ${exit === "failed" ? "failed" : "was " + exit}`;
        const detail = outcome.diagnostic ? `: ${outcome.diagnostic}` : "";
        const wanted = d ? ` (the agent had chosen "${d.kind}")` : "";
        this.park(taskId, "human", { reason: what + detail + wanted }, "tjorch");
      }
      this.settleWaits();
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
    return this.tx(() => this.settleWaits());
  }

  private settleWaits(): number {
    {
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
    }
  }

  // ---------------------------------------------------------------- automations

  createAutomation(input: NewAutomation): Automation {
    try {
      parseCron(input.schedule);
    } catch (err) {
      throw new CommandError("invalid_input", (err as Error).message);
    }
    if (!input.goal.trim()) throw new CommandError("invalid_input", "goal must not be empty");
    const title = input.title?.trim() || input.goal.trim().split("\n")[0]!.slice(0, 80);
    const res = this.db
      .prepare("insert into automations (title, schedule, goal, agent, workspace, created_at) values (?, ?, ?, ?, ?, ?)")
      .run(title, input.schedule.trim(), input.goal, input.agent, input.workspace, this.stamp());
    return this.getAutomation(Number(res.lastInsertRowid));
  }

  getAutomation(id: number): Automation {
    const row = this.db.prepare("select * from automations where id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new CommandError("not_found", `automation ${id} does not exist`);
    return rowToAutomation(row);
  }

  listAutomations(): Automation[] {
    return (this.db.prepare("select * from automations order by id").all() as Array<Record<string, unknown>>).map(rowToAutomation);
  }

  setAutomationEnabled(id: number, enabled: boolean): Automation {
    this.getAutomation(id);
    this.db.prepare("update automations set enabled = ? where id = ?").run(enabled ? 1 : 0, id);
    return this.getAutomation(id);
  }

  removeAutomation(id: number): void {
    this.getAutomation(id);
    this.db.prepare("delete from automations where id = ?").run(id);
  }

  /** Creates a task from the automation right now, outside its schedule. */
  runAutomation(id: number, actor = "local"): Task {
    const a = this.getAutomation(id);
    return this.createTask({ title: a.title, goal: a.goal, agent: a.agent, workspace: a.workspace, createdBy: `${actor} via automation ${a.id}` });
  }

  /**
   * Creates one task for every enabled automation whose schedule matches the current minute.
   * A minute is served once, also across restarts. Minutes the server was not running are skipped.
   */
  runDueAutomations(): Task[] {
    const now = this.now();
    const slot = now.toISOString().slice(0, 16);
    return this.tx(() => {
      const created: Task[] = [];
      for (const a of this.listAutomations()) {
        if (!a.enabled || a.lastSlot === slot || !cronMatches(a.schedule, now)) continue;
        this.db.prepare("update automations set last_slot = ? where id = ?").run(slot, a.id);
        created.push(this.createTask({ title: a.title, goal: a.goal, agent: a.agent, workspace: a.workspace, createdBy: `automation ${a.id}`, requestId: `automation:${a.id}:${slot}` }));
      }
      return created;
    });
  }

  // ---------------------------------------------------------------- plugins

  /** The last event a plugin has finished handling. */
  pluginCursor(plugin: string): number {
    const row = this.db.prepare("select last_event_id from plugin_cursors where plugin = ?").get(plugin) as { last_event_id: number } | undefined;
    return row?.last_event_id ?? 0;
  }

  setPluginCursor(plugin: string, eventId: number): void {
    this.db.prepare("insert into plugin_cursors (plugin, last_event_id) values (?, ?) on conflict (plugin) do update set last_event_id = excluded.last_event_id").run(plugin, eventId);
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
    const through = (this.db.prepare("select brief_through from turns where id = ?").get(turn.id) as { brief_through: number }).brief_through;
    // Messages since the last turn whose agent ran to a clean end; a turn that never got going delivered nothing.
    const delivered = this.db.prepare("select max(brief_through) m from turns where task_id = ? and seq < ? and exit = 'ok'").get(task.id, turn.seq) as { m: number | null };
    const after = delivered.m ?? 0;
    const news = this.events({ taskId: task.id, after, limit: 10_000 }).filter((e) => e.id <= through && e.kind === "message");
    const lastWait = this.db.prepare("select * from waits where task_id = ? order by id desc limit 1").get(task.id) as Record<string, unknown> | undefined;
    const parts: string[] = [`# Task ${task.id}: ${task.title}`, "", "## Goal", task.goal];
    if (task.handover) parts.push("", "## Handover from the previous turn", task.handover);
    if (lastWait && turn.seq > 1) {
      const w = rowToWait(lastWait);
      if (w.kind === "decision" && w.answer !== null) parts.push("", "## Decision", `Question: ${w.question}`, `Answer: ${w.answer}`);
      else if (w.closedAt !== null) parts.push("", "## You were waiting", `${w.reason} — that wait is over.`);
      const awaited = w.kind === "children" ? this.listTasks({ parentId: task.id }) : w.kind === "task" && w.forTask !== null ? [this.getTask(w.forTask)] : [];
      if (w.closedAt !== null && awaited.length) {
        parts.push("", "## The tasks you waited for", ...awaited.reverse().map((t) => `- Task ${t.id} "${t.title}" is ${t.state}${t.result ? ": " + t.result : ""}`));
      }
    }
    const messages = news;
    if (messages.length) parts.push("", "## New messages from the human", ...messages.map((e) => `- ${String(e.payload.text)}`));
    const prevTurn = this.db.prepare("select * from turns where task_id = ? and seq = ?").get(task.id, turn.seq - 1) as Record<string, unknown> | undefined;
    if (prevTurn && prevTurn.exit !== "ok") {
      parts.push("", "## The previous turn did not end cleanly", `It ${prevTurn.exit === "failed" ? "failed" : "was " + String(prevTurn.exit)}${prevTurn.diagnostic ? ": " + String(prevTurn.diagnostic) : ""}. Check the state of the work before continuing.`);
    }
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
    if (actor !== "tjorch") this.refillBudget(taskId);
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

  private lastEventId(): number {
    return (this.db.prepare("select coalesce(max(id), 0) m from events").get() as { m: number }).m;
  }

  /** A human sending the task back to work gives it a fresh turn budget. */
  private refillBudget(taskId: number): void {
    this.db.prepare("update tasks set budget_from_seq = (select count(*) from turns where task_id = ?) where id = ?").run(taskId, taskId);
  }

  /** The tasks `taskId` is currently parked on: the target of a task wait, or its unfinished children. */
  private blockers(taskId: number): number[] {
    const wait = this.activeWait(taskId);
    if (wait?.kind === "task" && wait.forTask !== null) return [wait.forTask];
    if (wait?.kind === "children") return (this.db.prepare("select id from tasks where parent_id = ? and state != 'done'").all(taskId) as Array<{ id: number }>).map((r) => r.id);
    return [];
  }

  /** True when `taskId`, directly or through a chain of waits, is parked on `target`. */
  private waitsFor(taskId: number, target: number): boolean {
    const seen = new Set<number>();
    const stack = [taskId];
    while (stack.length) {
      const current = stack.pop()!;
      if (current === target) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      stack.push(...this.blockers(current));
    }
    return false;
  }

  private wouldWaitInCircle(taskId: number, d: Disposition): boolean {
    if (d.kind !== "wait") return false;
    const targets = d.forTask !== undefined ? [d.forTask] : d.forChildren ? this.listTasks({ parentId: taskId }).filter((t) => t.state !== "done").map((t) => t.id) : [];
    return targets.some((target) => this.waitsFor(target, taskId));
  }

  /** Lets the runner record the agent's process, for cleanup after a crash of the server. */
  setProcess(turnId: number, pid: number, startedAt: string | null): void {
    this.db.prepare("update turns set pid = ?, pid_started = ? where id = ? and ended_at is null").run(pid, startedAt, turnId);
  }

  /** Processes of turns that are still open — at startup these are leftovers to kill before `recover`. */
  openTurnProcesses(): Array<{ pid: number; startedAt: string | null }> {
    return (this.db.prepare("select pid, pid_started from turns where ended_at is null and pid is not null").all() as Array<{ pid: number; pid_started: string | null }>).map((r) => ({
      pid: r.pid,
      startedAt: r.pid_started,
    }));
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
End every turn with exactly one of these commands, as the last thing you do. The first one counts and cannot be changed.
- \`tjorch turn next "<what you did and what comes next>"\` — you need another turn
- \`tjorch turn ask "<question>" [--option "<a>" --option "<b>"]\` — you need a decision from the human
- \`tjorch turn wait --until <ISO time> "<reason>"\` | \`--for-task <id> "<reason>"\` | \`--for-children "<reason>"\` — park until then
- \`tjorch turn handback "<reason>"\` — you cannot continue; the human decides
- \`tjorch turn done "<result>"\` — the goal is reached`;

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

function rowToAutomation(r: Record<string, unknown>): Automation {
  return {
    id: r.id as number,
    title: r.title as string,
    schedule: r.schedule as string,
    goal: r.goal as string,
    agent: r.agent as string,
    workspace: r.workspace as string,
    enabled: r.enabled === 1,
    lastSlot: (r.last_slot as string | null) ?? null,
    createdAt: r.created_at as string,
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
