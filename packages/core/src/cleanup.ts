import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Engine } from "./engine.js";

/** So many at once; a database question with every number there is would be a long one. */
const BATCH = 500;

/**
 * Removes the output of the turns and the attachments of tasks that have been finished for `days`. The records
 * stay: what a task was about, how it ended and which files it had can still be read. It goes by the files that are
 * there, so it has little to do when it runs again.
 */
export async function forgetFiles(engine: Engine, dirs: { turns: string; attachments: string }, days: number): Promise<number> {
  let removed = 0;
  for (const [table, dir] of Object.entries(dirs)) {
    const names = new Map((await readdir(dir).catch(() => [])).flatMap((name) => (/^\d+(\.jsonl)?$/.test(name) ? [[parseInt(name, 10), name] as const] : [])));
    const ids = [...names.keys()];
    for (let i = 0; i < ids.length; i += BATCH) {
      const over = engine.all(`select x.id from ${table} x join tasks t on t.id = x.task_id where x.id in (select value from json_each(?)) and t.finished_at < ?`, JSON.stringify(ids.slice(i, i + BATCH)), engine.hoursFromNow(-days * 24));
      for (const { id } of over) (await rm(join(dir, names.get(id as number)!), { recursive: true, force: true }), removed++);
    }
  }
  return removed;
}
