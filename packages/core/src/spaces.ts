import type { Spaces as Named } from "@tjorch/plugin-api";
import type { Engine } from "./engine.js";
import { relocateSpace, whyNot, type Scouted } from "./relocation.js";
import { rowToSpace } from "./rows.js";
import { blank } from "./store.js";
import { CommandError, type Actor, type NewSpace, type Space, type SpaceDock, type SpacePatch, type Task } from "./types.js";

const ID = /^[a-z][a-z0-9_-]{0,31}$/;

/** Whether a space is one of those a plugin has named. Whatever else it has said names none. */
export const covers = (named: Named, space: string): boolean => named === "*" || (Array.isArray(named) && named.includes(space));

const ofTask = (table: string) => `select t.space_id from ${table} x join tasks t on t.id = x.task_id where x.id = ?`;
/** The space of every kind of record that has a number. */
const SPACE_OF = {
  tasks: "select space_id from tasks where id = ?",
  automations: "select space_id from automations where id = ?",
  turns: ofTask("turns"),
  sessions: ofTask("sessions"),
  messages: ofTask("messages"),
  attachments: ofTask("attachments"),
  decisions: ofTask("decisions"),
};

/**
 * Where tasks live, who sees them, and which docks they may reach. This is a rule of the server and
 * no file permission: agents that run as one OS user can read whatever that user can.
 */
export class Spaces {
  constructor(private readonly engine: Engine) {}

  /** Called when something is new about the machines: new spaces are on the first one, and begin with the dock it names. */
  follow(): void {
    const { machines } = this.engine;
    const runner = this.engine.firstRunner();
    const dock = machines.of(runner)?.dock;
    // Its dock may have gone since; that must not keep the rest from being known.
    if (dock !== undefined && machines.dock(runner, dock)) this.begin(dock);
  }

  /**
   * `dock` is the one new spaces begin with. The operator gets a space of their own, and so does what is from the time
   * before there were spaces.
   */
  begin(dock: string): void {
    const { engine } = this;
    engine.tx(() => {
      engine.run("insert into meta (key, value) values ('dock', ?) on conflict (key) do update set value = excluded.value", dock);
      const { id } = this.own(engine.operator);
      engine.run("update tasks set dock = ? where dock = ''", dock);
      for (const table of ["tasks", "automations", "refs"]) engine.run(`update ${table} set space_id = ? where space_id is null`, id);
    });
  }

  /** The dock new spaces begin with, once there was a machine. */
  firstDock(): string | undefined {
    return this.engine.one("select value from meta where key = 'dock'")?.value as string | undefined;
  }

  get(id: string): Space {
    const row = this.engine.one("select * from spaces where id = ?", id);
    if (!row) throw new CommandError("not_found", `there is no space "${id}"`);
    return this.toSpace(row);
  }

  private toSpace(row: Record<string, unknown>): Space {
    return rowToSpace(row, this.engine.all("select person from space_members where space_id = ? order by person", row.id as string).map((r) => r.person as string));
  }

  /** The spaces an actor sees: people those they are members of, programs all. */
  list(by: Actor): Space[] {
    const rows = by.kind === "person" ? this.engine.all("select s.* from spaces s join space_members m on m.space_id = s.id where m.person = ? order by s.owner is null, s.id", by.id) : this.engine.all("select * from spaces order by id");
    return rows.map((r) => this.toSpace(r));
  }

  sees(by: Actor, id: string): boolean {
    return by.kind !== "person" || !!this.engine.one("select 1 from space_members where space_id = ? and person = ?", id, by.id);
  }

  /** The space, for somebody who sees it. To everybody else it does not exist. */
  seenBy(by: Actor, id: string): Space {
    if (!this.sees(by, id)) throw new CommandError("not_found", `there is no space "${id}"`);
    return this.get(id);
  }

  /** Refuses an actor a record of a space they do not see, in the words for one that does not exist. */
  require(by: Actor, kind: keyof typeof SPACE_OF, id: number): void {
    const space = this.engine.one(SPACE_OF[kind], id)?.space_id as string | undefined;
    if (space === undefined || !this.sees(by, space)) throw new CommandError("not_found", `${kind.slice(0, -1)} ${id} does not exist`);
  }

  /** Everybody who comes has a space of their own, as soon as there is a machine it can be on. */
  welcome(person: string): void {
    const dock = this.firstDock();
    if (dock !== undefined && this.engine.machines.dock(this.engine.firstRunner(), dock)) this.own(person);
  }

  /** A person's own space. Whoever has none gets one, with the dock new spaces begin with. */
  own(person: string): Space {
    const { engine } = this;
    const row = engine.one("select * from spaces where owner = ?", person);
    if (row) return this.toSpace(row);
    return engine.tx(() => {
      const dock = this.firstDock();
      if (dock === undefined) throw new CommandError("invalid_state", "there is no machine with agents yet; `tjorch runner invite` at the server lets one in");
      return this.insert({ id: this.freeId(person), title: person, dock }, person, [person], { kind: "person", id: person });
    });
  }

  /**
   * A new space. Which docks people reach is up to the operator: anybody else can only use those a
   * space of theirs reaches already, or making a space would be a way to every dock there is.
   */
  create(input: NewSpace, by: Actor): Space {
    if (by.kind !== "person") throw new CommandError("forbidden", "only a person can make a space");
    if (blank(input.title)) throw new CommandError("invalid_input", "a space needs a title");
    if (!blank(input.id) && !ID.test(input.id)) throw new CommandError("invalid_input", `"${input.id}" cannot be the id of a space: up to 32 small letters, digits, - and _, beginning with a letter`);
    return this.engine.tx(() => {
      if (!blank(input.id) && this.engine.one("select 1 from spaces where id = ?", input.id)) throw new CommandError("conflict", `there is a space "${input.id}" already`);
      return this.insert({ ...input, id: input.id || this.freeId(input.title) }, null, [by.id, ...(input.members ?? [])], by);
    });
  }

  /**
   * Changes a space; what the patch does not name stays. Tasks keep the entry dock they were created with, unless the
   * space goes to another machine: `scouted` is what the two have said, and what is not known there is found out later.
   */
  update(id: string, patch: SpacePatch, by: Actor, scouted: Scouted | null = null): Space {
    if (by.kind !== "person") throw new CommandError("forbidden", "only a person can change a space");
    return this.engine.tx(() => {
      const current = this.seenBy(by, id);
      if (patch.revision !== current.revision) throw new CommandError("conflict", `the space "${id}" was changed meanwhile (it is at revision ${current.revision}); load it again`);
      const s = this.patched(current, patch, by);
      if (current.owner !== null && !s.members.includes(current.owner)) throw new CommandError("invalid_input", `this is ${current.owner}'s own space; they stay a member`);
      if (!s.members.length) throw new CommandError("invalid_input", "a space needs at least one member, or nobody sees what is in it");
      const working = this.outsider(id, s.members);
      if (working) throw new CommandError("invalid_state", `unfinished tasks, open questions or automations here are ${working}'s; end them or hand them over first`);
      const moves = s.runner !== current.runner;
      if (moves) {
        const reasons = whyNot(this.engine, id);
        if (reasons.length) throw new CommandError("invalid_state", `the space "${id}" cannot go to another machine now: ${reasons.join("; ")}`);
        relocateSpace(this.engine, current, s, by, scouted);
      }
      this.engine.run("update spaces set runner_id = ?, title = ?, dock = ?, docks = ?, agent = ?, model = ?, language = ?, worktree = ?, revision = revision + 1 where id = ?", s.runner, s.title, s.dock, JSON.stringify(s.docks), s.agent, s.model, s.language, s.worktree ? 1 : 0, id);
      this.setMembers(id, s.members);
      this.engine.emit(null, null, by, "space.changed", moves ? { space: id, change: "moved", from: current.runner, runner: s.runner } : { space: id, change: "updated" });
      return this.get(id);
    });
  }

  /** What a space would be with a patch, which is refused as it would be then. */
  patched(current: Space, patch: Omit<SpacePatch, "revision">, by: Actor): ReturnType<Spaces["validate"]> & { runner: string } {
    const runner = patch.runner ?? current.runner;
    const named = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    // A model is one of its agent.
    const model = patch.agent !== undefined && patch.agent !== current.agent ? null : current.model;
    return { runner, ...this.validate({ ...current, model, ...named }, by, runner, runner === current.runner ? current : null) };
  }

  /**
   * Somebody is gone. The operator takes their place where something works for the operator now, or where nobody would
   * be left to see what is there. A space of their own is an ordinary one from now on: whoever comes with the same name later gets a new one.
   */
  leave(gone: string, by: Actor): void {
    for (const { id, members } of this.list({ kind: "person", id: gone })) {
      const left = members.filter((m) => m !== gone);
      this.engine.run("update spaces set owner = nullif(owner, ?), revision = revision + 1 where id = ?", gone, id);
      this.setMembers(id, !left.length || this.outsider(id, left) !== null ? [...left, this.engine.operator] : left);
      this.engine.emit(null, null, by, "space.changed", { space: id, change: "updated" });
    }
  }

  /** Somebody who is no member and has unfinished tasks, open questions or automations in a space. */
  private outsider(id: string, members: string[]): string | null {
    const row = this.engine.one(
      `select person from (select person from tasks where space_id = ? and finished_at is null
         union select d.person from decisions d join tasks t on t.id = d.task_id where t.space_id = ? and d.closed_at is null
         union select person from automations where space_id = ? and removed_at is null)
       where person not in (select value from json_each(?))`,
      id, id, id, JSON.stringify(members),
    );
    return (row?.person as string | undefined) ?? null;
  }

  private insert(input: NewSpace & { id: string }, owner: string | null, members: string[], by: Actor): Space {
    const { engine } = this;
    const { runner = engine.firstRunner() } = input;
    const s = this.validate({ ...input, members }, by, runner, null, owner !== null);
    engine.run("insert into spaces (id, runner_id, title, owner, dock, docks, agent, model, language, worktree, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", input.id, runner, s.title, owner, s.dock, JSON.stringify(s.docks), s.agent, s.model, s.language, s.worktree ? 1 : 0, engine.stamp());
    this.setMembers(input.id, s.members);
    engine.emit(null, null, by, "space.changed", { space: input.id, change: "created" });
    return this.get(input.id);
  }

  private setMembers(id: string, members: string[]): void {
    this.engine.run("delete from space_members where space_id = ?", id);
    for (const person of members) this.engine.run("insert into space_members (space_id, person) values (?, ?)", id, person);
  }

  private validate(input: Omit<NewSpace, "id">, by: Actor, runner: string, before: Space | null, given = false): Omit<Space, "id" | "runner" | "owner" | "revision" | "createdAt"> {
    const fail = (message: string): never => {
      throw new CommandError("invalid_input", message);
    };
    const text = (value: string | null | undefined) => value?.trim() || null;
    if (blank(input.title)) fail("a space needs a title");
    const docks = (input.docks ?? []).map(({ id, attach = "always" }): SpaceDock => ({ id, attach }));
    const had = before ? [before.dock, ...before.docks.map((d) => d.id)] : [];
    const reached = given || by.id === this.engine.operator ? null : this.list(by).filter((s) => s.runner === runner).flatMap((s) => [s.dock, ...s.docks.map((d) => d.id)]);
    for (const [i, id] of [input.dock, ...docks.map((d) => d.id)].entries()) {
      if (had.includes(id)) continue; // what is there already may be gone from the machine; that must not keep the rest from being changed
      const { docks: there } = this.engine.machines.known(runner);
      const dock = there.find((d) => d.id === id);
      if (!dock) return fail(`there is no dock "${id}" on that machine; ${there.length ? `there are ${there.map((d) => d.id).join(", ")}` : "make one with `dock init` and `dock link`"}`);
      if (reached && !reached.includes(id)) throw new CommandError("forbidden", `no space of yours reaches the dock "${id}"; ${this.engine.operator} can give it to a space`);
      if (i > 0 && !dock.attachable) fail(`the dock "${id}" does not let itself be attached; allow it with: dock link ${id} ${dock.directory} --attach full`);
    }
    if (docks.some((d) => d.attach !== "always" && d.attach !== "on_request")) fail('a dock is attached "always" or "on_request"');
    if (new Set([input.dock, ...docks.map((d) => d.id)]).size !== docks.length + 1) fail("a space names each dock once, the entry dock included");
    const language = text(input.language);
    if (language !== null) {
      try {
        Intl.getCanonicalLocales(language);
      } catch {
        fail(`"${language}" is not a language tag, such as en or de-AT`);
      }
    }
    if (input.model && !input.agent) fail("a model belongs to an agent; name both");
    const members = [...new Set((input.members ?? []).map((m) => m.trim()).filter(Boolean))].sort();
    return { title: input.title.trim(), members, dock: input.dock, docks, agent: text(input.agent), model: text(input.model), language, worktree: input.worktree === true };
  }

  /** An id nobody has, close to a name. */
  private freeId(name: string): string {
    const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 28) || "space";
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      if (!this.engine.one("select 1 from spaces where id = ?", id)) return id;
    }
  }

  /** The docks a task gets besides the entry dock: those every task has, and those it asks for. Any other is refused, whoever asks. */
  reach(space: Space, wanted: string[] = []): string[] {
    if (!Array.isArray(wanted) || wanted.some((id) => typeof id !== "string")) throw new CommandError("invalid_input", "docks must be a list of ids");
    const outside = wanted.find((id) => id !== space.dock && !space.docks.some((d) => d.id === id));
    if (outside !== undefined) throw new CommandError("forbidden", `tasks in the space "${space.id}" cannot reach the dock "${outside}"; they reach ${[space.dock, ...space.docks.map((d) => d.id)].join(", ")}`);
    return space.docks.filter((d) => d.attach === "always" || wanted.includes(d.id)).map((d) => d.id);
  }

  /** Refuses a task whose docks its space does not reach any more. Asked before every turn. */
  check(task: Task): void {
    const space = this.get(task.space);
    if (task.dock !== space.dock && !space.docks.some((d) => d.id === task.dock)) throw new CommandError("forbidden", `the space "${space.id}" now begins in the dock "${space.dock}" and does not reach "${task.dock}", where this task is; move the task to continue it there`);
    this.reach(space, task.docks.filter((id) => id !== space.dock));
  }

  /** The person something in a space works for, who has to be one of its members. */
  member(space: Space, person: string): string {
    if (!space.members.includes(person)) throw new CommandError("invalid_input", `${person} is not a member of the space "${space.id}"`);
    return person;
  }

  /** Where the directories of a task are counted from. */
  directoryOf({ id, dock }: Pick<Space, "id" | "dock">): string {
    const found = this.engine.machines.known(this.engine.runnerOf(id)).docks.find((d) => d.id === dock);
    if (!found) throw new CommandError("invalid_state", `there is no dock "${dock}" here any more`);
    return found.directory;
  }
}
