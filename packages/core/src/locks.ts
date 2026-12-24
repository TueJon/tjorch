import type { Engine } from "./engine.js";
import { PerCheckout, type Place } from "./writes.js";

/** SQL: what the task `t` knows about the path of its lock `l`. */
export const IS_GIT = "(select max(w.value ->> '$.git') from json_each(iif(json_valid(t.writes), t.writes, '[]')) w where w.value ->> '$.directory' = l.path)";

interface Kept {
  id: number;
  runner: string;
  path: string;
  taskId: number;
  since: string;
  /** Its turn runs or is being prepared. */
  admitted: boolean;
  /** Admitted, or a person is at the terminal of its session. */
  busy: boolean;
}

/**
 * Who keeps which checkout now, read once for whoever asks how often. Tasks that work without a worktree
 * lock their checkouts, and the locks stay until the task is finished, also while it waits: what it
 * has not committed must not become the start of somebody else's work. Only a task that waits for
 * others lets those in, or neither could go on; it comes first again once it has been woken, but
 * never beside a turn that runs or is being prepared, or a person at the terminal of a session.
 */
export class Locks {
  private readonly kept = new PerCheckout<Kept>();
  private readonly own = new Map<number, Kept[]>();
  private readonly awaited = new Map<number, Set<number>>();

  constructor(private readonly engine: Engine) {
    const rows = engine.all(
      `select l.id, l.runner_id, l.path, l.task_id, l.since, l.admitted, ${IS_GIT} git, l.admitted or exists (select 1 from waits w where w.task_id = l.task_id and w.closed_at is null and w.kind = 'takeover') busy
       from locks l join tasks t on t.id = l.task_id order by l.id`,
    );
    for (const r of rows) {
      const lock: Kept = { id: r.id as number, runner: r.runner_id as string, path: r.path as string, taskId: r.task_id as number, since: r.since as string, admitted: r.admitted === 1, busy: r.busy === 1 };
      this.kept.add({ path: lock.path, git: r.git === 1 }, lock);
      this.own.set(lock.taskId, [...(this.own.get(lock.taskId) ?? []), lock]);
    }
  }

  /** Whether a task is in a checkout already, so that others wait for it and not it for them. */
  isIn(taskId: number): boolean {
    return !!this.own.get(taskId)?.some((lock) => lock.admitted);
  }

  /** What keeps a task from working in its checkouts on a runner now, or null. `soon` says that only running turns are in the way, so that it is a matter of time. */
  inTheWay(taskId: number, places: Place[], runner: string): { reason: string; soon: boolean } | null {
    const own = (this.own.get(taskId) ?? []).filter((lock) => lock.runner === runner);
    // While a turn is being prepared, only a person can still come before it.
    const admitted = own.filter((lock) => lock.admitted).length === places.length;
    const obstacles = places.flatMap((place) => {
      const mine = own.find((lock) => lock.path === place.path)?.id ?? Infinity;
      return this.kept.near(place).filter((lock) => lock.runner === runner && lock.taskId !== taskId && (lock.busy || (!admitted && lock.id < mine && !this.lets(lock.taskId, taskId)))).sort((a, b) => a.id - b.id);
    });
    const [first] = obstacles;
    return first ? { reason: `task ${first.taskId} is working in ${first.path} since ${first.since}`, soon: obstacles.every((lock) => lock.admitted) } : null;
  }

  /** Whether the holder of a checkout waits for a task. */
  private lets(holder: number, taskId: number): boolean {
    let awaited = this.awaited.get(holder);
    if (!awaited) this.awaited.set(holder, (awaited = this.engine.awaitedBy(holder)));
    return awaited.has(taskId);
  }
}
