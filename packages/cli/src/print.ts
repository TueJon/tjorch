import type { ContextRef, Decision, Entry, Task, Turn, Wait, Write } from "@tjorch/client";
import { describeActor } from "@tjorch/core";
import { out } from "./context.js";

export const describeContext = (c: ContextRef) => (c.provider === "directory" ? c.ref : `${c.provider}:${c.ref}`);
export const describeWrites = (writes: Write[]) => writes.map((w) => `${w.directory}${w.worktree ? " (own worktree)" : ""}`).join(", ") || "nothing";

export function describeState(task: Pick<Task, "state" | "urgent">, wait: Wait | null): string {
  if (task.state !== "waiting" || !wait) return task.state + (task.urgent && task.state === "queued" ? " (urgent)" : "");
  return { decision: "needs your decision", person: "needs you", takeover: "taken over", time: "waiting (time)", task: `waiting (task ${wait.forTask})`, children: "waiting (children)", check: `waiting (${wait.check?.name})` }[wait.kind];
}

export const describeTurn = (t: Turn) =>
  `${String(t.seq).padStart(3)}  ${t.mode.padEnd(6)}  ${t.exit ?? "running"}${t.ending ? " → " + t.ending.kind : ""}${t.autoResumed ? " (resumed by itself)" : ""}${t.diagnostic ? "  (" + t.diagnostic + ")" : ""}  ${t.usage ? `${t.usage.inputTokens + t.usage.outputTokens} tokens` : "tokens unknown"}`;

/** One entry of a turn's output as text. */
export function entryText(e: Entry): string {
  switch (e.type) {
    case "text":
      return e.text;
    case "error":
      return `error: ${e.text}`;
    case "tool":
      return e.output === undefined ? `$ ${e.name} ${typeof e.input === "string" ? e.input : JSON.stringify(e.input ?? "")}` : `  ${e.ok === false ? "failed: " : ""}${e.output}`;
    case "patch":
      return e.files.map((f) => `~ ${f.change} ${f.path}`).join("\n");
    case "usage":
      return `tokens: ${e.usage.inputTokens} in (${e.usage.cachedTokens} cached), ${e.usage.outputTokens} out`;
  }
}

export function printDecision(d: Omit<Decision, "evidence"> & { evidence?: Decision["evidence"] }, task: Pick<Task, "id" | "title">): void {
  out(`decision ${d.id} (revision ${d.revision}) · task ${task.id}: ${task.title}${d.group ? ` · group ${d.group}` : ""}${d.state === "open" ? "" : ` · ${d.state}`}`);
  if (d.changed) out(`  CHANGED since it was answered at ${d.changed.answer.at}: ${JSON.stringify(d.changed.evidence)}`);
  if (d.snooze) out(`  put off ${d.snooze.reason}, at the latest until ${d.snooze.until}`);
  out(`  ${d.question}`);
  if (d.done) out(`  done so far:  ${d.done}`);
  if (d.effect) out(`  it starts:    ${d.effect}`);
  if (d.risk) out(`  risk (${d.risk.level}): ${d.risk.text}`);
  if (d.action) out(`  action:       ${d.action.class} ${d.action.targets.join(", ")} (${Object.entries(d.action.facts).map(([k, v]) => `${k}=${v}`).join(", ") || "no facts"})`);
  if (d.ruleNote) out(`  no rule:      ${d.ruleNote}`);
  if (d.rule) out(`  proposed rule: ${d.rule}`);
  if (d.evidence) printEvidence(d.evidence);
  for (const o of d.options) out(`    ${o.id}) ${o.label}${o.recommended ? "  (recommended)" : ""}`);
  if (d.answer) out(`  answered by ${describeActor(d.answer.by)}; takes effect at ${d.answer.effectiveAt} (take it back with: tjorch decision take-back ${d.id}@${d.revision})`);
}

function printEvidence({ reasoning, checks, comparison, files, attachments }: NonNullable<Decision["evidence"]>): void {
  if (reasoning) out(`  because:      ${reasoning}`);
  for (const c of checks) out(`  ${c.state.padEnd(8)}${c.name}${c.note ? `: ${c.note}` : ""}`);
  if (comparison) out(`  ${comparison.title}\n${[comparison.columns, ...comparison.rows].map((row) => `    ${row.join("  |  ")}`).join("\n")}`);
  for (const f of files) out(`  ${f.path}  +${f.added} -${f.removed}${f.diff ? `\n${f.diff.replace(/^/gm, "      ")}` : ""}`);
  if (attachments.length) out(`  attachments:  ${attachments.join(", ")}`);
}
