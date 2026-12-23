import type { Engine } from "./engine.js";
import { inSpaces, page, type PageRequest } from "./lists.js";
import { rowToReference } from "./rows.js";
import { blank } from "./store.js";
import { CommandError, type Actor, type Page, type Reference, type ReferenceGroup, type ReferenceInput } from "./types.js";

/**
 * Things outside of tjorch that tasks are about: a pull request, a ticket, a file. tjorch gives them
 * no meaning. A reference exists once, however many tasks name it, so whoever learns that a pull
 * request was merged says so in one place.
 */
export class References {
  constructor(private readonly engine: Engine) {}

  get(kind: string, id: string): Reference {
    const row = this.engine.one("select * from refs where kind = ? and ref_id = ?", kind, id);
    if (!row) throw new CommandError("not_found", `nothing refers to ${kind} ${id}`);
    return rowToReference(row);
  }

  of(taskId: number): Reference[] {
    return this.engine.all("select r.* from task_refs t join refs r on r.id = t.ref where t.task_id = ? order by r.id", taskId).map(rowToReference);
  }

  /** Says what is known about a reference. What is not given stays as it was. */
  update(input: ReferenceInput, by: Actor): Reference {
    const { engine } = this;
    if (blank(input?.kind) || blank(input?.id)) throw new CommandError("invalid_input", "a reference needs a kind and an id, such as pull_request and acme/web#12");
    if (input.url && !/^https?:\/\//.test(input.url)) throw new CommandError("invalid_input", "the url of a reference must begin with http:// or https://");
    return engine.tx(() => {
      const [kind, id] = [input.kind.trim(), input.id.trim()];
      const before = engine.one("select * from refs where kind = ? and ref_id = ?", kind, id);
      const old = before ? rowToReference(before) : { url: null, title: null, state: null };
      const [url, title, state] = [input.url ?? old.url, input.title ?? old.title, input.state ?? old.state];
      if (before && url === old.url && title === old.title && state === old.state) return this.get(kind, id);
      engine.run(
        "insert into refs (kind, ref_id, url, title, state, updated_at) values (?, ?, ?, ?, ?, ?) on conflict (kind, ref_id) do update set url = excluded.url, title = excluded.title, state = excluded.state, updated_at = excluded.updated_at",
        kind, id, url, title, state, engine.stamp(),
      );
      engine.emit(null, null, by, "reference.changed", { reference: this.get(kind, id) });
      return this.get(kind, id);
    });
  }

  link(taskId: number, input: ReferenceInput, by: Actor): Reference {
    return this.engine.tx(() => {
      this.engine.getTask(taskId);
      const reference = this.update(input, by);
      const added = this.engine.run("insert or ignore into task_refs (task_id, ref) select ?, id from refs where kind = ? and ref_id = ?", taskId, reference.kind, reference.id);
      if (added.changes) this.engine.emit(taskId, null, by, "task.linked", { reference });
      return reference;
    });
  }

  unlink(taskId: number, kind: string, id: string, by: Actor): void {
    this.engine.tx(() => {
      const removed = this.engine.run("delete from task_refs where task_id = ? and ref = (select id from refs where kind = ? and ref_id = ?)", taskId, kind, id);
      if (removed.changes) this.engine.emit(taskId, null, by, "task.unlinked", { kind, id });
    });
  }

  /** References with the tasks that name them, the newest first. Without `finished` only those with a task that is not. */
  groups(filter: { kind?: string; state?: string; finished?: boolean; spaces?: string[] }, request: PageRequest): Page<ReferenceGroup> {
    const seen = inSpaces("tasks.space_id", filter.spaces) || (["1"] as [string]);
    const { items, next } = page(
      this.engine,
      {
        select: "select r.* from refs r",
        where: [
          filter.kind !== undefined && ["r.kind = ?", filter.kind],
          filter.state !== undefined && ["r.state = ?", filter.state],
          [`exists (select 1 from task_refs t join tasks on tasks.id = t.task_id where t.ref = r.id and ${filter.finished ? "1" : "tasks.finished_at is null"} and ${seen[0]})`, ...seen.slice(1)],
        ],
        order: ["r.id"],
        row: (r) => ({ key: r.id as number, reference: rowToReference(r) }),
      },
      request,
    );
    return {
      items: items.map(({ key, reference }) => ({
        reference,
        tasks: this.engine.all("select tasks.id, tasks.title, tasks.state from task_refs t join tasks on tasks.id = t.task_id where t.ref = ? and " + seen[0] + " order by tasks.id desc", key, ...seen.slice(1)) as ReferenceGroup["tasks"],
      })),
      next,
    };
  }
}
