// Maps SQLite rows to the records in @tjorch/client. The only place that knows column names of results.
import { API_PREFIX } from "@tjorch/client";
import type { Answer, Attachment, Automation, AutomationTrigger, CheckEvidence, Decision, Ending, Failure, Message, Reference, Rule, Session, Space, Task, TaskEvent, Turn, Snooze, TurnExit, Wait, WaitKind, WakeCause } from "./types.js";
import { actorOf } from "./actors.js";
import { describeWait } from "./waits.js";

export type Row = Record<string, unknown>;

const json = <T>(value: unknown): T | null => (typeof value === "string" ? (JSON.parse(value) as T) : null);
const text = (value: unknown): string | null => (value as string | null) ?? null;
const num = (value: unknown): number | null => (value as number | null) ?? null;

export function rowToTask(r: Row): Task {
  return {
    id: r.id as number,
    title: r.title as string,
    goal: r.goal as string,
    space: r.space_id as string,
    dock: r.dock as string,
    docks: json(r.docks) ?? [],
    writes: json(r.writes) ?? [],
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

/** The evidence of a question is on the decision; a list of turns must not carry it along. */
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
    reminder: r.reminder === 1,
    stopRequested: r.stop_requested === 1,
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
    question: r.question as string,
    done: text(r.done),
    effect: text(r.effect),
    risk: json(r.risk),
    options: json(r.options) ?? [],
    action: json(r.action),
    ruleNote: text(r.rule_note),
    rule: text(r.rule),
    group: text(r.group_key),
    evidence: json(r.evidence),
    premise: json(r.premise),
    until: r.until as string,
    revision: r.revision as number,
    changed: json(r.changed),
    snooze,
    answer,
    askedAt: r.asked_at as string,
    closedAt: text(r.closed_at),
  };
}

/** `now` decides whether a limit of the rule has been reached. */
export function rowToRule(r: Row, now: string): Rule {
  const [expiresAt, maxUses, uses] = [text(r.expires_at), num(r.max_uses), r.uses as number];
  const state = r.state as Rule["state"];
  return {
    id: r.id as number,
    title: r.title as string,
    person: r.person as string,
    space: r.space_id as string,
    state: state !== "active" ? state : expiresAt !== null && expiresAt <= now ? "expired" : maxUses !== null && uses >= maxUses ? "used_up" : "active",
    for: { automation: num(r.automation_id), project: text(r.project), task: num(r.task_id) },
    class: r.class as string,
    targets: json(r.targets) ?? [],
    conditions: json(r.conditions) ?? {},
    premise: json(r.premise),
    expiresAt,
    maxUses,
    uses,
    lastUsedAt: text(r.last_used_at),
    fromDecision: num(r.from_decision),
    revision: r.revision as number,
    createdAt: r.created_at as string,
  };
}

export function rowToSpace(r: Row, members: string[]): Space {
  return { id: r.id as string, title: r.title as string, owner: text(r.owner), members, dock: r.dock as string, docks: json(r.docks) ?? [], agent: text(r.agent), model: text(r.model), language: text(r.language), revision: r.revision as number, createdAt: r.created_at as string };
}

export function rowToMessage(r: Row): Message {
  return {
    id: r.id as number,
    taskId: r.task_id as number,
    from: actorOf(r.actor as string),
    text: r.text as string,
    state: r.state as Message["state"],
    effectiveAt: r.effective_at as string,
    turnId: num(r.turn_id),
    createdAt: r.created_at as string,
    deliveredAt: text(r.delivered_at),
  };
}

export function rowToSession(r: Row): Session {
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
    terminal: r.terminal_marker !== null,
  };
}

export function rowToReference(r: Row): Reference {
  return { kind: r.kind as string, id: r.ref_id as string, url: text(r.url), title: text(r.title), state: text(r.state), updatedAt: r.updated_at as string };
}

export function rowToAttachment(r: Row): Attachment {
  return { id: r.id as number, taskId: r.task_id as number, messageId: num(r.message_id), name: r.name as string, mediaType: r.media_type as string, size: r.size as number, by: actorOf(r.actor as string), createdAt: r.created_at as string };
}

export function rowToEvent(r: Row): TaskEvent {
  return {
    id: r.id as number,
    taskId: num(r.task_id),
    turnId: num(r.turn_id),
    actor: actorOf(r.actor as string),
    kind: r.kind as string,
    payload: json(r.payload) ?? {},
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
    writes: json(r.writes) ?? [],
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
