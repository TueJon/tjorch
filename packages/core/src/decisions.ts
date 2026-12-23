import { byRule, TJORCH } from "./actors.js";
import type { Engine } from "./engine.js";
import { normalizeEvidence } from "./evidence.js";
import { finished, NEEDS_PERSON } from "./records.js";
import { rowToDecision } from "./rows.js";
import { normalizeAction } from "./rules.js";
import { blank } from "./store.js";
import { CommandError, type Actor, type Answer, type AnswerInput, type AnswerRef, type AnswerResult, type CheckRef, type Decision, type DecisionInput, type DecisionOption, type Snooze, type SnoozeInput, type TakeBackResult, type Wait } from "./types.js";

/** The parts of a decision its asker writes. */
type Question = Pick<Decision, "question" | "done" | "effect" | "risk" | "options" | "action" | "rule" | "group" | "evidence" | "premise"> & { until?: string };

/** How often an unanswerable premise is tried before the question goes back to the person. */
const PREMISE_TRIES = 5;

/**
 * Questions to people. An answer first is held: until it takes effect the person can take it back,
 * and only at that moment its premise is checked and the task goes on.
 */
export class Decisions {
  /** How often the premise of an answer could not be checked, per decision. */
  private tries = new Map<number, { revision: number; count: number }>();

  constructor(private readonly engine: Engine, private readonly limits: { holdSeconds: number; holdLimitSeconds: number; personWaitHours: number }) {}

  /** Opens a question of a task. Called when the turn that asked it has ended. */
  ask(taskId: number, q: Question, by: Actor): void {
    const { engine } = this;
    const { person } = engine.getTask(taskId);
    const until = q.until ?? engine.hoursFromNow(this.limits.personWaitHours);
    const id = Number(
      engine.run(
        "insert into decisions (task_id, person, question, done, effect, risk, options, action, rule, group_key, evidence, premise, until, asked_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        taskId, person, q.question, q.done, q.effect, json(q.risk), JSON.stringify(q.options), json(q.action), q.rule, this.groupIfOverBudget(taskId, q.group), json(q.evidence), json(q.premise), until, engine.stamp(),
      ).lastInsertRowid,
    );
    engine.park(taskId, { kind: "decision", reason: q.question, until, decisionId: id }, by);
    const { rule, ...none } = engine.rules.match(engine.getDecision(id));
    if (rule) {
      // Nobody is asked. The rule's answer takes the same way as a person's, premise included.
      const d = engine.getDecision(id);
      engine.rules.use(rule, d);
      this.hold(d, { option: d.action!.option, text: null, reject: false, by: byRule(rule.id) }, 0);
      return void this.applyDue();
    }
    if ("note" in none && none.note) engine.run("update decisions set rule_note = ? where id = ?", none.note, id);
    engine.emit(taskId, null, by, "decision.asked", { decision: this.forEvent(id) });
  }

  /** A decision as events carry it: whoever hears of it later still knows what it was about. The evidence is too large for that. */
  private forEvent(id: number): Omit<Decision, "evidence"> {
    const { evidence: _, ...decision } = this.engine.getDecision(id);
    return decision;
  }

  /**
   * Answers one or many decisions. Each item names the revision the person saw and gets its own
   * result; an item that cannot apply changes nothing and does not stop the others. The answers take
   * effect together after `holdSeconds`.
   */
  answer(items: AnswerInput[], by: Actor, holdSeconds = this.limits.holdSeconds): AnswerResult[] {
    const { engine } = this;
    if (!(holdSeconds >= 0 && holdSeconds <= this.limits.holdLimitSeconds)) throw new CommandError("invalid_input", `holdSeconds must be between 0 and ${this.limits.holdLimitSeconds}`);
    return engine.tx(() => {
      // A malformed batch is refused as a whole, before anything is applied. An option is only looked
      // up where the answer can still apply; for a revised decision the result is `changed`, not an error.
      for (const item of items) {
        const d = engine.getDecision(Number(item.decision));
        this.mayDecide(d, by);
        if (blank(item.option) && blank(item.text) && item.reject !== true) throw new CommandError("invalid_input", `decision ${d.id}: an answer needs an option, a text or a rejection`);
        if (!blank(item.option) && item.reject) throw new CommandError("invalid_input", `decision ${d.id}: a rejection chooses no option`);
        const applies = d.closedAt === null && d.revision === Number(item.revision);
        if (applies && !blank(item.option) && !d.options.some((o) => o.id === item.option)) {
          throw new CommandError("invalid_input", `decision ${d.id} has no option "${item.option}"; options: ${d.options.map((o) => o.id).join(", ") || "none, answer with a text"}`);
        }
      }
      const results = items.map((item): AnswerResult => {
        const d = engine.getDecision(Number(item.decision)); // read again: an earlier item of this batch may have answered it
        if (d.answer) return { decision: d.id, result: "already_answered", current: d };
        if (d.closedAt !== null || d.revision !== Number(item.revision)) return { decision: d.id, result: "changed", current: d };
        this.hold(d, { option: blank(item.option) ? null : item.option, text: blank(item.text) ? null : item.text.trim(), reject: item.reject === true, by }, holdSeconds);
        return { decision: d.id, result: "answered", current: d };
      });
      this.applyDue();
      return results.map((r) => ({ ...r, current: engine.getDecision(r.decision) }));
    });
  }

  /**
   * Only the person a question is addressed to decides about it. Somebody else can after it has been
   * handed to them; a program that passes an answer on acts as the person it has verified.
   */
  private mayDecide(d: Decision, by: Actor): void {
    if (by.kind !== "person" || by.id !== d.person) throw new CommandError("forbidden", `decision ${d.id} is addressed to ${d.person}, who alone can decide about it or hand it to somebody else`);
  }

  private hold(d: Decision, given: Omit<Answer, "at" | "effectiveAt">, seconds: number): void {
    const at = this.engine.now();
    const answer: Answer = { ...given, at: at.toISOString(), effectiveAt: new Date(at.getTime() + seconds * 1000).toISOString() };
    this.engine.run("update decisions set answer = ?, effective_at = ?, snooze = null where id = ?", JSON.stringify(answer), answer.effectiveAt, d.id);
    this.engine.emit(d.taskId, null, given.by, "decision.held", { decisionId: d.id, answer });
  }

  /** Takes answers back that have not taken effect. Only who gave an answer can do that; a rule's is taken back by the person it speaks for. */
  takeBack(answers: AnswerRef[], by: Actor): TakeBackResult[] {
    const { engine } = this;
    return engine.tx(() =>
      answers.map(({ decision, revision }): TakeBackResult => {
        const d = engine.getDecision(Number(decision));
        if (!d.answer) return { decision: d.id, result: "not_answered", current: d };
        if (d.revision !== Number(revision)) return { decision: d.id, result: "changed", current: d };
        if (d.closedAt !== null) return { decision: d.id, result: "too_late", current: d };
        if (d.answer.by.kind === "rule" && by.kind === "person" && by.id === d.person) {
          this.giveBack(d, null, `${by.id} took the answer of rule ${d.answer.by.id} back`);
          return { decision: d.id, result: "taken_back", current: engine.getDecision(d.id) };
        }
        if (d.answer.by.kind !== by.kind || d.answer.by.id !== by.id) throw new CommandError("forbidden", `decision ${d.id} was answered by ${d.answer.by.id}, who alone can take that back`);
        engine.run("update decisions set answer = null, effective_at = null, revision = revision + 1 where id = ?", d.id);
        engine.emit(d.taskId, null, by, "decision.taken_back", { decisionId: d.id });
        return { decision: d.id, result: "taken_back", current: engine.getDecision(d.id) };
      }),
    );
  }

  /** Lets the answers take effect whose hold is over. Those with a premise wait until that has been checked. */
  applyDue(): number {
    const due = this.engine.all("select * from decisions where closed_at is null and effective_at <= ? and premise is null order by id", this.engine.stamp()).map(rowToDecision);
    due.forEach((d) => this.apply(d));
    return due.length;
  }

  private apply(d: Decision, evidence?: unknown): void {
    const { engine } = this;
    const answer = d.answer!;
    const obstacle = answer.by.kind === "rule" ? engine.rules.obstacle(Number(answer.by.id), d) : null;
    if (obstacle) return this.giveBack(d, null, obstacle);
    engine.run("update decisions set closed_at = ? where id = ?", engine.stamp(), d.id);
    engine.emit(d.taskId, null, answer.by, "decision.answered", { decisionId: d.id, answer, ...(evidence === undefined ? {} : { evidence }) });
    if (answer.reject) engine.finish(d.taskId, { state: "closed", cause: "rejected", by: answer.by, reason: answer.text ?? `rejected: ${d.question}` });
    else engine.wake(engine.activeWait(d.taskId)!, answer.by, "answered");
  }

  /** Answers whose hold is over and whose premise has to be checked now. */
  duePremises(): Array<AnswerRef & { check: CheckRef }> {
    return this.engine
      .all("select * from decisions where closed_at is null and effective_at <= ? and premise is not null order by id", this.engine.stamp())
      .map(rowToDecision)
      .map((d) => ({ decision: d.id, check: d.premise!, revision: d.revision }));
  }

  /**
   * What the check of a premise said. True: the answer takes effect. False: nothing is sent and the
   * question comes back as changed. A check that fails says neither; after a few tries the question
   * comes back as well, because an answer must not hang unseen.
   */
  recordPremise(asked: AnswerRef, result: { done: boolean; evidence?: unknown; error?: string }): void {
    const { engine } = this;
    engine.tx(() => {
      const d = engine.getDecision(asked.decision);
      if (d.closedAt !== null || !d.answer || d.revision !== asked.revision) return; // taken back or withdrawn while the check ran
      if (result.done) return this.apply(d, result.evidence ?? null);
      const before = this.tries.get(d.id);
      const tries = (before?.revision === d.revision ? before.count : 0) + 1;
      if (result.error !== undefined && tries < PREMISE_TRIES) return void this.tries.set(d.id, { revision: d.revision, count: tries });
      this.tries.delete(d.id);
      this.giveBack(d, { at: engine.stamp(), evidence: result.error !== undefined ? { error: result.error } : (result.evidence ?? null), answer: d.answer }, d.ruleNote);
    });
  }

  /** The answer does not take effect; the question lies with the person again, or for the first time when a rule had answered it. */
  private giveBack(d: Decision, changed: Decision["changed"], ruleNote: string | null): void {
    const byRule = d.answer!.by.kind === "rule";
    if (byRule) this.engine.rules.unuse(d.id);
    this.engine.run("update decisions set answer = null, effective_at = null, changed = ?, rule_note = ?, revision = revision + 1 where id = ?", json(changed), ruleNote, d.id);
    this.engine.emit(d.taskId, null, TJORCH, byRule ? "decision.asked" : "decision.changed", { decision: this.forEvent(d.id) });
  }

  /**
   * Changes a question that has no answer yet, or hands it to another person. Answers to the earlier
   * revision come back as `changed`. A service may say that what a question is about has moved on; to
   * whom it is addressed is up to that person, or to the operator when they are not there.
   */
  revise(id: number, patch: Partial<DecisionInput> & { person?: string }, by: Actor): Decision {
    const { engine } = this;
    return engine.tx(() => {
      const d = engine.getDecision(id);
      const { person, ...question } = given(patch);
      const isOperator = by.kind === "person" && by.id === engine.operator;
      if (person !== undefined && person !== d.person && !isOperator) this.mayDecide(d, by);
      if (Object.keys(question).length && by.kind !== "service") this.mayDecide(d, by);
      if (d.closedAt !== null) throw new CommandError("invalid_state", `decision ${id} is no longer open`);
      if (d.answer) throw new CommandError("invalid_state", `decision ${id} has just been answered`);
      const q = normalizeQuestion({ ...d, ...given(patch) });
      if (patch.person !== undefined && blank(patch.person)) throw new CommandError("invalid_input", "person must not be empty");
      if (person !== undefined) engine.spaces.member(engine.spaces.get(engine.getTask(d.taskId).space), person.trim());
      engine.run(
        "update decisions set person = ?, question = ?, done = ?, effect = ?, risk = ?, options = ?, action = ?, rule = ?, group_key = ?, evidence = ?, premise = ?, until = ?, revision = revision + 1 where id = ?",
        patch.person?.trim() ?? d.person, q.question, q.done, q.effect, json(q.risk), JSON.stringify(q.options), json(q.action), q.rule, q.group, json(q.evidence), json(q.premise), q.until ?? d.until, id,
      );
      engine.run("update waits set reason = ?, until = ? where decision_id = ?", q.question, q.until ?? d.until, id);
      engine.emit(d.taskId, null, by, "decision.revised", { decision: this.forEvent(id) });
      return engine.getDecision(id);
    });
  }

  /** Closes a task's question without an answer: its session was taken over, or the task was closed. */
  withdraw(taskId: number, by: Actor, why: string): void {
    const d = this.engine.activeDecision(taskId);
    if (!d) return;
    if (d.answer?.by.kind === "rule") this.engine.rules.unuse(d.id);
    this.engine.run("update decisions set closed_at = ?, answer = null, effective_at = null where id = ?", this.engine.stamp(), d.id);
    this.engine.emit(taskId, null, by, "decision.withdrawn", { decisionId: d.id, why });
  }

  /** Puts questions off until a time, or until something has happened, whichever comes first. */
  snooze(ids: number[], input: SnoozeInput, by: Actor): Decision[] {
    const { engine } = this;
    return engine.tx(() => {
      ids.forEach((id) => this.mayDecide(engine.getDecision(Number(id)), by));
      if (input.forTask === undefined && !input.check && input.until === undefined) throw new CommandError("invalid_input", "put a question off until a time, a task or a check");
      if (input.forTask !== undefined && finished(engine.getTask(input.forTask))) throw new CommandError("invalid_input", `task ${input.forTask} is already finished`);
      const until = input.until === undefined ? engine.hoursFromNow(this.limits.personWaitHours) : engine.future(input.until);
      const check = input.check ? engine.checkRef(input.check) : null;
      const reason = !blank(input.reason) ? input.reason.trim() : input.forTask !== undefined ? `until task ${input.forTask} is finished` : check ? `until ${check.name} is true` : `until ${until}`;
      const snooze: Snooze = { until, forTask: input.forTask ?? null, check, reason, by, at: engine.stamp() };
      return ids.map((id) => {
        const d = engine.getDecision(Number(id));
        if (d.closedAt !== null || d.answer) throw new CommandError("invalid_state", `decision ${d.id} has already been answered or withdrawn`);
        engine.run("update decisions set snooze = ? where id = ?", JSON.stringify(snooze), d.id);
        // The person knows of the question; it must not run out while it is put off.
        if (until >= d.until) {
          const later = new Date(Date.parse(until) + this.limits.personWaitHours * 3_600_000).toISOString();
          engine.run("update decisions set until = ? where id = ?", later, d.id);
          engine.run("update waits set until = ? where decision_id = ?", later, d.id);
        }
        engine.emit(d.taskId, null, by, "decision.snoozed", { decisionId: d.id, snooze });
        return engine.getDecision(d.id);
      });
    });
  }

  /** Brings a question back that was put off: the person wants it now, or what they waited for has come. */
  unsnooze(id: number, by: Actor, why: string): Decision {
    return this.engine.tx(() => {
      const d = this.engine.getDecision(id);
      if (by !== TJORCH) this.mayDecide(d, by);
      if (d.state === "snoozed") {
        this.engine.run("update decisions set snooze = null where id = ?", id);
        this.engine.emit(d.taskId, null, by, "decision.returned", { decisionId: id, why });
      }
      return this.engine.getDecision(id);
    });
  }

  settleSnoozes(): void {
    const { engine } = this;
    for (const d of engine.all("select * from decisions where closed_at is null and answer is null and snooze is not null").map(rowToDecision)) {
      const { until, forTask, at } = d.snooze!;
      if (until <= engine.stamp()) this.unsnooze(d.id, TJORCH, "the time has come");
      else if (forTask !== null) {
        const task = engine.getTask(forTask);
        const wait = engine.activeWait(forTask);
        if (finished(task)) this.unsnooze(d.id, TJORCH, `task ${forTask} is ${task.state}`);
        else if (wait && NEEDS_PERSON.includes(wait.kind) && wait.createdAt > at) this.unsnooze(d.id, TJORCH, `task ${forTask} needs a person itself`);
      }
    }
  }

  /**
   * An automation that has used up its questions for the month still asks: nothing is answered or
   * hidden. Its further questions share one group per day, so they reach the person as one.
   */
  private groupIfOverBudget(taskId: number, group: string | null): string | null {
    const task = this.engine.getTask(taskId);
    if (task.automationId === null || task.urgent) return group;
    const limit = this.engine.one("select questions_per_month n from automations where id = ?", task.automationId)?.n as number | null | undefined;
    if (limit === null || limit === undefined) return group;
    return this.askedThisMonth(task.automationId) < limit ? group : `automation:${task.automationId}:${this.engine.stamp().slice(0, 10)}`;
  }

  /** Questions the tasks of an automation have asked in the current month (UTC). */
  askedThisMonth(automationId: number): number {
    return this.engine.one("select count(*) n from decisions d join tasks t on t.id = d.task_id where t.automation_id = ? and d.asked_at >= ?", automationId, `${this.engine.stamp().slice(0, 7)}-01`)!.n as number;
  }

  /** How the agent is told what became of its question. */
  outcome(wait: Wait): { question: string; answer: string; by: Actor } | null {
    const d = wait.decisionId === null ? null : this.engine.getDecision(wait.decisionId);
    if (!d?.answer) return null;
    const label = d.options.find((o) => o.id === d.answer!.option)?.label;
    return { question: d.question, answer: [label, d.answer.text].filter(Boolean).join(" — "), by: d.answer.by };
  }
}

const json = (value: unknown): string | null => (value === null || value === undefined ? null : JSON.stringify(value));
const given = <T extends object>(patch: T): Partial<T> => Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as Partial<T>;

/** Checks a question an agent or plugin wrote and gives it its stored shape. */
export function normalizeQuestion(input: DecisionInput): Question {
  if (blank(input?.question)) throw new CommandError("invalid_input", "question must not be empty");
  const options: DecisionOption[] = (input.options ?? []).map((option, i) => ({ id: blank(option.id) ? String(i + 1) : option.id.trim(), label: option.label?.trim() ?? "", recommended: option.recommended === true }));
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
    action: input.action ? normalizeAction(input.action, options) : null,
    rule: text(input.rule),
    group: text(input.group),
    evidence: input.evidence ? normalizeEvidence(input.evidence) : null,
    premise: input.premise ? { name: input.premise.name, args: input.premise.args ?? {} } : null,
    ...(input.until ? { until: input.until } : {}),
  };
}
