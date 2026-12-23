import { createHash, randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Lease } from "@tjorch/plugin-api";
import { rowToEvent, rowToMessage, rowToSession, rowToTask, rowToTurn, rowToWait, type Row } from "./rows.js";
import {
  CommandError,
  type Answer,
  type AnswerInput,
  type AnswerResult,
  type CheckEvidence,
  type CheckRef,
  type Decision,
  type DecisionInput,
  type Disposition,
  type Failure,
  type Message,
  type NewTask,
  type Session,
  type Task,
  type TaskEvent,
  type Turn,
  type TurnExit,
  type Usage,
  type Wait,
  type WaitGroup,
  type WaitKind,
  type WakeCause,
} from "./types.js";
import { checkKey, waitKey } from "./waits.js";

export interface EngineOptions {
  /** Turns a task without a parent may use, together with the tasks created from it. Default 50; null for no limit. */
  turnBudget?: number | null;
  /** The same in tokens (input plus output). Default: no limit. */
  tokenBudget?: number | null;
  /** A turn continues the agent's session only if the last turn ended less than this long ago. Default 30. */
  resumeWithinMinutes?: number;
  /** … and only if the session's context is smaller than this. Default 60,000. */
  resumeBelowTokens?: number;
  /** Clock, injectable for tests. */
  now?: () => Date;
}

export interface ClaimedTurn {
  task: Task;
  turn: Turn;
  session: Session;
  /** Secret the agent presents to end this turn. Only returned here, stored hashed. */
  token: string;
  /** What the adapter stored about the session after its last turn (e.g. a running token total). */
  nativeTotals: unknown;
}

export interface TurnOutcome {
  exit: TurnExit;
  diagnostic?: string;
  failure?: Failure;
  usage?: Usage;
  nativeTotals?: unknown;
}

/** Everything a brief is rendered from. Stored state only. */
export interface BriefData {
  task: Task;
  turn: Turn;
  previous: Turn | null;
  /** Waits that ended since the last brief, oldest first. */
  waits: Wait[];
  /** State of the tasks those waits were about. */
  awaited: Task[];
  messages: Message[];
  /** True when the previous turn's `done` or `handback` was set aside because a message had arrived unseen. */
  superseded: boolean;
  /** What an automation's task may do without asking. */
  scope: string | null;
  now: string;
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const blank = (text: string | undefined | null): text is undefined | null | "" => !text?.trim();

/**
 * The task state machine. Every change to a task goes through one of these commands, each in one
 * transaction, each leaving an event. Nothing outside this class writes task state.
 */
export class Engine {
  private readonly now: () => Date;
  private readonly resumeWithinMs: number;
  private readonly resumeBelowTokens: number;
  private listeners: Array<(event: TaskEvent) => void> = [];
  /** Says whether a plugin provides a check; set by whoever owns the check registry. */
  checkExists: (name: string) => boolean = () => false;

  constructor(readonly db: DatabaseSync, private readonly options: EngineOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.resumeWithinMs = (options.resumeWithinMinutes ?? 30) * 60_000;
    this.resumeBelowTokens = options.resumeBelowTokens ?? 60_000;
  }

  /** Called after each committed event. Listener errors never affect the command. Returns the function that removes the listener. */
  onEvent(listener: (event: TaskEvent) => void): () => void {
    this.listeners.push(listener);
    return () => void (this.listeners = this.listeners.filter((l) => l !== listener));
  }

  // ---------------------------------------------------------------- commands (person / client)

  createTask(input: NewTask & { automationId?: number }): Task {
    const actor = input.createdBy ?? "local";
    if (blank(input.goal)) throw new CommandError("invalid_input", "goal must not be empty");
    if (blank(input.agent)) throw new CommandError("invalid_input", "agent must not be empty");
    return this.tx(() => {
      if (input.parentId !== undefined) this.getTask(input.parentId);
      const provider = input.provider ?? "directory";
      const workspace = provider === "directory" ? canonicalDirectory(input.workspace) : input.workspace;
      if (blank(workspace)) throw new CommandError("invalid_input", "workspace must not be empty");
      const at = this.stamp();
      const title = input.title?.trim() || input.goal.trim().split("\n")[0]!.slice(0, 80);
      // A default budget belongs to the task a person or automation started; tasks created from it count against it.
      const root = input.parentId === undefined;
      const turns = input.budget?.turns !== undefined ? input.budget.turns : root ? (this.options.turnBudget === undefined ? 50 : this.options.turnBudget) : null;
      const tokens = input.budget?.tokens !== undefined ? input.budget.tokens : root ? (this.options.tokenBudget ?? null) : null;
      for (const [name, value] of [["turns", turns], ["tokens", tokens]] as const) {
        if (value !== null && (!Number.isInteger(value) || value <= 0)) throw new CommandError("invalid_input", `budget.${name} must be a positive whole number`);
      }
      const res = this.run(
        `insert into tasks (title, goal, provider, workspace, workspace_options, agent, agent_options, parent_id, automation_id, state, urgent,
           budget_turns, budget_tokens, created_by, created_at, updated_at, queued_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`,
        title, input.goal, provider, workspace, JSON.stringify(input.workspaceOptions ?? {}), input.agent, JSON.stringify(input.agentOptions ?? {}),
        input.parentId ?? null, input.automationId ?? null, input.urgent ? 1 : 0, turns, tokens, actor, at, at, at,
      );
      const id = Number(res.lastInsertRowid);
      this.emit(id, null, actor, "task.created", { parentId: input.parentId ?? null, urgent: !!input.urgent });
      return this.getTask(id);
    });
  }

  /**
   * A note from a person. It is queued and goes into the brief of the task's next turn. It wakes a
   * task that waits for a person, and it never answers a decision.
   */
  message(taskId: number, text: string, actor = "local"): Message {
    if (blank(text)) throw new CommandError("invalid_input", "message must not be empty");
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (task.state === "done") throw new CommandError("invalid_state", "task is done; reopen it to continue");
      const message = this.queueMessage(taskId, text, actor);
      const wait = this.activeWait(taskId);
      if (wait?.kind === "human") this.wake(wait, actor, "message");
      return message;
    });
  }

  /** Takes a message back. Only possible while no turn has received it. */
  cancelMessage(messageId: number, actor = "local"): Message {
    return this.tx(() => {
      const message = this.getMessage(messageId);
      if (message.state === "cancelled") return message;
      if (message.state === "delivered") throw new CommandError("invalid_state", `message ${messageId} was already delivered to turn ${message.turnId}`);
      this.run("update messages set state = 'cancelled' where id = ?", messageId);
      this.emit(message.taskId, null, actor, "message.cancelled", { messageId });
      // If this message was the only reason the task left its wait for a person, and no turn has run since, the wait is back.
      const last = this.one("select * from waits where task_id = ? order by id desc limit 1", message.taskId);
      const movedOn = !!last && !!this.one("select 1 from turns where task_id = ? and started_at >= ?", message.taskId, last.closed_at as string);
      if (last?.closed_cause === "message" && !movedOn && this.getTask(message.taskId).state === "queued" && this.unseenMessages(message.taskId) === 0) {
        this.run("update waits set closed_at = null, closed_cause = null where id = ?", last.id as number);
        this.setState(message.taskId, "waiting");
        this.emit(message.taskId, null, actor, "task.waiting", { waitId: last.id, kind: last.kind, reason: last.reason });
      }
      return this.getMessage(messageId);
    });
  }

  /**
   * Answers one or many decisions. Each item names the revision the person saw. Every item gets its
   * own result; an item that cannot apply changes nothing and does not stop the others.
   */
  answer(items: AnswerInput[], actor = "local"): AnswerResult[] {
    return this.tx(() => {
      // Refuse a malformed batch as a whole, before anything is applied. An option is only looked up
      // where the answer can still apply; for a revised decision the result is `changed`, not an error.
      const waits = items.map((item) => {
        const wait = this.findWait(Number(item.decision));
        if (!wait?.decision) throw new CommandError("not_found", `decision ${item.decision} does not exist`);
        if (blank(item.option) && blank(item.text)) throw new CommandError("invalid_input", `decision ${wait.id}: an answer needs an option or a text`);
        const applies = wait.closedAt === null && wait.decision.revision === Number(item.revision);
        if (applies && !blank(item.option) && !wait.decision.options.some((o) => o.id === item.option)) {
          throw new CommandError("invalid_input", `decision ${wait.id} has no option "${item.option}"; options: ${wait.decision.options.map((o) => o.id).join(", ") || "none, answer with a text"}`);
        }
        return wait;
      });
      return items.map((item, i): AnswerResult => {
        const wait = this.findWait(waits[i]!.id)!; // read again: an earlier item of this batch may have answered it
        const base = { decision: wait.id, current: wait.decision!, open: wait.closedAt === null };
        if (wait.answer) return { ...base, result: "already_answered" };
        if (wait.closedAt !== null || wait.decision!.revision !== Number(item.revision)) return { ...base, result: "changed" };
        const answer: Answer = { option: blank(item.option) ? null : item.option, text: blank(item.text) ? null : item.text.trim(), by: actor, at: this.stamp() };
        this.run("update waits set answer = ? where id = ?", JSON.stringify(answer), wait.id);
        this.emit(wait.taskId, null, actor, "decision.answered", { waitId: wait.id, answer });
        this.wake(wait, actor, "answered");
        return { ...base, open: false, result: "answered" };
      });
    });
  }

  /** Changes an open decision. Answers given to the earlier revision come back as `changed`. */
  reviseDecision(waitId: number, patch: Partial<DecisionInput>, actor = "local"): Wait {
    return this.tx(() => {
      const wait = this.findWait(waitId);
      if (!wait?.decision) throw new CommandError("not_found", `decision ${waitId} does not exist`);
      if (wait.closedAt !== null) throw new CommandError("invalid_state", `decision ${waitId} is no longer open`);
      const current = wait.decision;
      const decision = normalizeDecision(
        {
          question: patch.question ?? current.question,
          done: patch.done ?? current.done ?? undefined,
          effect: patch.effect ?? current.effect ?? undefined,
          risk: patch.risk ?? current.risk ?? undefined,
          options: patch.options ?? current.options,
          rule: patch.rule ?? current.rule ?? undefined,
          group: patch.group ?? current.group ?? undefined,
        },
        current.revision + 1,
      );
      this.run("update waits set decision = ?, reason = ? where id = ?", JSON.stringify(decision), decision.question, waitId);
      this.emit(wait.taskId, null, actor, "decision.revised", { waitId, revision: decision.revision });
      return this.findWait(waitId)!;
    });
  }

  /** Sends a waiting task back to work. A decision must be answered and a take-over handed back instead. */
  resume(taskId: number, actor = "local"): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      const wait = this.activeWait(taskId);
      if (task.state !== "waiting" || !wait) throw new CommandError("invalid_state", `task is ${task.state}, not waiting`);
      if (wait.kind === "decision") throw new CommandError("invalid_state", "the task waits for a decision; answer it, or take the session over");
      if (wait.kind === "takeover") throw new CommandError("invalid_state", "the session is taken over; hand it back to continue");
      // Only a person sending a stopped task back to work refills the budget that stopped it.
      const budgetOf = (this.one("select budget_of from waits where id = ?", wait.id) as { budget_of: number | null }).budget_of;
      if (budgetOf !== null) {
        const used = this.subtreeUsage(budgetOf);
        this.run("update tasks set budget_turns_base = ?, budget_tokens_base = ? where id = ?", used.turns, used.tokens, budgetOf);
      }
      this.wake(wait, actor, "resumed");
      return this.getTask(taskId);
    });
  }

  /** Asks the running turn to stop, or takes a queued task out of the queue. A person owns the next move. */
  stop(taskId: number, actor = "local"): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (task.state === "running") {
        this.run("update turns set stop_requested = 1 where task_id = ? and ended_at is null", taskId);
        this.emit(taskId, this.activeTurn(taskId)?.id ?? null, actor, "turn.stop_requested", { cause: "stop" });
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
      if (blank(instructions)) throw new CommandError("invalid_input", "instructions must not be empty");
      this.queueMessage(taskId, instructions, actor);
      this.setState(taskId, "queued", { result: null });
      this.emit(taskId, null, actor, "task.reopened", {});
      return this.getTask(taskId);
    });
  }

  /** Urgent tasks start before all others. */
  setUrgent(taskId: number, urgent: boolean, actor = "local"): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (task.urgent === urgent) return task;
      this.run("update tasks set urgent = ?, updated_at = ?, revision = revision + 1 where id = ?", urgent ? 1 : 0, this.stamp(), taskId);
      this.emit(taskId, null, actor, "task.urgent", { urgent });
      return this.getTask(taskId);
    });
  }

  /**
   * A person takes the agent's session. `now` stops the running turn; `after_turn` lets it end
   * first. From then on no turn starts until `handBack`: whatever happens to the terminal or the
   * connection, the agent does not continue.
   */
  takeOver(taskId: number, when: "now" | "after_turn", actor = "local"): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      const session = this.currentSession(taskId);
      if (task.state === "done") throw new CommandError("invalid_state", "task is done; reopen it first");
      if (!session?.nativeId) throw new CommandError("invalid_state", "this task has no agent session that could be taken over yet");
      const wait = this.activeWait(taskId);
      if (wait?.kind === "takeover") throw new CommandError("invalid_state", `the session is already taken over (${session.owner})`);
      if (task.state === "running") {
        const pending = (this.one("select takeover from tasks where id = ?", taskId) as { takeover: string | null }).takeover;
        if (pending !== null && pending !== actor) throw new CommandError("invalid_state", `${pending} has already asked to take this session over`);
        this.run("update tasks set takeover = ? where id = ?", actor, taskId);
        const turnId = this.activeTurn(taskId)?.id ?? null;
        if (when === "now") {
          this.run("update turns set stop_requested = 1 where id = ?", turnId);
          this.emit(taskId, turnId, actor, "turn.stop_requested", { cause: "takeover" });
        }
        this.emit(taskId, turnId, actor, "session.takeover_requested", { sessionId: session.id, when });
      } else {
        if (wait) this.close(wait, "takeover");
        this.beginTakeover(taskId, session, actor);
      }
      return this.getTask(taskId);
    });
  }

  /** Ends a take-over. The note goes into the next brief, and the next turn continues the same session. */
  handBack(taskId: number, note: string, actor = "local"): Task {
    return this.tx(() => {
      const wait = this.activeWait(taskId);
      const session = this.currentSession(taskId);
      if (wait?.kind !== "takeover" || !session) throw new CommandError("invalid_state", "this task's session is not taken over");
      if (blank(note)) throw new CommandError("invalid_input", "hand back with a note that says what you did and what comes next");
      if (session.terminal) throw new CommandError("invalid_state", "the terminal is still running; end it before handing back");
      this.run("update waits set note = ? where id = ?", note.trim(), wait.id);
      this.run("update sessions set owner = 'agent', resume_next = 1, last_used_at = ? where id = ?", this.stamp(), session.id);
      this.emit(taskId, null, actor, "session.handed_back", { sessionId: session.id, note: note.trim() });
      this.wake(wait, actor, "handback");
      return this.getTask(taskId);
    });
  }

  /**
   * Runs a write once per actor and request key. A repeat returns what the first call returned and
   * changes nothing, also when the first call's effect has long moved on. `request` describes what is
   * asked for; the same key with another request is a mistake of the caller and is refused.
   */
  once<T>(actor: string, requestKey: string, request: string, command: () => T): T {
    return this.tx(() => {
      const seen = this.receipt<T>(actor, requestKey, request);
      if (seen) return seen.result;
      const result = command();
      this.run("insert into receipts (actor, request_id, fingerprint, result, at) values (?, ?, ?, ?, ?)", actor, requestKey, hash(request), JSON.stringify(result ?? null), this.stamp());
      return result;
    });
  }

  /**
   * What an earlier request with this key returned, or null if there was none. For writes that
   * have effects outside the database: they look here first, so a repeat causes none of them again.
   */
  receipt<T>(actor: string, requestKey: string, request: string): { result: T } | null {
    const seen = this.one("select result, fingerprint from receipts where actor = ? and request_id = ?", actor, requestKey) as { result: string; fingerprint: string } | undefined;
    if (seen && seen.fingerprint !== hash(request)) throw new CommandError("conflict", `request key "${requestKey}" was already used for another request`);
    return seen ? { result: JSON.parse(seen.result) as T } : null;
  }

  // ---------------------------------------------------------------- commands (dispatcher / runner)

  /** Queued tasks in the order they should start: urgent ones first, then first in, first out. */
  queue(): Task[] {
    return this.all("select * from tasks where state = 'queued' order by urgent desc, queued_at, id").map(rowToTask);
  }

  /**
   * Opens a turn on a queued task: decides between a fresh context and resuming the session, hands
   * the queued messages to the turn and takes the task out of the queue, all in one transaction.
   * Returns null when the task is not queued any more or its budget is used up.
   */
  claim(taskId: number, start: { adapter: string; cwd: string }): ClaimedTurn | null {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (task.state !== "queued") return null;
      const spent = this.spentBudget(taskId);
      if (spent) {
        this.park(taskId, "human", { reason: spent.text, budgetOf: spent.of }, "tjorch");
        return null;
      }
      const previous = this.lastTurn(taskId);
      const reminder = previous !== null && previous.exit === "ok" && previous.disposition === null && !previous.reminder;
      const at = this.stamp();

      let session = this.currentSession(taskId);
      const forced = session ? (this.one("select resume_next from sessions where id = ?", session.id) as { resume_next: number }).resume_next === 1 : false;
      const warm = previous?.endedAt != null && this.now().getTime() - Date.parse(previous.endedAt) < this.resumeWithinMs;
      const small = session?.contextTokens != null && session.contextTokens < this.resumeBelowTokens;
      // `next` is the agent asking for an empty context; nothing overrides that.
      const wantsFresh = previous?.exit === "ok" && previous.disposition?.kind === "next";
      const resume = !!session?.nativeId && session.adapter === start.adapter && session.owner === "agent" && (forced || (!wantsFresh && warm && small));
      if (session && resume) {
        this.run("update sessions set resume_next = 0, last_used_at = ? where id = ?", at, session.id);
      } else {
        const res = this.run("insert into sessions (task_id, adapter, cwd, created_at, last_used_at) values (?, ?, ?, ?, ?)", taskId, start.adapter, start.cwd, at, at);
        session = this.getSession(Number(res.lastInsertRowid));
      }

      const token = randomBytes(24).toString("base64url");
      const seq = (previous?.seq ?? 0) + 1;
      const briefWait = (this.one("select coalesce(max(id), 0) m from waits where task_id = ?", taskId) as { m: number }).m;
      const res = this.run(
        "insert into turns (task_id, seq, agent, session_id, mode, token_hash, started_at, reminder, brief_wait) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        taskId, seq, task.agent, session.id, resume ? "resume" : "fresh", hash(token), at, reminder ? 1 : 0, briefWait,
      );
      const turnId = Number(res.lastInsertRowid);
      // Delivery and the turn are one transaction: a message is in exactly one brief, or still queued.
      this.run("update messages set state = 'delivered', turn_id = ?, delivered_at = ? where task_id = ? and state = 'queued'", turnId, at, taskId);
      this.setState(taskId, "running");
      this.emit(taskId, turnId, "tjorch", "turn.started", { seq, reminder, mode: resume ? "resume" : "fresh", sessionId: session.id });
      const totals = (this.one("select native_totals from sessions where id = ?", session.id) as { native_totals: string | null }).native_totals;
      return { task: this.getTask(taskId), turn: this.getTurn(turnId), session: this.getSession(session.id), token, nativeTotals: resume && totals ? JSON.parse(totals) : null };
    });
  }

  /** A queued task that cannot start (unknown agent, missing workspace) goes to a person and leaves the queue. */
  failStart(taskId: number, diagnostic: string): void {
    this.tx(() => {
      if (this.getTask(taskId).state === "queued") this.park(taskId, "human", { reason: `could not start: ${diagnostic}` }, "tjorch");
    });
  }

  /**
   * Records what the agent wants to happen after this turn. Only the running turn may call it, with
   * its token. The first one counts: repeating it is fine, changing it is refused. It takes effect in
   * `endTurn`, and only if the agent process then exits cleanly.
   */
  setDisposition(turnId: number, token: string, input: Disposition): void {
    this.tx(() => {
      const turn = this.authorizeTurn(turnId, token);
      const disposition = this.normalizeDisposition(turn.taskId, input);
      if (turn.disposition !== null) {
        if (JSON.stringify(turn.disposition) === JSON.stringify(disposition)) return;
        throw new CommandError("invalid_state", `this turn already ended with "${turn.disposition.kind}"; it cannot be changed`);
      }
      this.run("update turns set disposition = ? where id = ?", JSON.stringify(disposition), turnId);
      this.emit(turn.taskId, turnId, "agent", "turn.disposition", { disposition });
    });
  }

  /** Saves the agent's notes for whoever continues. Does not end the turn and may be repeated. */
  checkpoint(turnId: number, token: string, handover: string): void {
    this.tx(() => {
      const turn = this.authorizeTurn(turnId, token);
      if (blank(handover)) throw new CommandError("invalid_input", "a checkpoint needs the notes to save");
      this.run("update tasks set handover = ?, updated_at = ?, revision = revision + 1 where id = ?", handover, this.stamp(), turn.taskId);
      this.emit(turn.taskId, turnId, "agent", "turn.checkpoint", { handover });
    });
  }

  /** Creates a child of the task a running turn belongs to. The only way an agent creates tasks. */
  createChildTask(turnId: number, token: string, input: Partial<Pick<NewTask, "goal" | "title" | "agent" | "workspace" | "provider" | "workspaceOptions" | "urgent">>): Task {
    return this.tx(() => {
      const turn = this.authorizeTurn(turnId, token);
      const parent = this.getTask(turn.taskId);
      return this.createTask({
        goal: input.goal ?? "",
        title: input.title,
        agent: input.agent ?? parent.agent,
        provider: input.provider ?? parent.provider,
        workspace: input.workspace ?? parent.workspace,
        workspaceOptions: input.workspaceOptions ?? parent.workspaceOptions,
        urgent: input.urgent ?? parent.urgent,
        parentId: parent.id,
        automationId: parent.automationId ?? undefined,
        createdBy: `task ${parent.id}`,
      });
    });
  }

  /** Checks that `token` belongs to the turn and that the turn is still running. */
  authorizeTurn(turnId: number, token: string): Turn {
    const stored = this.one("select token_hash from turns where id = ?", turnId) as { token_hash: string } | undefined;
    if (!stored || stored.token_hash !== hash(token)) throw new CommandError("forbidden", "wrong turn token");
    const turn = this.getTurn(turnId);
    if (turn.endedAt !== null) throw new CommandError("invalid_state", "this turn has already ended");
    return turn;
  }

  /** Stores the id the agent CLI gave its conversation, as soon as it is known. */
  noteSession(turnId: number, nativeId: string): void {
    this.tx(() => {
      const turn = this.getTurn(turnId);
      if (turn.sessionId === null) return;
      const session = this.getSession(turn.sessionId);
      if (session.nativeId === nativeId) return;
      this.run("update sessions set native_id = ? where id = ?", nativeId, session.id);
      this.emit(turn.taskId, turnId, "tjorch", "session.started", { sessionId: session.id, nativeId });
    });
  }

  /**
   * The stop hook. Called exactly once when the agent process of a turn is gone. Applies the
   * disposition, or decides deterministically what happens without one.
   */
  endTurn(turnId: number, outcome: TurnOutcome): Task {
    return this.tx(() => {
      const turn = this.getTurn(turnId);
      const taskId = turn.taskId;
      if (turn.endedAt !== null) return this.getTask(taskId);
      const takeover = (this.one("select takeover from tasks where id = ?", taskId) as { takeover: string | null }).takeover;
      // A stop a person asked for wins, even if the agent managed to exit cleanly first.
      const exit: TurnExit = turn.stopRequested ? "stopped" : outcome.exit;
      const failure = exit === "ok" || exit === "stopped" ? null : (outcome.failure ?? { kind: "error" as const });
      const usage = outcome.usage ?? null; // no report is "unknown", never zero
      const at = this.stamp();
      this.run(
        "update turns set ended_at = ?, exit = ?, diagnostic = ?, failure = ?, input_tokens = ?, cached_tokens = ?, output_tokens = ?, context_tokens = ? where id = ?",
        at, exit, outcome.diagnostic ?? null, failure ? JSON.stringify(failure) : null, usage?.inputTokens ?? null, usage?.cachedTokens ?? null, usage?.outputTokens ?? null, usage?.contextTokens ?? null, turnId,
      );
      if (turn.sessionId !== null) {
        this.run(
          "update sessions set last_used_at = ?, context_tokens = coalesce(?, context_tokens), native_totals = coalesce(?, native_totals) where id = ?",
          at, usage?.contextTokens ?? null, outcome.nativeTotals === undefined ? null : JSON.stringify(outcome.nativeTotals), turn.sessionId,
        );
      }
      this.emit(taskId, turnId, "tjorch", "turn.ended", { exit, diagnostic: outcome.diagnostic ?? null, failure, usage });
      // A turn that did not end cleanly may not have read its brief: its messages are delivered again.
      if (exit !== "ok") this.run("update messages set state = 'queued', turn_id = null, delivered_at = null where turn_id = ?", turnId);

      const d = turn.disposition;
      const session = turn.sessionId !== null ? this.getSession(turn.sessionId) : null;
      if (takeover !== null && session) {
        this.beginTakeover(taskId, session, takeover);
      } else if (exit === "ok" && d && this.wouldWaitInCircle(taskId, d)) {
        this.park(taskId, "human", { reason: "the agent chose to wait for a task that is itself waiting for this one" }, "tjorch");
      } else if (exit === "ok" && d && (d.kind === "done" || d.kind === "handback") && this.unseenMessages(taskId) > 0) {
        // A message arrived during the turn and was never read. It may be the very thing the agent
        // gave up for, or a change to what it calls done: it gets a turn instead of being lost.
        this.setState(taskId, "queued");
        this.emit(taskId, turnId, "tjorch", "turn.superseded", { disposition: d.kind, messages: this.unseenMessages(taskId) });
      } else if (exit === "ok" && d) {
        this.applyDisposition(taskId, d);
      } else if (exit === "ok" && !turn.reminder) {
        // One follow-up turn that only asks for the missing next action.
        this.setState(taskId, "queued");
      } else if (failure && session && this.mayResumeAlone(turn, failure, session)) {
        // Not the task's fault, and the agent's session knows what it was doing: continue once without a person.
        this.run("update turns set auto_resumed = 1 where id = ?", turnId);
        this.run("update sessions set resume_next = 1 where id = ?", session.id);
        this.emit(taskId, turnId, "tjorch", "turn.auto_resume", { failure });
        if (failure.kind === "quota") this.park(taskId, "time", { reason: `the agent's quota is used up; it resets at ${failure.resetAt}`, wakeAt: failure.resetAt }, "tjorch");
        else this.setState(taskId, "queued");
      } else {
        // Anything else is a person's call. What the agent wanted is kept on the turn and named here.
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
    // Rows are read first and closed one by one, so a crash in the middle repeats safely.
    const open = this.all("select id from turns where ended_at is null") as Array<{ id: number }>;
    for (const { id } of open) this.endTurn(id, { exit: "interrupted", failure: { kind: "restart" }, diagnostic: "the server stopped during the turn" });
    this.run("update sessions set terminal_pid = null, terminal_pid_started = null where terminal_pid is not null");
    return open.length;
  }

  /** Wakes waits whose condition is met. Safe to call often; the dispatcher calls it on every tick. */
  tick(): number {
    return this.tx(() => this.settleWaits());
  }

  /** Lets the runner record the agent's process, for cleanup after a crash of the server. */
  setProcess(turnId: number, pid: number, startedAt: string | null): void {
    this.run("update turns set pid = ?, pid_started = ? where id = ? and ended_at is null", pid, startedAt, turnId);
  }

  /** Records (or clears) the terminal process of a session. While one runs, the session cannot be handed back. */
  setTerminal(sessionId: number, process: { pid: number; startedAt: string | null } | null): void {
    this.run("update sessions set terminal_pid = ?, terminal_pid_started = ?, last_used_at = ? where id = ?", process?.pid ?? null, process?.startedAt ?? null, this.stamp(), sessionId);
  }

  /** Processes of open turns and terminals. At startup these are leftovers to end before `recover`. */
  leftoverProcesses(): Array<{ pid: number; startedAt: string | null }> {
    const rows = this.all(
      `select pid, pid_started started from turns where ended_at is null and pid is not null
       union all select terminal_pid, terminal_pid_started from sessions where terminal_pid is not null`,
    ) as Array<{ pid: number; started: string | null }>;
    return rows.map((r) => ({ pid: r.pid, startedAt: r.started }));
  }

  setLease(taskId: number, lease: Lease | null): void {
    this.run("update tasks set lease = ? where id = ?", lease ? JSON.stringify(lease) : null, taskId);
  }

  getLease(taskId: number): Lease | null {
    const row = this.one("select lease from tasks where id = ?", taskId) as { lease: string | null } | undefined;
    return row?.lease ? (JSON.parse(row.lease) as Lease) : null;
  }

  /** Who asked to take the task's session over when its running turn ends. */
  pendingTakeOver(taskId: number): string | null {
    return (this.one("select takeover from tasks where id = ?", taskId) as { takeover: string | null } | undefined)?.takeover ?? null;
  }

  /** Lock keys of the workspaces in which a person holds a taken-over session. */
  takenOverLocks(): string[] {
    const rows = this.all("select t.lease from waits w join tasks t on t.id = w.task_id where w.closed_at is null and w.kind = 'takeover' and t.lease is not null") as Array<{ lease: string }>;
    return rows.map((r) => (JSON.parse(r.lease) as Lease).lockKey);
  }

  // ---------------------------------------------------------------- checks

  /** The conditions open check waits hang on, one entry per distinct check and arguments. */
  openChecks(): Array<{ key: string; check: CheckRef; waits: number[] }> {
    const byKey = new Map<string, { key: string; check: CheckRef; waits: number[] }>();
    for (const wait of this.all("select * from waits where closed_at is null and kind = 'check'").map(rowToWait)) {
      const key = checkKey(wait.check!);
      const entry = byKey.get(key) ?? { key, check: wait.check!, waits: [] };
      entry.waits.push(wait.id);
      byKey.set(key, entry);
    }
    return [...byKey.values()];
  }

  /**
   * Stores what a check reported on the waits the poll was started for, and wakes their tasks when it
   * is true. A wait that was closed while the check ran is left alone, and so is one that was opened
   * meanwhile: the result may be about a state that wait never asked about.
   */
  recordCheck(check: CheckRef, waits: number[], result: { done: boolean; evidence?: unknown; error?: string }): number {
    return this.tx(() => {
      let woken = 0;
      for (const id of waits) {
        const wait = this.findWait(id);
        if (!wait || wait.closedAt !== null) continue;
        const evidence: CheckEvidence = { at: this.stamp(), polls: (wait.evidence?.polls ?? 0) + 1, done: result.done, evidence: result.evidence ?? null, error: result.error ?? null };
        this.run("update waits set evidence = ? where id = ?", JSON.stringify(evidence), wait.id);
        if (!result.done) continue;
        this.emit(wait.taskId, null, "tjorch", "check.true", { waitId: wait.id, check: check.name });
        this.wake(wait, "tjorch", "check");
        woken++;
      }
      return woken;
    });
  }

  // ---------------------------------------------------------------- plugins

  /** The last event a plugin has finished handling. */
  pluginCursor(plugin: string): number {
    const row = this.one("select last_event_id from plugin_cursors where plugin = ?", plugin) as { last_event_id: number } | undefined;
    return row?.last_event_id ?? 0;
  }

  setPluginCursor(plugin: string, eventId: number): void {
    this.run("insert into plugin_cursors (plugin, last_event_id) values (?, ?) on conflict (plugin) do update set last_event_id = excluded.last_event_id", plugin, eventId);
  }

  // ---------------------------------------------------------------- queries

  getTask(id: number): Task {
    const row = this.one("select * from tasks where id = ?", id);
    if (!row) throw new CommandError("not_found", `task ${id} does not exist`);
    return rowToTask(row);
  }

  listTasks(filter: { state?: Task["state"]; parentId?: number; automationId?: number } = {}): Task[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter.state) (where.push("state = ?"), args.push(filter.state));
    if (filter.parentId !== undefined) (where.push("parent_id = ?"), args.push(filter.parentId));
    if (filter.automationId !== undefined) (where.push("automation_id = ?"), args.push(filter.automationId));
    return this.all(`select * from tasks ${where.length ? "where " + where.join(" and ") : ""} order by id desc`, ...args).map(rowToTask);
  }

  getTurn(id: number): Turn {
    const row = this.one("select * from turns where id = ?", id);
    if (!row) throw new CommandError("not_found", `turn ${id} does not exist`);
    return rowToTurn(row);
  }

  listTurns(taskId: number): Turn[] {
    return this.all("select * from turns where task_id = ? order by seq", taskId).map(rowToTurn);
  }

  activeTurn(taskId: number): Turn | null {
    const row = this.one("select * from turns where task_id = ? and ended_at is null", taskId);
    return row ? rowToTurn(row) : null;
  }

  activeWait(taskId: number): Wait | null {
    const row = this.one("select * from waits where task_id = ? and closed_at is null", taskId);
    return row ? rowToWait(row) : null;
  }

  findWait(id: number): Wait | null {
    const row = this.one("select * from waits where id = ?", id);
    return row ? rowToWait(row) : null;
  }

  /** Decisions waiting for an answer, oldest first. Answered ones stay retrievable through `findWait`. */
  openDecisions(): Wait[] {
    return this.all("select * from waits where closed_at is null and kind = 'decision' order by id").map(rowToWait);
  }

  /** What tasks hang on right now: one entry per condition, with every task that waits for it. */
  waitGroups(): WaitGroup[] {
    const groups = new Map<string, WaitGroup>();
    for (const wait of this.all("select * from waits where closed_at is null order by id").map(rowToWait)) {
      const key = waitKey(wait);
      const group = groups.get(key) ?? { key, sentence: wait.sentence, since: wait.createdAt, tasks: [] };
      group.tasks.push(wait.taskId);
      groups.set(key, group);
    }
    return [...groups.values()];
  }

  getMessage(id: number): Message {
    const row = this.one("select * from messages where id = ?", id);
    if (!row) throw new CommandError("not_found", `message ${id} does not exist`);
    return rowToMessage(row);
  }

  listMessages(taskId: number): Message[] {
    return this.all("select * from messages where task_id = ? order by id", taskId).map(rowToMessage);
  }

  getSession(id: number): Session {
    const row = this.one("select * from sessions where id = ?", id);
    if (!row) throw new CommandError("not_found", `session ${id} does not exist`);
    return rowToSession(row);
  }

  /** The session the task's next turn would continue, if any. */
  currentSession(taskId: number): Session | null {
    const row = this.one("select * from sessions where task_id = ? order by id desc limit 1", taskId);
    return row ? rowToSession(row) : null;
  }

  /** Turns and tokens used by a task and every task created from it. */
  subtreeUsage(taskId: number): { turns: number; tokens: number } {
    return this.one(
      `with recursive tree(id) as (select ? union all select t.id from tasks t join tree on t.parent_id = tree.id)
       select count(*) turns, coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0) tokens from turns where task_id in (select id from tree)`,
      taskId,
    ) as { turns: number; tokens: number };
  }

  /** Events after `cursor`, oldest first. Clients and plugins keep the last id they handled as their cursor. */
  events(filter: { after?: number; taskId?: number; limit?: number } = {}): TaskEvent[] {
    const where = ["id > ?"];
    const args: number[] = [filter.after ?? 0];
    if (filter.taskId !== undefined) (where.push("task_id = ?"), args.push(filter.taskId));
    return this.all(`select * from events where ${where.join(" and ")} order by id limit ?`, ...args, filter.limit ?? 500).map(rowToEvent);
  }

  /** What the brief of a turn is rendered from. */
  briefData(turnId: number): BriefData {
    const turn = this.getTurn(turnId);
    const task = this.getTask(turn.taskId);
    const previousRow = this.one("select * from turns where task_id = ? and seq = ?", task.id, turn.seq - 1);
    // Like messages, a wake reason counts as delivered only once a turn that got it ended cleanly.
    const briefed = (this.one("select coalesce(max(brief_wait), 0) m from turns where task_id = ? and seq < ? and exit = 'ok'", task.id, turn.seq) as { m: number }).m;
    const waits = this.all("select * from waits where task_id = ? and id > ? and closed_at is not null order by id", task.id, briefed).map(rowToWait);
    const awaited = waits.flatMap((w) => (w.kind === "children" ? this.listTasks({ parentId: task.id }).reverse() : w.kind === "task" && w.forTask !== null ? [this.getTask(w.forTask)] : []));
    const scope = task.automationId === null ? null : ((this.one("select scope from automations where id = ?", task.automationId) as { scope: string | null } | undefined)?.scope ?? null);
    return {
      task,
      turn,
      previous: previousRow ? rowToTurn(previousRow) : null,
      waits,
      awaited,
      messages: this.all("select * from messages where turn_id = ? order by id", turnId).map(rowToMessage),
      superseded: !!previousRow && !!this.one("select 1 from events where turn_id = ? and kind = 'turn.superseded'", previousRow.id as number),
      scope,
      now: this.stamp(),
    };
  }

  // ---------------------------------------------------------------- internals

  private normalizeDisposition(taskId: number, d: Disposition): Disposition {
    const need = (text: string | undefined, what: string) => {
      if (blank(text)) throw new CommandError("invalid_input", `${what} must not be empty`);
    };
    switch (d?.kind) {
      case "next":
        need(d.handover, "handover");
        return { kind: "next", handover: d.handover };
      case "done":
        need(d.result, "result");
        return { kind: "done", result: d.result };
      case "handback":
        need(d.reason, "reason");
        return { kind: "handback", reason: d.reason };
      case "ask":
        return { kind: "ask", decision: normalizeDecision(d.decision ?? ({} as DecisionInput), 1) };
      case "wait": {
        need(d.reason, "reason");
        const targets = [d.forTask !== undefined, d.forChildren === true, d.check !== undefined].filter(Boolean).length;
        if (targets > 1 || (targets === 0 && d.until === undefined)) throw new CommandError("invalid_input", "wait needs exactly one of: until, forTask, forChildren, check");
        let until: string | undefined;
        if (d.until !== undefined) {
          const time = Date.parse(d.until);
          if (Number.isNaN(time)) throw new CommandError("invalid_input", "until must be an ISO time");
          if (time <= this.now().getTime()) throw new CommandError("invalid_input", `until (${d.until}) is in the past; it is now ${this.stamp()}`);
          until = new Date(time).toISOString();
        }
        const wait: Disposition = { kind: "wait", reason: d.reason, ...(until ? { until } : {}) };
        if (d.forTask !== undefined) {
          if (d.forTask === taskId) throw new CommandError("invalid_input", "a task cannot wait for itself");
          this.getTask(d.forTask);
          if (this.waitsFor(d.forTask, taskId)) throw new CommandError("invalid_input", `task ${d.forTask} is itself waiting for this task`);
          return { ...wait, forTask: d.forTask };
        }
        if (d.forChildren) {
          const open = (this.one("select count(*) n from tasks where parent_id = ? and state != 'done'", taskId) as { n: number }).n;
          if (open === 0) throw new CommandError("invalid_input", "this task has no unfinished child tasks to wait for");
          return { ...wait, forChildren: true };
        }
        if (d.check !== undefined) {
          if (blank(d.check.name) || !this.checkExists(d.check.name)) throw new CommandError("invalid_input", `no plugin provides a check named "${d.check.name}"`);
          // A check may never become true. The deadline makes sure the task comes back.
          if (until === undefined) throw new CommandError("invalid_input", "a wait on a check needs a deadline (until)");
          return { ...wait, check: { name: d.check.name, args: d.check.args ?? {} } };
        }
        return wait;
      }
      default:
        throw new CommandError("invalid_input", "unknown disposition");
    }
  }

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
        this.park(taskId, "decision", { reason: d.decision.question, decision: d.decision as Decision }, "agent");
        break;
      case "handback":
        this.park(taskId, "human", { reason: d.reason }, "agent");
        break;
      case "wait":
        if (d.forTask !== undefined) this.park(taskId, "task", { reason: d.reason, forTask: d.forTask, wakeAt: d.until }, "agent");
        else if (d.forChildren) this.park(taskId, "children", { reason: d.reason, wakeAt: d.until }, "agent");
        else if (d.check) this.park(taskId, "check", { reason: d.reason, check: { name: d.check.name, args: d.check.args ?? {} }, wakeAt: d.until }, "agent");
        else this.park(taskId, "time", { reason: d.reason, wakeAt: d.until }, "agent");
        break;
    }
  }

  private park(
    taskId: number,
    kind: WaitKind,
    w: { reason: string; wakeAt?: string | null; forTask?: number; check?: CheckRef; decision?: Decision; budgetOf?: number },
    actor: string,
  ): void {
    const decision = w.decision ? this.groupIfOverBudget(taskId, w.decision) : null;
    const res = this.run(
      "insert into waits (task_id, kind, reason, wake_at, for_task, check_name, check_args, decision, budget_of, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      taskId, kind, w.reason, w.wakeAt ?? null, w.forTask ?? null, w.check?.name ?? null, w.check ? JSON.stringify(w.check.args) : null,
      decision ? JSON.stringify(decision) : null, w.budgetOf ?? null, this.stamp(),
    );
    const waitId = Number(res.lastInsertRowid);
    this.setState(taskId, "waiting");
    this.emit(taskId, null, actor, "task.waiting", { waitId, kind, reason: w.reason });
    if (decision) this.emit(taskId, null, actor, "decision.asked", { waitId, group: decision.group, risk: decision.risk?.level ?? null });
  }

  /**
   * An automation that has used up its questions for the month still asks: nothing is answered or
   * hidden. Its further questions share one group per day, so they reach the person as one.
   */
  private groupIfOverBudget(taskId: number, decision: Decision): Decision {
    const task = this.getTask(taskId);
    if (task.automationId === null || task.urgent) return decision;
    const limit = (this.one("select questions_per_month from automations where id = ?", task.automationId) as { questions_per_month: number | null } | undefined)?.questions_per_month;
    if (limit === null || limit === undefined) return decision;
    const day = this.stamp().slice(0, 10);
    const asked = (
      this.one(
        "select count(*) n from waits w join tasks t on t.id = w.task_id where t.automation_id = ? and w.decision is not null and substr(w.created_at, 1, 7) = ?",
        task.automationId, day.slice(0, 7),
      ) as { n: number }
    ).n;
    return asked < limit ? decision : { ...decision, group: `automation:${task.automationId}:${day}` };
  }

  private close(wait: Wait, cause: WakeCause): void {
    this.run("update waits set closed_at = ?, closed_cause = ? where id = ? and closed_at is null", this.stamp(), cause, wait.id);
  }

  private wake(wait: Wait, actor: string, cause: WakeCause): void {
    this.close(wait, cause);
    this.setState(wait.taskId, "queued");
    this.emit(wait.taskId, null, actor, "task.woken", { waitId: wait.id, cause });
  }

  private beginTakeover(taskId: number, session: Session, actor: string): void {
    this.run("update tasks set takeover = null where id = ?", taskId);
    this.run("update sessions set owner = ? where id = ?", `person:${actor}`, session.id);
    this.park(taskId, "takeover", { reason: `session taken over by ${actor}` }, actor);
    this.emit(taskId, null, actor, "session.taken_over", { sessionId: session.id });
  }

  /**
   * Quota with a known reset, a server restart and a kill from outside are not the task's fault. The
   * task continues by itself if its agent session can be resumed (a fresh agent would repeat work it
   * knows nothing about) and if that has not already happened since the last clean turn.
   */
  private mayResumeAlone(turn: Turn, failure: Failure, session: Session): boolean {
    if (turn.stopRequested || !session.nativeId) return false;
    if (failure.kind === "quota" ? failure.resetAt === null || Number.isNaN(Date.parse(failure.resetAt)) : failure.kind !== "restart" && failure.kind !== "killed") return false;
    const lastClean = (this.one("select coalesce(max(seq), 0) m from turns where task_id = ? and exit = 'ok'", turn.taskId) as { m: number }).m;
    const already = (this.one("select count(*) n from turns where task_id = ? and seq > ? and auto_resumed = 1", turn.taskId, lastClean) as { n: number }).n;
    return already === 0;
  }

  /** The first budget, of the task or of a task it was created from, that is used up. */
  private spentBudget(taskId: number): { of: number; text: string } | null {
    for (let id: number | null = taskId; id !== null; ) {
      const row = this.one("select parent_id, budget_turns, budget_tokens, budget_turns_base, budget_tokens_base from tasks where id = ?", id) as {
        parent_id: number | null;
        budget_turns: number | null;
        budget_tokens: number | null;
        budget_turns_base: number;
        budget_tokens_base: number;
      };
      if (row.budget_turns !== null || row.budget_tokens !== null) {
        const used = this.subtreeUsage(id);
        const whose = id === taskId ? "this task" : `task ${id}, which this task was created from,`;
        if (row.budget_turns !== null && used.turns - row.budget_turns_base >= row.budget_turns) return { of: id, text: `the budget of ${row.budget_turns} turns of ${whose} is used up` };
        if (row.budget_tokens !== null && used.tokens - row.budget_tokens_base >= row.budget_tokens) return { of: id, text: `the budget of ${row.budget_tokens} tokens of ${whose} is used up` };
      }
      id = row.parent_id;
    }
    return null;
  }

  private settleWaits(): number {
    let woken = 0;
    const now = this.stamp();
    for (const wait of this.all("select * from waits where closed_at is null and kind in ('time','task','children','check')").map(rowToWait)) {
      let cause: WakeCause | null = null;
      if (wait.kind === "task" && wait.forTask !== null && this.getTask(wait.forTask).state === "done") cause = "due";
      else if (wait.kind === "children" && (this.one("select count(*) n from tasks where parent_id = ? and state != 'done'", wait.taskId) as { n: number }).n === 0) cause = "due";
      else if (wait.wakeAt !== null && wait.wakeAt <= now) cause = wait.kind === "time" ? "due" : "deadline";
      if (cause) {
        this.wake(wait, "tjorch", cause);
        woken++;
      }
    }
    return woken;
  }

  private queueMessage(taskId: number, text: string, actor: string): Message {
    const res = this.run("insert into messages (task_id, actor, text, created_at) values (?, ?, ?, ?)", taskId, actor, text, this.stamp());
    const id = Number(res.lastInsertRowid);
    this.emit(taskId, null, actor, "message.queued", { messageId: id, text });
    return this.getMessage(id);
  }

  private unseenMessages(taskId: number): number {
    return (this.one("select count(*) n from messages where task_id = ? and state = 'queued'", taskId) as { n: number }).n;
  }

  private lastTurn(taskId: number): Turn | null {
    const row = this.one("select * from turns where task_id = ? order by seq desc limit 1", taskId);
    return row ? rowToTurn(row) : null;
  }

  private setState(taskId: number, state: Task["state"], extra: { handover?: string; result?: string | null } = {}): void {
    const at = this.stamp();
    this.run(
      `update tasks set state = ?, updated_at = ?, revision = revision + 1,
         queued_at = case when ? = 'queued' then ? else queued_at end,
         handover = coalesce(?, handover),
         result = case when ? then ? else result end
       where id = ?`,
      state, at, state, at, extra.handover ?? null, "result" in extra ? 1 : 0, extra.result ?? null, taskId,
    );
  }

  /** The tasks `taskId` is currently parked on: the target of a task wait, or its unfinished children. */
  private blockers(taskId: number): number[] {
    const wait = this.activeWait(taskId);
    if (wait?.kind === "task" && wait.forTask !== null) return [wait.forTask];
    if (wait?.kind === "children") return (this.all("select id from tasks where parent_id = ? and state != 'done'", taskId) as Array<{ id: number }>).map((r) => r.id);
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

  private pending: TaskEvent[] = [];

  /** Writes an event in the current transaction. Also used by the automation scheduler, for events without a task. */
  emit(taskId: number | null, turnId: number | null, actor: string, kind: string, payload: Record<string, unknown>): void {
    const at = this.stamp();
    const res = this.run("insert into events (task_id, turn_id, actor, kind, payload, at) values (?, ?, ?, ?, ?, ?)", taskId, turnId, actor, kind, JSON.stringify(payload), at);
    this.pending.push({ id: Number(res.lastInsertRowid), taskId, turnId, actor, kind, payload, at });
  }

  private inTx = false;

  /** Runs `fn` in one transaction and delivers its events to listeners only after commit. */
  tx<T>(fn: () => T): T {
    if (this.inTx) return fn();
    this.db.exec("begin immediate"); // if this throws, nothing has changed, here or in the database
    this.inTx = true;
    let result: T;
    try {
      result = fn();
      this.db.exec("commit");
    } catch (err) {
      this.pending = [];
      try {
        this.db.exec("rollback");
      } catch {
        // SQLite has already rolled back by itself (e.g. disk full); the first error is the one to report
      }
      throw err;
    } finally {
      this.inTx = false;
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

  stamp(): string {
    return this.now().toISOString();
  }

  private run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }

  private one(sql: string, ...args: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...args) as Row | undefined;
  }

  private all(sql: string, ...args: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...args) as Row[];
  }
}

/** The canonical path, so two spellings of one directory cannot run two agents in it at once. */
export function canonicalDirectory(path: string): string {
  try {
    const real = realpathSync(path);
    if (!statSync(real).isDirectory()) throw new Error("not a directory");
    return real;
  } catch {
    throw new CommandError("invalid_input", `workspace "${path}" is not an existing directory`);
  }
}

/** Checks a decision an agent or plugin wrote and gives it its stored shape. */
export function normalizeDecision(input: DecisionInput, revision: number): Decision {
  if (blank(input?.question)) throw new CommandError("invalid_input", "question must not be empty");
  const options = (input.options ?? []).map((option, i) => ({ id: blank(option.id) ? String(i + 1) : option.id.trim(), label: option.label?.trim() ?? "", recommended: option.recommended === true }));
  if (options.some((o) => !o.label)) throw new CommandError("invalid_input", "every option needs a label");
  if (new Set(options.map((o) => o.id)).size !== options.length || new Set(options.map((o) => o.label.toLowerCase())).size !== options.length) throw new CommandError("invalid_input", "options must differ in id and label");
  if (options.length === 1) throw new CommandError("invalid_input", "a question with options needs at least two; leave them out for a free-text answer");
  if (options.length && options.filter((o) => o.recommended).length !== 1) throw new CommandError("invalid_input", "mark exactly one option as recommended");
  if (input.risk && (!["low", "medium", "high"].includes(input.risk.level) || blank(input.risk.text))) {
    throw new CommandError("invalid_input", "risk needs a level (low, medium, high) and a text that says what could go wrong");
  }
  const text = (value: string | undefined | null) => (blank(value) ? null : value.trim());
  return {
    question: input.question.trim(),
    done: text(input.done),
    effect: text(input.effect),
    risk: input.risk ? { level: input.risk.level, text: input.risk.text.trim() } : null,
    options,
    rule: text(input.rule),
    group: text(input.group),
    revision,
  };
}
