import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StorageResponse, StoredFor } from "@tjorch/client";
import type { StoredThere } from "@tjorch/core";
import { storedIn } from "@tjorch/runner";

const LARGEST = 20;
/** What is proposed for the settings that make room, in days. */
const DAYS = 30;
/** What a row takes besides its texts, roughly. */
const ROW = 40;

/** Another machine with agents, and what it says it has; null if it does not say. */
export interface There {
  name: string;
  stored: StoredThere | null;
}

export interface Measured extends Pick<StorageResponse, "runners" | "spaces" | "room"> {
  at: string;
  tasks: Array<StoredFor & { id: number; space: string }>;
}

/** What each task and space takes, of the database about: its pages are divided by the length of the texts. Reads everything there is. */
export async function measure(dataDir: string, others: Promise<There[]>): Promise<Measured> {
  const here = { name: "here", stored: await storedIn(dataDir) };
  const machines: There[] = [here, ...(await others)];
  const db = new DatabaseSync(join(dataDir, "tjorch.db"), { readOnly: true, timeout: 5000 });
  const at = new Date().toISOString();
  const over = new Date(Date.now() - DAYS * 86_400_000).toISOString();
  const number = (sql: string, ...values: string[]) => Number(Object.values(db.prepare(sql).get(...values)!)[0]);
  const tasks = new Map((db.prepare("select id, space_id space, coalesce(finished_at < ?, 0) over from tasks").all(over) as Array<{ id: number; space: string; over: number }>).map((t) => [t.id, { ...t, database: 0, attachments: 0, output: 0, worktrees: 0 }]));
  const add = (kind: keyof StoredFor, rows: Iterable<{ task: number; bytes: number }>) => {
    for (const { task, bytes } of rows) if (tasks.has(task)) tasks.get(task)![kind] += bytes;
  };

  let texts = 0;
  let oldEvents = 0;
  for (const { name } of db.prepare("select name from pragma_table_list where schema = 'main' and type = 'table' and name not like 'sqlite_%'").all() as Array<{ name: string }>) {
    const columns = db.prepare("select name, type from pragma_table_info(?)").all(name) as Array<{ name: string; type: string }>;
    const bytes = [String(ROW), ...columns.filter((c) => c.type.toLowerCase() === "text").map((c) => `coalesce(octet_length("${c.name}"), 0)`)].join(" + ");
    texts += number(`select coalesce(sum(${bytes}), 0) from "${name}"`);
    const task = name === "tasks" ? "id" : columns.some((c) => c.name === "task_id") ? "task_id" : null;
    if (task) add("database", db.prepare(`select ${task} task, sum(${bytes}) bytes from "${name}" where ${task} is not null group by ${task}`).iterate() as Iterable<{ task: number; bytes: number }>);
    if (name === "events") oldEvents = number(`select coalesce(sum(${bytes}), 0) from events where at < ? and (task_id is null or task_id in (select id from tasks where finished_at < ?))`, over, over);
  }
  const pages = number("pragma page_size") * (number("pragma page_count") - number("pragma freelist_count"));
  const factor = pages / (texts || 1);
  for (const task of tasks.values()) task.database = Math.round(task.database * factor);

  add("attachments", db.prepare("select task_id task, sum(size) bytes from attachments where gone = 0 and task_id is not null group by task_id").iterate() as Iterable<{ task: number; bytes: number }>);
  const oldFiles = number("select coalesce(sum(size), 0) from (select max(a.size) size from attachments a left join tasks t on t.id = a.task_id where a.gone = 0 group by coalesce(a.hash, a.id) having min(coalesce(t.finished_at < ?, 0)) = 1)", over);

  const taskOf = db.prepare("select task_id from turns where id = ?");
  let oldOutput = 0;
  for (const { stored } of machines) {
    for (const [turn, bytes] of stored?.output.largest ?? []) {
      const task = Number(taskOf.get(turn)?.task_id);
      add("output", [{ task, bytes }]);
      // The setting of the server is for what it has itself.
      if (stored === here.stored && tasks.get(task)?.over) oldOutput += bytes;
    }
    for (const [name, bytes] of stored?.worktrees?.largest ?? []) add("worktrees", [{ task: Number(/^task-(\d+)(?:-\d+)?$/.exec(name)?.[1]), bytes }]);
  }
  db.close();

  const all = [...tasks.values()];
  const sum = (kind: keyof StoredFor, of = all) => of.reduce((total, task) => total + task[kind], 0);
  const whole = (task: StoredFor) => task.database + task.attachments + task.output + task.worktrees;
  return {
    at,
    runners: machines.map(({ name, stored }) => ({ name, output: stored && stored.output.bytes, worktrees: stored?.worktrees?.bytes ?? null })),
    spaces: [...new Set(all.map((task) => task.space))].map((space) => [space, all.filter((task) => task.space === space)] as const).map(([space, of]) => ({ space, database: sum("database", of), attachments: sum("attachments", of), output: sum("output", of), worktrees: sum("worktrees", of) })).sort((a, b) => whole(b) - whole(a)),
    tasks: all.sort((a, b) => whole(b) - whole(a)).slice(0, LARGEST).map(({ over: _, ...task }) => task),
    room: [
      { setting: "keepFilesDays" as const, days: DAYS, stored: oldFiles, output: oldOutput },
      { setting: "keepEventsDays" as const, days: DAYS, stored: Math.round(oldEvents * factor), output: 0 },
    ].filter(({ stored, output }) => stored + output > 0),
  };
}
