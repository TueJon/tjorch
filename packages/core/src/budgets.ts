import type { Records } from "./records.js";
import type { Row } from "./rows.js";

/** The first budget, of the task or of a task it was created from, that is used up. */
export function spentBudget(records: Records, taskId: number, only?: "tokens"): { of: number; text: string } | null {
  for (let id: number | null = taskId; id !== null; ) {
    const row: Row = records.one("select parent_id, budget_turns, budget_tokens, budget_turns_base, budget_tokens_base from tasks where id = ?", id)!;
    if (row.budget_turns !== null || row.budget_tokens !== null) {
      const used = records.subtreeUsage(id);
      for (const unit of only ? [only] : (["turns", "tokens"] as const)) {
        const limit = row[`budget_${unit}`] as number | null;
        if (limit !== null && used[unit] - (row[`budget_${unit}_base`] as number) >= limit) return { of: id, text: `the budget of ${limit} ${unit} is used up` };
      }
    }
    id = row.parent_id as number | null;
  }
  return null;
}

/** Why a task does not start whose budget belongs to another one. */
export const outOfBudget = (owner: number): string => `the budget of task ${owner} is used up`;

/** Lets a budget count from here on. Only a person does that: by sending the stopped task back to work, replying to it or reopening it. */
export function refillBudget(records: Records, taskId: number): void {
  const used = records.subtreeUsage(taskId);
  records.run("update tasks set blocked = null where blocked = ?", outOfBudget(taskId));
  records.run("update tasks set budget_turns_base = ?, budget_tokens_base = ? where id = ?", used.turns, used.tokens, taskId);
}
