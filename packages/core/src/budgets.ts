import { USED, type Records } from "./records.js";
import type { Actor, Wait } from "./types.js";

/** A budget that is used up, and whose it is. */
export interface Spent {
  of: number;
  text: string;
}

/**
 * Which of some tasks hang on a budget that is used up: their own, or that of a task they were created from; the
 * nearest one counts. One calculation, however many tasks there are.
 */
export function spentBudgets(records: Records, tasks: number[] | "queued", only?: "tokens"): Map<number, Spent> {
  const [from, ...args] = tasks === "queued" ? ["select id from tasks where state = 'queued'"] : ["select value from json_each(?)", JSON.stringify(tasks)];
  const up = `up(id) as (${from} union select t.parent_id from tasks t join up on t.id = up.id where t.parent_id is not null)`;
  const above = new Map(records.all(`with recursive ${up} select id, parent_id, budget_turns turns, budget_tokens tokens, budget_turns_base turns_base, budget_tokens_base tokens_base from tasks where id in up`, ...args).map((row) => [row.id as number, row]));
  const used = new Map(
    records
      .all(
        `with recursive ${up},
           tree(owner, id) as (select id, id from tasks where id in up and (budget_turns is not null or budget_tokens is not null) union all select tree.owner, t.id from tree join tasks t on t.parent_id = tree.id)
         select owner, sum(turns) turns, sum(tokens) tokens
         from tree join (select task_id, ${USED} from turns where task_id in (select id from tree) group by task_id) on task_id = tree.id group by owner`,
        ...args,
      )
      .map((row) => [row.owner as number, row]),
  );
  const spent = new Map<number, Spent>();
  for (const [id, row] of above) {
    for (const unit of only ? [only] : (["turns", "tokens"] as const)) {
      const limit = row[unit] as number | null;
      if (limit === null || ((used.get(id)?.[unit] as number | undefined) ?? 0) - (row[`${unit}_base`] as number) < limit) continue;
      spent.set(id, { of: id, text: `the budget of ${limit} ${unit} is used up` });
      break;
    }
  }
  if (!spent.size) return spent;
  const nearest = (id: number): Spent | undefined => {
    const parent = above.get(id)!.parent_id as number | null;
    return spent.get(id) ?? (parent === null ? undefined : nearest(parent));
  };
  return new Map([...above.keys()].map((id) => [id, nearest(id)] as const).filter((entry): entry is [number, Spent] => entry[1] !== undefined));
}

/** The nearest budget a task hangs on, if that is used up. */
export const spentBudget = (records: Records, taskId: number, only?: "tokens"): Spent | null => spentBudgets(records, [taskId], only).get(taskId) ?? null;

/** Why a task does not start whose budget belongs to another one. */
export const outOfBudget = (owner: number): string => `the budget of task ${owner} is used up`;

/** Lets a budget count from here on. Only a person does that: by sending the stopped task back to work, replying to it or reopening it. */
export function refillBudget(records: Records, taskId: number): void {
  const used = records.subtreeUsage(taskId);
  records.run("update tasks set blocked = null where blocked = ?", outOfBudget(taskId));
  records.run("update tasks set budget_turns_base = ?, budget_tokens_base = ? where id = ?", used.turns, used.tokens, taskId);
}

/** The same for the budget a task was stopped for, if it was. */
export function refillStoppedBudget(records: Records, wait: Wait, by: Actor): void {
  const owner = records.one("select budget_of from waits where id = ?", wait.id)!.budget_of as number | null;
  if (owner !== null && by.kind === "person") refillBudget(records, owner);
}
