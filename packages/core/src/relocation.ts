import { join, relative } from "node:path";
import type { Engine } from "./engine.js";
import { mend, passes } from "./mend.js";
import type { Runners } from "./runners.js";
import { CommandError, type Actor, type LeftBehind, type Space, type SpaceMove, type SpacePatch, type Task } from "./types.js";
import type { Place, StoredWrite } from "./writes.js";

/** What the two machines have said before something goes from one to the other. The change itself is one transaction, which waits for nothing. */
export interface Scouted {
  /** The machine it goes to. */
  runner: string;
  /** What there is on it, by the directory that was asked for. */
  places: Map<string, Place>;
  /** Why there is nothing, by the same. */
  missing: Map<string, string>;
  /** What each task leaves on the machine it was on, as it was at a revision of the task. */
  left: Map<number, { revision: number; checkouts: LeftBehind[] }>;
  /** Why that machine cannot be asked, null if it was. */
  away: string | null;
}

/** The directory of a dock on the machine that is left, and the one that takes its place. */
interface DockPair {
  before: string;
  after: string;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const holds = (directory: string, path: string): boolean => path === directory || path.startsWith(directory === "/" ? "/" : `${directory}/`);
const nameOf = (engine: Engine, runner: string): string => engine.one("select name from runners where id = ?", runner)!.name as string;
const stored = (writes: unknown): StoredWrite[] => JSON.parse(writes as string) as StoredWrite[];

/** What can be read of the records. The rest is mended, or handed to a person, once the space goes. */
function readable<Row, One>(rows: Row[], read: (row: Row) => One): One[] {
  return rows.flatMap((row) => {
    try {
      return [read(row)];
    } catch {
      return [];
    }
  });
}

/** The docks both machines have, by their ids, behind the one everything begins in. */
function docksOn(engine: Engine, from: string, to: string, entry: { before: string; after: string }): DockPair[] {
  const pair = (one: string, other: string): DockPair[] => {
    const [before, after] = [engine.machines.dock(from, one)?.directory, engine.machines.dock(to, other)?.directory];
    return before === undefined || after === undefined ? [] : [{ before, after }];
  };
  const others = (engine.machines.of(from)?.docks ?? []).filter((dock) => dock.id !== entry.before);
  return [...pair(entry.before, entry.after), ...others.flatMap(({ id }) => pair(id, id))];
}

/**
 * Where on another machine a write may belong, the likeliest first. What is in a dock, or is the checkout a dock is in,
 * goes with the dock. Anything else may lie around the dock as it did before, or have the same path on every machine.
 */
export function placesFor({ directory, git }: Pick<StoredWrite, "directory" | "git">, docks: DockPair[]): string[] {
  const within = docks.filter((dock) => holds(dock.before, directory)).sort((a, b) => b.before.length - a.before.length)[0];
  if (within) return [join(within.after, relative(within.before, directory))];
  const around = git === true ? docks.find((dock) => holds(directory, dock.before)) : undefined;
  if (around) return [around.after];
  const entry = docks[0];
  return [...new Set([...(entry ? [join(entry.after, relative(entry.before, directory))] : []), directory])];
}

function placeOf(write: StoredWrite, docks: DockPair[], scouted: Scouted | null): Place | null {
  for (const directory of placesFor(write, docks)) {
    const place = scouted?.places.get(directory);
    if (place && (place.git || write.git !== true)) return place;
  }
  return null;
}

/** The writes of something that goes to another machine. What was not found there is looked at before the next turn, and said to a person if it is still missing. */
export function relocated(writes: StoredWrite[], docks: DockPair[], scouted: Scouted | null): StoredWrite[] {
  return writes
    .map((write): StoredWrite => {
      const place = placeOf(write, docks, scouted);
      if (!place) return { ...write, directory: placesFor(write, docks)[0]!, git: null };
      return { ...write, directory: place.path, git: write.git === null ? null : place.git };
    })
    .filter((write, i, all) => all.findIndex((other) => other.directory === write.directory) === i);
}

/** The repositories a task works in where it is now, of which nobody can say more. */
const unknown = (engine: Engine, task: Task): LeftBehind[] =>
  engine.worktrees.of(task).flatMap(({ path, branch }, i) => (path !== null && task.writes[i]!.git ? [{ directory: path, branch, uncommitted: null, unpushed: null }] : []));

const hasWorked = (engine: Engine, task: number, runner: string): boolean => engine.one("select 1 from turns where task_id = ? and runner_id = ? and unstarted = 0", task, runner) !== undefined;

/** Notes what a task leaves behind with the machine it is on, and says where it writes on the other one. Its space is still the one it had. */
export function bring(engine: Engine, task: Task, { to, entry, scouted }: { to: string; entry: { before: string; after: string }; scouted: Scouted | null }): StoredWrite[] {
  const from = engine.runnerOf(task.space);
  const its = scouted?.runner === to ? scouted : null;
  if (hasWorked(engine, task.id, from)) {
    const known = its?.left.get(task.id);
    engine.run("delete from left_behind where task_id = ? and runner_id = ?", task.id, from);
    for (const { directory, branch, uncommitted, unpushed } of known?.revision === task.revision ? known.checkouts : unknown(engine, task))
      engine.run("insert into left_behind (task_id, runner_id, directory, branch, uncommitted, unpushed) values (?, ?, ?, ?, ?, ?)", task.id, from, directory, branch, uncommitted, unpushed);
  }
  return relocated(stored(engine.one("select writes from tasks where id = ?", task.id)!.writes), docksOn(engine, from, to, entry), its);
}

/** The checkouts a task kept for itself, except those where it still writes. */
export function leaveOthers(engine: Engine, task: number, runner: string, writes: StoredWrite[]): void {
  engine.run("delete from locks where task_id = ? and (runner_id != ? or path not in (select value from json_each(?)))", task, runner, JSON.stringify(writes.map((w) => w.directory)));
}

/** Why a space cannot go to another machine now. A program that runs, or a session somebody holds, is where it is. */
export function whyNot(engine: Engine, space: string): string[] {
  const tasks = (sql: string) => engine.all(sql, space).map((row) => row.id as number);
  const named = (ids: number[]) => (ids.length === 1 ? `task ${ids[0]}` : `tasks ${ids.join(", ")}`);
  const running = tasks("select id from tasks where space_id = ? and state = 'running' order by id");
  const taken = tasks("select t.id from waits w join tasks t on t.id = w.task_id where t.space_id = ? and w.kind = 'takeover' and w.closed_at is null order by t.id");
  const open = tasks("select t.id from terminals x join sessions s on s.id = x.session_id join tasks t on t.id = s.task_id where t.space_id = ? order by t.id").filter((id) => !taken.includes(id));
  return [
    ...(running.length ? [`${named(running)} ${running.length === 1 ? "is" : "are"} running; wait for the end of the turn or stop it`] : []),
    ...(taken.length ? [`the session of ${named(taken)} is taken over; hand it back first`] : []),
    ...(open.length ? [`a terminal of ${named(open)} has not ended yet`] : []),
  ];
}

/** Takes what is in a space to another machine. The space itself is still as it was. Contexts stay behind with the sessions: every task goes on with its notes. */
export function relocateSpace(engine: Engine, before: Space, after: Pick<Space, "runner" | "dock" | "docks">, by: Actor, scouted: Scouted | null): void {
  const to = after.runner;
  const entry = { before: before.dock, after: after.dock };
  const reached = after.docks.map((dock) => dock.id);
  const placed = (its: Pick<Task, "dock" | "docks">): Pick<Task, "dock" | "docks"> => {
    const dock = its.dock !== before.dock && reached.includes(its.dock) ? its.dock : after.dock;
    return { dock, docks: engine.spaces.reach({ ...before, ...after }, its.docks.filter((d) => reached.includes(d))).filter((d) => d !== dock) };
  };
  // A record that cannot be read would keep everything else in the space from going.
  mend(engine);
  for (const { id } of engine.all("select id from tasks where space_id = ? and finished_at is null order by id", before.id)) {
    engine.about(id as number, () => {
      const task = engine.getTask(id as number);
      const { dock, docks } = placed(task);
      const writes = bring(engine, task, { to, entry, scouted });
      engine.run("update tasks set dock = ?, docks = ?, writes = ?, fresh_next = 1, blocked = null, updated_at = ?, revision = revision + 1 where id = ?", dock, JSON.stringify(docks), JSON.stringify(writes), engine.stamp(), task.id);
      leaveOthers(engine, task.id, to, writes);
      engine.emit(task.id, null, by, "task.runner_changed", { from: before.runner, runner: to, dock, docks });
    });
  }
  const docks = docksOn(engine, before.runner, to, entry);
  // Whatever is finished may be opened again. There may be thousands, so nobody looks for its directories before that.
  for (const was of engine.all("select id, dock, docks, writes from tasks where space_id = ? and finished_at is not null", before.id)) {
    const its = placed({ dock: was.dock as string, docks: JSON.parse(was.docks as string) as string[] });
    engine.run("update tasks set dock = ?, docks = ?, writes = ?, fresh_next = 1, revision = revision + 1 where id = ?", its.dock, JSON.stringify(its.docks), JSON.stringify(relocated(stored(was.writes), docks, null)), was.id as number);
  }
  for (const { id, writes } of engine.all("select id, writes from automations where space_id = ? and removed_at is null order by id", before.id)) {
    engine.run("update automations set writes = ?, revision = revision + 1 where id = ?", JSON.stringify(relocated(stored(writes), docks, scouted?.runner === to ? scouted : null)), id as number);
    engine.emit(null, null, by, "automation.changed", { automationId: id as number, space: before.id, change: "relocated" });
  }
}

/** Asks the machines what a move would mean, before anything is changed. */
export class Relocation {
  constructor(private readonly engine: Engine, private readonly runners: Pick<Runners, "look" | "ask" | "away">) {}

  /** For a space, which begins in another dock there. */
  async space(space: Space, to: string, dock: string): Promise<Scouted> {
    await this.runners.look({ runner: to, directories: [], machine: true });
    const tasks = this.unfinished(space.id);
    return this.scout(space.runner, to, { before: space.dock, after: dock }, tasks, [...tasks, ...this.automations(space.id)].flatMap((one) => one.writes));
  }

  /** For one task that goes to a space on another machine. */
  async task(task: Task, to: Space): Promise<Scouted> {
    await this.runners.look({ runner: to.runner, directories: [], machine: true });
    const writes = stored(this.engine.one("select writes from tasks where id = ?", task.id)!.writes);
    return this.scout(this.engine.runnerOf(task.space), to.runner, { before: task.dock, after: to.dock }, [{ task }], writes);
  }

  /** What a person should know before a space goes. */
  async preview(id: string, patch: Omit<SpacePatch, "revision"> & { runner: string }, by: Actor): Promise<SpaceMove> {
    const { engine, runners } = this;
    const { spaces, machines } = engine;
    if (by.kind !== "person") throw new CommandError("forbidden", "only a person can change a space");
    const space = spaces.seenBy(by, id);
    const { runner } = patch;
    if (runner === space.runner) throw new CommandError("invalid_input", `the space "${id}" is on the machine "${nameOf(engine, runner)}" already`);
    await runners.look({ runner, directories: [], machine: true });
    const refused = whyNot(engine, id);
    if (refused.length && runners.away(space.runner)) refused.push(`the machine "${nameOf(engine, space.runner)}" is away, so nothing there ends as long as it is; if it does not come back, give it up: \`tjorch runner lost ${nameOf(engine, space.runner)}\``);
    const move: SpaceMove = { runner, name: nameOf(engine, runner), refused, away: null, places: [], left: [], missing: [] };
    let dock: string;
    try {
      const after = spaces.patched(space, patch, by);
      dock = after.dock;
      if (after.agent !== null) machines.checkAgent(runner, after.agent, after.model);
    } catch (err) {
      if (!(err instanceof CommandError)) throw err;
      return { ...move, refused: [err.message, ...refused] };
    }
    const scouted = await this.space(space, runner, dock);
    const docks = docksOn(engine, space.runner, runner, { before: space.dock, after: dock });
    const places = new Map<string, string>();
    const missing = new Map<string, string[]>();
    const lacks = (what: string, who: string) => void missing.set(what, [...(missing.get(what) ?? []), who]);
    const check = (who: string, writes: StoredWrite[], agent: string | null, model: string | null) => {
      for (const write of writes) {
        const place = placeOf(write, docks, scouted);
        if (place) places.set(write.directory, place.path);
        else lacks(`nothing there takes the place of ${write.directory}: ${placesFor(write, docks).map((d) => scouted.missing.get(d) ?? `${d} is not in a git repository`).join("; ")}`, who);
      }
      try {
        if (agent !== null) machines.checkAgent(runner, agent, model);
      } catch (err) {
        lacks(messageOf(err), who);
      }
    };
    const tasks = this.unfinished(id);
    for (const { task, writes } of tasks) check(`task ${task.id}`, writes, task.agent, task.model);
    for (const automation of this.automations(id)) {
      check(`automation ${automation.id}`, automation.writes, automation.agent, null);
      if (automation.probe && machines.of(runner)?.probes === false) lacks("no probe may run on that machine", `automation ${automation.id}`);
    }
    const lost = (checkout: LeftBehind) => checkout.uncommitted !== 0 || checkout.unpushed !== 0;
    return {
      ...move,
      away: scouted.away,
      places: [...places].map(([from, to]) => ({ from, to })),
      left: tasks.flatMap(({ task }) => {
        const checkouts = scouted.left.get(task.id)?.checkouts.filter(lost) ?? [];
        return checkouts.length ? [{ task: task.id, title: task.title, checkouts }] : [];
      }),
      missing: [...missing].map(([what, who]) => `${what} (${who.join(", ")})`),
    };
  }

  private async scout(from: string, to: string, entry: { before: string; after: string }, tasks: Array<{ task: Task }>, writes: StoredWrite[]): Promise<Scouted> {
    const docks = docksOn(this.engine, from, to, entry);
    const [found, left] = await Promise.all([this.places(to, new Set(writes.flatMap((write) => placesFor(write, docks)))), this.left(from, tasks)]);
    return { runner: to, ...found, ...left };
  }

  /** Each is asked for alone: one that is missing says nothing about the others. */
  private async places(runner: string, directories: Set<string>): Promise<Pick<Scouted, "places" | "missing">> {
    const places: Scouted["places"] = new Map();
    const missing: Scouted["missing"] = new Map();
    await Promise.all(
      [...directories].map(async (directory) => {
        try {
          places.set(directory, (await this.runners.look({ runner, directories: [directory] })).get(directory)!);
        } catch (err) {
          if (passes(err)) throw err;
          missing.set(directory, messageOf(err));
        }
      }),
    );
    return { places, missing };
  }

  /** The machine that is left may be away for good, which is a reason to leave it. */
  private async left(runner: string, tasks: Array<{ task: Task }>): Promise<Pick<Scouted, "left" | "away">> {
    const left: Scouted["left"] = new Map();
    let away: string | null = null;
    for (const { task } of tasks) {
      if (task.state === "running" || !hasWorked(this.engine, task.id, runner)) continue;
      let checkouts = unknown(this.engine, task);
      if (checkouts.length && away === null) {
        try {
          checkouts = await this.runners.ask(runner, "unpushed", { agent: task.agent, directories: checkouts.map((c) => c.directory) });
        } catch (err) {
          if (passes(err)) away = messageOf(err);
        }
      }
      left.set(task.id, { revision: task.revision, checkouts });
    }
    return { left, away };
  }

  private unfinished(space: string): Array<{ task: Task; writes: StoredWrite[] }> {
    return readable(this.engine.all("select id, writes from tasks where space_id = ? and finished_at is null order by id", space), ({ id, writes }) => ({ task: this.engine.getTask(id as number), writes: stored(writes) }));
  }

  private automations(space: string): Array<{ id: number; writes: StoredWrite[]; agent: string | null; probe: boolean }> {
    return readable(this.engine.all("select id, writes, agent, probe from automations where space_id = ? and removed_at is null order by id", space), (row) => ({ id: row.id as number, writes: stored(row.writes), agent: row.agent as string | null, probe: row.probe !== null }));
  }
}
