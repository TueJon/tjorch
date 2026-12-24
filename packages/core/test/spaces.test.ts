import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Automations, Engine, openDb, person, renderBrief, service, type EndTurn, type NewSpace, type TurnOutcome } from "@tjorch/core";
import { createTask, lookedAt, move, directoryDocks, dockedAt, nobodyThere } from "./docks.js";
import { endWith, jo, kim } from "./helpers.js";

const operator = person("ann");

/** A machine with the docks home, team, lab, shop and shut; the last one does not let itself be attached. */
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tjorch-spaces-")));
  const known = ["home", "team", "lab", "shop", "shut"].map((id) => (mkdirSync(join(root, id)), { id, title: id, directory: join(root, id), attachable: id !== "shut" }));
  const docks = directoryDocks({ list: () => known });
  const engine = new Engine(openDb(":memory:"), { operator: "ann", holdSeconds: 0 });
  dockedAt(engine, [], { docks });
  engine.spaces.begin("home");
  const team = (extra: Partial<NewSpace> = {}) => engine.spaces.create({ id: "team", title: "Team", dock: "team", docks: [{ id: "lab", attach: "always" }, { id: "shop", attach: "on_request" }], members: ["jo", "kim"], ...extra }, operator);
  const create = (extra: object = {}, by = jo) => createTask(engine, { goal: "g", writes: [], ...extra }, by);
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
    expect(create()).toMatchObject({ space: "jo", dock: "home", docks: [], agent: "fake", model: null });
    expect(create({ space: "team" })).toMatchObject({ space: "team", dock: "team", docks: ["lab"], agent: "codex", model: "big" });
    expect(create({ space: "team", agent: "other" })).toMatchObject({ agent: "other", model: null }); // a model belongs to an agent
    expect(create({ space: "team", docks: ["shop"] }).docks).toEqual(["lab", "shop"]);
  });

  it("gives its tasks the first agent of its own machine, where neither they nor the space name one", () => {
    const { engine, create, team, known } = setup();
    team();
    engine.run("insert into runners (id, name) values ('far', 'far')");
    engine.machines.says("far", { ...engine.machines.of(engine.firstRunner())!, agent: "codex", docks: known });
    expect(create({ space: "team" }).agent).toBe("fake");
    engine.run("update spaces set runner_id = 'far' where id = 'team'");
    expect([create({ space: "team" }).agent, create().agent]).toEqual(["codex", "fake"]);
  });

  it("is on the machine it was made for, whose docks and agents count, and reaches nothing of another one", () => {
    const { engine, team, known } = setup();
    const near = engine.firstRunner();
    engine.run("insert into runners (id, name) values ('far', 'far')");
    expect(() => team({ runner: "far" })).toThrow("nothing is known of the machine with the agents");
    engine.machines.says("far", { ...engine.machines.of(near)!, docks: known.filter(({ id }) => id !== "lab") });
    expect(() => team({ runner: "far" })).toThrow('there is no dock "lab" on that machine; there are home, team, shop, shut');
    expect(team({ runner: "far", docks: [] })).toMatchObject({ id: "team", runner: "far", dock: "team" });
    expect(engine.spaces.create({ title: "Near", dock: "home" }, operator).runner).toBe(near);
    // jo is in a space that begins in the dock "team" of the other machine; that says nothing about the one here.
    expect(() => engine.spaces.create({ title: "Mine", dock: "team" }, jo)).toThrow('no space of yours reaches the dock "team"');
    expect(engine.spaces.create({ title: "Mine", dock: "team", runner: "far" }, jo).runner).toBe("far");
    const { revision } = engine.spaces.get("team");
    expect(() => engine.spaces.update("team", { revision, docks: [{ id: "lab", attach: "always" }] }, operator)).toThrow('there is no dock "lab" on that machine');
  });

  it("takes no directories that whoever names them says are on another machine", () => {
    const { engine, team, create } = setup();
    engine.run("insert into runners (id, name) values ('far', 'workshop')");
    team();
    const near = engine.firstRunner();
    for (const runner of [near, "here", undefined]) expect(create({ space: "team", runner }).id).toBeGreaterThan(0);
    const elsewhere = 'the space "team" works on the machine "here", and the directories are on "workshop"; name some of "here", or a space that works where these are';
    for (const runner of ["far", "workshop"]) expect(() => create({ space: "team", runner })).toThrow(elsewhere);
    expect(() => create({ space: "team", runner: "gone" })).toThrow('the directories are on one this server does not know');
    // It is refused before that machine is asked what is at the path.
    expect(() => engine.directoriesOf({ space: "team", writes: [{ directory: "/x" }], runner: "far" }, jo)).toThrow(elsewhere);

    const automations = new Automations(engine, nobodyThere(engine));
    const automation = { schedule: "0 0 1 1 *", goal: "g", space: "team", writes: [] };
    expect(() => automations.create({ ...automation, runner: "workshop" }, jo)).toThrow(elsewhere);
    const { id, revision } = automations.create({ ...automation, runner: "here" }, jo);
    expect(() => automations.update(id, { revision, runner: "far" }, jo)).toThrow(elsewhere);
  });

  it("refuses a dock outside of its list, to people and agents alike, and says which there are", () => {
    const { engine, create, claim, team } = setup();
    team();
    const why = 'tasks in the space "team" cannot reach the dock "home"; they reach team, lab, shop';
    expect(() => create({ space: "team", docks: ["home"] })).toThrow(why);
    const c = claim(create({ space: "team" }).id);
    expect(() => engine.createChildTask(c.turn.id, { goal: "g", docks: ["home"] })).toThrow(why);
    expect(engine.createChildTask(c.turn.id, { goal: "g", docks: ["shop"] })).toMatchObject({ space: "team", docks: ["lab", "shop"] });
    expect(renderBrief(engine.briefs.of(c.turn.id))).toContain("shop"); // the agent reads what it may ask for
  });

  it("keeps child tasks: an agent cannot start one anywhere else", () => {
    const { engine, create, claim, team } = setup();
    team();
    const c = claim(create({ space: "team" }).id);
    expect(engine.createChildTask(c.turn.id, { goal: "g" }).space).toBe("team");
    expect(() => engine.createChildTask(c.turn.id, { goal: "g", space: engine.spaces.own("jo").id })).toThrow(/a child task stays in the space of its parent, "team"; only a person moves it/);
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
    expect(task.writes).toMatchObject([{ directory: engine.machines.dock(engine.firstRunner(), "home")!.directory }]);
    expect(() => move(engine, task.id, { space: "team" }, service("bot"))).toThrow(/only a person can move a task/);
    const c = claim(task.id);
    expect(() => move(engine, task.id, { space: "team" }, jo)).toThrow(/running|turn/);
    endWith(engine, c.turn.id, { kind: "wait", reason: "r", until: "2099-01-01T00:00:00Z", notes: "n" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(move(engine, task.id, { space: "team", docks: ["shop"] }, jo)).toMatchObject({ space: "team", dock: "team", docks: ["lab", "shop"], writes: [{ directory: engine.machines.dock(engine.firstRunner(), "team")!.directory }] });
    engine.resume(task.id, jo);
    expect(claim(task.id).turn.mode).toBe("fresh");
  });

  it("keeps what comes of a task that was moved there: the agent it was created by, and whoever sees that one, only learn that it is over", () => {
    const { engine, create, claim, team } = setup();
    team();
    const parent = create({ space: "team" });
    const first = claim(parent.id);
    const [moved, stays, stuck] = ["Secret plan", "Open plan", "Secret bill"].map((title) => engine.createChildTask(first.turn.id, { goal: title, title }));
    // Between two turns a person takes two of them away.
    for (const { id } of [moved!, stuck!]) move(engine, id, { space: engine.spaces.own("jo").id }, jo);
    const refusal = () => {
      try {
        endWith(engine, first.turn.id, { kind: "done", result: "r", notes: "n" });
      } catch (err) {
        return (err as Error).message;
      }
      return "";
    };
    expect(refusal()).toContain(`(${moved!.id} in another space, ${stays!.id} "Open plan", ${stuck!.id} in another space)`);
    const run = (id: number, ending: EndTurn, result: TurnOutcome = { exit: "ok" }) => {
      const c = claim(id);
      endWith(engine, c.turn.id, { notes: "n", ...ending } as EndTurn);
      engine.endTurn(c.turn.id, result);
    };
    endWith(engine, first.turn.id, { kind: "wait", reason: "the three", forChildren: true, notes: "n" });
    engine.endTurn(first.turn.id, { exit: "ok" });
    run(moved!.id, { kind: "done", result: "The secret result" });
    run(stays!.id, { kind: "done", result: "The open result" });
    run(stuck!.id, { kind: "ask", decision: { title: "Pay the secret bill?", background: "Why now." } });
    engine.tick();
    // One of them needs a person. That is said, without the question.
    const second = claim(parent.id);
    expect(renderBrief(engine.briefs.of(second.turn.id))).toContain(`- task ${stuck!.id} needs a person\n`);
    // A message there tells nothing of what goes on there either.
    expect(engine.whenRead(engine.tell(second.turn.id, stuck!.id, "hello"))).toBe("the task is in another space; its agent reads it when it runs next");
    endWith(engine, second.turn.id, { kind: "wait", reason: "the last one", forChildren: true, notes: "n" });
    engine.endTurn(second.turn.id, { exit: "ok" });
    engine.close(stuck!.id, "the secret reason", jo, "keep");
    engine.tick();
    const last = claim(parent.id);
    expect(renderBrief(engine.briefs.of(last.turn.id))).toContain(`- task ${stuck!.id} was closed without a result\n`);
    endWith(engine, last.turn.id, { kind: "wait", reason: "a day", until: "2099-01-01T00:00:00Z", notes: "n" });
    const heard = [first, second, last].map((c) => renderBrief(engine.briefs.of(c.turn.id))).join("\n") + JSON.stringify([engine.events({ taskId: parent.id, limit: 1000 }).filter((e) => e.kind !== "task.created"), engine.all("select * from waits where task_id = ?", parent.id)]);
    expect(heard).not.toMatch(/secret/i);
  });

  it("keeps the result of a task somebody waits for, when that was moved there", () => {
    const { engine, create, claim, team } = setup();
    team();
    const [waiter, moved, other] = [create({ space: "team" }), create({ space: "team", title: "Secret plan" }), create({ space: "team", title: "Open plan" })];
    for (const target of [moved, other]) {
      const c = claim(waiter.id);
      endWith(engine, c.turn.id, { kind: "wait", reason: "that one", forTask: target.id, notes: "n" });
      engine.endTurn(c.turn.id, { exit: "ok" });
      if (target === moved) move(engine, moved.id, { space: engine.spaces.own("jo").id }, jo);
      const t = claim(target.id);
      endWith(engine, t.turn.id, { kind: "done", result: `Result of ${target.title}` });
      engine.endTurn(t.turn.id, { exit: "ok" });
      engine.tick();
    }
    const brief = renderBrief(engine.briefs.of(claim(waiter.id).turn.id));
    expect(brief).toContain('"Open plan" is done: Result of Open plan');
    const before = renderBrief(engine.briefs.of(engine.listTurns(waiter.id)[1]!.id));
    expect(before).toContain(`- Task ${moved.id} is done. A person has moved it to another space, so what came of it is not for you to see.`);
    expect(before + brief).not.toContain("Secret");
  });

  it("does not show an answer that was given in another one to the same question", () => {
    const { engine, claim, team } = setup();
    team();
    const automations = new Automations(engine, nobodyThere(engine));
    const a = automations.create({ title: "Look", goal: "g", schedule: "0 8 * * *", space: "team", writes: [] }, jo);
    const ask = () => {
      const task = createTask(engine, { goal: "g", writes: [], space: "team", automationId: a.id }, jo);
      const c = claim(task.id);
      endWith(engine, c.turn.id, { kind: "ask", decision: { title: "Pay?", background: "Why now." }, notes: "n" });
      engine.endTurn(c.turn.id, { exit: "ok" });
      return { task, decision: engine.activeDecision(task.id)! };
    };
    const one = ask();
    engine.decisions.answer([{ decision: one.decision.id, revision: one.decision.revision, text: "only for the board" }], jo, 0);
    engine.tick();
    expect(ask().decision.earlier).toMatchObject({ answer: "only for the board" });
    move(engine, one.task.id, { space: engine.spaces.own("jo").id }, jo);
    expect(ask().decision.earlier).toBeNull();
   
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
    const repo = { directory: known[1]!.directory, base: null, git: true };
    team();
    expect(writes()).toEqual([{ ...repo, worktree: false }]);
    expect(engine.spaces.update("team", { revision: 1, worktree: true }, jo).worktree).toBe(true);
    expect(writes()).toEqual([{ ...repo, worktree: true }]);
    expect(writes({ directory: ".", base: "main" })).toEqual([{ ...repo, base: "main", worktree: true }]);
    expect(writes({ directory: ".", worktree: false })).toEqual([{ ...repo, worktree: false }]);
    expect(writes({ directory: lab })).toEqual([{ directory: lab, worktree: false, base: null, git: false }]);
    expect(new Automations(engine, nobodyThere(engine)).create({ goal: "g", space: "team" }, jo, lookedAt([repo.directory])).writes).toEqual([{ ...repo, worktree: true }]);
  });

  it("refuses docks that are not there, cannot be attached or are named twice", () => {
    const { team } = setup();
    expect(() => team({ dock: "nope" })).toThrow('there is no dock "nope" on that machine; there are home, team, lab, shop, shut');
    expect(() => team({ docks: [{ id: "shut" }] })).toThrow(/"shut" does not let itself be attached; allow it with: dock link shut/);
    expect(() => team({ docks: [{ id: "team" }] })).toThrow(/names each dock once/);
    expect(() => team({ language: "deutsch please" })).toThrow(/not a language tag/);
    expect(() => team({ model: "big" })).toThrow(/a model belongs to an agent/);
  });

  it("does not keep the model of one agent for another", () => {
    const { engine, team } = setup();
    team({ agent: "codex", model: "big" });
    expect(engine.spaces.update("team", { revision: 1, agent: "codex" }, jo)).toMatchObject({ agent: "codex", model: "big" });
    expect(engine.spaces.update("team", { revision: 2, agent: "other" }, jo)).toMatchObject({ agent: "other", model: null });
    expect(engine.spaces.update("team", { revision: 3, agent: "codex", model: "small" }, jo)).toMatchObject({ agent: "codex", model: "small" });
    expect(engine.spaces.update("team", { revision: 4, agent: null }, jo)).toMatchObject({ agent: null, model: null });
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
    const automations = new Automations(engine, nobodyThere(engine));
    const a = automations.create({ schedule: "0 0 1 1 *", goal: "g", space: "team", writes: [] }, jo);
    expect(engine.getTask((await automations.run(a.id, jo)).tasks[0]!.id)).toMatchObject({ dock: "team", docks: ["lab"] });
    expect(() => automations.create({ schedule: "0 0 1 1 *", goal: "g", space: "team", docks: ["home"], writes: [] }, jo)).toThrow(/cannot reach the dock "home"/);
  });
});
