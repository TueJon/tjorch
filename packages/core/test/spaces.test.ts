import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Automations, Engine, openDb, person, renderBrief, service, type NewSpace } from "../src/index.js";
import { directoryDocks } from "./docks.js";
import { jo, kim } from "./helpers.js";

const operator = person("ann");

/** A machine with the docks home, team, lab, shop and shut; the last one does not let itself be attached. */
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tjorch-spaces-")));
  const known = ["home", "team", "lab", "shop", "shut"].map((id) => (mkdirSync(join(root, id)), { id, title: id, directory: join(root, id), attachable: id !== "shut" }));
  const docks = directoryDocks({ list: () => known, find: (id) => known.find((d) => d.id === id) });
  const engine = new Engine(openDb(":memory:"), { docks, operator: "ann", defaultAgent: "a", holdSeconds: 0 });
  engine.spaces.begin("home");
  const team = (extra: Partial<NewSpace> = {}) => engine.spaces.create({ id: "team", title: "Team", dock: "team", docks: [{ id: "lab", attach: "always" }, { id: "shop", attach: "on_request" }], members: ["jo", "kim"], ...extra }, operator);
  const create = (extra: object = {}, by = jo) => engine.createTask({ goal: "g", writes: [], ...extra }, by);
  const claim = (id: number) => engine.claim(id, { adapter: "fake", account: "acc", cwd: "/x" })!;
  return { engine, known, team, create, claim };
}

describe("a space", () => {
  it("everybody has of their own, from the first time they are seen, on the first dock", () => {
    const { engine } = setup();
    expect(engine.spaces.list(operator)).toMatchObject([{ id: "ann", owner: "ann", members: ["ann"], dock: "home", docks: [] }]);
    expect(engine.spaces.own("Jo Müller")).toMatchObject({ id: "jo-mu-ller", owner: "Jo Müller", members: ["Jo Müller"] });
    expect(engine.spaces.own("Jo Müller").id).toBe("jo-mu-ller"); // the same one again
    expect(engine.spaces.own("jo mu ller").id).toBe("jo-mu-ller-2");
  });

  it("gives its tasks their entry dock, the docks that are always there, the agent, and nothing else", () => {
    const { create, team } = setup();
    team({ agent: "codex", model: "big" });
    expect(create()).toMatchObject({ space: "jo", dock: "home", docks: [], agent: "a", model: null });
    expect(create({ space: "team" })).toMatchObject({ space: "team", dock: "team", docks: ["lab"], agent: "codex", model: "big" });
    expect(create({ space: "team", agent: "other" })).toMatchObject({ agent: "other", model: null }); // a model belongs to an agent
    expect(create({ space: "team", docks: ["shop"] }).docks).toEqual(["lab", "shop"]);
  });

  it("refuses a dock outside of its list, to people and agents alike, and says which there are", () => {
    const { engine, create, claim, team } = setup();
    team();
    const why = 'tasks in the space "team" cannot reach the dock "home"; they reach team, lab, shop';
    expect(() => create({ space: "team", docks: ["home"] })).toThrow(why);
    const c = claim(create({ space: "team" }).id);
    expect(() => engine.createChildTask(c.turn.id, c.token, { goal: "g", docks: ["home"] })).toThrow(why);
    expect(engine.createChildTask(c.turn.id, c.token, { goal: "g", docks: ["shop"] })).toMatchObject({ space: "team", docks: ["lab", "shop"] });
    expect(renderBrief(engine.briefData(c.turn.id))).toContain("shop"); // the agent reads what it may ask for
  });

  it("keeps child tasks: an agent cannot start one anywhere else", () => {
    const { engine, create, claim, team } = setup();
    team();
    const c = claim(create({ space: "team" }).id);
    expect(engine.createChildTask(c.turn.id, c.token, { goal: "g" }).space).toBe("team");
    expect(() => engine.createChildTask(c.turn.id, c.token, { goal: "g", space: engine.spaces.own("jo").id })).toThrow(/a child task stays in the space of its parent, "team"; only a person moves it/);
  });

  it("does not exist for anybody but its members", () => {
    const { engine, create, team } = setup();
    team({ members: ["jo"] });
    const task = create({ space: "team" });
    expect(() => engine.spaces.seenBy(kim, "team")).toThrow('there is no space "team"');
    expect(() => engine.spaces.require(kim, "tasks", task.id)).toThrow(`task ${task.id} does not exist`);
    expect(() => create({ space: "team" }, kim)).toThrow('there is no space "team"');
    expect(() => create({ space: "team", person: "kim" })).toThrow(/kim is not a member/);
    expect(engine.spaces.list(kim).map((s) => s.id)).not.toContain("team");
    expect(engine.spaces.list(service("bot")).map((s) => s.id)).toContain("team"); // programs come with the operator's word
    expect(engine.lists.tasks({ spaces: [engine.spaces.own("kim").id] }, {}).items).toEqual([]);
  });

  it("is moved to by people only, and a task begins anew there", () => {
    const { engine, create, claim, team } = setup();
    team();
    const task = create({ writes: undefined });
    expect(task.writes).toMatchObject([{ directory: engine.docks.find("home")!.directory }]);
    expect(() => engine.move(task.id, { space: "team" }, service("bot"))).toThrow(/only a person can move a task/);
    const c = claim(task.id);
    expect(() => engine.move(task.id, { space: "team" }, jo)).toThrow(/running|turn/);
    engine.endWith(c.turn.id, c.token, { kind: "wait", reason: "r", until: "2099-01-01T00:00:00Z", notes: "n" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.move(task.id, { space: "team", docks: ["shop"] }, jo)).toMatchObject({ space: "team", dock: "team", docks: ["lab", "shop"], writes: [{ directory: engine.docks.find("team")!.directory }] });
    engine.resume(task.id, jo);
    expect(claim(task.id).turn.mode).toBe("fresh");
  });

  it("lets nobody reach a dock through a space of their making that they did not reach before", () => {
    const { engine, team } = setup();
    engine.spaces.own("jo");
    expect(() => engine.spaces.create({ title: "Mine", dock: "team" }, jo)).toThrow('no space of yours reaches the dock "team"; ann can give it to a space');
    team();
    expect(engine.spaces.create({ title: "Mine", dock: "team", docks: [{ id: "home" }] }, jo)).toMatchObject({ dock: "team", docks: [{ id: "home", attach: "always" }], members: ["jo"] });
  });

  it("can give its tasks a worktree of their own, unless they say otherwise", () => {
    const { engine, known, team, create } = setup();
    execFileSync("git", ["init", "-q"], { cwd: known[1]!.directory });
    const lab = known[2]!.directory; // no git there
    const writes = (input?: object) => create({ space: "team", writes: input && [input] }).writes;
    const repo = { directory: known[1]!.directory, base: null };
    team();
    expect(writes()).toEqual([{ ...repo, worktree: false }]);
    expect(engine.spaces.update("team", { revision: 1, worktree: true }, jo).worktree).toBe(true);
    expect(writes()).toEqual([{ ...repo, worktree: true }]);
    expect(writes({ directory: ".", base: "main" })).toEqual([{ ...repo, base: "main", worktree: true }]);
    expect(writes({ directory: ".", worktree: false })).toEqual([{ ...repo, worktree: false }]);
    expect(writes({ directory: lab })).toEqual([{ directory: lab, worktree: false, base: null }]);
    expect(new Automations(engine).create({ goal: "g", space: "team" }, jo).writes).toEqual([{ ...repo, worktree: true }]);
  });

  it("refuses docks that are not there, cannot be attached or are named twice", () => {
    const { team } = setup();
    expect(() => team({ dock: "nope" })).toThrow('there is no dock "nope" here; there are home, team, lab, shop, shut');
    expect(() => team({ docks: [{ id: "shut" }] })).toThrow(/"shut" does not let itself be attached; allow it with: dock link shut/);
    expect(() => team({ docks: [{ id: "team" }] })).toThrow(/names each dock once/);
    expect(() => team({ language: "deutsch please" })).toThrow(/not a language tag/);
    expect(() => team({ model: "big" })).toThrow(/a model belongs to an agent/);
  });

  it("is changed on the revision that was seen, and not away from under somebody's work", () => {
    const { engine, create, team } = setup();
    team();
    expect(engine.spaces.update("team", { revision: 1, title: "The team" }, jo)).toMatchObject({ title: "The team", revision: 2, docks: [{ id: "lab" }, { id: "shop" }] });
    expect(() => engine.spaces.update("team", { revision: 1, title: "x" }, jo)).toThrow(/changed meanwhile/);
    create({ space: "team" }, kim);
    expect(() => engine.spaces.update("team", { revision: 2, members: ["jo"] }, jo)).toThrow(/are kim's; end them or hand them over first/);
    engine.spaces.own("jo");
    expect(() => engine.spaces.update("jo", { revision: 1, members: ["kim"] }, jo)).toThrow(/jo's own space/);
  });

  it("whose docks were taken back lets the next turn of a task start nowhere it may not", () => {
    const { engine, create, team } = setup();
    team();
    const task = create({ space: "team", docks: ["shop"] });
    expect(() => engine.spaces.check(engine.getTask(task.id))).not.toThrow();
    engine.spaces.update("team", { revision: 1, docks: [{ id: "lab" }] }, jo);
    expect(() => engine.spaces.check(engine.getTask(task.id))).toThrow(/cannot reach the dock "shop"/);
  });

  it("limits what automations reach", async () => {
    const { engine, team } = setup();
    team();
    const automations = new Automations(engine);
    const a = automations.create({ schedule: "0 0 1 1 *", goal: "g", space: "team", writes: [] }, jo);
    expect(engine.getTask((await automations.run(a.id, jo)).tasks[0]!.id)).toMatchObject({ dock: "team", docks: ["lab"] });
    expect(() => automations.create({ schedule: "0 0 1 1 *", goal: "g", space: "team", docks: ["home"], writes: [] }, jo)).toThrow(/cannot reach the dock "home"/);
  });
});
