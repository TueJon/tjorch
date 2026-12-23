import { createInterface } from "node:readline/promises";
import type { Condition, NewRule, RuleDraft, RuleResponse } from "@tjorch/client";
import { belongs, client, inTurn, needCount, needId, out, parseTime, readArgs, readOptions, UsageError } from "./context.js";

/** `ci=green`, `files<=10`, `score>=0.9`, `branch=main|next`. */
function readCondition(text: string): [string, Condition] {
  const match = /^([\w.-]+)(<=|>=|=)(.+)$/.exec(text);
  if (!match) throw new UsageError(`cannot read the condition "${text}"; write fact=value, fact=one|other, fact<=number or fact>=number`);
  const [, fact, operator, rest] = match as unknown as [string, string, string, string];
  if (operator !== "=") {
    if (!/^-?\d+(\.\d+)?$/.test(rest)) throw new UsageError(`cannot read the condition "${text}": "${rest}" is not a number`);
    return [fact, operator === "<=" ? { atMost: Number(rest) } : { atLeast: Number(rest) }];
  }
  const values = rest.split("|").map((value) => readArgs([`v=${value}`]).v as string | number);
  return [fact, values.length > 1 ? { oneOf: values } : values[0]!];
}

/** All of them, or none: a condition that got lost would allow more than was meant. Only a lower and an upper bound go together. */
function readConditions(texts: string[]): Record<string, Condition> {
  const all: Record<string, Condition> = {};
  for (const [fact, condition] of texts.map(readCondition)) {
    const other = all[fact];
    if (other === undefined) all[fact] = condition;
    else if (typeof other === "object" && typeof condition === "object" && !other.oneOf && !condition.oneOf && !Object.keys(condition).some((bound) => bound in other)) all[fact] = { ...other, ...condition };
    else throw new UsageError(`there are two conditions on "${fact}" that cannot be one`);
  }
  return all;
}

const describeCondition = ([fact, c]: [string, Condition]) => (typeof c !== "object" ? `${fact}=${c}` : [c.oneOf && `${fact}=${c.oneOf.join("|")}`, c.atLeast !== undefined && `${fact}>=${c.atLeast}`, c.atMost !== undefined && `${fact}<=${c.atMost}`].filter(Boolean).join(" "));

const FIELDS = ["class", "target", "if", "automation", "project", "task", "everywhere", "until", "uses", "title", "premise", "arg"] as const;

export async function ruleCommand(command: string, args: string[]): Promise<number> {
  if (inTurn()) throw new UsageError("rules are given by a person, not from inside a turn");
  const { values, positionals } = readOptions(
    "rule",
    command,
    args,
    { from: { type: "string" }, class: { type: "string" }, target: { type: "string", multiple: true }, if: { type: "string", multiple: true }, automation: { type: "string" }, project: { type: "string" }, task: { type: "string" }, everywhere: { type: "boolean" }, until: { type: "string" }, uses: { type: "string" }, title: { type: "string" }, premise: { type: "string" }, arg: { type: "string", multiple: true }, yes: { type: "boolean" } },
    { list: [0], new: [0, "from", "yes", ...FIELDS], update: [1, ...FIELDS], show: [1], pause: [1], activate: [1], revoke: [1] },
  );
  belongs(values, "arg", "premise");
  const api = client();
  const id = () => needId(positionals[0], "a rule id");
  const scoped = values.automation || values.project || values.task || values.everywhere;
  const fields = {
    title: values.title,
    class: values.class,
    targets: values.target,
    conditions: values.if ? readConditions(values.if) : undefined,
    premise: values.premise === undefined ? undefined : values.premise === "none" ? null : { name: values.premise, args: readArgs(values.arg) },
    for: scoped ? { automation: values.automation ? needId(values.automation) : null, project: values.project ?? null, task: values.task ? needId(values.task) : null } : undefined,
    expiresAt: values.until ? parseTime(values.until) : undefined,
    maxUses: needCount(values.uses, "uses"),
  };
  const printScope = (r: RuleDraft) => {
    const scope = [r.for.automation !== null && `automation ${r.for.automation}`, r.for.project !== null && `project ${r.for.project}`, r.for.task !== null && `task ${r.for.task} and what is created from it`].filter(Boolean).join(", ") || "everything";
    out(`  allows:  ${r.class} on ${r.targets.join(", ")}${Object.keys(r.conditions).length ? ` if ${Object.entries(r.conditions).map(describeCondition).join(" and ")}` : ""}`);
    if (r.premise) out(`  premise: ${r.premise.name}${Object.entries(r.premise.args).map(([k, v]) => ` ${k}=${v}`).join("")}`);
    out(`  for:     ${scope}, in the name of ${r.person}`);
    if (r.maxUses || r.expiresAt) out(`  ends:    ${[r.maxUses && `after ${r.maxUses} uses`, r.expiresAt].filter(Boolean).join(" or ")}`);
  };
  const print = ({ rule: r, uses }: RuleResponse) => {
    out(`rule ${r.id} (revision ${r.revision}, ${r.state.replace("_", " ")}): ${r.title}`);
    printScope(r);
    out(`  used:    ${r.uses}${r.maxUses ? ` of ${r.maxUses}` : ""} times${r.lastUsedAt ? `, last ${r.lastUsedAt}` : ""}`);
    for (const u of uses) out(`    ${u.at}  task ${u.taskId}: ${u.action.targets.join(", ")} (${Object.entries(u.action.facts).map(([k, v]) => `${k}=${v}`).join(", ")})`);
  };
  switch (command) {
    case "list": {
      const { items } = await api.rules();
      if (!items.length) out("no rules");
      for (const r of items) out(`${String(r.id).padStart(4)}  ${r.state.padEnd(8)}  ${String(r.uses).padStart(4)} uses  ${r.title}`);
      return 0;
    }
    case "new": {
      const rule: NewRule = { ...fields, fromDecision: values.from ? needId(values.from, "a decision id") : undefined };
      if (values.from && !values.yes) {
        // Most of this rule was written by an agent. Nobody allows it without having seen all of it.
        const { draft } = await api.draftRule(rule);
        out(`This rule would answer from now on, without asking you: ${draft.title}`);
        printScope(draft);
        if (!process.stdin.isTTY) throw new UsageError("nothing has been allowed yet; repeat the command with --yes");
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        const agreed = /^y(es)?$/i.test((await terminal.question("Allow it? [y/N] ")).trim());
        terminal.close();
        if (!agreed) return out("nothing has been allowed"), 1;
      }
      print(await api.createRule(rule));
      return 0;
    }
    case "show":
      print(await api.rule(id()));
      return 0;
    case "update":
      print(await api.updateRule(id(), { ...fields, revision: (await api.rule(id())).rule.revision }));
      return 0;
    case "pause":
    case "activate":
    case "revoke":
      print(await api.ruleCommand(id(), command, (await api.rule(id())).rule.revision));
      return 0;
    default:
      process.stderr.write(`tjorch: unknown command "rule ${command}"\n`);
      return 2;
  }
}
