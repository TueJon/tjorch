import { parseArgs } from "node:util";
import type { Condition, RuleResponse } from "@tjorch/client";
import { client, inTurn, needId, out, parseTime, readArgs, UsageError } from "./context.js";

/** `ci=green`, `files<=10`, `score>=0.9`, `branch=main|next`. */
function readCondition(text: string): [string, Condition] {
  const match = /^([\w.-]+)(<=|>=|=)(.+)$/.exec(text);
  if (!match) throw new UsageError(`cannot read the condition "${text}"; write fact=value, fact=one|other, fact<=number or fact>=number`);
  const [, fact, operator, rest] = match as unknown as [string, string, string, string];
  const values = rest.split("|").map((value) => readArgs([`v=${value}`]).v as string | number);
  return [fact, operator === "<=" ? { atMost: Number(rest) } : operator === ">=" ? { atLeast: Number(rest) } : values.length > 1 ? { oneOf: values } : values[0]!];
}

const describeCondition = ([fact, c]: [string, Condition]) => (typeof c !== "object" ? `${fact}=${c}` : [c.oneOf && `${fact}=${c.oneOf.join("|")}`, c.atLeast !== undefined && `${fact}>=${c.atLeast}`, c.atMost !== undefined && `${fact}<=${c.atMost}`].filter(Boolean).join(" "));

export async function ruleCommand(command: string, args: string[]): Promise<number> {
  if (inTurn()) throw new UsageError("rules are given by a person, not from inside a turn");
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { from: { type: "string" }, class: { type: "string" }, target: { type: "string", multiple: true }, if: { type: "string", multiple: true }, automation: { type: "string" }, project: { type: "string" }, task: { type: "string" }, everywhere: { type: "boolean" }, until: { type: "string" }, uses: { type: "string" }, title: { type: "string" } },
  });
  const api = client();
  const id = () => needId(positionals[0], "a rule id");
  const scoped = values.automation || values.project || values.task || values.everywhere;
  const fields = {
    title: values.title,
    class: values.class,
    targets: values.target,
    conditions: values.if ? Object.fromEntries(values.if.map(readCondition)) : undefined,
    for: scoped ? { automation: values.automation ? needId(values.automation) : null, project: values.project ?? null, task: values.task ? needId(values.task) : null } : undefined,
    expiresAt: values.until ? parseTime(values.until) : undefined,
    maxUses: values.uses ? Number(values.uses) : undefined,
  };
  const print = ({ rule: r, uses }: RuleResponse) => {
    const scope = [r.for.automation !== null && `automation ${r.for.automation}`, r.for.project !== null && `project ${r.for.project}`, r.for.task !== null && `task ${r.for.task} and what is created from it`].filter(Boolean).join(", ") || "everything";
    out(`rule ${r.id} (revision ${r.revision}, ${r.state.replace("_", " ")}): ${r.title}`);
    out(`  allows:  ${r.class} on ${r.targets.join(", ")}${Object.keys(r.conditions).length ? ` if ${Object.entries(r.conditions).map(describeCondition).join(" and ")}` : ""}`);
    out(`  for:     ${scope}, in the name of ${r.person}`);
    out(`  used:    ${r.uses}${r.maxUses ? ` of ${r.maxUses}` : ""} times${r.lastUsedAt ? `, last ${r.lastUsedAt}` : ""}${r.expiresAt ? `; ends ${r.expiresAt}` : ""}`);
    for (const u of uses) out(`    ${u.at}  task ${u.taskId}: ${u.action.targets.join(", ")} (${Object.entries(u.action.facts).map(([k, v]) => `${k}=${v}`).join(", ")})`);
  };
  switch (command) {
    case "list": {
      const { items } = await api.rules();
      if (!items.length) out("no rules");
      for (const r of items) out(`${String(r.id).padStart(4)}  ${r.state.padEnd(8)}  ${String(r.uses).padStart(4)} uses  ${r.title}`);
      return 0;
    }
    case "new":
      print(await api.createRule({ ...fields, fromDecision: values.from ? needId(values.from, "a decision id") : undefined }));
      return 0;
    case "show":
      print(await api.rule(id()));
      return 0;
    case "update":
      print(await api.updateRule(id(), { ...fields, revision: (await api.rule(id())).rule.revision }));
      return 0;
    case "pause":
    case "activate":
    case "revoke":
      print(await api.ruleCommand(id(), command));
      return 0;
    default:
      process.stderr.write(`tjorch: unknown command "rule ${command}"\n`);
      return 2;
  }
}
