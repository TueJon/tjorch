import { rmSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { Engine } from "./engine.js";

/** So many at once; a database question with every number there is would be a long one. */
const BATCH = 500;

/**
 * Removes the output of the turns and the attachments of tasks that have been finished for `days`. The records
 * stay: what a task was about, how it ended and which files it had can still be read. The output goes by the files that are
 * there, so it has little to do when it runs again.
 */
export async function forgetFiles(engine: Engine, turns: string, days: number): Promise<void> {
  const ids = (await readdir(turns).catch(() => [])).flatMap((name) => (/^\d+\.jsonl$/.test(name) ? [parseInt(name, 10)] : []));
  for (let i = 0; i < ids.length; i += BATCH) {
    const over = engine.all("select x.id from turns x join tasks t on t.id = x.task_id where x.id in (select value from json_each(?)) and t.finished_at < ?", JSON.stringify(ids.slice(i, i + BATCH)), engine.hoursFromNow(-days * 24));
    // At once, or a task could be reopened in between.
    for (const { id } of over) rmSync(join(turns, `${id}.jsonl`), { force: true });
    await setImmediate();
  }
  while (engine.attachments.forget(days)) await setImmediate();
}

/**
 * A database that was brought back from a copy does not know the last tasks and turns, but their files are still there.
 * If their numbers were given out again, a new turn would write into the output of another one, and a new task would
 * find its worktree taken. So counting goes on after the highest number that has left something behind. `tasks` is the
 * directory of the worktrees.
 */
export async function countOn(engine: Engine, dirs: { tasks: string; turns: string; attachments: string }): Promise<void> {
  const highest = new Map<string, number>();
  for (const [table, dir] of Object.entries(dirs)) {
    const numbers = (await readdir(dir).catch(() => [])).map((name) => Number(/^(?:task-)?(\d+)(?:\.jsonl)?$/.exec(name)?.[1] ?? 0));
    highest.set(table, numbers.reduce((most, n) => Math.max(most, n), 0));
  }
  engine.tx(() => {
    for (const [table, number] of highest) {
      if (number <= Number(engine.one("select max(seq) seq from sqlite_sequence where name = ?", table)?.seq ?? 0)) continue;
      engine.run("delete from sqlite_sequence where name = ?", table);
      engine.run("insert into sqlite_sequence (name, seq) values (?, ?)", table, number);
    }
  });
}
