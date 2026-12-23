import type { Spaces } from "@tjorch/plugin-api";
import type { Engine } from "./engine.js";
import { inSpaces, page, type PageRequest } from "./lists.js";
import { rowToReference } from "./rows.js";
import { covers } from "./spaces.js";
import { blank } from "./store.js";
import { CommandError, type Actor, type Page, type Reference, type ReferenceGroup, type ReferenceInput } from "./types.js";

/**
 * Things outside of tjorch that tasks are about: a pull request, a ticket, a file. tjorch gives them
 * no meaning. In a space a reference exists once, however many tasks name it, so whoever learns that a pull
 * request was merged says so in one place. What the members of another space know about it is their own.
 */
export class References {
  constructor(private readonly engine: Engine) {}

  of(taskId: number): Reference[] {
    return this.engine.all("select r.* from task_refs t join refs r on r.id = t.ref where t.task_id = ? order by r.id", taskId).map(rowToReference);
  }

  /** Says what has become of something, in those of `among` where the actor sees a task about it. What is not given stays as it was. */
  update(input: ReferenceInput, by: Actor, among: Spaces = "*"): Reference {
    const { engine } = this;
    const { kind, id } = named(input);
    return engine.tx(() => {
      const rows = engine.all("select space_id from refs r where kind = ? and ref_id = ? and exists (select 1 from task_refs x where x.ref = r.id) order by id", kind, id);
      const spaces = rows.map((r) => r.space_id as string).filter((space) => covers(among, space) && engine.spaces.sees(by, space));
      if (!spaces.length) throw new CommandError("not_found", `no task is about ${kind} ${id}`);
      return spaces.map((space) => this.note(space, input, by)).at(-1)!;
    });
  }

  link(taskId: number, input: ReferenceInput, by: Actor): Reference {
    return this.engine.tx(() => {
      const { space } = this.engine.getTask(taskId);
      const reference = this.note(space, input, by);
      const added = this.engine.run("insert or ignore into task_refs (task_id, ref) select ?, id from refs where space_id = ? and kind = ? and ref_id = ?", taskId, space, reference.kind, reference.id);
      if (added.changes) this.engine.emit(taskId, null, by, "task.linked", { reference });
      return reference;
    });
  }

  unlink(taskId: number, kind: string, id: string, by: Actor): void {
    this.engine.tx(() => {
      const removed = this.engine.run("delete from task_refs where task_id = ? and ref in (select id from refs where kind = ? and ref_id = ?)", taskId, kind, id);
      if (removed.changes) this.engine.emit(taskId, null, by, "task.unlinked", { kind, id });
    });
  }

  /** The task is in another space now, and takes along what is not known there yet. */
  move(taskId: number, space: string): void {
    const { engine } = this;
    engine.run("insert or ignore into refs (space_id, kind, ref_id, url, title, state, details, updated_at) select ?, r.kind, r.ref_id, r.url, r.title, r.state, r.details, r.updated_at from task_refs x join refs r on r.id = x.ref where x.task_id = ?", space, taskId);
    engine.run("insert or ignore into task_refs (task_id, ref) select x.task_id, there.id from task_refs x join refs r on r.id = x.ref join refs there on there.space_id = ? and there.kind = r.kind and there.ref_id = r.ref_id where x.task_id = ?", space, taskId);
    engine.run("delete from task_refs where task_id = ? and ref in (select id from refs where space_id != ?)", taskId, space);
  }

  /** Writes down what is known in one space. */
  private note(space: string, input: ReferenceInput, by: Actor): Reference {
    const { engine } = this;
    const { kind, id } = named(input);
    if (input.url && !/^https?:\/\//.test(input.url)) throw new CommandError("invalid_input", "the url of a reference must begin with http:// or https://");
    const get = () => engine.one("select * from refs where space_id = ? and kind = ? and ref_id = ?", space, kind, id);
    const before = get();
    const old = before ? rowToReference(before) : { url: null, title: null, state: null, details: null };
    const [url, title, state] = [input.url ?? old.url, input.title ?? old.title, input.state ?? old.state];
    const { checks, review, draft } = input.details ?? old.details ?? {};
    const details = input.details || old.details ? JSON.stringify({ checks, review, draft }) : null; // in one order, to compare them
    if (before && url === old.url && title === old.title && state === old.state && details === before.details) return rowToReference(before);
    engine.run(
      "insert into refs (space_id, kind, ref_id, url, title, state, details, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?) on conflict (space_id, kind, ref_id) do update set url = excluded.url, title = excluded.title, state = excluded.state, details = excluded.details, updated_at = excluded.updated_at",
      space, kind, id, url, title, state, details, engine.stamp(),
    );
    const reference = rowToReference(get()!);
    engine.emit(null, null, by, "reference.changed", { space, reference });
    return reference;
  }

  /** References with the tasks that name them, one entry for each space, the newest first. Without `finished` only those with a task that is not. */
  groups(filter: { kind?: string; state?: string; finished?: boolean; spaces?: string[] }, request: PageRequest): Page<ReferenceGroup> {
    const { items, next } = page(
      this.engine,
      {
        select: "select r.* from refs r",
        where: [
          filter.kind !== undefined && ["r.kind = ?", filter.kind],
          filter.state !== undefined && ["r.state = ?", filter.state],
          inSpaces("r.space_id", filter.spaces),
          [`exists (select 1 from task_refs t join tasks on tasks.id = t.task_id where t.ref = r.id and ${filter.finished ? "1" : "tasks.finished_at is null"})`],
        ],
        order: ["r.id"],
        row: (r) => ({ key: r.id as number, space: r.space_id as string, reference: rowToReference(r) }),
      },
      request,
    );
    return {
      items: items.map(({ key, ...group }) => ({
        ...group,
        tasks: this.engine.all("select tasks.id, tasks.title, tasks.state from task_refs t join tasks on tasks.id = t.task_id where t.ref = ? order by tasks.id desc", key) as ReferenceGroup["tasks"],
      })),
      next,
    };
  }
}

function named(input: ReferenceInput): { kind: string; id: string } {
  if (blank(input?.kind) || blank(input?.id)) throw new CommandError("invalid_input", "a reference needs a kind and an id, such as pull_request and acme/web#12");
  return { kind: input.kind.trim(), id: input.id.trim() };
}
