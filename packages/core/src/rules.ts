import { byRule } from "./actors.js";
import type { Engine } from "./engine.js";
import { page, type PageRequest } from "./lists.js";
import { rowToRule, type Row } from "./rows.js";
import { blank } from "./store.js";
import { canonical, describeCheck } from "./waits.js";
import { CommandError, type Action, type Actor, type CheckRef, type Condition, type Decision, type DecisionInput, type NewRule, type Page, type Rule, type RuleDraft, type RulePatch, type RuleUse, type Task } from "./types.js";

/**
 * Standing permissions. A person allows a class of actions on named targets under conditions; when
 * an agent asks for exactly that, the server answers in the name of the rule and keeps what it was
 * based on. Whatever is unknown or outside of it goes to the person. A rule only ever permits.
 *
 * The facts an action states are the agent's word. What has to be certain belongs into the premise
 * of the question, which the server checks itself before the answer takes effect, also a rule's.
 */
export class Rules {
  constructor(private readonly engine: Engine, private readonly never: string[] = []) {}

  /**
   * What `create` would allow, for the person to look at first. `fromDecision` is a question they have
   * answered: whatever is not given is taken from it, as narrow as it was asked.
   */
  draft({ fromDecision, ...input }: NewRule, by: Actor): RuleDraft {
    checkFields(input);
    if (by.kind !== "person") throw new CommandError("forbidden", "only a person can allow something by a rule");
    const given = { ...(fromDecision === undefined ? {} : this.asAnswered(fromDecision, by)), ...defined(input) };
    return { ...this.validate(given, this.engine.spaceFor(given.space, by).id), person: by.id };
  }

  create(input: NewRule, by: Actor): Rule {
    const { engine } = this;
    return engine.tx(() => {
      const rule = this.draft(input, by);
      const id = Number(
        engine.run(
          "insert into rules (title, person, space_id, automation_id, project, task_id, class, targets, conditions, premise, expires_at, max_uses, from_decision, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          rule.title, rule.person, rule.space, rule.for.automation, rule.for.project, rule.for.task, rule.class, JSON.stringify(rule.targets), JSON.stringify(rule.conditions), rule.premise && JSON.stringify(rule.premise), rule.expiresAt, rule.maxUses, input.fromDecision ?? null, engine.stamp(),
        ).lastInsertRowid,
      );
      engine.emit(rule.for.task, null, by, "rule.changed", { space: rule.space, change: "created", rule: this.get(id) });
      return this.get(id);
    });
  }

  /** The rule that would have given this answer: same class, same targets, same facts, same premise, same origin. */
  private asAnswered(decisionId: number, by: Actor): NewRule {
    const { engine } = this;
    const d = engine.getDecision(decisionId);
    if (!d.action) throw new CommandError("invalid_input", `decision ${d.id} names no action, so there is nothing a rule could allow`);
    if (d.state === "held") throw new CommandError("invalid_state", `the answer to decision ${d.id} has not taken effect yet`);
    if (d.answer?.by.kind !== by.kind || d.answer.by.id !== by.id) throw new CommandError("forbidden", `you have not answered decision ${d.id}, so no rule of yours can come from it`);
    if (d.answer.option !== d.action.option) throw new CommandError("invalid_state", `decision ${d.id} was not answered with the option that allows its action`);
    const task = engine.getTask(d.taskId);
    return {
      space: task.space,
      title: d.rule ?? `${d.action.class}: ${d.action.targets.join(", ")}`,
      for: task.automationId !== null ? { automation: task.automationId } : task.project !== null ? { project: task.project } : { task: task.id },
      class: d.action.class,
      targets: d.action.targets.map(literally),
      conditions: d.action.facts,
      premise: d.premise,
    };
  }

  /** Changes a rule. `revision` is the one the edit was based on. */
  update(id: number, patch: RulePatch, by: Actor): Rule {
    return this.change(id, by, "updated", (current) => {
      this.sameRevision(current, patch.revision);
      const { revision: _revision, ...fields } = patch;
      checkFields(fields);
      const { fromDecision: _, ...rule } = current;
      const r = this.validate({ ...rule, ...defined(patch) }, current.space);
      this.engine.run(
        "update rules set title = ?, automation_id = ?, project = ?, task_id = ?, class = ?, targets = ?, conditions = ?, premise = ?, expires_at = ?, max_uses = ? where id = ?",
        r.title, r.for.automation, r.for.project, r.for.task, r.class, JSON.stringify(r.targets), JSON.stringify(r.conditions), r.premise && JSON.stringify(r.premise), r.expiresAt, r.maxUses, id,
      );
    });
  }

  /** `pause` can be undone with `activate`, which names the revision it is about: it must not undo a later pause. `revoke` is for good. */
  setState(id: number, command: "pause" | "activate" | "revoke", by: Actor, revision?: number): Rule {
    return this.change(id, by, command, (current) => {
      if (command === "activate") this.sameRevision(current, revision);
      this.engine.run("update rules set state = ? where id = ?", { pause: "paused", activate: "active", revoke: "revoked" }[command], id);
    });
  }

  private sameRevision(rule: Rule, seen: number | undefined): void {
    if (seen !== rule.revision) throw new CommandError("conflict", `rule ${rule.id} was changed meanwhile (it is at revision ${rule.revision}); load it again`);
  }

  /** A rule speaks for one person, so nobody else changes it. */
  private change(id: number, by: Actor, what: string, command: (current: Rule) => void): Rule {
    const { engine } = this;
    return engine.tx(() => {
      const current = this.get(id);
      if (by.kind !== "person" || by.id !== current.person) throw new CommandError("forbidden", `rule ${id} was given by ${current.person}, who alone can change it`);
      if (current.state === "revoked") throw new CommandError("invalid_state", `rule ${id} has been revoked; allow it anew if you want it back`);
      command(current);
      engine.run("update rules set revision = revision + 1 where id = ?", id);
      engine.emit(current.for.task, null, by, "rule.changed", { space: current.space, change: what, rule: this.get(id) });
      return this.get(id);
    });
  }

  private validate(input: NewRule, space: string): Omit<RuleDraft, "person"> {
    const fail = (message: string): never => {
      throw new CommandError("invalid_input", message);
    };
    const action = normalizeAction({ class: input.class ?? "", targets: input.targets ?? [] }, null);
    if (this.never.includes(action.class)) fail(`"${action.class}" never goes by rule here (neverByRule in the configuration)`);
    const scope = { automation: input.for?.automation ?? null, project: input.for?.project ?? null, task: input.for?.task ?? null };
    if (!input.for) fail("say what the rule is for: an automation, a project, a task, or {} for everything");
    for (const [table, id, there] of [["tasks", scope.task, ""], ["automations", scope.automation, " and removed_at is null"]] as const) {
      if (id !== null && !this.engine.one(`select 1 from ${table} where id = ? and space_id = ?${there}`, id, space)) fail(`${table.slice(0, -1)} ${id} does not exist in the space "${space}"`);
    }
    for (const key of Object.keys(input.for!)) if (!(key in scope)) fail(`a rule is not for a "${key}"; it is for an automation, a project or a task`);
    const conditions: unknown = input.conditions ?? {};
    if (typeof conditions !== "object" || Array.isArray(conditions)) fail("conditions must name facts, each with what it has to be");
    for (const [fact, condition] of Object.entries(conditions as object)) checkCondition(fact, condition, fail);
    if (input.premise != null && blank(input.premise.name)) fail("a premise needs the name of a check");
    if (input.maxUses != null && (!Number.isInteger(input.maxUses) || input.maxUses < 1)) fail("maxUses must be a whole number, 1 or more");
    return {
      title: input.title?.trim() || `${action.class}: ${action.targets.join(", ")}`,
      space,
      for: scope,
      class: action.class,
      targets: action.targets,
      conditions: input.conditions ?? {},
      premise: input.premise ? { name: input.premise.name, args: input.premise.args ?? {} } : null,
      expiresAt: input.expiresAt == null ? null : this.engine.future(input.expiresAt),
      maxUses: input.maxUses ?? null,
    };
  }

  get(id: number): Rule {
    const row = this.engine.one(SELECT + " where r.id = ?", id);
    if (!row) throw new CommandError("not_found", `rule ${id} does not exist`);
    return this.toRule(row);
  }

  private toRule(row: Row): Rule {
    return rowToRule(row, this.engine.stamp());
  }

  /** What a rule has allowed, newest first. */
  uses(id: number, request: PageRequest = { limit: 20 }): Page<RuleUse> {
    const row = (r: Row): RuleUse => ({
      id: r.id as number,
      decisionId: r.decision_id as number,
      taskId: r.task_id as number,
      question: r.question as string,
      action: JSON.parse(r.action as string) as Action,
      at: r.at as string,
    });
    return page(this.engine, { select: "select u.*, d.action, d.title question from rule_uses u join decisions d on d.id = u.decision_id", where: [["u.rule_id = ?", id]], order: ["u.id"], row }, request);
  }

  /**
   * The rule that allows what a question asks for. Without one: why the rules that come close do not
   * apply, for the person who has to answer now.
   */
  match(d: Decision): { rule: Rule } | { rule: null; note: string | null } {
    const { action } = d;
    if (!action) return { rule: null, note: null };
    if (this.never.includes(action.class)) return { rule: null, note: `"${action.class}" never goes by rule` };
    const task = this.engine.getTask(d.taskId);
    const near = this.engine.all(SELECT + " where r.class = ? and r.person = ? and r.state != 'revoked' order by r.id", action.class, d.person).map((r) => this.toRule(r));
    const notes: string[] = [];
    for (const rule of near.filter((r) => this.isFor(r, task))) {
      const obstacle = whyNot(rule, action, d.premise);
      if (obstacle === null) return { rule };
      notes.push(`rule ${rule.id} (${rule.title}) does not apply: ${obstacle}`);
    }
    return { rule: null, note: notes.join("; ") || null };
  }

  private isFor({ space, for: scope }: Rule, task: Task): boolean {
    if (space !== task.space) return false;
    if (scope.automation !== null && scope.automation !== task.automationId) return false;
    if (scope.project !== null && scope.project !== task.project) return false;
    if (scope.task === null) return true;
    for (let t: Task | null = task; t; t = t.parentId === null ? null : this.engine.getTask(t.parentId)) if (t.id === scope.task) return true;
    return false;
  }

  /**
   * What keeps a rule's answer from taking effect, although the rule applied when it was given: the
   * premise took a while to check, and the rule may have been revoked, changed or run out since.
   */
  obstacle(id: number, d: Decision): string | null {
    // Its own use is already counted and does not stand in its way.
    const row = this.engine.one("select r.*, (select count(*) from rule_uses u where u.rule_id = r.id and u.decision_id != ?) uses, null last_used_at from rules r where r.id = ?", d.id, id)!;
    const rule = this.toRule(row);
    const why =
      (this.never.includes(d.action!.class) ? `"${d.action!.class}" never goes by rule` : null) ??
      whyNot(rule, d.action!, d.premise) ??
      (rule.person !== d.person ? "the question is for somebody else" : this.isFor(rule, this.engine.getTask(d.taskId)) ? null : "it is for something else");
    return why && `rule ${rule.id} (${rule.title}) does not apply any more: ${why}`;
  }

  /** An automation is gone, and with it what its tasks were allowed. */
  revokeFor(automationId: number): void {
    this.engine.run("update rules set state = 'revoked', revision = revision + 1 where automation_id = ?", automationId);
  }

  /** Records that a rule has answered a question. A use counts from here on, so that two questions cannot share the last one. */
  use(rule: Rule, d: Decision): void {
    this.engine.run("insert into rule_uses (rule_id, decision_id, task_id, at) values (?, ?, ?, ?)", rule.id, d.id, d.taskId, this.engine.stamp());
    this.engine.emit(d.taskId, null, byRule(rule.id), "rule.used", { ruleId: rule.id, decisionId: d.id, action: d.action, person: rule.person });
  }

  /** Its answer came to nothing. */
  unuse(decisionId: number): void {
    this.engine.run("delete from rule_uses where decision_id = ?", decisionId);
  }
}

const SELECT = "select r.*, (select count(*) from rule_uses u where u.rule_id = r.id) uses, (select max(at) from rule_uses u where u.rule_id = r.id) last_used_at from rules r";

const FIELDS = ["space", "title", "for", "class", "targets", "conditions", "premise", "expiresAt", "maxUses"];

/** A field nobody knows was meant to say something, most likely what the rule does not allow. */
function checkFields(input: object): void {
  const unknown = Object.keys(input).find((key) => !FIELDS.includes(key));
  if (unknown) throw new CommandError("invalid_input", `a rule has no "${unknown}"; it has ${FIELDS.join(", ")}`);
}

const isValue = (value: unknown): boolean => typeof value === "string" || typeof value === "boolean" || Number.isFinite(value);

function checkCondition(fact: string, condition: unknown, fail: (message: string) => never): void {
  if (isValue(condition)) return;
  const { atLeast, atMost, oneOf, ...others } = (typeof condition === "object" && condition !== null ? condition : {}) as Record<string, unknown>;
  if (Object.keys(others).length || (atLeast === undefined && atMost === undefined && oneOf === undefined)) fail(`the condition on "${fact}" must be a value, or atLeast, atMost or oneOf`);
  for (const [name, bound] of Object.entries({ atLeast, atMost })) if (bound !== undefined && !Number.isFinite(bound)) fail(`the condition on "${fact}": ${name} must be a number`);
  if (oneOf !== undefined && (!Array.isArray(oneOf) || !oneOf.length || !oneOf.every(isValue))) fail(`the condition on "${fact}": oneOf must be a list of values`);
  if ((atLeast as number) > (atMost as number)) fail(`the condition on "${fact}" can never be met: "${fact}" can never be at least ${atLeast} and at most ${atMost}`);
}

const defined = <T extends object>(value: T): Partial<T> => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;

/** A pattern that matches this text only. */
const literally = (text: string): string => text.replace(/[\\*]/g, "\\$&");

/** `*` stands for any text, a backslash takes the meaning of the character after it; everything else has to be the same. */
const matches = (pattern: string, target: string): boolean =>
  new RegExp(`^${pattern.replace(/\\?[^]/g, (part) => (part === "*" ? ".*" : part.slice(-1).replace(/[^\w\s]/, "\\$&")))}$`, "s").test(target);

/** What keeps a rule from allowing an action, or null if nothing does. */
function whyNot(rule: Rule, action: Action, premise: CheckRef | null): string | null {
  if (rule.state !== "active") return `it is ${rule.state.replace("_", " ")}`;
  const outside = action.targets.find((target) => !rule.targets.some((pattern) => matches(pattern, target)));
  if (outside !== undefined) return `${outside} is not among its targets`;
  for (const [fact, condition] of Object.entries(rule.conditions)) {
    const value = action.facts[fact];
    if (value === undefined) return `the fact "${fact}" is unknown`;
    if (!holds(condition, value)) return `"${fact}" is ${value}, not ${describeCondition(condition)}`;
  }
  const wanted = rule.premise;
  if (wanted && (premise?.name !== wanted.name || Object.entries(wanted.args).some(([key, value]) => canonical(premise.args[key]) !== canonical(value)))) return `the question has to name the premise ${describeCheck(wanted)}`;
  return null;
}

function holds(condition: Condition, value: string | number | boolean): boolean {
  if (typeof condition !== "object") return condition === value;
  if (condition.oneOf && !condition.oneOf.includes(value as never)) return false;
  if ((condition.atLeast !== undefined || condition.atMost !== undefined) && typeof value !== "number") return false;
  return (condition.atLeast === undefined || (value as number) >= condition.atLeast) && (condition.atMost === undefined || (value as number) <= condition.atMost);
}

function describeCondition(condition: Condition): string {
  if (typeof condition !== "object") return String(condition);
  return [condition.oneOf && `one of ${condition.oneOf.join(", ")}`, condition.atLeast !== undefined && `at least ${condition.atLeast}`, condition.atMost !== undefined && `at most ${condition.atMost}`].filter(Boolean).join(" and ");
}

/** Checks the action an agent asks for. `options` are those of its question; the action belongs to one of them. */
export function normalizeAction(input: NonNullable<DecisionInput["action"]>, options: Decision["options"] | null): Action {
  const fail = (message: string): never => {
    throw new CommandError("invalid_input", message);
  };
  if (blank(input.class)) fail('an action needs a class, such as "merge"');
  if (!Array.isArray(input.targets) || !input.targets.length || input.targets.some(blank)) fail("an action needs at least one target, such as a repository or a server");
  for (const [fact, value] of Object.entries(input.facts ?? {})) if (!["string", "number", "boolean"].includes(typeof value)) fail(`the fact "${fact}" must be a text, a number, true or false`);
  const option = input.option ?? options?.find((o) => o.recommended)?.id;
  if (options && !options.some((o) => o.id === option)) fail("a question about an action needs options, and the action belongs to one of them");
  return { class: input.class.trim(), targets: input.targets.map((t) => t.trim()), facts: input.facts ?? {}, option: option ?? "" };
}
