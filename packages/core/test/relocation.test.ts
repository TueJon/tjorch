import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Automations, Checks, CommandError, Dispatcher, person, Relocation, renderBrief, type LeftBehind, type NewTask, type Runners, type SpacePatch } from "@tjorch/core";
import { placesFor } from "../src/relocation.js";
import { agentThere, nobodyThere } from "./docks.js";
import { endWith, jo, setup } from "./helpers.js";

const FAR = "far";
const at = (root: string, name: string) => ({ directory: join(root, name) });
const ann = person("operator");
const nothing: Omit<LeftBehind, "directory"> = { branch: null, uncommitted: 0, unpushed: 0 };

/**
 * Two machines and what they say. The space "shop" is on the first one; it begins in the dock "shop" and reaches "lib".
 * Both machines have the two docks, in other directories.
 */
function world() {
  const s = setup();
  const { engine } = s;
  const near = engine.firstRunner();
  engine.run("insert into runners (id, name) values (?, 'studio')", FAR);
  const [here, there] = [s.ws("near"), s.ws("far")];
  const docks = (root: string, ids: string[]) => ids.map((id) => ({ id, title: id, directory: join(root, id), attachable: true }));
  const says = (runner: string, root: string, ids: string[], agents = ["fake"]) =>
    engine.machines.says(runner, { places: 4, worktrees: join(root, "worktrees"), agents: agents.map((name) => agentThere(name)), agent: agents[0]!, accounts: [], docks: docks(root, ids), dock: ids[0]!, probes: true, battery: false, short: null });
  says(near, here, ["shop", "lib"]);
  says(FAR, there, ["shop", "lib"]);
  engine.spaces.create({ id: "shop", title: "Shop", dock: "shop", docks: [{ id: "lib", attach: "always" }], members: ["jo", "operator"] }, ann);

  /** The repositories there are, on either machine. */
  const repositories = new Set([join(here, "shop"), join(here, "lib"), join(there, "shop"), join(there, "lib")]);
  const unpushed = new Map<string, Omit<LeftBehind, "directory">>();
  const away = new Set<string>();
  const gone = (runner: string) => (away.has(runner) ? new CommandError("away", `the machine "${runner}" is away`) : null);
  const runners = {
    away: gone,
    look: async ({ runner, directories }: { runner: string; directories: string[] }) => {
      const why = gone(runner);
      if (why) throw why;
      return new Map(
        directories.map((directory) => {
          if (!repositories.has(directory) || !directory.startsWith(runner === FAR ? there : here)) throw new CommandError("not_found", `there is no directory ${directory}`);
          return [directory, { path: directory, git: true }];
        }),
      );
    },
    ask: async (runner: string, _: string, { directories }: { directories: string[] }) => {
      const why = gone(runner);
      if (why) throw why;
      return directories.map((directory) => ({ directory, ...nothing, ...unpushed.get(directory) }));
    },
  } as unknown as Runners;
  const relocation = new Relocation(engine, runners);

  const create = (goal: string, more: Partial<NewTask> = {}) =>
    engine.createTask({ goal, agent: "fake", space: "shop", ...more }, jo, new Map([...repositories].map((path) => [path, { path, git: true }])));
  /** Moves the space as the API does: the machines are asked first, then one transaction. */
  const go = async (patch: Partial<SpacePatch> = {}, runner = FAR) => {
    const space = engine.spaces.get("shop");
    const scouted = await relocation.space(space, runner, patch.dock ?? space.dock);
    return engine.spaces.update("shop", { revision: engine.spaces.get("shop").revision, runner, ...patch }, ann, scouted);
  };
  const preview = (patch: Partial<SpacePatch> = {}) => relocation.preview("shop", { runner: FAR, ...patch }, ann);
  const events = (kind: string) => engine.all("select payload from events where kind = ? order by id", kind).map(({ payload }) => JSON.parse(payload as string) as Record<string, unknown>);
  const brief = (task: number) => renderBrief(engine.briefs.preview({ task }));
  return { ...s, near, here, there, says, repositories, unpushed, away, relocation, create, go, preview, events, brief };
}

describe("where a directory is on another machine", () => {
  const docks = [
    { before: "/a/shop", after: "/b/work/shop" },
    { before: "/a/shop/lib", after: "/b/lib" },
  ];
  it.each([
    ["the dock itself", "/a/shop", true, ["/b/work/shop"]],
    ["what is in a dock goes with the innermost one", "/a/shop/lib/src", null, ["/b/lib/src"]],
    ["a checkout the dock is in goes with the dock", "/a", true, ["/b/work/shop"]],
    ["a directory around the dock that is no checkout does not", "/a", false, ["/b/work", "/a"]],
    ["a neighbour may lie beside the dock there, too, or have the same path everywhere", "/a/docs", true, ["/b/work/docs", "/a/docs"]],
    ["a name that only begins like a dock is no part of it", "/a/shopping", true, ["/b/work/shopping", "/a/shopping"]],
  ] as const)("%s", (_, directory, git, places) => {
    expect(placesFor({ directory, git }, docks)).toEqual(places);
  });

  it("is the same path if the machine does not have the dock", () => {
    expect(placesFor({ directory: "/a/shop", git: true }, [])).toEqual(["/a/shop"]);
  });
});

describe("a space goes to another machine", () => {
  it("takes its unfinished tasks along: docks, writes and notes, but no context", async () => {
    const w = world();
    const task = w.create("a", { writes: [at(w.here, "shop"), at(w.here, "lib")], docks: ["lib"] });
    w.again(task.id);
    const space = await w.go();
    expect(space).toMatchObject({ runner: FAR, dock: "shop", docks: [{ id: "lib" }] });
    expect(w.engine.getTask(task.id)).toMatchObject({ dock: "shop", docks: ["lib"], writes: [{ directory: join(w.there, "shop"), git: true }, { directory: join(w.there, "lib"), git: true }] });
    expect(w.events("space.changed").at(-1)).toEqual({ space: "shop", change: "moved", from: w.near, runner: FAR });
    expect(w.events("task.runner_changed")).toEqual([{ from: w.near, runner: FAR, dock: "shop", docks: ["lib"] }]);
    const next = w.claim(task.id);
    expect(next.turn).toMatchObject({ mode: "fresh" });
    expect(w.engine.one("select runner_id from turns where id = ?", next.turn.id)!.runner_id).toBe(FAR);
  });

  it("lets what is finished be opened again there: nobody has looked for its directories, so somebody does before the turn", async () => {
    const w = world();
    const task = w.create("a", { writes: [at(w.here, "lib")] });
    w.again(task.id);
    w.engine.close(task.id, "enough", jo);
    await w.go();
    expect(w.events("task.runner_changed")).toEqual([]);
    expect(w.engine.getTask(task.id)).toMatchObject({ state: "closed", writes: [{ directory: join(w.there, "lib"), git: null }] });
    w.engine.reopen(task.id, "one more thing", jo);
    expect(w.brief(task.id)).toContain('you worked on "here" before');
    const next = w.claim(task.id);
    expect(next.turn).toMatchObject({ mode: "fresh" });
    expect(w.engine.one("select runner_id from turns where id = ?", next.turn.id)!.runner_id).toBe(FAR);
  });

  it("goes although a record in it cannot be read", async () => {
    const w = world();
    const [broken, other] = [w.create("a", { writes: [at(w.here, "lib")] }), w.create("b")];
    const automations = new Automations(w.engine, nobodyThere(w.engine));
    const { id } = automations.create({ title: "nightly", goal: "g", schedule: "0 3 * * *", agent: "fake", space: "shop", writes: [] }, jo, new Map());
    w.engine.run("update tasks set writes = '{' where id = ?", broken.id);
    w.engine.run("update automations set writes = '{' where id = ?", id);
    expect(await w.go()).toMatchObject({ runner: FAR });
    expect(w.engine.activeWait(broken.id)?.reason).toMatch(/could not be read/);
    expect(automations.get(id)).toMatchObject({ enabled: false });
    expect(w.engine.getTask(other.id).writes).toMatchObject([{ directory: join(w.there, "shop") }]);
  });

  it("begins in another dock there, if it is told so", async () => {
    const w = world();
    w.says(FAR, w.there, ["main", "lib"]);
    w.repositories.add(join(w.there, "main"));
    const task = w.create("a");
    await expect(w.go()).rejects.toThrow(/dock/);
    expect(w.engine.spaces.get("shop").runner).toBe(w.near);
    await w.go({ dock: "main" });
    expect(w.engine.getTask(task.id)).toMatchObject({ dock: "main", writes: [{ directory: join(w.there, "main"), git: true }] });
  });

  it("sends its automations along, with a new revision", async () => {
    const w = world();
    const automations = new Automations(w.engine, nobodyThere(w.engine));
    const { id, revision } = automations.create({ title: "nightly", goal: "g", schedule: "0 3 * * *", agent: "fake", space: "shop", writes: [at(w.here, "lib")] }, jo, new Map([[join(w.here, "lib"), { path: join(w.here, "lib"), git: true }]]));
    await w.go();
    expect(automations.get(id)).toMatchObject({ revision: revision + 1, writes: [{ directory: join(w.there, "lib"), git: true }] });
    expect(w.events("automation.changed").at(-1)).toEqual({ automationId: id, space: "shop", change: "relocated" });
  });

  it("does not go while something of it runs, or somebody holds a session", async () => {
    const w = world();
    const [running, held, opened] = [w.create("a"), w.create("b", { writes: [] }), w.create("c", { writes: [] })];
    w.again(held.id);
    w.engine.takeOver(held.id, "now", jo);
    const session = w.again(opened.id).session.id;
    const { turn } = w.claim(running.id);
    w.engine.run("insert into terminals (run, session_id, runner_id) values ('t', ?, ?)", session, w.near);
    const reasons = [`task ${running.id} is running; wait for the end of the turn or stop it`, `the session of task ${held.id} is taken over; hand it back first`, `a terminal of task ${opened.id} has not ended yet`];
    expect((await w.preview()).refused).toEqual(reasons);
    await expect(w.go()).rejects.toThrow(`the space "shop" cannot go to another machine now: ${reasons.join("; ")}`);
    expect(w.engine.spaces.get("shop").runner).toBe(w.near);
    expect(w.events("task.runner_changed")).toEqual([]);

    w.away.add(w.near);
    expect((await w.preview()).refused.at(-1)).toContain("`tjorch runner lost");
    w.away.clear();
    endWith(w.engine, turn.id, { notes: "n", kind: "fresh" });
    w.engine.endTurn(turn.id, { exit: "ok" });
    w.engine.run("delete from terminals");
    w.engine.handBack(held.id, "go on", jo);
    expect((await w.preview()).refused).toEqual([]);
    expect((await w.go()).runner).toBe(FAR);
  });

  it("goes also if nobody could look: the next turn looks, and what is unknown is said to be", async () => {
    const w = world();
    const task = w.create("a");
    w.again(task.id);
    w.engine.spaces.update("shop", { revision: w.engine.spaces.get("shop").revision, runner: FAR }, ann);
    expect(w.engine.getTask(task.id).writes).toMatchObject([{ directory: join(w.there, "shop"), git: null }]);
    expect(w.brief(task.id)).toContain(`${join(w.here, "shop")}: nobody could look what of it is nowhere else`);
  });

  it("believes what the machines said only of the task as it was then, and of the machine it goes to", async () => {
    const w = world();
    const [same, changed] = [w.create("a"), w.create("b", { writes: [at(w.here, "lib")] })];
    w.again(same.id);
    w.again(changed.id);
    const scouted = await w.relocation.space(w.engine.spaces.get("shop"), FAR, "shop");
    w.again(changed.id);
    w.engine.spaces.update("shop", { revision: w.engine.spaces.get("shop").revision, runner: FAR }, ann, scouted);
    const left = () => w.engine.all("select task_id, runner_id, uncommitted from left_behind order by task_id, runner_id").map((row) => Object.values(row));
    expect(left()).toEqual([[same.id, w.near, 0], [changed.id, w.near, null]]);
    // Back again, with an answer about the other machine: it counts for nothing.
    w.engine.spaces.update("shop", { revision: w.engine.spaces.get("shop").revision, runner: w.near }, ann, scouted);
    expect(w.engine.getTask(same.id).writes).toMatchObject([{ directory: join(w.here, "shop"), git: null }]);
    expect(left()).toHaveLength(2);
  });

  it("gives back the checkouts its tasks kept for themselves", async () => {
    const w = world();
    const task = w.create("a");
    w.again(task.id);
    const kept = () => w.engine.all("select runner_id, path from locks where task_id = ?", task.id).map((row) => Object.values(row));
    w.engine.lockCheckouts(w.engine.getTask(task.id));
    expect(kept()).toEqual([[w.near, join(w.here, "shop")]]);
    await w.go();
    expect(kept()).toEqual([]);
  });

  it("says before what comes of it, and changes nothing", async () => {
    const w = world();
    const docs = join(w.here, "docs");
    w.repositories.add(docs);
    w.repositories.delete(join(w.there, "lib"));
    w.says(w.near, w.here, ["shop", "lib"], ["fake", "x"]);
    const [clean, dirty, elsewhere] = [w.create("a"), w.create("b", { writes: [at(w.here, "lib")] }), w.create("c", { writes: [{ directory: docs }], agent: "x" })];
    for (const { id } of [clean, dirty, elsewhere]) w.again(id);
    w.unpushed.set(join(w.here, "lib"), { branch: "fix", uncommitted: 2, unpushed: 1 });
    const before = w.engine.lastEventId();
    const move = await w.preview();
    expect(move).toMatchObject({ runner: FAR, name: "studio", refused: [], away: null, places: [{ from: join(w.here, "shop"), to: join(w.there, "shop") }] });
    expect(move.missing).toHaveLength(3);
    expect(move.missing[0]).toMatch(new RegExp(`^nothing there takes the place of ${join(w.here, "lib")}: there is no directory .* \\(task ${dirty.id}\\)$`));
    expect(move.missing[1]).toContain(`takes the place of ${docs}`);
    expect(move.missing[2]).toMatch(new RegExp(`x.*\\(task ${elsewhere.id}\\)$`));
    expect(w.engine.lastEventId()).toBe(before);
    expect(w.engine.spaces.get("shop").runner).toBe(w.near);
  });

  it("can be left although the machine it was on is away, but not go to one that is", async () => {
    const w = world();
    const task = w.create("a");
    w.again(task.id);
    w.away.add(w.near);
    const move = await w.preview();
    expect(move.away).toContain("is away");
    expect(move.left).toMatchObject([{ task: task.id, checkouts: [{ uncommitted: null, unpushed: null }] }]);
    expect((await w.go()).runner).toBe(FAR);
    await expect(w.go({}, w.near)).rejects.toMatchObject({ code: "away" });
    expect(w.engine.spaces.get("shop").runner).toBe(FAR);
  });

  it("asks for another agent where its own is missing, and not for the model that one had", async () => {
    const w = world();
    w.engine.spaces.update("shop", { revision: 1, agent: "fake", model: "big" }, ann);
    w.engine.machines.says(FAR, { ...w.engine.machines.known(FAR), agents: [agentThere("x", { models: false })], agent: "x" });
    expect((await w.preview()).refused).toEqual([expect.stringContaining('no agent named "fake"')]);
    expect((await w.preview({ agent: "x" })).refused).toEqual([]);
    expect(await w.go({ agent: "x" })).toMatchObject({ runner: FAR, agent: "x", model: null });
  });

  it("is a matter for persons, and for another machine", async () => {
    const w = world();
    await expect(w.relocation.preview("shop", { runner: w.near }, ann)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(w.relocation.preview("shop", { runner: FAR }, { kind: "service", id: "ci" })).rejects.toMatchObject({ code: "forbidden" });
    expect((await w.preview({ dock: "nowhere" })).refused[0]).toContain("nowhere");
  });
});

describe("what a task leaves on a machine", () => {
  it("is in the brief until a turn on the new one has ended well", async () => {
    const w = world();
    const task = w.create("a", { writes: [at(w.here, "shop"), at(w.here, "lib")] });
    w.again(task.id);
    w.unpushed.set(join(w.here, "shop"), { branch: "fix", uncommitted: 2, unpushed: 1 });
    expect(w.brief(task.id)).not.toContain("another machine");
    await w.go();
    const said = w.brief(task.id);
    expect(said).toContain("This task has gone to another machine");
    expect(said).toContain(`- ${join(w.here, "shop")}, on branch fix: 2 changed files not committed, 1 commit not pushed`);
    expect(said).toContain(`- ${join(w.here, "lib")}: everything is pushed`);
    w.again(task.id, { exit: "failed", failure: { kind: "error" } });
    expect(w.brief(task.id)).toContain("on branch fix");
    w.again(task.id);
    expect(w.brief(task.id)).not.toContain("another machine");
    await w.go({}, w.near);
    expect(w.brief(task.id)).toContain('you worked on "studio" before');
  });

  it("is nothing if it never worked there", async () => {
    const w = world();
    const task = w.create("a");
    await w.go();
    expect(w.engine.all("select * from left_behind")).toEqual([]);
    expect(w.brief(task.id)).not.toContain("another machine");
  });

  it("holds for a task that goes alone to a space on another machine", async () => {
    const w = world();
    w.engine.spaces.create({ id: "studio", title: "Studio", dock: "shop", members: ["jo", "operator"], runner: FAR }, ann);
    const task = w.create("a");
    w.again(task.id);
    w.unpushed.set(join(w.here, "shop"), { branch: "fix", uncommitted: 1, unpushed: 0 });
    const scouted = await w.relocation.task(w.engine.getTask(task.id), w.engine.spaces.get("studio"));
    const moved = w.engine.move(task.id, { space: "studio" }, jo, new Map(), scouted);
    expect(moved).toMatchObject({ space: "studio", dock: "shop", writes: [{ directory: join(w.there, "shop"), git: true }] });
    expect(w.brief(task.id)).toContain("on branch fix: 1 changed file not committed");
    expect(() => w.engine.takeOver(task.id, "now", jo)).toThrow(/stayed on another machine/);
  });
});

describe("what is asked of a machine", () => {
  it("is asked where it was meant, also after the space has gone", async () => {
    const w = world();
    const checks = new Checks(w.engine);
    const asked: string[] = [];
    checks.register("git:commit", { spaces: "*", pollOn: async (runner) => (asked.push(runner), { done: false }) });
    const park = (id: number) => w.turn(id, { kind: "wait", reason: "r", check: { name: "git:commit", args: {} }, until: w.later(3_600_000) });
    const [before, after] = [w.create("a", { writes: [] }), w.create("b", { writes: [] })];
    park(before.id);
    await w.go();
    park(after.id);
    checks.poll();
    await checks.idle();
    expect(asked.sort()).toEqual([w.near, FAR].sort());
  });

  it("counts for nothing once the task has gone, not even that something is missing", async () => {
    const w = world();
    const task = w.engine.createTask({ goal: "a", agent: "fake", space: "shop" }, jo);
    const looks: Array<{ runner: string; directories: string[]; refuse(err: Error): void }> = [];
    const runners = {
      ready: () => new Map([w.near, FAR].map((runner) => [runner, { boot: "b", places: 1 }])),
      inTheWay: () => new Map(),
      look: (what: { runner: string; directories: string[] }) => new Promise((_, refuse) => void looks.push({ ...what, refuse })),
    };
    const dispatcher = new Dispatcher(w.engine, { runners, log: () => {} } as unknown as ConstructorParameters<typeof Dispatcher>[1]);
    const refused = () => (looks.at(-1)!.refuse(new CommandError("not_found", "there is no such directory")), new Promise((r) => setImmediate(r)));
    dispatcher.tick();
    await w.go();
    w.engine.run("update tasks set writes = json_replace(writes, '$[0].git', null) where id = ?", task.id);
    await refused();
    expect(w.engine.getTask(task.id).state).toBe("queued");
    dispatcher.tick();
    expect(looks.map(({ runner, directories }) => [runner, directories])).toEqual([[w.near, [join(w.here, "shop")]], [FAR, [join(w.there, "shop")]]]);
    await refused();
    expect(w.engine.activeWait(task.id)!.reason).toContain("there is no such directory");
  });
});
