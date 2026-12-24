// Maps SQLite rows to the records in @tjorch/client. The only place that knows column names of results.
import { API_PREFIX } from "@tjorch/client";
import type { Answer, Attachment, Automation, AutomationTrigger, CheckEvidence, Decision, Ending, Failure, Message, PersonCause, Reference, Session, Space, Task, TaskEvent, Turn, Snooze, TurnExit, Wait, WaitKind, WakeCause, Write } from "./types.js";
import { actorOf } from "./actors.js";
import { describeWait } from "./waits.js";
import type { StoredWrite } from "./writes.js";

export type Row = Record<string, unknown>;

const json = <T>(value: unknown): T | null => (typeof value === "string" ? (JSON.parse(value) as T) : null);
const text = (value: unknown): string | null => (value as string | null) ?? null;
/** Until somebody has looked at the directory, nobody has decided about a worktree either. */
export const toWrites = (stored: StoredWrite[]): Write[] => stored.map(({ directory, worktree, base, git = null }) => ({ directory, worktree: worktree ?? false, base, git }));
const num = (value: unknown): number | null => (value as number | null) ?? null;

export function rowToTask(r: Row): Task {
  return {
    id: r.id as number,
    title: r.title as string,
    goal: r.goal as string,
    space: r.space_id as string,
    dock: r.dock as string,
    docks: json(r.docks) ?? [],
    writes: toWrites(json(r.writes) ?? []),
    agent: r.agent as string,
    model: text(r.model),
    parentId: num(r.parent_id),
    automationId: num(r.automation_id),
    state: r.state as Task["state"],
    urgent: r.urgent === 1,
    blocked: text(r.blocked),
    notes: text(r.notes),
    result: text(r.result),
    budget: { turns: num(r.budget_turns), tokens: num(r.budget_tokens) },
    project: text(r.project),
    person: r.person as string,
    createdBy: actorOf(r.created_by as string),
    closed: json(r.closed),
    finishedAt: text(r.finished_at),
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
    revision: r.revision as number,
  };
}

/** While a turn runs, its ending holds the evidence of the question; a list of turns must not carry it along. */
const withoutEvidence = (ending: Ending | null): Ending | null => (ending?.kind === "ask" ? { ...ending, decision: { ...ending.decision, evidence: undefined } } : ending);

export function rowToTurn(r: Row): Turn {
  return {
    id: r.id as number,
    taskId: r.task_id as number,
    seq: r.seq as number,
    agent: r.agent as string,
    model: text(r.model),
    account: r.account as string,
    sessionId: num(r.session_id),
    mode: r.mode as Turn["mode"],
    startedAt: r.started_at as string,
    endedAt: text(r.ended_at),
    exit: (r.exit as TurnExit | null) ?? null,
    failure: json<Failure>(r.failure),
    ending: withoutEvidence(json<Ending>(r.ending)),
    diagnostic: text(r.diagnostic),
    raw: text(r.raw),
    reminder: r.reminder === 1,
    stopRequested: r.stop_at !== null,
    autoResumed: r.auto_resumed === 1,
    silentSince: text(r.silent_since),
    usage: r.input_tokens === null ? null : { inputTokens: r.input_tokens as number, cachedTokens: (r.cached_tokens as number | null) ?? 0, outputTokens: (r.output_tokens as number | null) ?? 0, contextTokens: num(r.context_tokens) },
  };
}

export function rowToWait(r: Row): Wait {
  const wait: Omit<Wait, "sentence"> = {
    id: r.id as number,
    taskId: r.task_id as number,
    kind: r.kind as WaitKind,
    reason: r.reason as string,
    cause: (r.cause as PersonCause | null) ?? null,
    until: r.until as string,
    forTask: num(r.for_task),
    check: r.check_name ? { name: r.check_name as string, args: json(r.check_args) ?? {} } : null,
    evidence: json<CheckEvidence>(r.evidence),
    decisionId: num(r.decision_id),
    createdAt: r.created_at as string,
    closedAt: text(r.closed_at),
    closedCause: (r.closed_cause as WakeCause | null) ?? null,
    note: text(r.note),
  };
  return { ...wait, sentence: describeWait(wait) };
}

export function rowToDecision(r: Row): Decision {
  const answer = json<Answer>(r.answer);
  const snooze = json<Snooze>(r.snooze);
  return {
    id: r.id as number,
    taskId: r.task_id as number,
    person: r.person as string,
    state: r.closed_at !== null ? (answer ? "answered" : "withdrawn") : answer ? "held" : snooze ? "snoozed" : "open",
    title: r.title as string,
    background: r.background as string,
    details: text(r.details),
    options: json(r.options) ?? [],
    evidence: json(r.evidence),
    premise: json(r.premise),
    until: r.until as string,
    revision: r.revision as number,
    changed: json(r.changed),
    earlier: json(r.earlier),
    snooze,
    answer,
    askedAt: r.asked_at as string,
    closedAt: text(r.closed_at),
  };
}

export function rowToSpace(r: Row, members: string[]): Space {
  return { id: r.id as string, runner: r.runner_id as string, title: r.title as string, owner: text(r.owner), members, dock: r.dock as string, docks: json(r.docks) ?? [], agent: text(r.agent), model: text(r.model), language: text(r.language), worktree: r.worktree === 1, revision: r.revision as number, createdAt: r.created_at as string };
}

export function rowToMessage(r: Row): Message {
  return {
    id: r.id as number,
    taskId: r.task_id as number,
    from: actorOf(r.actor as string),
    text: r.text as string,
    state: r.state as Message["state"],
    wake: r.wake === 1,
    effectiveAt: r.effective_at as string,
    turnId: num(r.turn_id),
    createdAt: r.created_at as string,
    deliveredAt: text(r.delivered_at),
  };
}

export function rowToSession(r: Row, terminal: boolean): Session {
  return {
    id: r.id as number,
    taskId: r.task_id as number,
    adapter: r.adapter as string,
    account: r.account as string,
    model: text(r.model),
    nativeId: text(r.native_id),
    cwd: text(r.cwd),
    heldBy: text(r.held_by),
    lastUsedAt: r.last_used_at as string,
    contextTokens: num(r.context_tokens),
    createdAt: r.created_at as string,
    terminal,
  };
}

export function rowToReference(r: Row): Reference {
  return { kind: r.kind as string, id: r.ref_id as string, url: text(r.url), title: text(r.title), state: text(r.state), details: json(r.details), updatedAt: r.updated_at as string };
}

export function rowToAttachment(r: Row): Attachment {
  return { id: r.id as number, taskId: num(r.task_id), messageId: num(r.message_id), name: r.name as string, mediaType: r.media_type as string, size: r.size as number, by: actorOf(r.actor as string), createdAt: r.created_at as string };
}

/** Nothing depends on what an event says, and one that cannot be read must not hold up those after it. */
function payloadOf(value: string): Record<string, unknown> {
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return { unreadable: value };
  }
}

export function rowToEvent(r: Row): TaskEvent {
  return {
    id: r.id as number,
    taskId: num(r.task_id),
    turnId: num(r.turn_id),
    actor: actorOf(r.actor as string),
    kind: r.kind as string,
    payload: payloadOf(r.payload as string),
    at: r.at as string,
  };
}

export function rowToAutomation(r: Row): Automation {
  return {
    id: r.id as number,
    title: r.title as string,
    trigger: r.trigger as AutomationTrigger,
    schedule: text(r.schedule),
    event: text(r.event),
    webhook: r.secret === null ? null : `${API_PREFIX}/webhooks/${r.id}`,
    timezone: text(r.timezone),
    goal: r.goal as string,
    agent: r.agent as string,
    space: r.space_id as string,
    docks: json(r.docks) ?? [],
    writes: toWrites(json(r.writes) ?? []),
    probe: json<string[]>(r.probe),
    purpose: text(r.purpose),
    scope: text(r.scope),
    remindAfterHours: r.remind_after_hours as number,
    catchUpMinutes: r.catch_up_minutes as number,
    project: text(r.project),
    person: r.person as string,
    enabled: r.enabled === 1,
    error: json(r.error),
    removedAt: text(r.removed_at),
    revision: r.revision as number,
    createdAt: r.created_at as string,
  };
}
