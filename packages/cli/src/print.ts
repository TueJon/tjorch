import type { Decision, Entry, Lock, Task, Turn, Wait, Write } from "@tjorch/client";
import { describeActor } from "@tjorch/core";
import { out } from "./context.js";

/** Rows under each other; numbers to the right. */
export function table(head: string[], rows: string[][], words: number): void {
  const widths = head.map((title, i) => Math.max(title.length, ...rows.map((row) => row[i]!.length)));
  for (const row of [head, ...rows]) out(row.map((cell, i) => (i < words ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join("  ").trimEnd());
}

/** A checkout a task keeps for itself, for whoever wonders why nothing starts. */
export const describeLock = ({ path, since, waiting }: Lock) => `${path} since ${since}, ${waiting.length ? `and task${waiting.length > 1 ? "s" : ""} ${waiting.join(", ")} wait${waiting.length > 1 ? "" : "s"} for it` : "nobody waits for it"}`;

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
      // The call and its result come together or one after the other.
      return [
        (e.input !== undefined || e.output === undefined) && `$ ${e.name} ${typeof e.input === "string" ? e.input : JSON.stringify(e.input ?? "")}`,
        e.output !== undefined && `  ${e.ok === false ? "failed: " : ""}${e.output}`,
      ].filter((l) => l !== false).join("\n");
    case "patch":
      return e.files.map((f) => `~ ${f.change} ${f.path}${f.diff ? `\n${f.diff}` : ""}`).join("\n");
    case "usage":
      return `tokens: ${e.usage.inputTokens} in (${e.usage.cachedTokens} cached), ${e.usage.outputTokens} out`;
  }
}

export function printDecision(d: Omit<Decision, "evidence"> & { evidence?: Decision["evidence"] }, task: Pick<Task, "id" | "title">, full = false): void {
  out(`decision ${d.id} (revision ${d.revision}) · task ${task.id}: ${task.title}${d.state === "open" ? "" : ` · ${d.state}`}`);
  if (d.changed) out(`  CHANGED since it was answered at ${d.changed.answer.at}: ${JSON.stringify(d.changed.evidence)}`);
  if (d.earlier) out(`  asked before (decision ${d.earlier.decision}); ${describeActor(d.earlier.by)} said at ${d.earlier.at}: ${d.earlier.answer}`);
  if (d.snooze) out(`  put off ${d.snooze.reason}, at the latest until ${d.snooze.until}`);
  out(`  ${d.title}\n  ${d.background}`);
  for (const o of d.options) out(`    ${o.id}) ${o.label}${o.recommended ? "  (recommended)" : ""}\n       ${o.effect}`);
  if (full && d.details) out(`  details:\n${d.details.replace(/^/gm, "    ")}`);
  else if (d.details) out(`  more:         tjorch decision show ${d.id}`);
  if (d.evidence) printEvidence(d.evidence);
  if (d.answer) out(`  answered by ${describeActor(d.answer.by)}; takes effect at ${d.answer.effectiveAt} (take it back with: tjorch decision take-back ${d.id}@${d.revision})`);
}

function printEvidence({ reasoning, checks, comparison, files, attachments }: NonNullable<Decision["evidence"]>): void {
  if (reasoning) out(`  because:      ${reasoning}`);
  for (const c of checks) out(`  ${c.state.padEnd(8)}${c.name}${c.note ? `: ${c.note}` : ""}`);
  if (comparison) out(`  ${comparison.title}\n${[comparison.columns, ...comparison.rows].map((row) => `    ${row.join("  |  ")}`).join("\n")}`);
  for (const f of files) out(`  ${f.path}  +${f.added} -${f.removed}${f.diff ? `\n${f.diff.replace(/^/gm, "      ")}` : ""}`);
  if (attachments.length) out(`  attachments:  ${attachments.join(", ")}`);
}
