import { join } from "node:path";
import type { Engine } from "./engine.js";
import type { TaskRef, TreeRecord } from "./protocol.js";
import type { Checkout, LeftWorktree, Task } from "./types.js";

/** What the runners have said about the worktrees of the tasks. They make and remove them; here it is only known. */
export class Worktrees {
  constructor(private readonly engine: Engine) {}

  note(runner: string, taskId: number, tree: TreeRecord): void {
    const { engine } = this;
    const { checkout, path, branch, base, outdated, state, over, uncommitted, why } = tree;
    // Its branch has gone where it belongs: the task would start anew there.
    if (state === "merged") return void engine.run("delete from worktrees where task_id = ? and checkout = ? and runner_id = ?", taskId, checkout, runner);
    engine.run(
      `insert into worktrees (task_id, checkout, runner_id, path, branch, base, outdated, state, over, uncommitted, why) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict do update set path = excluded.path, branch = excluded.branch, base = excluded.base, outdated = excluded.outdated, state = excluded.state, over = excluded.over, uncommitted = excluded.uncommitted, why = excluded.why`,
      taskId, checkout, runner, path, branch, base, outdated, state, over ? 1 : 0, uncommitted, why,
    );
  }

  /** Where a task writes. Where its worktree will be is known when its runner has made it. */
  of(task: Pick<Task, "id" | "space" | "writes">): Checkout[] {
    const { engine } = this;
    if (!task.writes.some((w) => w.worktree)) return task.writes.map(itself);
    const runner = engine.runnerOf(task.space);
    const root = engine.one("select machine ->> 'worktrees' root from runners where id = ?", runner)?.root as string | null | undefined;
    const known = new Map(engine.all("select * from worktrees where task_id = ? and runner_id = ?", task.id, runner).map((row) => [row.checkout, row]));
    return task.writes.map((write) => {
      if (!write.worktree) return itself(write);
      const row = known.get(write.directory);
      if (!row || !root) return { checkout: write.directory, path: null, branch: null, base: write.base, outdated: null };
      return { checkout: write.directory, path: join(root, row.path as string), branch: row.branch as string, base: (row.base as string | null) ?? write.base, outdated: row.outdated as string | null };
    });
  }

  /** What finished tasks have left behind, because there is something in it that is nowhere else. */
  left(spaces?: string[]): LeftWorktree[] {
    return this.engine
      .all("select w.*, t.title, t.space_id, r.machine ->> 'worktrees' root from worktrees w join tasks t on t.id = w.task_id join runners r on r.id = w.runner_id where t.finished_at is not null and w.over = 1 and w.state != 'gone' and root is not null order by w.task_id, w.path")
      .filter((row) => !spaces || spaces.includes(row.space_id as string))
      .map((row) => ({ task: { id: row.task_id as number, title: row.title as string }, path: join(row.root as string, row.path as string), branch: row.branch as string, uncommitted: row.uncommitted as number, why: row.why as string | null }));
  }

  /** The runners that have worktrees of a task. */
  runnersWith(taskId: number): string[] {
    return this.engine.all("select distinct runner_id from worktrees where task_id = ?", taskId).map((row) => row.runner_id as string);
  }

  /** The finished tasks of which a runner has not said yet that it knows they are. */
  untold(runner: string): TaskRef[] {
    return this.engine.all("select distinct t.id, t.key from worktrees w join tasks t on t.id = w.task_id where w.runner_id = ? and w.over = 0 and t.finished_at is not null", runner).map((row) => ({ id: row.id as number, key: row.key as string }));
  }
}

const itself = ({ directory }: Task["writes"][number]): Checkout => ({ checkout: directory, path: directory, branch: null, base: null, outdated: null });
