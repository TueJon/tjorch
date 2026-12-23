import { TJORCH } from "./actors.js";
import type { Engine } from "./engine.js";

/** Everything the server needs that is stored as JSON, and what it has to be. Lists may not be missing; the rest may. */
const STORED = {
  tasks: { docks: "array", writes: "array", closed: "object", pending: "object" },
  turns: { ending: "object", failure: "object" },
  waits: { check_args: "object", evidence: "object" },
  decisions: { options: "array", evidence: "object", premise: "object", changed: "object", snooze: "object", answer: "object", earlier: "object" },
  automations: { docks: "array", writes: "array", probe: "array", error: "object" },
  automation_runs: { event: "object" },
  accounts: { credits: "object", trouble: "object" },
  spaces: { docks: "array" },
} as const;
const LISTS = ["docks", "writes", "options"];

/**
 * Finds what cannot be read, because of a mistake in a version before or an edit by hand, and empties it, so that one
 * bad record is in nobody's way. What stood there is kept in the event `record.mended`. A task or automation
 * that had something to lose by it does not go on by itself: a person looks first. Reads everything, a million
 * rows in a quarter of a second. Returns how much was found.
 */
export function mend(engine: Engine): number {
  return engine.tx(() => {
    let found = 0;
    for (const [table, columns] of Object.entries(STORED)) {
      const bad = (column: string, type: string) => `(${column} is not null and case when json_valid(${column}) then json_type(${column}) != '${type}' else 1 end)`;
      const tests = Object.entries(columns).map(([column, type]) => [column, bad(column, type)] as const);
      const key = table === "accounts" ? "account" : "id";
      for (const row of engine.all(`select *, ${tests.map(([column, test]) => `${test} bad_${column}`).join(", ")} from ${table} where ${tests.map(([, test]) => test).join(" or ")}`)) {
        const id = row[key] as string | number;
        const taskId = ((table === "tasks" ? id : row.task_id) as number | undefined) ?? null;
        for (const [column] of tests.filter(([name]) => row[`bad_${name}`] === 1)) {
          found++;
          const was = String(row[column]);
          engine.run(`update ${table} set ${column} = ? where ${key} = ?`, LISTS.includes(column) ? "[]" : null, id);
          engine.emit(taskId, null, TJORCH, "record.mended", { table, id, column, was });
          const reason = `its record could not be read: ${table}.${column} was ${was.slice(0, 200)}. That is empty now; decide whether it can go on without`;
          if (taskId !== null) engine.setAside(taskId, reason);
          if (table !== "automations" || column === "error") continue;
          engine.run("update automations set enabled = 0, error = ? where id = ?", JSON.stringify({ since: engine.stamp(), text: reason }), id);
          engine.emit(null, null, TJORCH, "automation.error", { automationId: id, space: row.space_id, title: row.title, text: reason });
        }
      }
    }
    return found;
  });
}

/** The database itself does not work now: it is locked, full, or cannot be read or written. No record is to blame, and it passes. */
export function databaseFails(err: unknown): boolean {
  const { code, errcode } = (err ?? {}) as { code?: unknown; errcode?: number };
  return code === "ERR_SQLITE_ERROR" && [5, 6, 7, 8, 10, 11, 13, 14].includes((errcode ?? 0) & 0xff);
}
