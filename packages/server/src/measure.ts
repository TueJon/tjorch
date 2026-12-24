import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StorageResponse, StoredFor } from "@tjorch/client";

const LARGEST = 20;
/** What is proposed for the settings that make room, in days. */
const DAYS = 30;
/** What a row takes besides its texts, roughly. */
const ROW = 40;
const DU_MS = 60_000;

export interface Measured extends Pick<StorageResponse, "spaces" | "room"> {
  at: string;
  output: number;
  worktrees: number | null;
  tasks: Array<StoredFor & { id: number; space: string }>;
}

/** What each task and space takes, of the database about: its pages are divided by the length of the texts. Reads everything there is. */
export function measure(dataDir: string): Measured {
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
  let output = 0;
  for (const name of list(join(dataDir, "turns"))) {
    const bytes = statSync(join(dataDir, "turns", name), { throwIfNoEntry: false })?.size ?? 0;
    output += bytes;
    add("output", [{ task: Number(taskOf.get(parseInt(name, 10) || 0)?.task_id), bytes }]);
  }
  const worktrees = worktreesIn(join(dataDir, "worktrees"));
  for (const [name, bytes] of worktrees ?? []) add("worktrees", [{ task: Number(/^task-(\d+)(?:-\d+)?$/.exec(name)?.[1]), bytes }]);
  db.close();

  const all = [...tasks.values()];
  const sum = (kind: keyof StoredFor, of = all) => of.reduce((total, task) => total + task[kind], 0);
  const whole = (task: StoredFor) => task.database + task.attachments + task.output + task.worktrees;
  return {
    at,
    output,
    worktrees: worktrees && [...worktrees.values()].reduce((total, bytes) => total + bytes, 0),
    spaces: [...new Set(all.map((task) => task.space))].map((space) => [space, all.filter((task) => task.space === space)] as const).map(([space, of]) => ({ space, database: sum("database", of), attachments: sum("attachments", of), output: sum("output", of), worktrees: sum("worktrees", of) })).sort((a, b) => whole(b) - whole(a)),
    tasks: all.sort((a, b) => whole(b) - whole(a)).slice(0, LARGEST).map(({ over: _, ...task }) => task),
    room: [
      { setting: "keepFilesDays" as const, days: DAYS, stored: oldFiles, output: sum("output", all.filter((task) => task.over)) },
      { setting: "keepEventsDays" as const, days: DAYS, stored: Math.round(oldEvents * factor), output: 0 },
    ].filter(({ stored, output }) => stored + output > 0),
  };
}

const list = (directory: string): string[] => (existsSync(directory) ? readdirSync(directory) : []);

/** The bytes of every directory in there, or null if that takes too long. What another user keeps to themself is not counted. */
function worktreesIn(directory: string): Map<string, number> | null {
  if (!list(directory).length) return new Map();
  let said: string;
  try {
    said = execFileSync("du", ["-k", "-d", "1", directory], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: DU_MS, maxBuffer: 1e8 });
  } catch (err) {
    const { stdout, signal } = err as { stdout?: string; signal?: string };
    if (!stdout || signal) return null;
    said = stdout;
  }
  return new Map(said.split("\n").flatMap((line) => {
    const [, kb, path] = /^(\d+)\s+(.*)$/.exec(line) ?? [];
    return path && path !== directory ? [[path.slice(directory.length + 1), Number(kb) * 1024] as const] : [];
  }));
}
