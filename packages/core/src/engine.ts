import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { actorText, agentOf, describeActor, TJORCH } from "./actors.js";
import { Attachments } from "./attachments.js";
import { outOfBudget, refillBudget, spentBudget } from "./budgets.js";
import { normalizeWrites, overlap } from "./checkouts.js";
import { Decisions, normalizeQuestion } from "./decisions.js";
import { noDocks, type Docks } from "./docks.js";
import { Holds } from "./holds.js";
import { Instructions } from "./instructions.js";
import { inSpaces, Lists } from "./lists.js";
import { databaseFails, mend } from "./mend.js";
import { newMarker } from "./process.js";
import { finished, NEEDS_PERSON, Records } from "./records.js";
import { References } from "./references.js";
import { rowToTask, rowToWait } from "./rows.js";
import { Spaces } from "./spaces.js";
import { blank, hash } from "./store.js";
import { checkResult, checkText, cut, TEXT_LIMITS } from "./texts.js";
import { CommandError, type Actor, type Attachment, type CheckEvidence, type CheckRef, type DockInfo, type EndTurn, type Ending, type Failure, type Lock, type Message, type NewTask, type Pause, type PersonCause, type Session, type Space, type Task, type TaskState, type TextLimits, type Turn, type TurnExit, type Usage, type Wait, type WaitKind, type WakeCause } from "./types.js";

export interface EngineOptions {
  /** The docks of this machine. */
  docks?: Docks;
  /** What tasks run with when neither they nor their space name an agent. */
  defaultAgent?: string;
  /** The person for whom services and automations work when nobody else is named. Default "operator". */
  operator?: string;
  /** Turns a task without a parent may use, together with the tasks created from it. Default 50; null for no limit. */
  turnBudget?: number | null;
  /** The same in tokens (input plus output). Default: no limit. */
  tokenBudget?: number | null;
  /** A turn continues the agent's session only if the last turn ended less than this long ago. Default 30. */
  resumeWithinMinutes?: number;
  /** … and only if the session's context is smaller than this. Default 60,000. */
  resumeBelowTokens?: number;
  /** How long an answer or a message is held, so that it can be taken back, unless the client says otherwise. Default 8. */
  holdSeconds?: number;
  /** The longest hold a client may ask for. Default 300. */
  holdLimitSeconds?: number;
  /** Deadline of a wait on a task, on children or on a check that names none. Default 24. */
  waitHours?: number;
  /** After this long without an answer the agent goes on without one; other waits for a person remind them this often. Default 168, a week. */
  personWaitHours?: number;
  /** Where attachments are stored. Default: a directory for temporary files, for tests. */
  attachmentsDir?: string;
  /** Limits of the texts people read about a task, where they differ from `TEXT_LIMITS`. */
  texts?: Partial<TextLimits>;
  /** Clock, injectable for tests. */
  now?: () => Date;
}

export interface ClaimedTurn {
  task: Task;
  turn: Turn;
  session: Session;
  /** Secret the agent presents to end this turn. Only returned here, stored hashed. */
  token: string;
  /** Marks every process of this turn. Stored before any is started, so a crashed server's leftovers can be found. */
  marker: string;
}

export interface TurnOutcome {
  exit: TurnExit;
  /** One sentence for people. */
  diagnostic?: string;
  /** What the agent printed about it, if that is more or other than the sentence. */
  raw?: string;
  failure?: Failure;
  /** Null or absent when the agent reported none. */
  usage?: Usage | null;
  /** Size of the session's context, where the usage does not say it. */
  contextTokens?: number | null;
  nativeId?: string | null;
}

/** Everything a brief is rendered from. Stored state only. */
export interface BriefData {
  task: Pick<Task, "id" | "title" | "goal" | "notes" | "dock" | "docks">;
  turn: Pick<Turn, "seq" | "mode" | "reminder">;
  previous: Turn | null;
  /** Waits that ended since the last brief, oldest first, with what became of the question asked. */
  waits: Array<Wait & { outcome: ReturnType<Decisions["outcome"]> }>;
  /** State of the tasks those waits were about. */
  awaited: Task[];
  messages: Message[];
  /** Files the agent has not been told of: all of them for a fresh one, otherwise those of the new messages. */
  files: Array<{ id: number; messageId: number | null; name: string; path: string }>;
  /** True when the previous turn's ending was set aside because a message had arrived unseen. */
  superseded: boolean;
  /** What an automation's task may do without asking. */
  scope: string | null;
  space: Space;
  /** What the installation and the space say to every agent, as far as they say something. */
  instructions: string[];
  texts: TextLimits;
  /** The docks the task has besides the one it starts in. */
  docks: DockInfo[];
  now: string;
}

/** What happens to a running task as soon as its turn has ended, whatever the agent chose. */
type Intent = { kind: "takeover"; person: string } | { kind: "restart" } | { kind: "stop"; reason: string } | { kind: "close"; by: Actor; reason: string | null };

type NewWait = { kind: WaitKind; reason: string; cause?: PersonCause; until?: string; forTask?: number; check?: CheckRef; decisionId?: number; budgetOf?: number; replaces?: number };

/** How long to wait before trying again after trouble at the provider; after the last one a person is asked. */
const RETRY_MINUTES = [1, 5, 15];

/**
 * The task state machine. Every change to a task goes through one of these commands, each in one
 * transaction, each leaving an event. Nothing outside this class and `decisions` writes task state.
 */
export class Engine extends Records {
  readonly docks: Docks;
  readonly spaces: Spaces;
  readonly instructions: Instructions;
  readonly decisions: Decisions;
  readonly references: References;
  readonly attachments: Attachments;
  readonly lists: Lists;
  /** Accounts on which no turn starts for now. */
  readonly holds: Holds;
  readonly operator: string;
  readonly holdSeconds: number;
  /** How long the texts may be that people read about a task. */
  readonly texts: TextLimits;
  private readonly holdLimitSeconds: number;
  /** Says whether a plugin provides a check; set by whoever owns the check registry. */
  checkExists: (name: string) => boolean = () => false;

  constructor(db: DatabaseSync, private readonly options: EngineOptions = {}) {
    super(db, options.now);
    this.operator = options.operator ?? "operator";
    this.docks = options.docks ?? noDocks;
    this.spaces = new Spaces(this, this.docks);
    this.instructions = new Instructions(this);
    this.holdSeconds = options.holdSeconds ?? 8;
    this.texts = { ...TEXT_LIMITS, ...options.texts };
    this.holdLimitSeconds = options.holdLimitSeconds ?? 300;
    this.references = new References(this);
    this.attachments = new Attachments(this, options.attachmentsDir ?? join(tmpdir(), "tjorch-attachments"));
    this.lists = new Lists(this);
    this.holds = new Holds(this);
    this.decisions = new Decisions(this, { holdSeconds: this.holdSeconds, holdLimitSeconds: this.holdLimitSeconds, personWaitHours: options.personWaitHours ?? 168 });
  }

  // ---------------------------------------------------------------- commands (person / client)

  /** People may leave the title to the goal and use words of their own; what programs and agents write has to tell a stranger what the task is about. */
  private titleFor({ title, goal }: Pick<NewTask, "title" | "goal">, by: Actor): string {
    const limit = this.texts.taskTitle;
    const own = by.kind === "person" || (by.kind === TJORCH.kind && by.id === TJORCH.id);
    if (!blank(title)) return checkText("the title", title, limit, { words: !own, rest: "goal" });
    return own ? cut(goal, limit) : checkText("the title, here the first line of the goal,", goal.trim().split("\n")[0]!, limit, { rest: "goal" });
  }

  createTask(input: NewTask & { automationId?: number; runId?: number }, by: Actor): Task {
    if (blank(input.goal)) throw new CommandError("invalid_input", "goal must not be empty");
    return this.tx(() => {
      const parent = input.parentId === undefined ? null : this.getTask(input.parentId);
      if (parent) this.spaces.seenBy(by, parent.space);
      const space = this.spaceFor(input.space ?? parent?.space, by);
      if (by.kind === "agent" && space.id !== parent?.space) throw new CommandError("forbidden", `a child task stays in the space of its parent, "${parent?.space}"; only a person moves it`);
      const { agent, model } = this.agentFor(space, input);
      const docks = this.spaces.reach(space, input.docks);
      const writes = normalizeWrites(input.writes, this.spaces.directoryOf(space.dock), space.worktree);
      const at = this.stamp();
      const title = this.titleFor(input, by);
      const person = this.spaces.member(space, input.person?.trim() || this.personFor(space, parent?.person, by));
      // A default budget belongs to the task a person or automation started; tasks created from it count against it.
      const turns = input.budget?.turns !== undefined ? input.budget.turns : parent ? null : this.options.turnBudget === undefined ? 50 : this.options.turnBudget;
      const tokens = input.budget?.tokens !== undefined ? input.budget.tokens : parent ? null : (this.options.tokenBudget ?? null);
      for (const [name, value] of [["turns", turns], ["tokens", tokens]] as const) {
        if (value !== null && (!Number.isInteger(value) || value <= 0)) throw new CommandError("invalid_input", `budget.${name} must be a positive whole number`);
      }
      const id = Number(
        this.run(
          `insert into tasks (title, goal, space_id, dock, docks, writes, agent, model, project, person, parent_id, automation_id, run_id, state, urgent,
             budget_turns, budget_tokens, created_by, created_at, updated_at, queued_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`,
          title, input.goal, space.id, space.dock, JSON.stringify(docks), JSON.stringify(writes), agent, model, input.project === undefined ? (parent?.project ?? null) : input.project?.trim() || null, person,
          input.parentId ?? null, input.automationId ?? null, input.runId ?? null, input.urgent ? 1 : 0, turns, tokens, `${by.kind}:${by.id}`, at, at, at,
        ).lastInsertRowid,
      );
      this.emit(id, null, by, "task.created", { parentId: input.parentId ?? null, urgent: !!input.urgent, agent, space: space.id, dock: space.dock, docks, writes });
      return this.getTask(id);
    });
  }

  /** Whom a task works for when nobody is named: who it was before, or whoever asks, as long as they are a member. */
  private personFor(space: Space, before: string | undefined, by: Actor): string {
    return [before, by.kind === "person" ? by.id : this.operator].find((p) => p && space.members.includes(p)) ?? space.members[0]!;
  }

  /** The space a new record belongs to: the one that is named, else the own space of whoever creates it; for programs that of the operator. */
  spaceFor(named: string | undefined, by: Actor): Space {
    return named === undefined ? this.spaces.own(by.kind === "person" ? by.id : this.operator) : this.spaces.seenBy(by, named);
  }

  /** What a new record in a space runs with. The model of a space belongs to its agent. */
  agentFor(space: Space, given: { agent?: string; model?: string | null }): { agent: string; model: string | null } {
    const agent = given.agent?.trim() || space.agent || this.options.defaultAgent;
    if (!agent) throw new CommandError("invalid_input", "agent must not be empty");
    return { agent, model: given.model?.trim() || (given.model === undefined && agent === space.agent ? space.model : null) };
  }

  /**
   * Moves a task to another space. It starts in the entry dock there, with an empty context, because
   * the session of its agent belongs to the dock it was in. Where it wrote in its old dock itself, it
   * writes in the new one. Tasks created from it stay where they are.
   */
  move(taskId: number, to: { space: string; docks?: string[] }, by: Actor): Task {
    this.requirePerson(by, "move a task to another space");
    return this.tx(() => {
      const task = this.getTask(taskId);
      this.spaces.seenBy(by, task.space);
      const space = this.spaces.seenBy(by, to.space);
      const docks = this.spaces.reach(space, to.docks);
      if (task.state === "running") throw new CommandError("invalid_state", "the task is running; stop it or wait for the end of its turn before you move it");
      if (this.activeWait(taskId)?.kind === "takeover") throw new CommandError("invalid_state", "the session is taken over; hand it back first");
      const decision = this.activeDecision(taskId);
      const [before] = normalizeWrites(undefined, this.docks.find(task.dock)?.directory ?? "/");
      const [after] = normalizeWrites(undefined, this.spaces.directoryOf(space.dock));
      const writes = task.writes.map((w) => (w.directory === before!.directory ? { ...w, directory: after!.directory } : w)).filter((w, i, all) => all.findIndex((other) => other.directory === w.directory) === i);
      const stays = (person: string) => (space.members.includes(person) ? person : by.id);
      this.run("update tasks set space_id = ?, dock = ?, docks = ?, writes = ?, person = ?, fresh_next = 1, updated_at = ?, revision = revision + 1 where id = ?", space.id, space.dock, JSON.stringify(docks), JSON.stringify(writes), stays(task.person), this.stamp(), taskId);
      for (const { path } of this.all("select path from locks where task_id = ?", taskId)) if (!writes.some((w) => w.directory === path)) this.run("delete from locks where task_id = ? and path = ?", taskId, path as string);
      if (decision) this.run("update decisions set person = ? where id = ?", stays(decision.person), decision.id);
      this.emit(taskId, null, by, "task.moved", { from: task.space, space: space.id, dock: space.dock, docks });
      return this.getTask(taskId);
    });
  }

  /**
   * A message to the agent. It goes into the brief of the task's next turn. Once its hold is over, that of a person
   * ends whatever the task waits for, or it could lie unread for a day; but it never answers a decision and never
   * takes a session back. With `wake: false` it is only a note and starts no turn.
   */
  message(taskId: number, text: string, by: Actor, { holdSeconds = this.holdSeconds, attachments = [], wake = true }: { holdSeconds?: number; attachments?: number[]; wake?: boolean } = {}): Message {
    if (blank(text)) throw new CommandError("invalid_input", "message must not be empty");
    if (!(holdSeconds >= 0 && holdSeconds <= this.holdLimitSeconds)) throw new CommandError("invalid_input", `holdSeconds must be between 0 and ${this.holdLimitSeconds}`);
    return this.tx(() => {
      if (finished(this.getTask(taskId))) throw new CommandError("invalid_state", `task ${taskId} is finished; reopen it to continue`);
      const message = this.queueMessage(taskId, text, by, holdSeconds, wake);
      for (const id of attachments) {
        const { taskId: owner, messageId } = this.attachments.get(id);
        if (owner !== taskId || messageId !== null) throw new CommandError("invalid_input", `attachment ${id} belongs to ${owner !== taskId ? `task ${owner}` : `message ${messageId}`}`);
        this.run("update attachments set message_id = ? where id = ?", message.id, id);
      }
      this.settleMessages();
      return this.getMessage(message.id);
    });
  }

  /** When the agent reads a message, for whoever wrote it. */
  whenRead({ taskId, state, effectiveAt, wake, from }: Message): string {
    if (state !== "queued") return "it has been read";
    const wait = this.activeWait(taskId);
    const task = this.getTask(taskId);
    if (wait?.kind === "decision") return `the task waits for an answer to "${wait.reason}" (decision ${wait.decisionId}). The message is no answer; the agent reads it once somebody has answered`;
    if (wait?.kind === "takeover") return "the agent reads it once the session has been handed back";
    if (task.state === "running") return `the agent reads it in the turn after the one that runs${wake ? ", which follows at once" : ""}`;
    if (!wait) return "the agent reads it in the next turn";
    if (wake && (from.kind === "person" || (wait.kind === "task" && from.kind === "agent" && from.id === String(wait.forTask)))) return `the task waited for ${wait.sentence}; the message ends that at ${effectiveAt}`;
    return `the task goes on waiting for ${wait.sentence}; the agent reads it after that`;
  }

  /** Takes a message back. Only possible while no turn has received it. */
  cancelMessage(messageId: number, by: Actor): Message {
    return this.tx(() => {
      const message = this.getMessage(messageId);
      if (message.from.kind !== by.kind || message.from.id !== by.id) throw new CommandError("forbidden", `message ${messageId} is from ${describeActor(message.from)}, who alone can take it back`);
      if (message.state === "cancelled") return message;
      if (message.state === "delivered") throw new CommandError("invalid_state", `message ${messageId} was already delivered to turn ${message.turnId}`);
      this.run("update messages set state = 'cancelled' where id = ?", messageId);
      this.emit(message.taskId, null, by, "message.cancelled", { messageId });
      return this.getMessage(messageId);
    });
  }

  /** Sends a waiting task back to work. A decision must be answered and a take-over handed back instead. */
  resume(taskId: number, by: Actor): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      const wait = this.activeWait(taskId);
      if (task.state !== "waiting" || !wait) throw new CommandError("invalid_state", `task is ${task.state}, not waiting`);
      if (wait.kind === "decision") throw new CommandError("invalid_state", "the task waits for a decision; answer it, or take the session over");
      if (wait.kind === "takeover") throw new CommandError("invalid_state", "the session is taken over; hand it back to continue");
      if (wait.kind === "person") this.requirePerson(by, "send a task on that waits for a person");
      this.refillStoppedBudget(wait, by);
      const { replaces } = this.row("waits", wait.id);
      if (replaces !== null) {
        // The task had only been stopped, for the budget of the tasks created from it or because its person left. It waits on as before.
        this.closeWait(wait, "resumed");
        this.run("update waits set closed_at = null, closed_cause = null where id = ?", replaces as number);
        this.settleWaits();
      } else this.wake(wait, by, "resumed");
      return this.getTask(taskId);
    });
  }

  /** Asks the running turn to stop, or takes a queued task out of the queue. A person owns the next move. */
  stop(taskId: number, by: Actor): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (task.state === "running") this.requestStop(taskId, by, "stop");
      else if (task.state === "queued") this.park(taskId, { kind: "person", cause: "stopped", reason: `stopped by ${describeActor(by)}` }, by);
      else throw new CommandError("invalid_state", `task is ${task.state}; nothing to stop`);
      return this.getTask(taskId);
    });
  }

  private requestStop(taskId: number, by: Actor, cause: string): void {
    this.run("update turns set stop_requested = 1 where task_id = ? and ended_at is null", taskId);
    this.emit(taskId, this.activeTurn(taskId)?.id ?? null, by, "turn.stop_requested", { cause });
  }

  /**
   * Starts the task's work anew: a running turn is stopped, a wait ends, and the next turn begins with
   * an empty context and the saved notes.
   */
  restart(taskId: number, by: Actor): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (finished(task)) throw new CommandError("invalid_state", `task is ${task.state}; reopen it`);
      const wait = this.activeWait(taskId);
      if (wait?.kind === "takeover") throw new CommandError("invalid_state", "the session is taken over; hand it back first");
      if (wait && NEEDS_PERSON.includes(wait.kind) && !this.waitsForFailure(wait)) this.requirePerson(by, "restart a task that waits for a person");
      this.run("update tasks set fresh_next = 1 where id = ?", taskId);
      if (task.state === "running") {
        if (this.intent(taskId)) throw new CommandError("invalid_state", "the task is already being taken over or closed");
        this.setIntent(taskId, { kind: "restart" });
        this.requestStop(taskId, by, "restart");
      } else if (wait) {
        this.refillStoppedBudget(wait, by);
        this.decisions.withdraw(taskId, by, "the task was restarted");
        this.wake(wait, by, "restart");
      }
      this.emit(taskId, null, by, "task.restarted", {});
      return this.getTask(taskId);
    });
  }

  /**
   * Whether a task waits for a person only because its turn failed. Nobody has decided or said anything there, so
   * a program may try it once more, with another agent for instance. Its budgets still end that.
   */
  private waitsForFailure(wait: Wait): boolean {
    const turn = this.lastTurn(wait.taskId);
    if (wait.kind !== "person" || turn?.exit !== "failed") return false;
    return this.one("select 1 from waits where task_id = ? and id < ? and created_at >= ?", wait.taskId, wait.id, turn.endedAt) === undefined;
  }

  /** Gives the task to another agent or model, from its next turn on, which then starts with an empty context. */
  assign(taskId: number, to: { agent?: string; model?: string | null }, by: Actor): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      const agent = to.agent?.trim() || task.agent;
      const model = to.model !== undefined ? to.model?.trim() || null : agent === task.agent ? task.model : null;
      this.run("update tasks set agent = ?, model = ?, updated_at = ?, revision = revision + 1 where id = ?", agent, model, this.stamp(), taskId);
      this.emit(taskId, null, by, "task.assigned", { agent, model });
      return this.getTask(taskId);
    });
  }

  /**
   * Ends a task without a result. A running turn is stopped first. Whoever waits for the task learns of it. What
   * becomes of unfinished tasks that were created from it is one question for whoever closes it, not one for each.
   */
  close(taskId: number, reason: string | null, by: Actor, children?: "close" | "keep"): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (finished(task)) throw new CommandError("invalid_state", `task is already ${task.state}`);
      this.askAboutChildren(taskId, children);
      // The parent first: it must not be woken by the end of what it waits for.
      if (children === "close") return this.close(taskId, reason, by, "keep"), this.closeChildren(taskId, reason ?? `task ${taskId} was closed`, by), this.getTask(taskId);
      const session = this.currentSession(taskId);
      if (session?.terminal) throw new CommandError("invalid_state", "the session is open in a terminal; hand it back first");
      const text = blank(reason) ? null : reason.trim();
      if (task.state === "running") {
        this.setIntent(taskId, { kind: "close", by, reason: text });
        this.requestStop(taskId, by, "close");
      } else this.finish(taskId, { state: "closed", cause: "closed", by, reason: text });
      return this.getTask(taskId);
    });
  }

  /** Refuses to end a task without a result until somebody has said what becomes of the unfinished tasks created from it. */
  askAboutChildren(taskId: number, children?: "close" | "keep"): void {
    if (children !== undefined && children !== "close" && children !== "keep") throw new CommandError("invalid_input", 'children is "close" or "keep"');
    const below = this.unfinishedDescendants(taskId);
    if (below.length && children === undefined) throw new CommandError("unfinished_children", `${unfinished(below, `task ${taskId}`)}. Are they closed too, or do they go on?`);
    const open = children === "close" && below.find((child) => this.currentSession(child.id)?.terminal);
    if (open) throw new CommandError("invalid_state", `the session of task ${open.id}, which was created from task ${taskId}, is open in a terminal; hand it back first`);
  }

  closeChildren(taskId: number, reason: string, by: Actor): void {
    for (const child of this.unfinishedDescendants(taskId)) this.close(child.id, reason, by, "keep");
  }

  /** Continues a finished task with new instructions. */
  reopen(taskId: number, instructions: string, by: Actor): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (!finished(task)) throw new CommandError("invalid_state", `task is ${task.state}, not finished`);
      if (blank(instructions)) throw new CommandError("invalid_input", "instructions must not be empty");
      if (task.closed?.by.kind === "person") this.requirePerson(by, "reopen what a person has closed");
      this.queueMessage(taskId, instructions, by, 0);
      if (by.kind === "person" && spentBudget(this, taskId)?.of === taskId) refillBudget(this, taskId);
      // Whoever it worked for may have left since.
      this.run("update tasks set result = null, closed = null, finished_at = null, person = ? where id = ?", this.personFor(this.spaces.get(task.space), task.person, by), taskId);
      this.setState(taskId, "queued");
      this.emit(taskId, null, by, "task.reopened", {});
      return this.getTask(taskId);
    });
  }

  /** Urgent tasks start before all others. */
  setUrgent(taskId: number, urgent: boolean, by: Actor): Task {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (task.urgent === urgent) return task;
      this.run("update tasks set urgent = ?, updated_at = ?, revision = revision + 1 where id = ?", urgent ? 1 : 0, this.stamp(), taskId);
      this.emit(taskId, null, by, "task.urgent", { urgent });
      return this.getTask(taskId);
    });
  }

  /**
   * A person takes the agent's session. `now` stops the running turn; `after_turn` lets it end
   * first. From then on no turn starts until `handBack`: whatever happens to the terminal or the
   * connection, the agent does not continue. A session another person holds is only taken from them
   * by naming them in `from`.
   */
  takeOver(taskId: number, when: "now" | "after_turn", by: Actor, from?: string): Task {
    const person = this.requirePerson(by, "take a session over");
    return this.tx(() => {
      const task = this.getTask(taskId);
      const session = this.currentSession(taskId);
      if (finished(task)) throw new CommandError("invalid_state", `task is ${task.state}; reopen it first`);
      if (!session?.nativeId) throw new CommandError("invalid_state", "this task has no agent session that could be taken over yet");
      const wait = this.activeWait(taskId);
      if (wait?.kind === "takeover") {
        if (session.heldBy === person) return task;
        if (from !== session.heldBy) throw new CommandError("invalid_state", `${session.heldBy} holds the session; name them to take it from them`);
        this.closeWait(wait, "takeover");
        this.beginTakeover(taskId, session, person);
      } else if (task.state === "running") {
        const pending = this.intent(taskId);
        if (pending?.kind === "takeover" && pending.person !== person) throw new CommandError("invalid_state", `${pending.person} has already asked to take this session over`);
        if (pending?.kind === "close" || pending?.kind === "restart") throw new CommandError("invalid_state", "the task is being closed or restarted");
        this.setIntent(taskId, { kind: "takeover", person });
        if (when === "now") this.requestStop(taskId, by, "takeover");
        this.emit(taskId, this.activeTurn(taskId)?.id ?? null, by, "session.takeover_requested", { sessionId: session.id, when });
      } else {
        if (wait) this.closeWait(wait, "takeover");
        this.decisions.withdraw(taskId, by, "the session was taken over");
        this.beginTakeover(taskId, session, person);
      }
      return this.getTask(taskId);
    });
  }

  /** Takes back the wish to take the session over when the running turn ends. The agent goes on as if nobody had asked. */
  cancelTakeOver(taskId: number, by: Actor): Task {
    return this.tx(() => {
      if (this.pendingTakeOver(taskId) !== by.id || by.kind !== "person") throw new CommandError("invalid_state", "you have not asked to take this session over, or it has happened already");
      if (this.activeTurn(taskId)?.stopRequested) throw new CommandError("invalid_state", "the turn is being stopped for it already; hand the session back when you have it");
      this.setIntent(taskId, null);
      this.emit(taskId, this.activeTurn(taskId)?.id ?? null, by, "session.takeover_cancelled", {});
      return this.getTask(taskId);
    });
  }

  /** Ends a take-over. The note goes into the next brief, and the next turn continues the same session. */
  handBack(taskId: number, note: string, by: Actor): Task {
    return this.tx(() => {
      const wait = this.activeWait(taskId);
      const session = this.currentSession(taskId);
      if (wait?.kind !== "takeover" || !session) throw new CommandError("invalid_state", "this task's session is not taken over");
      this.requireHolder(session, by);
      if (blank(note)) throw new CommandError("invalid_input", "hand back with a note that says what you did and what comes next");
      if (session.terminal) throw new CommandError("invalid_state", "the terminal is still running; end it before handing back");
      this.run("update waits set note = ? where id = ?", note.trim(), wait.id);
      this.run("update sessions set held_by = null, resume_next = 1, last_used_at = ? where id = ?", this.stamp(), session.id);
      this.emit(taskId, null, by, "session.handed_back", { sessionId: session.id, note: note.trim() });
      this.wake(wait, by, "handback");
      return this.getTask(taskId);
    });
  }

  /** A taken-over session belongs to one person: only they type in its terminal and hand it back. */
  requireHolder(session: Session, by: Actor): void {
    if (by.kind !== "person" || session.heldBy !== by.id) throw new CommandError("forbidden", session.heldBy ? `${session.heldBy} holds this session` : "nobody has taken this session over");
  }

  /**
   * A person is gone, and nothing of theirs goes on by itself. What is open works for the operator from now on, who
   * is always there and would not see it otherwise. Running turns are stopped; tasks that are queued or wait for
   * anything but a person now wait for the operator, and `resume` lets them go on as before; automations are
   * switched off. Questions stay, without an answer that has not taken effect yet. Returns what has been stopped.
   */
  handOver(gone: string, by: Actor): { tasks: number[]; automations: number[] } {
    const to = this.operator;
    const reason = `${gone}, whom this worked for, was removed`;
    return this.tx(() => {
      // What they could still have taken back is taken back.
      for (const { id, task_id } of this.all("update messages set state = 'cancelled' where state = 'queued' and actor = ? and effective_at > ? returning id, task_id", `person:${gone}`, this.stamp())) this.emit(task_id as number, null, by, "message.cancelled", { messageId: id });
      const automations = this.all("select id, space_id, enabled from automations where person = ? and removed_at is null order by id", gone);
      for (const { id, space_id } of automations) {
        this.run("update automations set person = ?, enabled = 0, revision = revision + 1 where id = ?", to, id as number);
        this.emit(null, null, by, "automation.changed", { automationId: id, space: space_id, change: "handed over", reason });
      }
      this.decisions.handOver(gone, to, by);
      const stopped = this.all("select * from tasks where person = ? and finished_at is null order by id", gone).map(rowToTask).filter((task) => {
        this.run("update tasks set person = ?, updated_at = ?, revision = revision + 1 where id = ?", to, this.stamp(), task.id);
        this.emit(task.id, null, by, "task.handed_over", { from: gone, to });
        return this.halt(task, reason, by);
      });
      this.run("update tasks set pending = null where pending ->> '$.kind' = 'takeover' and pending ->> '$.person' = ?", gone);
      this.spaces.leave(gone, by);
      return { tasks: stopped.map((task) => task.id), automations: automations.filter((a) => a.enabled === 1).map((a) => a.id as number) };
    });
  }

  /** Keeps a task from going on until a person says so. False if it waits for a person already. */
  private halt(task: Task, reason: string, by: Actor): boolean {
    if (task.state === "running") {
      if (this.intent(task.id)?.kind !== "close") this.setIntent(task.id, { kind: "stop", reason });
      this.requestStop(task.id, by, "removed");
      return true;
    }
    const wait = this.activeWait(task.id);
    if (wait && NEEDS_PERSON.includes(wait.kind)) return false;
    if (wait) this.closeWait(wait, "stopped");
    this.park(task.id, { kind: "person", cause: "handed_over", reason, replaces: wait?.id }, by);
    return true;
  }

  private requirePerson(by: Actor, what: string): string {
    if (by.kind !== "person") throw new CommandError("forbidden", `only a person can ${what}`);
    return by.id;
  }

  // ---------------------------------------------------------------- pause

  getPause(): Pause | null {
    const row = this.one("select value from meta where key = 'pause'");
    return row ? (JSON.parse(row.value as string) as Pause) : null;
  }

  /** Lets no turn start until `unpause`. Whoever paused first stays the owner. */
  pause(reason: string, by: Actor): Pause {
    if (blank(reason)) throw new CommandError("invalid_input", "say why, for whoever wonders why nothing starts");
    return this.tx(() => {
      const current = this.getPause();
      if (current) throw new CommandError("invalid_state", `${describeActor(current.by)} has already paused everything: ${current.reason}`);
      const pause: Pause = { reason: reason.trim(), by, at: this.stamp() };
      this.run("insert into meta (key, value) values ('pause', ?)", JSON.stringify(pause));
      this.emit(null, null, by, "server.paused", { ...pause });
      return pause;
    });
  }

  /** Lets turns start again. Somebody else's pause is only lifted by naming whose it is. */
  unpause(by: Actor, of?: string): void {
    this.tx(() => {
      const current = this.getPause();
      if (!current) return;
      if ((current.by.kind !== by.kind || current.by.id !== by.id) && of !== current.by.id) throw new CommandError("forbidden", `${describeActor(current.by)} paused everything (${current.reason}); name them to lift it all the same`);
      this.run("delete from meta where key = 'pause'");
      this.emit(null, null, by, "server.unpaused", {});
    });
  }

  // ---------------------------------------------------------------- commands (dispatcher / runner)

  /**
   * Opens a turn on a queued task: decides between a fresh context and resuming the session, hands
   * the queued messages to the turn and takes the task out of the queue, all in one transaction.
   * Returns null when the task is not queued any more, its budget is used up, or somebody else works
   * in its checkouts. `sharedWith` names the accounts whose sessions this one can continue.
   */
  claim(taskId: number, start: { adapter: string; account: string; sharedWith?: string[]; model?: string | null; cwd: string; user?: string | null }): ClaimedTurn | null {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (task.state !== "queued") return null;
      if (!this.withinBudget(taskId) || !this.lockCheckouts(task)) return null;
      this.run("update locks set used = 1 where task_id = ?", taskId);
      const previous = this.lastTurn(taskId);
      // The reminder only asks for the missing ending. Whoever dealt with the task since then wants more than that.
      const reminder = previous !== null && previous.exit === "ok" && previous.ending === null && !previous.reminder && !this.one("select 1 from waits where task_id = ? and created_at >= ?", taskId, previous.endedAt);
      const at = this.stamp();

      let session = this.currentSession(taskId);
      const forced = session !== null && this.row("sessions", session.id).resume_next === 1;
      const warm = previous?.endedAt != null && this.now().getTime() - Date.parse(previous.endedAt) < (this.options.resumeWithinMinutes ?? 30) * 60_000;
      const small = session?.contextTokens != null && session.contextTokens < (this.options.resumeBelowTokens ?? 60_000);
      // The agent asked for an empty context. Only a person who has worked in the session since then overrides that.
      const wantsFresh = previous?.exit === "ok" && previous.ending?.kind === "fresh";
      const restarted = this.row("tasks", taskId).fresh_next === 1;
      const model = start.model ?? null;
      // A session belongs to its CLI, its account and its model; on another one it cannot be continued, except by accounts that share theirs.
      const same = session?.adapter === start.adapter && (session.account === start.account || !!start.sharedWith?.includes(session.account)) && session.model === model;
      const resume = !!session?.nativeId && same && session.heldBy === null && !restarted && (forced || (!wantsFresh && warm && small));
      if (session && resume) {
        this.run("update sessions set resume_next = 0, account = ?, last_used_at = ? where id = ?", start.account, at, session.id);
      } else {
        const res = this.run("insert into sessions (task_id, adapter, account, model, cwd, created_at, last_used_at) values (?, ?, ?, ?, ?, ?, ?)", taskId, start.adapter, start.account, model, start.cwd, at, at);
        session = this.getSession(Number(res.lastInsertRowid));
      }

      const token = randomBytes(24).toString("base64url");
      const marker = newMarker(start.user ?? null);
      const seq = (previous?.seq ?? 0) + 1;
      const briefWait = (this.one("select coalesce(max(id), 0) m from waits where task_id = ?", taskId) as { m: number }).m;
      const res = this.run(
        "insert into turns (task_id, seq, agent, model, account, session_id, mode, token_hash, marker, started_at, reminder, brief_wait) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        taskId, seq, task.agent, model, start.account, session.id, resume ? "resume" : "fresh", hash(token), marker, at, reminder ? 1 : 0, briefWait,
      );
      const turnId = Number(res.lastInsertRowid);
      // Delivery and the turn are one transaction: a message is in exactly one brief, or still queued.
      this.run("update messages set state = 'delivered', turn_id = ?, delivered_at = ? where task_id = ? and state = 'queued' and effective_at <= ?", turnId, at, taskId, at);
      this.run("update tasks set fresh_next = 0 where id = ?", taskId);
      this.setState(taskId, "running");
      this.emit(taskId, turnId, TJORCH, "turn.started", { seq, reminder, mode: resume ? "resume" : "fresh", sessionId: session.id });
      return { task: this.getTask(taskId), turn: this.getTurn(turnId), session: this.getSession(session.id), token, marker };
    });
  }

  /** Whether the next turn has to continue the session, warm or not: a person has handed it back, or its last turn was cut off. */
  mustContinue(taskId: number): boolean {
    return !!this.one("select 1 from sessions s join tasks t on t.id = s.task_id where t.id = ? and t.fresh_next = 0 and s.resume_next = 1 and s.id = (select max(id) from sessions where task_id = t.id)", taskId);
  }

  /** Queued tasks in the order they should start: urgent ones first, then first in, first out. */
  queue(): Task[] {
    return this.all("select * from tasks where state = 'queued' order by urgent desc, queued_at, id").flatMap((row) => {
      try {
        return rowToTask(row);
      } catch (err) {
        return this.failed(row.id as number, err), [];
      }
    });
  }

  /** A queued task that cannot start (unknown agent, missing context) goes to a person and leaves the queue. */
  failStart(taskId: number, diagnostic: string): void {
    this.tx(() => {
      this.leaveCheckouts(taskId);
      if (this.getTask(taskId).state === "queued") this.park(taskId, { kind: "person", cause: "failed", reason: `could not start: ${diagnostic}` }, TJORCH);
    });
  }

  /** Says why a queued task does not start, or that nothing is in its way any more. */
  setBlocked(taskId: number, reason: string | null): void {
    if (this.getTask(taskId).blocked === reason) return;
    this.tx(() => {
      this.run("update tasks set blocked = ? where id = ?", reason, taskId);
      this.emit(taskId, null, TJORCH, "task.blocked", { reason });
    });
  }

  /**
   * Records what the agent wants to happen after this turn. Only the running turn may call it, with
   * its token. The first one counts: repeating it is fine, changing it is refused. It takes effect in
   * `endTurn`, and only if the agent process then exits cleanly.
   */
  endWith(turnId: number, token: string, input: EndTurn): void {
    this.tx(() => {
      const turn = this.authorizeTurn(turnId, token);
      const ending = this.normalizeEnding(turn.taskId, input);
      if (turn.ending !== null) {
        if (this.row("turns", turnId).ending === JSON.stringify(ending)) return;
        throw new CommandError("invalid_state", `this turn already ended with "${turn.ending.kind}"; it cannot be changed`);
      }
      if (!blank(input.notes)) this.saveNotes(turn, input.notes);
      else if (ending.kind !== "done" && this.row("turns", turnId).notes_saved === 0) {
        throw new CommandError("invalid_input", "save your notes first: whoever continues may start without your memory. Repeat the command with --notes \"<what is done, what is left>\"");
      }
      this.run("update turns set ending = ? where id = ?", JSON.stringify(ending), turnId);
      this.emit(turn.taskId, turnId, agentOf(turn.taskId), "turn.ending", { ending: ending.kind });
    });
  }

  /** Saves the agent's notes for whoever continues. Does not end the turn and may be repeated. */
  checkpoint(turnId: number, token: string, notes: string): void {
    this.tx(() => {
      const turn = this.authorizeTurn(turnId, token);
      if (blank(notes)) throw new CommandError("invalid_input", "a checkpoint needs the notes to save");
      this.saveNotes(turn, notes);
    });
  }

  private saveNotes(turn: Turn, notes: string): void {
    this.run("update turns set notes_saved = 1 where id = ?", turn.id);
    this.run("update tasks set notes = ?, updated_at = ?, revision = revision + 1 where id = ?", notes.trim(), this.stamp(), turn.taskId);
    this.emit(turn.taskId, turn.id, agentOf(turn.taskId), "turn.checkpoint", { notes: notes.trim() });
  }

  /**
   * A message to another task of the same tree or space: "you can go on", or what it has to know. It is read with that
   * task's next turn, and ends its wait only if it waits for this very task. Agents that could wake each other would.
   */
  tell(turnId: number, token: string, taskId: number, text: string): Message {
    return this.tx(() => {
      const own = this.getTask(this.authorizeTurn(turnId, token).taskId);
      if (taskId === own.id) throw new CommandError("invalid_input", "that is this task itself; save notes with `tjorch turn checkpoint`");
      const root = (id: number): number => this.one("with recursive up(id, parent_id) as (select id, parent_id from tasks where id = ? union all select t.id, t.parent_id from tasks t join up on t.id = up.parent_id) select id from up where parent_id is null", id)?.id as number;
      const other = this.one("select space_id from tasks where id = ?", taskId);
      if (!other || (other.space_id !== own.space && root(taskId) !== root(own.id))) throw new CommandError("not_found", `task ${taskId} does not exist in this space`);
      return this.message(taskId, text, agentOf(own.id), { holdSeconds: 0 });
    });
  }

  /** Creates a child of the task a running turn belongs to. The only way an agent creates tasks. */
  createChildTask(turnId: number, token: string, input: Partial<Pick<NewTask, "goal" | "title" | "agent" | "model" | "space" | "docks" | "writes" | "urgent">>): Task {
    return this.tx(() => {
      const parent = this.getTask(this.authorizeTurn(turnId, token).taskId);
      return this.createTask(
        {
          goal: input.goal ?? "",
          title: input.title,
          agent: input.agent ?? parent.agent,
          // The parent's model belongs to the parent's agent.
          model: input.model ?? (input.agent === undefined || input.agent === parent.agent ? parent.model : null),
          space: input.space ?? parent.space,
          docks: input.docks ?? parent.docks.filter((id) => this.spaces.get(parent.space).docks.some((d) => d.id === id)),
          writes: input.writes ?? parent.writes,
          urgent: input.urgent ?? parent.urgent,
          parentId: parent.id,
          automationId: parent.automationId ?? undefined,
        },
        agentOf(parent.id),
      );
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

  /**
   * What is known about a running turn: the id the agent CLI gave its conversation, as soon as there
   * is one, and the tokens so far. Says so when they have used up a budget in the middle of the turn.
   */
  noteProgress(turnId: number, facts: { nativeId: string | null; usage: Usage | null; contextTokens?: number | null }): { overBudget: string | null } {
    return this.tx(() => {
      const turn = this.getTurn(turnId);
      if (turn.endedAt !== null) return { overBudget: null };
      this.storeFacts(turn, facts);
      if (facts.usage?.outputTokens) this.holds.works(turn);
      // An agent that has already chosen how the turn ends is not kept from finishing it.
      const spent = turn.ending === null && facts.usage ? spentBudget(this, turn.taskId, "tokens") : null;
      return { overBudget: spent?.text ?? null };
    });
  }

  private storeFacts(turn: Turn, { nativeId, usage, contextTokens = usage?.contextTokens }: Pick<TurnOutcome, "nativeId" | "usage" | "contextTokens">): void {
    if (nativeId && turn.sessionId !== null && this.getSession(turn.sessionId).nativeId !== nativeId) {
      this.run("update sessions set native_id = ? where id = ?", nativeId, turn.sessionId);
      this.emit(turn.taskId, turn.id, TJORCH, "session.started", { sessionId: turn.sessionId, nativeId });
    }
    if (contextTokens && turn.sessionId !== null) this.run("update sessions set context_tokens = ? where id = ?", contextTokens, turn.sessionId);
    // No report is "unknown", never zero.
    if (usage) this.run("update turns set input_tokens = ?, cached_tokens = ?, output_tokens = ?, context_tokens = ? where id = ?", usage.inputTokens, usage.cachedTokens, usage.outputTokens, usage.contextTokens, turn.id);
  }

  /** The agent has printed nothing since `since` for longer than usual, or it prints again. */
  noteSilence(turnId: number, since: string, silent: boolean): void {
    this.tx(() => {
      const turn = this.getTurn(turnId);
      this.run("update turns set silent_since = ? where id = ?", silent ? since : null, turnId);
      this.emit(turn.taskId, turnId, TJORCH, silent ? "turn.silent" : "turn.heard", { since });
    });
  }

  /**
   * The stop hook. Called exactly once when the agent process of a turn is gone. Applies the ending
   * the agent chose, or decides deterministically what happens without one.
   */
  endTurn(turnId: number, outcome: TurnOutcome): Task {
    return this.tx(() => {
      const turn = this.getTurn(turnId);
      const { taskId } = turn;
      if (turn.endedAt !== null) return this.getTask(taskId);
      // A stop a person asked for wins, even if the agent managed to exit cleanly first.
      const exit: TurnExit = turn.stopRequested ? "stopped" : outcome.exit;
      const failure = exit === "ok" || exit === "stopped" ? null : (outcome.failure ?? { kind: "error" as const });
      this.storeFacts(turn, outcome);
      const at = this.stamp();
      this.run("update turns set ended_at = ?, exit = ?, diagnostic = ?, raw = ?, failure = ?, silent_since = null where id = ?", at, exit, outcome.diagnostic ?? null, outcome.raw ?? null, failure ? JSON.stringify(failure) : null, turnId);
      if (turn.sessionId !== null) this.run("update sessions set last_used_at = ? where id = ?", at, turn.sessionId);
      this.leaveCheckouts(taskId);
      const held = this.holds.turnEnded(turn, exit, outcome.failure ?? null, outcome.diagnostic ?? null);
      this.emit(taskId, turnId, TJORCH, "turn.ended", { exit, diagnostic: outcome.diagnostic ?? null, failure, usage: this.getTurn(turnId).usage });
      // A turn that did not end cleanly may not have read its brief: its messages are delivered again.
      if (exit !== "ok") this.run("update messages set state = 'queued', turn_id = null, delivered_at = null where turn_id = ?", turnId);
      this.afterTurn(turn, exit, failure, outcome.diagnostic ?? null, held);
      this.settleWaits();
      return this.getTask(taskId);
    });
  }

  /** The one place that decides how a task goes on when a turn is over. The first case that fits applies. */
  private afterTurn(turn: Turn, exit: TurnExit, failure: Failure | null, diagnostic: string | null, accountHeld: boolean): void {
    const { taskId, ending } = turn;
    const session = turn.sessionId === null ? null : this.getSession(turn.sessionId);
    const pending = this.intent(taskId);
    this.setIntent(taskId, null);
    if (pending?.kind === "close") return this.finish(taskId, { state: "closed", cause: "closed", by: pending.by, reason: pending.reason });
    if (pending?.kind === "restart") return this.setState(taskId, "queued");
    if (pending?.kind === "takeover" && session) return this.beginTakeover(taskId, session, pending.person);
    if (pending?.kind === "stop") return this.park(taskId, { kind: "person", cause: "handed_over", reason: pending.reason }, TJORCH);
    if (exit === "ok" && ending) {
      if (this.wouldWaitInCircle(taskId, ending)) return this.park(taskId, { kind: "person", cause: "circle", reason: "the agent chose to wait for a task that is itself waiting for this one" }, TJORCH);
      // Whoever ends its work hears everybody first; whoever goes on later anyway only a person, and the task it is about to wait for.
      const from = ending.kind === "done" || ending.kind === "stuck" ? "%" : "person:%";
      const awaited = ending.kind === "wait" && ending.forTask !== undefined ? actorText(agentOf(ending.forTask)) : "";
      const unseen = this.one("select count(*) n, max(effective_at) at from messages where task_id = ? and state = 'queued' and wake = 1 and (actor like ? or actor = ?)", taskId, from, awaited)!;
      if (ending.kind !== "fresh" && (unseen.n as number) > 0) {
        // A message arrived during the turn and was never read. It may be the very thing the agent asks for or
        // waits for, or a change to what it calls done: it gets a turn instead of being lost or read a day later.
        this.run("update turns set superseded = 1 where id = ?", turn.id);
        this.emit(taskId, turn.id, TJORCH, "turn.superseded", { ending: ending.kind, messages: unseen.n });
        // It can still be taken back for some seconds, and is not delivered before.
        if ((unseen.at as string) > this.stamp()) return this.park(taskId, { kind: "time", reason: "a message arrives", until: unseen.at as string }, TJORCH);
        return this.setState(taskId, "queued");
      }
      return this.applyEnding(taskId, JSON.parse(this.row("turns", turn.id).ending as string) as Ending);
    }
    // One follow-up turn that only asks for the missing ending.
    if (exit === "ok" && !turn.reminder) return this.setState(taskId, "queued");
    if (failure && accountHeld) {
      // Not the task's fault, and what a person has to do about it concerns the account. The next turn starts on another one, or on this one when it is free again.
      this.run("update turns set auto_resumed = 1 where id = ?", turn.id);
      if (session?.nativeId) this.run("update sessions set resume_next = 1 where id = ?", session.id);
      this.emit(taskId, turn.id, TJORCH, "turn.auto_resume", { failure });
      return this.setState(taskId, "queued");
    }
    if (failure && session && this.mayResumeAlone(turn, failure, session)) {
      // Not the task's fault, and the agent's session knows what it was doing: continue without a person.
      this.run("update turns set auto_resumed = 1 where id = ?", turn.id);
      this.run("update sessions set resume_next = 1 where id = ?", session.id);
      this.emit(taskId, turn.id, TJORCH, "turn.auto_resume", { failure });
      if (failure.kind === "transient") return this.park(taskId, { kind: "time", reason: "the provider had trouble; trying again", until: this.retryAt(taskId) }, TJORCH);
      return this.setState(taskId, "queued");
    }
    const spent = failure?.kind === "budget" ? spentBudget(this, taskId) : null;
    if (spent) {
      this.setState(taskId, "queued");
      return this.stopForBudget(taskId, spent);
    }
    // Anything else is a person's call. What the agent wanted is kept on the turn and named here.
    const what = exit === "ok" ? "the agent ended twice without choosing how to end its turn" : `the turn ${exit === "failed" ? "failed" : "was " + exit}`;
    this.park(taskId, { kind: "person", cause: exit === "ok" ? "no_ending" : exit === "stopped" ? "stopped" : "failed", reason: `${what}${diagnostic ? `: ${diagnostic}` : ""}${ending ? ` (the agent had chosen "${ending.kind}")` : ""}` }, TJORCH);
  }

  /**
   * Startup recovery: ends the turns and terminals of a server that is gone. `gone` are the markers of
   * which no process is left; a turn that still has one is not over, and its task stays where it is.
   */
  recover(gone = this.leftoverMarkers()): number {
    // Rows are read first and closed one by one, so a crash in the middle repeats safely.
    const open = this.all("select id, marker from turns where ended_at is null").filter((r) => gone.includes(r.marker as string)) as Array<{ id: number }>;
    for (const { id } of open) this.endTurn(id, { exit: "interrupted", failure: { kind: "restart", planned: false }, diagnostic: "the server crashed during the turn" });
    for (const marker of gone) this.run("update sessions set terminal_marker = null where terminal_marker = ?", marker);
    return open.length;
  }

  /** Says on the tasks whose processes could not be ended why they do not go on. */
  notRecovered(left: string[], why: string): void {
    for (const { task_id, marker } of this.all("select task_id, marker from turns where ended_at is null")) {
      if (left.includes(marker as string)) this.setBlocked(task_id as number, `its last turn ended with the server, but not all it started: ${why}`);
    }
  }

  /** At startup nothing is being prepared, whatever the server before was about to start. */
  forgetStarts(): void {
    for (const { task_id } of this.all("select distinct task_id from locks l where admitted = 1 and not exists (select 1 from turns t where t.task_id = l.task_id and t.ended_at is null)")) this.leaveCheckouts(task_id as number);
  }

  /** Lets everything take effect whose time has come or whose condition is met. Safe to call often; the dispatcher calls it on every tick. */
  tick(): number {
    // Everything here is done record by record, each apart from the others: one that fails goes to a person.
    return this.tx(() => {
      this.settleMessages();
      this.decisions.applyDue();
      this.decisions.settleSnoozes();
      return this.settleWaits();
    });
  }

  /**
   * Something about a task failed that never should. If records cannot be read, they are mended, and what failed is
   * tried again with the next tick; otherwise the task goes to a person. A database that does not work is neither.
   */
  failed(taskId: number, err: unknown): void {
    if (databaseFails(err)) throw err;
    this.tx(() => {
      if (!mend(this)) this.setAside(taskId, `it cannot go on: ${err instanceof Error ? err.message : err}`);
    });
  }

  /** Does what is due about one task, among others. Whatever goes wrong with it keeps none of them from their turn. */
  about(taskId: number, what: () => void): void {
    this.apart(what, (err) => this.failed(taskId, err));
  }

  /** Mends what cannot be read: at the start, and after an error of which nobody knows what it was about, once a minute at most. Returns how much that was. */
  mend(after?: unknown): number {
    const now = Date.now();
    if (databaseFails(after) || now - this.mendedAt < 60_000) return 0;
    const found = mend(this);
    if (!found && after !== undefined) this.mendedAt = now;
    return found;
  }
  private mendedAt = 0;

  /** Whatever a task was doing, a person decides now whether it goes on. */
  setAside(taskId: number, reason: string): void {
    const task = this.getTask(taskId);
    const wait = this.activeWait(taskId);
    if (finished(task) || wait?.kind === "takeover") return;
    if (task.state === "running") return void this.halt(task, reason, TJORCH);
    if (wait) this.closeWait(wait, "stopped");
    this.decisions.withdraw(taskId, TJORCH, reason);
    this.park(taskId, { kind: "person", cause: "failed", reason, replaces: wait && !NEEDS_PERSON.includes(wait.kind) ? wait.id : undefined }, TJORCH);
  }

  /** Records the marker of a session's terminal, or that it is gone. While one runs, the session cannot be handed back. */
  setTerminal(sessionId: number, marker: string | null): void {
    this.run("update sessions set terminal_marker = ?, last_used_at = ? where id = ?", marker, this.stamp(), sessionId);
  }

  /** Markers of open turns and terminals. At startup their processes are leftovers to end before `recover`. */
  leftoverMarkers(): string[] {
    return this.all("select marker from turns where ended_at is null union all select terminal_marker from sessions where terminal_marker is not null").map((r) => r.marker as string);
  }

  /**
   * What keeps a task from working in its checkouts now, or null. Tasks that work without a worktree
   * lock their checkouts, and the locks stay until the task is finished, also while it waits: what it
   * has not committed must not become the start of somebody else's work. Only a task that waits for
   * others lets those in, or neither could go on; it comes first again once it has been woken, but
   * never beside a turn that runs or is being prepared, or a person at the terminal of a session.
   * `soon` says that only running turns are in the way, so that it is a matter of time.
   */
  inTheWay(task: Task): { reason: string; soon: boolean } | null {
    const paths = lockedPaths(task);
    if (this.one("select count(*) n from locks where task_id = ? and admitted = 1", task.id)!.n === paths.length) return null; // it is already in
    const others = this.all(
      `select l.id, l.path, l.task_id, l.since, l.admitted, l.admitted or exists (select 1 from waits w where w.task_id = l.task_id and w.closed_at is null and w.kind = 'takeover') busy
       from locks l where l.task_id != ? order by l.id`,
      task.id,
    );
    const obstacles = paths.flatMap((path) => {
      const own = this.one("select id from locks where path = ? and task_id = ?", path, task.id)?.id as number | undefined;
      return others.filter((o) => overlap(o.path as string, path) && (o.busy === 1 || ((own === undefined || (o.id as number) < own) && !this.waitsFor(o.task_id as number, task.id))));
    });
    if (!obstacles.length) return null;
    return { reason: `task ${obstacles[0]!.task_id} is working in ${obstacles[0]!.path} since ${obstacles[0]!.since}`, soon: obstacles.every((o) => o.admitted === 1) };
  }

  /** Who keeps which checkout since when, and who waits for it; of one task, or of some spaces. */
  locks({ task, spaces }: { task?: number; spaces?: string[] } = {}): Lock[] {
    const [seen, ...values] = inSpaces("t.space_id", spaces) || ["1"];
    const rows = this.all(`select l.path, l.since, t.id, t.title, t.state from locks l join tasks t on t.id = l.task_id where t.id = coalesce(?, t.id) and ${seen} order by l.id`, task ?? null, ...values);
    const queue = rows.length ? this.queue() : [];
    return rows.map(({ path, since, id, title, state }) => ({
      path: path as string,
      task: { id: id as number, title: title as string, state: state as TaskState },
      since: since as string,
      waiting: queue.filter((t) => t.id !== id && lockedPaths(t).some((other) => overlap(other, path as string))).map((t) => t.id),
    }));
  }

  isAdmitted(taskId: number): boolean {
    return !!this.one("select 1 from locks where task_id = ? and admitted = 1", taskId);
  }

  /** Locks the checkouts of a task for its next turn, all or none. False, with the reason on the task, when another one is in the way. */
  lockCheckouts(task: Task): boolean {
    return this.tx(() => {
      const obstacle = this.inTheWay(task);
      if (obstacle) return this.setBlocked(task.id, obstacle.reason), false;
      for (const path of lockedPaths(task)) this.run("insert into locks (path, task_id, admitted, since) values (?, ?, 1, ?) on conflict (path, task_id) do update set admitted = 1", path, task.id, this.stamp());
      return true;
    });
  }

  /** The turn that was being prepared does not start after all, or has ended. A checkout in which the task has never worked is free again. */
  leaveCheckouts(taskId: number): void {
    this.run("delete from locks where task_id = ? and used = 0", taskId);
    this.run("update locks set admitted = 0 where task_id = ?", taskId);
  }

  /** False, with the reason where people see it, when the budget a task counts against is used up. */
  withinBudget(taskId: number): boolean {
    const spent = spentBudget(this, taskId);
    if (spent) this.tx(() => this.stopForBudget(taskId, spent));
    return !spent;
  }

  /** Who asked to take the task's session over when its running turn ends. */
  pendingTakeOver(taskId: number): string | null {
    const pending = this.intent(taskId);
    return pending?.kind === "takeover" ? pending.person : null;
  }

  private intent(taskId: number): Intent | null {
    const { pending } = this.row("tasks", taskId);
    return pending === null ? null : (JSON.parse(pending as string) as Intent);
  }

  private setIntent(taskId: number, pending: Intent | null): void {
    this.run("update tasks set pending = ? where id = ?", pending ? JSON.stringify(pending) : null, taskId);
  }

  /**
   * Stores what a check reported on the waits and questions the poll was started for, and wakes or
   * returns them when it is true. A wait that was closed while the check ran is left alone, and so is
   * one that was opened meanwhile: the result may be about a state that wait never asked about.
   */
  recordCheck(asked: { check: CheckRef; waits: number[]; decisions?: number[] }, result: { done: boolean; evidence?: unknown; error?: string }): number {
    return this.tx(() => {
      let woken = 0;
      for (const id of asked.waits) {
        const wait = this.getWait(id);
        if (wait.closedAt !== null) continue;
        const evidence: CheckEvidence = { at: this.stamp(), polls: (wait.evidence?.polls ?? 0) + 1, done: result.done, evidence: result.evidence ?? null, error: result.error ?? null };
        this.run("update waits set evidence = ? where id = ?", JSON.stringify(evidence), wait.id);
        if (!result.done) continue;
        this.emit(wait.taskId, null, TJORCH, "check.true", { waitId: wait.id, check: asked.check.name });
        this.wake(wait, TJORCH, "check");
        woken++;
      }
      if (result.done) for (const id of asked.decisions ?? []) this.decisions.unsnooze(id, TJORCH, `${asked.check.name} is true`);
      return woken;
    });
  }

  setPluginCursor(plugin: string, eventId: number): void {
    this.run("insert into plugin_cursors (plugin, last_event_id) values (?, ?) on conflict (plugin) do update set last_event_id = excluded.last_event_id", plugin, eventId);
  }

  /** What the brief of a turn is rendered from. */
  briefData(turnId: number): BriefData {
    const turn = this.getTurn(turnId);
    const task = this.getTask(turn.taskId);
    const previousRow = this.one("select id, superseded from turns where task_id = ? and seq = ?", task.id, turn.seq - 1);
    // Like messages, a wake reason counts as delivered only once a turn that got it ended cleanly.
    const briefed = this.one("select coalesce(max(brief_wait), 0) m from turns where task_id = ? and seq < ? and exit = 'ok'", task.id, turn.seq)!.m as number;
    const waits = this.all("select * from waits where task_id = ? and id > ? and closed_at is not null order by id", task.id, briefed).map(rowToWait);
    const awaited = waits.flatMap((w) => (w.kind === "children" ? this.listTasks({ parentId: task.id }).reverse() : w.kind === "task" && w.forTask !== null ? [this.getTask(w.forTask)] : []));
    const messages = this.listMessages(task.id).filter((m) => m.turnId === turnId);
    const files = this.attachments.of(task.id).filter((a) => turn.mode === "fresh" || messages.some((m) => m.id === a.messageId));
    return {
      task,
      turn,
      files: this.filesOf(files),
      previous: previousRow ? this.getTurn(previousRow.id as number) : null,
      waits: waits.map((w) => ({ ...w, outcome: this.decisions.outcome(w) })),
      awaited,
      messages,
      superseded: previousRow?.superseded === 1,
      scope: this.scopeOf(task),
      ...this.surroundings(this.spaces.get(task.space), task.docks),
    };
  }

  private surroundings(space: Space, docks: string[]): Pick<BriefData, "space" | "instructions" | "texts" | "docks" | "now"> {
    return { space, instructions: [null, space.id].map((id) => this.instructions.get(id).text).filter(Boolean), texts: this.texts, docks: docks.flatMap((id) => this.docks.find(id) ?? []), now: this.stamp() };
  }

  /** What an agent would be told that starts now with an empty context, on a task or on a new one of a space. */
  briefPreview(of: { task: number } | { space: string }): BriefData {
    const nothing = { previous: null, waits: [], awaited: [], messages: [], files: [], superseded: false, scope: null };
    if ("space" in of) {
      const space = this.spaces.get(of.space);
      const docks = this.spaces.reach(space, undefined);
      return { ...nothing, task: { id: 0, title: "<title>", goal: "<goal>", notes: null, dock: space.dock, docks }, turn: { seq: 1, mode: "fresh", reminder: false }, ...this.surroundings(space, docks) };
    }
    const task = this.getTask(of.task);
    const last = this.one("select max(id) id, coalesce(max(seq), 0) seq from turns where task_id = ?", task.id)!;
    return {
      ...nothing,
      task,
      turn: { seq: (last.seq as number) + 1, mode: "fresh", reminder: false },
      previous: last.id === null ? null : { ...this.getTurn(last.id as number), exit: "ok" }, // how it ends is not known yet
      messages: this.listMessages(task.id).filter((m) => m.state === "queued"),
      files: this.filesOf(this.attachments.of(task.id)),
      scope: this.scopeOf(task),
      ...this.surroundings(this.spaces.get(task.space), task.docks),
    };
  }

  private filesOf(attachments: Attachment[]): BriefData["files"] {
    return attachments.map((a) => ({ id: a.id, messageId: a.messageId, name: a.name, path: this.attachments.path(a) }));
  }

  private scopeOf({ automationId }: Task): string | null {
    return automationId === null ? null : ((this.one("select scope from automations where id = ? and removed_at is null", automationId)?.scope as string | null | undefined) ?? null);
  }

  /** Forgets request keys after a month, and events after `keepEventsDays`. Called now and then. */
  prune(keepEventsDays: number | null): void {
    this.run("delete from receipts where at < ?", this.hoursFromNow(-30 * 24));
    if (keepEventsDays !== null) this.run("delete from events where at < ?", this.hoursFromNow(-keepEventsDays * 24));
    this.db.exec("pragma optimize"); // keeps SQLite's choice of indexes up to date with what there is
  }

  // ---------------------------------------------------------------- times and checks

  hoursFromNow(hours: number): string {
    return new Date(this.now().getTime() + hours * 3_600_000).toISOString();
  }

  /** A time somebody named, which has to be one and to lie ahead. */
  future(text: string): string {
    const time = Date.parse(text);
    if (Number.isNaN(time)) throw new CommandError("invalid_input", `"${text}" is not an ISO time`);
    if (time <= this.now().getTime()) throw new CommandError("invalid_input", `${text} is in the past; it is now ${this.stamp()}`);
    return new Date(time).toISOString();
  }

  /** A check somebody named, which has to exist. */
  checkRef(check: { name: string; args?: Record<string, unknown> }): CheckRef {
    if (blank(check.name) || !this.checkExists(check.name)) throw new CommandError("invalid_input", `no plugin provides a check named "${check.name}"`);
    return { name: check.name, args: check.args ?? {} };
  }

  // ---------------------------------------------------------------- internals

  private normalizeEnding(taskId: number, d: Ending): Ending {
    const need = (text: string | undefined, what: string) => {
      if (blank(text)) throw new CommandError("invalid_input", `${what} must not be empty`);
    };
    switch (d?.kind) {
      case "fresh":
        return { kind: "fresh" };
      case "done":
        need(d.result, "result");
        const children = this.unfinishedChildren(taskId);
        if (children.length && blank(d.childrenGoOn)) throw new CommandError("invalid_input", `${unfinished(children, "this one")}. Wait with: tjorch turn wait "<reason>" --for-children. Or say why the goal is reached all the same: --children-go-on "<why>"`);
        return { kind: "done", result: checkResult(d.result, this.texts), ...(blank(d.childrenGoOn) ? {} : { childrenGoOn: d.childrenGoOn.trim() }) };
      case "stuck":
        need(d.reason, "reason");
        return { kind: "stuck", reason: d.reason };
      case "ask": {
        const decision = normalizeQuestion(d.decision ?? {}, this.texts);
        if (decision.premise) this.checkRef(decision.premise);
        return { kind: "ask", decision: { ...decision, ...(decision.until ? { until: this.future(decision.until) } : {}) } };
      }
      case "wait": {
        need(d.reason, "reason");
        const targets = [d.forTask !== undefined, d.forChildren === true, d.check !== undefined].filter(Boolean).length;
        if (targets > 1 || (targets === 0 && d.until === undefined)) throw new CommandError("invalid_input", "wait needs exactly one of: until, forTask, forChildren, check");
        const wait = { kind: "wait" as const, reason: d.reason, until: d.until === undefined ? this.hoursFromNow(this.options.waitHours ?? 24) : this.future(d.until) };
        if (d.forTask !== undefined) {
          if (d.forTask === taskId) throw new CommandError("invalid_input", "a task cannot wait for itself");
          const target = this.getTask(d.forTask);
          // Its result would go into a brief that other people read.
          if (target.space !== this.getTask(taskId).space && target.parentId !== taskId) throw new CommandError("not_found", `task ${target.id} does not exist in this space`);
          if (target.state === "closed") throw new CommandError("invalid_input", `task ${target.id} was closed without a result; there is nothing to wait for`);
          if (this.waitsFor(d.forTask, taskId)) throw new CommandError("invalid_input", `task ${d.forTask} is itself waiting for this task`);
          return { ...wait, forTask: d.forTask };
        }
        if (d.forChildren) {
          if (!this.unfinishedChildren(taskId).length) throw new CommandError("invalid_input", "this task has no unfinished child tasks to wait for");
          return { ...wait, forChildren: true };
        }
        return d.check === undefined ? wait : { ...wait, check: this.checkRef(d.check) };
      }
      default:
        throw new CommandError("invalid_input", "unknown ending");
    }
  }

  private applyEnding(taskId: number, d: Ending): void {
    const by = agentOf(taskId);
    switch (d.kind) {
      case "fresh":
        return this.setState(taskId, "queued");
      case "done":
        return this.finish(taskId, { state: "done", result: d.childrenGoOn === undefined ? d.result : `${d.result}\n\nChild tasks go on: ${d.childrenGoOn}` });
      case "ask":
        return this.decisions.ask(taskId, normalizeQuestion(d.decision, this.texts), by);
      case "stuck":
        return this.park(taskId, { kind: "person", cause: "stuck", reason: d.reason }, by);
      case "wait": {
        const kind = d.forTask !== undefined ? "task" : d.forChildren ? "children" : d.check ? "check" : "time";
        return this.park(taskId, { kind, reason: d.reason, until: d.until, forTask: d.forTask, check: d.check && { name: d.check.name, args: d.check.args ?? {} } }, by);
      }
    }
  }

  /** Lets a task wait. `until` is only left out where a person has to act: then it says when to remind them. */
  park(taskId: number, w: NewWait, by: Actor): void {
    const until = w.until ?? this.hoursFromNow(this.options.personWaitHours ?? 168);
    const waitId = Number(
      this.run(
        "insert into waits (task_id, kind, reason, cause, until, for_task, check_name, check_args, decision_id, budget_of, replaces, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        taskId, w.kind, w.reason, w.cause ?? null, until, w.forTask ?? null, w.check?.name ?? null, w.check ? JSON.stringify(w.check.args) : null, w.decisionId ?? null, w.budgetOf ?? null, w.replaces ?? null, this.stamp(),
      ).lastInsertRowid,
    );
    this.setState(taskId, "waiting");
    this.emit(taskId, null, by, "task.waiting", { waitId, kind: w.kind, reason: w.reason });
  }

  private closeWait(wait: Wait, cause: WakeCause, note?: string): void {
    this.run("update waits set closed_at = ?, closed_cause = ?, note = coalesce(?, note) where id = ? and closed_at is null", this.stamp(), cause, note ?? null, wait.id);
  }

  /** Ends a wait and puts its task back into the queue. */
  wake(wait: Wait, by: Actor, cause: WakeCause, note?: string): void {
    this.closeWait(wait, cause, note);
    this.setState(wait.taskId, "queued");
    this.emit(wait.taskId, null, by, "task.woken", { waitId: wait.id, cause });
  }

  /** Ends a task for good, with a result or without one, and whatever it was still waiting for. */
  finish(taskId: number, end: { state: "done"; result: string } | { state: "closed"; cause: "closed" | "rejected"; by: Actor; reason: string | null }): void {
    const by = end.state === "done" ? agentOf(taskId) : end.by;
    const wait = this.activeWait(taskId);
    if (wait) this.closeWait(wait, "closed");
    this.decisions.withdraw(taskId, by, "the task was closed");
    this.run("delete from locks where task_id = ?", taskId);
    if (end.state === "done") this.run("update tasks set result = ? where id = ?", end.result, taskId);
    else this.run("update tasks set closed = ? where id = ?", JSON.stringify({ cause: end.cause, by: end.by, reason: end.reason }), taskId);
    this.run("update tasks set finished_at = ? where id = ?", this.stamp(), taskId);
    this.setState(taskId, end.state);
    this.emit(taskId, null, by, `task.${end.state}`, end.state === "done" ? {} : { cause: end.cause, reason: end.reason });
    this.settleWaits();
  }

  private beginTakeover(taskId: number, session: Session, person: string): void {
    const by: Actor = { kind: "person", id: person };
    this.run("update sessions set held_by = ? where id = ?", person, session.id);
    this.park(taskId, { kind: "takeover", reason: `session taken over by ${person}` }, by);
    this.emit(taskId, null, by, "session.taken_over", { sessionId: session.id });
  }

  /**
   * Failures that are not the task's fault continue by themselves if the agent's session can be
   * resumed (a fresh agent would repeat work it knows nothing about), and only so often since the
   * last clean turn. A planned stop of the server is no failure at all and does not count.
   */
  private mayResumeAlone(turn: Turn, failure: Failure, session: Session): boolean {
    if (turn.stopRequested || !session.nativeId) return false;
    if (failure.kind === "restart" && failure.planned) return true;
    return this.resumedAlone(turn.taskId, failure.kind) < ({ transient: RETRY_MINUTES.length, killed: 1, restart: 1 }[failure.kind as string] ?? 0);
  }

  /** How often the task has continued by itself after such a failure since its last clean turn. */
  private resumedAlone(taskId: number, kind: Failure["kind"]): number {
    const failures = this.all("select failure from turns where task_id = ? and auto_resumed = 1 and seq > (select coalesce(max(seq), 0) from turns where task_id = ? and exit = 'ok')", taskId, taskId).map((r) => JSON.parse(r.failure as string) as Failure);
    return failures.filter((f) => f.kind === kind && !(f.kind === "restart" && f.planned)).length;
  }

  private retryAt(taskId: number): string {
    return new Date(this.now().getTime() + RETRY_MINUTES[this.resumedAlone(taskId, "transient") - 1]! * 60_000).toISOString();
  }

  /**
   * A spent budget is one question to a person, asked on the task that owns the budget. Tasks created
   * from it stay queued and start when the budget is refilled. What the owner was waiting for is
   * kept and goes on after the refill.
   */
  private stopForBudget(taskId: number, spent: { of: number; text: string }): void {
    const owner = this.getTask(spent.of);
    const waiting = this.activeWait(owner.id);
    if (owner.id === taskId || finished(owner)) return this.park(taskId, { kind: "person", cause: "budget", reason: spent.text, budgetOf: spent.of }, TJORCH);
    this.setBlocked(taskId, outOfBudget(owner.id));
    if (!waiting || NEEDS_PERSON.includes(waiting.kind)) return; // it is found when the owner itself starts next, or already lies with a person
    this.closeWait(waiting, "budget");
    this.park(owner.id, { kind: "person", cause: "budget", reason: spent.text, budgetOf: spent.of, replaces: waiting.id }, TJORCH);
  }

  private refillStoppedBudget(wait: Wait, by: Actor): void {
    const { budget_of: owner } = this.row("waits", wait.id);
    if (owner !== null && by.kind === "person") refillBudget(this, owner as number);
  }

  /**
   * Messages of people whose hold is over end what the task waits for, except a question and a take-over; so do those
   * of the task it waits for. What others say is read in the next turn; it is not the go-ahead that was waited for. Neither is what was said
   * before the wait began: a message that a stopped or failed turn had got is queued again, and would start the task
   * anew by itself.
   */
  private settleMessages(): void {
    const due = this.all(
      `select m.id message, w.id wait, w.task_id task from messages m join waits w on w.task_id = m.task_id and w.closed_at is null and w.kind not in ('decision', 'takeover')
       where m.state = 'queued' and m.wake = 1 and m.effective_at <= ? and m.created_at >= w.created_at and (m.actor like 'person:%' or (w.kind = 'task' and m.actor = 'agent:' || w.for_task)) order by m.id`,
      this.stamp(),
    );
    for (const row of due) {
      this.about(row.task as number, () => {
        const wait = this.getWait(row.wait as number);
        if (wait.closedAt !== null) return;
        const { from } = this.getMessage(row.message as number);
        this.refillStoppedBudget(wait, from);
        this.wake(wait, from, "message");
      });
    }
  }

  private settleWaits(): number {
    let woken = 0;
    const now = this.stamp();
    for (const { id, task_id } of this.all("select id, task_id from waits where closed_at is null and (kind in ('task', 'children') or until <= ?) order by id", now)) {
      this.about(task_id as number, () => {
        const wait = this.getWait(id as number);
        if (wait.closedAt !== null) return;
        const end = this.endOfWait(wait, now);
        if (!end) return;
        if (end.cause === "deadline" && (wait.kind === "person" || wait.kind === "takeover")) {
          // Only a person can go on here. They are reminded, and again after the same time.
          this.run("update waits set until = ? where id = ?", this.hoursFromNow(this.options.personWaitHours ?? 168), wait.id);
          return this.emit(wait.taskId, null, TJORCH, "wait.overdue", { waitId: wait.id, since: wait.createdAt, person: this.getTask(wait.taskId).person });
        }
        if (wait.kind === "decision") {
          if (this.getDecision(wait.decisionId!).answer) return; // answered in time; it takes effect in a moment
          this.decisions.withdraw(wait.taskId, TJORCH, "nobody answered in time");
        }
        this.wake(wait, TJORCH, end.cause, end.note);
        woken++;
      });
    }
    return woken;
  }

  /** Whether a wait is over, and why. */
  private endOfWait(wait: Wait, now: string): { cause: WakeCause; note?: string } | null {
    if (wait.kind === "task" || wait.kind === "children") {
      const targets = wait.kind === "task" ? [this.getTask(wait.forTask!)] : this.all("select * from tasks where parent_id = ? order by id", wait.taskId).map(rowToTask);
      const stuck = targets.flatMap((t) => this.stuckSince(t, wait) ?? []);
      if (stuck.length) return { cause: "stuck", note: stuck.join("\n") };
      if (targets.every(finished)) return { cause: "due" };
    }
    if (wait.until > now) return null;
    return { cause: wait.kind === "time" ? "due" : "deadline" };
  }

  /**
   * What keeps a task somebody waits for from finishing by itself, if that began after the wait did:
   * it needs a person, or it ended without a result. A waiter that has been told and waits again is
   * not told again about the same thing.
   */
  private stuckSince(target: Task, wait: Wait): string | null {
    if (target.state === "closed") {
      const { cause, reason } = target.closed!;
      return target.finishedAt! >= wait.createdAt ? `task ${target.id} was ${cause === "rejected" ? "rejected" : "closed without a result"}${reason ? `: ${reason}` : ""}` : null;
    }
    const own = this.activeWait(target.id);
    if (!own || own.id < wait.id || !NEEDS_PERSON.includes(own.kind)) return null;
    if (own.kind === "decision" && this.getDecision(own.decisionId!).answer) return null;
    return `task ${target.id} needs a person: ${own.reason}`;
  }

  private queueMessage(taskId: number, text: string, by: Actor, holdSeconds: number, wake = true): Message {
    const at = this.now();
    const effectiveAt = new Date(at.getTime() + holdSeconds * 1000).toISOString();
    const res = this.run("insert into messages (task_id, actor, text, created_at, effective_at, wake) values (?, ?, ?, ?, ?, ?)", taskId, `${by.kind}:${by.id}`, text, at.toISOString(), effectiveAt, wake ? 1 : 0);
    const id = Number(res.lastInsertRowid);
    this.emit(taskId, null, by, "message.queued", { messageId: id, text, wake });
    return this.getMessage(id);
  }

  private setState(taskId: number, state: Task["state"]): void {
    const at = this.stamp();
    this.run("update tasks set state = ?, updated_at = ?, revision = revision + 1, blocked = null, queued_at = case when ? = 'queued' then ? else queued_at end where id = ?", state, at, state, at, taskId);
  }

  /** The tasks `taskId` is currently parked on: the target of a task wait, or its unfinished children. */
  private blockers(taskId: number): number[] {
    const wait = this.activeWait(taskId);
    if (wait?.kind === "task" && wait.forTask !== null) return [wait.forTask];
    return wait?.kind === "children" ? this.unfinishedChildren(taskId).map((t) => t.id) : [];
  }

  /** True when `taskId`, directly or through a chain of waits, is parked on `target`. */
  waitsFor(taskId: number, target: number): boolean {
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

  private wouldWaitInCircle(taskId: number, d: Ending): boolean {
    if (d.kind !== "wait") return false;
    const targets = d.forTask !== undefined ? [d.forTask] : d.forChildren ? this.unfinishedChildren(taskId).map((t) => t.id) : [];
    return targets.some((target) => this.waitsFor(target, taskId));
  }
}

/** What a refusal says about the unfinished tasks created from another one. */
const unfinished = (tasks: Task[], from: string): string => `${tasks.length === 1 ? `a task created from ${from} is` : `${tasks.length} tasks created from ${from} are`} not finished (${tasks.slice(0, 5).map((t) => `${t.id} "${t.title}"`).join(", ")}${tasks.length > 5 ? ", …" : ""})`;

/** The checkouts a task works in itself, which only one task may do at a time. */
export const lockedPaths = (task: Pick<Task, "writes">): string[] => task.writes.filter((w) => !w.worktree).map((w) => w.directory);

