/** What goes wrong between a server and a runner, one case at a time. `random.test.ts` lets it happen in any order. */
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EndTurn } from "@tjorch/client";
import { openDb, type NewTask } from "@tjorch/core";
import { directoryDocks } from "../../core/test/docks.js";
import { DAY, HEAD, HOUR, PEOPLE, SECOND, stopTheClock, World, type Agent, type Machine } from "./simulator.js";

const MINUTE = 60 * SECOND;
/** Longer than a runner waits before it connects again. */
const AGAIN = 35 * SECOND;

let world: World;
let there: Machine;

beforeEach(async () => {
  stopTheClock();
  world = new World(null);
  there = world.there;
  await world.start();
  world.startRunner(there);
  await world.settle();
});
afterEach(() => {
  vi.useRealTimers();
  expect(world.trouble).toBeNull();
});

const create = (input: Partial<NewTask> = {}) => world.engine.createTask({ goal: "x", agent: "fake", writes: [], space: world.elsewhere, ...input }, PEOPLE.jo).id;
const tick = async () => {
  world.dispatcher.tick();
  await world.settle();
};
const working = (task: number): Agent => {
  const agent = world.agents.findLast((a) => a.taskId === task);
  if (!agent) throw new Error(`no agent works on task ${task}: ${JSON.stringify(world.rows("select state, blocked from tasks where id = ?", task))}\n${world.log.join("\n")}`);
  return agent;
};
/** A task whose agent works on the other machine. */
const begin = async (input: Partial<NewTask> = {}) => {
  const task = create(input);
  await tick();
  return { task, agent: working(task) };
};
const DONE: EndTurn = { kind: "done", result: "r" };
/** Says so to the runner. Whether an answer has come, is another matter. */
const choose = async (agent: Agent, ending: EndTurn = DONE) => {
  void world.ends(agent, ending);
  await world.settle();
};
/** What an agent is told at once. */
const told = async <T>(answer: Promise<T>): Promise<T | "nothing yet"> => {
  await world.settle();
  return Promise.race([answer, "nothing yet" as const]);
};
const done = async (agent: Agent, ending: EndTurn = DONE) => {
  await choose(agent, ending);
  agent.exit({ exit: "ok" });
  await world.settle();
};
/** What becomes of the order that is sent next. */
const order = (fate: "waits" | "breaks after") => void (there.life!.wire!.fate = ({ type }) => (type === "start" ? fate : "arrives"));
const goOn = () => Object.assign(there.life!.wire!, { fate: () => "arrives", held: false });
const back = async () => {
  there.cut = false;
  await world.pass(AGAIN);
};
const turns = (task: number) => world.rows("select exit, unstarted, diagnostic, failure ->> '$.kind' failure from turns where task_id = ? order by id", task);
const state = (task: number) => world.engine.getTask(task).state;
const waits = (task: number) => world.rows("select kind, reason from waits where task_id = ? and closed_at is null", task)[0];
const events = (kind: string) => world.rows("select task_id task, payload from events where kind = ? order by id", kind).map(({ task, payload }) => ({ task, ...(JSON.parse(String(payload)) as object) }));
const startedOf = (task: number) => [...world.started.values()].filter((s) => s.task.id === task).length;

describe("an order", () => {
  it("that was lost with the connection has started nobody, and the task is queued again", async () => {
    const task = create();
    order("waits");
    await tick();
    expect(state(task)).toBe("running");
    there.life!.wire!.break();
    await world.pass(AGAIN);
    expect(turns(task)[0]).toMatchObject({ exit: "interrupted", unstarted: 1, diagnostic: expect.stringContaining("lost with the connection") });
    await tick();
    expect(startedOf(task)).toBe(1);
    await done(working(task));
    expect(state(task)).toBe("done");
  });

  it("nobody can say anything about, because the runner has been started anew, goes to a person", async () => {
    const task = create();
    order("waits");
    await tick();
    world.kill(there);
    world.startRunner(there);
    await world.pass(AGAIN);
    await tick();
    expect(turns(task)).toMatchObject([{ exit: "failed", unstarted: 0, diagnostic: expect.stringContaining("may have worked or not") }]);
    expect(waits(task)).toMatchObject({ kind: "person" });
    expect(startedOf(task)).toBe(0);
  });

  it("that comes twice starts one agent, also after its turn", async () => {
    const { task, agent } = await begin();
    world.runners.start(there.id, agent.order);
    await world.settle();
    await done(agent);
    world.runners.start(there.id, agent.order);
    await world.settle();
    expect(startedOf(task)).toBe(1);
    expect(state(task)).toBe("done");
  });

  it("the runner cannot write down starts nobody, and is given anew later", async () => {
    there.full = true;
    const task = create();
    await tick();
    await world.pass(MINUTE);
    expect(startedOf(task)).toBe(0);
    there.full = false;
    await world.pass(AGAIN);
    await tick();
    expect(startedOf(task)).toBe(1);
    expect(turns(task).at(0)).toMatchObject({ exit: "interrupted", unstarted: 1 });
  });

  it("the runner had only accepted when it was killed is given anew", async () => {
    world.atOnce = false;
    const task = create();
    await tick();
    world.open.splice(0).forEach(({ answer }) => answer(true)); // the dock
    await world.settle();
    expect(world.open.map(({ what }) => what)).toEqual([`what the agent of task ${task} needs`]);
    world.atOnce = true;
    world.kill(there);
    world.startRunner(there);
    await world.pass(AGAIN);
    await tick();
    expect(turns(task)).toMatchObject([{ exit: "interrupted", unstarted: 1 }, { exit: null }]);
    expect(startedOf(task)).toBe(1);
  });

  it("that a runner gets while it is being stopped is refused for now, not lost, and it gets no other", async () => {
    const { agent } = await begin();
    order("waits");
    const crossing = create();
    await tick();
    const stopped = there.life!.runner.stop();
    goOn();
    await world.settle();
    const later = create();
    await tick();
    agent.exit({ exit: "ok" });
    await world.settle();
    await tick();
    expect(turns(crossing)).toMatchObject([{ exit: "interrupted", unstarted: 1, diagnostic: expect.stringContaining("is being stopped") }]);
    expect(turns(later)).toEqual([]);
    await stopped;
    world.kill(there);
    world.startRunner(there);
    await world.pass(AGAIN);
    await tick();
    expect(world.agents.filter(({ alive }) => alive)).toHaveLength(2);
  });

  it("that crosses the stop of a runner with nothing to do is not lost with its connection", async () => {
    order("waits");
    const task = create();
    await tick();
    const stopped = there.life!.runner.stop();
    await world.settle();
    goOn();
    await world.settle();
    await stopped;
    expect(turns(task)).toMatchObject([{ exit: "interrupted", unstarted: 1, diagnostic: expect.stringContaining("is being stopped") }]);
    expect(state(task)).toBe("queued");
  });

  it("refused for now is queued again, and the runner gets no other before it has said that it has room", async () => {
    const { agent } = await begin();
    there.places = 1; // which the server does not know yet
    const task = create();
    for (let i = 0; i < 3; i++) await tick();
    expect(turns(task)).toMatchObject([{ exit: "interrupted", unstarted: 1, diagnostic: expect.stringContaining("all 1 places") }]);
    expect(state(task)).toBe("queued");
    await done(agent);
    await tick();
    expect(startedOf(task)).toBe(1);
  });

  it.each([
    ["battery", "runs on a battery that is nearly empty, and starts no turn before it is charged"],
    ["disk", "has too little room on its disk, and starts no turn before there is more (minFreeGb in its config.toml)"],
  ] as const)("is not sent to a machine with too little of its %s before there is more; what runs there goes on", async (what, why) => {
    const { agent } = await begin();
    there.short = what;
    await world.pass(60_000);
    const task = create();
    await tick();
    expect(world.engine.getTask(task)).toMatchObject({ state: "queued", blocked: `the machine "there" ${why}` });
    expect(world.runners.ready().has("there")).toBe(true); // for probes and terminals
    await done(agent);
    there.short = null;
    await world.pass(60_000);
    expect(startedOf(task)).toBe(1);
  });

  it("that two agents could not begin with, because the disk was full, does not keep the runner from getting others", async () => {
    world.atOnce = false;
    const tasks = [create(), create()];
    await tick();
    world.open.splice(0).forEach(({ answer }) => answer(true)); // the docks
    await world.settle();
    there.full = true;
    for (const { answer } of world.open.splice(0)) {
      answer(true);
      await world.pass(300); // so that their ends are not written down in the same moment
    }
    there.full = false;
    world.atOnce = true;
    await world.pass(AGAIN);
    await tick();
    for (const task of tasks) {
      expect(turns(task)).toMatchObject([{ exit: "interrupted", unstarted: 1, diagnostic: expect.stringContaining("could not be written down") }, { exit: null }]);
      expect(startedOf(task)).toBe(1);
    }
  });

  it("that cannot be carried out at all goes to a person, with the reason", async () => {
    world.atOnce = false;
    const task = create();
    await tick();
    world.open.splice(0).forEach(({ answer }) => answer(true)); // the dock
    await world.settle();
    world.open.splice(0).forEach(({ answer }) => answer(false));
    await world.settle();
    await tick();
    expect(turns(task)).toMatchObject([{ exit: "failed", unstarted: 1, diagnostic: "could not start: there is no such program" }]);
    expect(waits(task)).toMatchObject({ kind: "person" });
  });
});

describe("a line that breaks", () => {
  it("does not disturb the agent, and its end arrives later, with the time at which it was", async () => {
    const { task, agent } = await begin();
    world.cut(there);
    await world.pass(MINUTE);
    const endedAt = Date.now();
    await done(agent);
    await world.pass(HOUR);
    expect(state(task)).toBe("running");
    await back();
    expect(state(task)).toBe("done");
    expect(turns(task)).toMatchObject([{ exit: "ok" }]);
    const [turn] = world.rows("select ended_at from turns where task_id = ?", task);
    expect(Math.abs(Date.parse(turn!.ended_at as string) - endedAt)).toBeLessThan(2 * SECOND);
  });

  it("before the server has confirmed an end brings it once more, and it counts once", async () => {
    const { task, agent } = await begin();
    there.life!.wire!.fate = () => "breaks after";
    await done(agent);
    await back();
    expect(state(task)).toBe("done");
    expect(events("turn.ended")).toHaveLength(1);
    expect(events("turn.stray")).toEqual([]);
    world.checkRunners();
  });

  it("does not keep a stop from the agent: it hears it as soon as there is a line again", async () => {
    const { task, agent } = await begin();
    world.cut(there);
    await world.settle();
    world.engine.stop(task, PEOPLE.jo);
    await world.settle();
    expect(agent.stop).toBeNull();
    await back();
    expect(agent.stop).toMatchObject({ exit: "stopped" });
    agent.exit({ exit: "ok" });
    await world.settle();
    expect(turns(task)).toMatchObject([{ exit: "stopped" }]);
    expect(waits(task)).toMatchObject({ kind: "person" });
  });

  it("does not hold up the tasks of other machines, nor does one that is full", async () => {
    world.cut(there);
    await world.settle();
    const waiting = create();
    const here = create({ space: undefined });
    await tick();
    expect([state(waiting), state(here)]).toEqual(["queued", "running"]);
    await back();
    await tick();
    const [second, third] = [create(), create()];
    const more = create({ space: undefined });
    await tick();
    await tick();
    expect([waiting, second, third, more].map(state)).toEqual(["running", "running", "queued", "running"]);
  });
});

describe("what an agent says", () => {
  const AWAY = 40 * SECOND;
  /** Ends its turn while the server is away. */
  const offline = async (agent: Agent, ending: EndTurn) => {
    world.cut(there);
    await world.pass(AWAY);
    expect(await told(world.ends(agent, ending))).toEqual({ kept: true });
    agent.exit({ exit: "ok" });
    await world.settle();
  };

  it("and gets no answer to creates one child task, whether the runner sends it again or the agent says it again", async () => {
    const { task, agent } = await begin();
    const children = () => world.engine.listTasks({ parentId: task });
    const calls: string[] = [];
    const fate = (what: "breaks before" | "waits") => void (there.life!.wire!.fate = ({ type }) => (type === "call" && calls.push(type), type === "answer" ? what : "arrives"));
    fate("breaks before");
    const first = world.makes(agent, "part 1");
    await world.pass(AGAIN);
    expect([children().length, await told(first)]).toEqual([1, children()[0]!.id]);
    fate("waits");
    const second = world.makes(agent, "part 2");
    await world.pass(AWAY);
    expect([children().length, await told(second)]).toEqual([2, undefined]);
    goOn();
    expect(await told(world.makes(agent, "part 2"))).toBe(children().find(({ goal }) => goal === "part 2")!.id);
    expect(children()).toHaveLength(2);
    expect(calls).toHaveLength(2);
  });

  it("about the end of its turn without a server counts when there is one", async () => {
    const { task, agent } = await begin();
    await offline(agent, { ...DONE, notes: "n" });
    expect(state(task)).toBe("running");
    await back();
    expect([state(task), world.engine.getTask(task)]).toEqual(["done", expect.objectContaining({ result: "r", notes: "n" })]);
  });

  it("about the end of its turn may be refused afterwards: it chooses once more, knowing why, and then a person does", async () => {
    const { task, agent } = await begin();
    const wrong: EndTurn = { kind: "wait", reason: "the parts", forChildren: true, notes: "n" };
    const why = "this task has no unfinished child tasks to wait for";
    await offline(agent, wrong);
    await back();
    await tick();
    const again = working(task);
    expect([startedOf(task), again.order.brief]).toEqual([2, expect.stringContaining(`Your previous turn chose "wait" while the server could not be reached. It was refused afterwards: ${why}`)]);
    expect(world.engine.getTask(task).notes).toBe("n");
    await offline(again, wrong);
    await back();
    await tick();
    expect(waits(task)).toMatchObject({ kind: "person", reason: expect.stringContaining(why) });
    expect(events("turn.ending_refused")).toMatchObject([{ ending: "wait", why }, { ending: "wait", why }]);
  });

  it("to be waiting for is due at once if the time has passed on the way", async () => {
    const { task, agent } = await begin();
    await offline(agent, { kind: "wait", reason: "the window", until: new Date(Date.now() + 5 * MINUTE).toISOString(), notes: "n" });
    await world.pass(HOUR);
    await back();
    await tick();
    expect([startedOf(task), state(task)]).toEqual([2, "running"]);
  });

  it("to be done is set aside by what a person has written meanwhile", async () => {
    const { task, agent } = await begin();
    await offline(agent, DONE);
    world.engine.message(task, "one more thing", PEOPLE.jo);
    await back();
    await tick();
    expect([startedOf(task), state(task)]).toEqual([2, "running"]);
  });

  it("about its notes counts in the order in which it was said, also if the older ones arrive after a break", async () => {
    const { task, agent } = await begin();
    world.cut(there);
    await world.pass(AWAY);
    expect(await told(world.saves(agent, "older"))).toEqual({ kept: true });
    there.cut = false;
    await world.pass(AGAIN);
    expect(world.engine.getTask(task).notes).toBe("older");
    world.cut(there);
    const newer = world.saves(agent, "newer");
    await world.pass(SECOND);
    await back();
    expect([await told(newer), world.engine.getTask(task).notes]).toEqual([{ kept: false }, "newer"]);
  });
});

describe("an account", () => {
  const seenAt = () => new Date().toISOString();
  const usedUp = () => ({ window: "5h", used: 1, resetAt: new Date(Date.now() + HOUR).toISOString(), seenAt: seenAt() });
  const paid = () => ({ balance: 9, unlimited: false, seenAt: seenAt() });

  it("whose agent has used up its budget ends the turn although the server is away", async () => {
    const { task, agent } = await begin({ budget: { tokens: 5000 } });
    const other = await begin({ budget: { tokens: 5000 } });
    const used = (tokens: number) => ({ usage: { inputTokens: tokens, cachedTokens: 0, outputTokens: 100, contextTokens: 1000 } });
    there.cut = true;
    there.life!.wire!.break(0);
    await choose(other.agent);
    await world.pass(AGAIN); // it is kept by the runner now
    agent.tell.progress(used(4800));
    expect(agent.stop).toBeNull();
    agent.tell.progress(used(4900));
    other.agent.tell.progress(used(9000)); // has chosen how to end
    expect([agent.stop, other.agent.stop]).toEqual([{ exit: "failed", why: "the token budget is used up", failure: { kind: "budget" } }, null]);
    agent.exit({ exit: "interrupted" });
    await back();
    expect(turns(task)).toMatchObject([{ exit: "failed", failure: "budget" }]);
    expect(waits(task)).toEqual({ kind: "person", reason: "the budget of 5000 tokens is used up" });
  });

  it("whose credits nobody has allowed to be spent ends its turns although the server is away and the disk is full", async () => {
    const [{ task, agent }, { agent: second }] = [await begin(), await begin()];
    world.cut(there);
    there.full = true;
    agent.tell.account({ quotas: [usedUp()] });
    expect(agent.stop).toBeNull(); // no credits to go on with: the provider ends it
    second.tell.account({ quotas: [], credits: paid() });
    // One of them has seen the quota, the other one the credits.
    expect([agent.stop, second.stop]).toMatchObject([{ failure: { kind: "quota" } }, { why: "the account's quota is used up, and its credits are not to be spent" }]);
    agent.exit({ exit: "ok" });
    there.full = there.cut = false;
    await world.pass(MINUTE);
    expect(turns(task)).toMatchObject([{ exit: "failed", failure: "quota" }]);
  });

  it("lets a turn end that has already said how", async () => {
    const { task, agent } = await begin();
    await choose(agent);
    agent.tell.account({ quotas: [usedUp()], credits: paid() });
    expect(agent.stop).toBeNull();
    agent.exit({ exit: "ok" });
    await world.settle();
    expect(state(task)).toBe("done");
  });

  it("is not asked for beside a turn, whatever the server believes", async () => {
    const { agent } = await begin();
    const ask = () => told(world.runners.ask(there.id, "quotas", { agent: "fake", account: "fake" }).catch((err: Error) => err.message));
    expect(await ask()).toBe('the program of "fake" is not asked now');
    await done(agent);
    expect(await ask()).toMatchObject({ quotas: [{ window: "5h", used: 0.1 }], credits: null });
  });
});

describe("a stop that comes after the end", () => {
  const late = async (command: (task: number) => unknown) => {
    const { task, agent } = await begin();
    world.cut(there);
    await done(agent);
    await world.pass(MINUTE);
    command(task);
    await back();
    return task;
  };

  it("does not take the result, and the person is told", async () => {
    const task = await late((id) => world.engine.stop(id, PEOPLE.jo));
    expect(state(task)).toBe("done");
    expect(events("turn.stop_too_late")).toMatchObject([{ task, ending: "done" }]);
  });

  it("does if the task was closed, or its session taken over", async () => {
    expect(state(await late((id) => world.engine.close(id, null, PEOPLE.jo)))).toBe("closed");
    const taken = await late((id) => world.engine.takeOver(id, "now", PEOPLE.jo));
    expect(waits(taken)).toMatchObject({ kind: "takeover" });
  });
});

describe("a runner that was killed", () => {
  it("ends what it finds of its agents, and their tasks go on once", async () => {
    const { task, agent } = await begin();
    world.kill(there);
    await world.pass(MINUTE);
    expect(agent.alive).toBe(true);
    world.startRunner(there);
    await world.pass(AGAIN);
    await tick();
    expect(agent.alive).toBe(false);
    expect(turns(task)).toMatchObject([{ exit: "interrupted", unstarted: 0 }, { exit: null }]);
    expect(working(task).order.resume).toBe(`s${agent.order.session}-${agent.order.run.slice(0, 4)}`);
  });

  it("before the server has heard that it refused an order gets the next ones all the same", async () => {
    world.kill(there);
    there.hidden = true;
    world.startRunner(there);
    await world.pass(AGAIN);
    const task = create();
    order("breaks after");
    await tick();
    world.kill(there);
    there.hidden = false;
    world.startRunner(there);
    await world.pass(AGAIN);
    await tick();
    expect(turns(task)).toMatchObject([{ exit: "interrupted", unstarted: 1, diagnostic: expect.stringContaining("cannot be looked for") }, { exit: null }]);
    expect(startedOf(task)).toBe(1);
  });

  it("together with the server leaves nothing behind either", async () => {
    const one = await begin();
    const two = await begin({ space: undefined });
    world.crash();
    world.kill(there);
    await world.start();
    world.startRunner(there);
    await world.pass(AGAIN);
    await tick();
    expect([one.agent.alive, two.agent.alive]).toEqual([false, false]);
    expect([startedOf(one.task), startedOf(two.task)]).toEqual([2, 2]);
  });
});

describe("a server that was killed", () => {
  it("finds the agents of another machine at work, and hears what became of those that have ended", async () => {
    const [one, two] = [await begin(), await begin()];
    world.crash();
    one.agent.exit({ exit: "failed", diagnostic: "no more" });
    await world.pass(HOUR);
    await world.start();
    await world.pass(AGAIN);
    expect(two.agent.alive).toBe(true);
    expect(turns(one.task)).toMatchObject([{ exit: "failed", diagnostic: "no more" }]);
    await done(two.agent);
    expect(state(two.task)).toBe("done");
    expect(turns(two.task)).toHaveLength(1);
  });

  it("tries an end until its database takes it", async () => {
    const { task, agent } = await begin();
    await choose(agent);
    world.here.full = true;
    agent.exit({ exit: "ok" });
    await world.pass(MINUTE);
    expect(state(task)).toBe("running");
    world.here.full = false;
    await world.pass(AGAIN);
    expect(state(task)).toBe("done");
  });
});

describe("an answer about a commit", () => {
  const merge: EndTurn = { kind: "ask", decision: { title: "Merge?", background: "Why now.", options: [{ label: "Yes", effect: "It is merged.", recommended: true }, { label: "No", effect: "It stays." }], premise: { name: "git:commit", args: { directory: "/repo", ref: "main", commit: HEAD.slice(0, 7) } } }, notes: "n" };
  const answered = async () => {
    const { task, agent } = await begin();
    await done(agent, merge);
    const decision = () => world.engine.getDecision(Number(world.rows("select id from decisions where task_id = ?", task)[0]!.id));
    world.engine.decisions.answer([{ decision: decision().id, revision: 1, option: "1" }], PEOPLE.jo);
    return { decision };
  };

  it("waits for the runner that has the repository, however long that is away", async () => {
    const { decision } = await answered();
    world.cut(there);
    for (let minute = 0; minute < 10; minute++) await world.pass(MINUTE), await tick();
    expect(decision()).toMatchObject({ state: "held", revision: 1 });
    await back();
    for (let minute = 0; minute < 2; minute++) await world.pass(MINUTE), await tick();
    expect(decision().state).toBe("answered");
  });

  it("comes back as a question if the runner finds another one", async () => {
    const { decision } = await answered();
    world.head = "fedcba9876";
    await world.pass(MINUTE), await tick();
    expect(decision()).toMatchObject({ state: "open", revision: 2, changed: { evidence: { ref: "main", commit: "fedcba9876" } } });
  });
});

describe("a worktree", () => {
  const inOne = () => begin({ writes: [{ directory: world.repository, worktree: true }] });

  it("that could not be asked for, because the connection broke, is asked for again, and the task keeps its place in the queue", async () => {
    there.life!.wire!.fate = ({ type }) => (type === "ask" ? "breaks before" : "arrives");
    const task = create({ writes: [{ directory: world.repository, worktree: true }] });
    await tick();
    expect(state(task)).toBe("queued");
    expect(turns(task)).toEqual([]);
    await world.pass(AGAIN);
    await tick();
    expect(startedOf(task)).toBe(1);
    expect(world.engine.worktrees.of(world.engine.getTask(task))).toMatchObject([{ checkout: world.repository, path: `/worktrees/there/task-${task}-1` }]);
  });

  it("goes with its task, also when the runner could not be told", async () => {
    const { task, agent } = await inOne();
    there.life!.wire!.fate = ({ type }) => (type === "release" ? "breaks before" : "arrives");
    await done(agent);
    expect(state(task)).toBe("done");
    expect(there.trees.size).toBe(1);
    await world.pass(AGAIN);
    expect(there.trees.size).toBe(0);
    world.checkRunners();
  });

  it("goes with its task, also when the runner could not write that down at once", async () => {
    const { agent } = await inOne();
    there.life!.wire!.fate = ({ type }) => ((there.full ||= type === "release"), "arrives");
    await done(agent);
    await world.pass(MINUTE);
    expect(there.trees.size).toBe(1);
    there.life!.wire!.fate = () => "arrives";
    there.full = false;
    await world.pass(AGAIN);
    expect(there.trees.size).toBe(0);
    world.checkRunners();
  });

  it("stays while an agent works in it whose turn was given up, although the task is over", async () => {
    const { task, agent } = await inOne();
    world.cut(there);
    await world.pass(MINUTE);
    world.runners.declareLost(there.id, PEOPLE.ann);
    world.engine.close(task, null, PEOPLE.jo);
    await back();
    expect([agent.alive, there.trees.size]).toEqual([true, 1]);
    agent.exit({ exit: "ok" });
    await world.settle();
    expect(there.trees.size).toBe(0);
    world.checkRunners();
  });

  it("with something in it that is nowhere else stays, says so, and goes within the hour once that has changed", async () => {
    const { task, agent } = await inOne();
    const [tree] = there.trees.values();
    tree!.dirty = true;
    await done(agent);
    expect(world.engine.worktrees.left()).toEqual([{ task: { id: task, title: "x" }, path: `/worktrees/there/task-${task}-1`, branch: `tjorch/task-${task}-1`, uncommitted: 1, why: "1 file is not committed" }]);
    tree!.dirty = false;
    await world.pass(HOUR);
    expect(world.engine.worktrees.left()).toEqual([]);
    world.checkRunners();
  });

  it("of a task that the server, brought back from a copy, does not know goes as well", async () => {
    world.save();
    const { agent } = await inOne();
    world.crash();
    world.bringBack();
    await world.start();
    await world.pass(AGAIN);
    agent.exit({ exit: "ok" });
    await world.settle();
    expect(there.trees.size).toBe(0);
    world.checkRunners();
  });

  it("of a task that the server does not know goes, also when the runner could not be told that", async () => {
    world.save();
    const { agent } = await inOne();
    agent.exit({ exit: "ok" });
    world.crash();
    world.bringBack();
    await world.start();
    const { runners } = world;
    const accept = runners.accept.bind(runners);
    let lost = 0;
    runners.accept = (end, hosts) => {
      there.life!.wire!.fate = ({ type }) => (type === "release" && lost++ < 3 ? "breaks before" : "arrives");
      accept(end, hosts);
    };
    expect(there.trees.size).toBe(1);
    await world.pass(AGAIN);
    expect([lost, there.trees.size]).toEqual([4, 0]);
    world.checkRunners();
  });

  it("is known to be needed as soon as the runner is there, before the task can start", async () => {
    world.kill(there);
    await world.pass(MINUTE);
    const task = create({ writes: [{ directory: join(world.repository, ".git/.."), worktree: true }] });
    world.engine.pause("not now", PEOPLE.jo);
    const writes = () => world.engine.getTask(task).writes;
    expect(writes()).toMatchObject([{ git: null }]);
    world.startRunner(there);
    await world.pass(AGAIN);
    expect(writes()).toMatchObject([{ directory: world.repository, git: true }]);
  });
});

describe("a server brought back from a copy", () => {
  const bringBack = async () => {
    world.crash();
    world.bringBack();
    await world.start();
    await world.pass(AGAIN);
  };

  it("hears again how the turns ended that are open in the copy", async () => {
    const { task, agent } = await begin();
    world.save();
    agent.exit({ exit: "failed", diagnostic: "no more" });
    await world.settle();
    await bringBack();
    expect(turns(task)).toMatchObject([{ exit: "failed", diagnostic: "no more" }]);
    world.checkRunners();
  });

  it("hears again what an agent had said last, although it had taken it before", async () => {
    const { task, agent } = await begin();
    world.save();
    expect(await told(world.saves(agent, "older"))).toEqual({ kept: false });
    await done(agent, { ...DONE, notes: "newer" });
    expect(state(task)).toBe("done");
    await bringBack();
    expect(world.engine.getTask(task)).toMatchObject({ state: "done", result: "r", notes: "newer" });
    world.checkRunners();
  });

  it("hears again what it had answered while the disk of the runner took no writes", async () => {
    const { task, agent } = await begin();
    world.save();
    there.full = true;
    expect(await told(world.ends(agent, { ...DONE, notes: "n" }))).toEqual({ kept: false });
    there.full = false;
    agent.exit({ exit: "ok" });
    await world.settle();
    await bringBack();
    expect(world.engine.getTask(task)).toMatchObject({ state: "done", result: "r", notes: "n" });
    world.checkRunners();
  });

  it("ends the agents it knows nothing of before anything starts there, and their tasks go to a person", async () => {
    const task = create();
    world.save();
    await tick();
    const agent = working(task);
    await bringBack();
    const other = create();
    await tick();
    expect(agent.stop).toMatchObject({ exit: "stopped" });
    expect(startedOf(other)).toBe(0);
    expect(waits(task)).toMatchObject({ kind: "person", reason: expect.stringContaining("knows nothing of") });
    agent.exit({ exit: "ok" });
    await world.settle();
    await tick();
    expect(startedOf(other)).toBe(1);
    expect(events("turn.stray")).toMatchObject([{ task, ended: false }, { task, ended: true, exit: "stopped" }]);
    expect(startedOf(task)).toBe(1);
  });

  it("ends the agents of its own machine by their marks, and their tasks go on from the copy", async () => {
    const task = create({ space: undefined });
    world.save();
    await tick();
    const agent = working(task);
    await bringBack();
    await tick();
    expect(agent.alive).toBe(false);
    expect(startedOf(task)).toBe(2);
  });

  it("starts nothing on a machine before what runs there could be looked at", async () => {
    const task = create({ space: undefined });
    world.save();
    await tick();
    const agent = working(task);
    world.here.hidden = true;
    await bringBack();
    await tick();
    await tick();
    expect(agent.alive).toBe(true);
    expect(startedOf(task)).toBe(1);
    world.here.hidden = false;
    await vi.advanceTimersByTimeAsync(10_000);
    await world.settle();
    await tick();
    expect(agent.alive).toBe(false);
    expect(startedOf(task)).toBe(2);
  });

  it("asks no agent how much of an account is used before what runs there could be looked at", async () => {
    const task = create({ space: undefined });
    world.save();
    await tick();
    const agent = working(task);
    world.here.hidden = true;
    await bringBack();
    const ask = () => told(world.runners.ask(world.here.id, "quotas", { agent: "fake", account: "fake" }).catch((err: Error) => err.message));
    expect(await ask()).toBe('the program of "fake" is not asked now');
    expect(agent.alive).toBe(true);
    world.here.hidden = false;
    await vi.advanceTimersByTimeAsync(10_000);
    await world.settle();
    expect(agent.alive).toBe(false);
    await done(working(task));
    expect(await ask()).toMatchObject({ quotas: [{ window: "5h", used: 0.1 }] });
  });

  it("older than what the runner keeps asks a person, for a turn it knows and for one it does not", async () => {
    const known = await begin();
    const unknown = create();
    world.save();
    await tick();
    await done(known.agent);
    await done(working(unknown));
    for (const later of [0, 31 * DAY]) {
      vi.setSystemTime(Date.now() + later);
      world.kill(there);
      world.startRunner(there);
      await world.settle();
    }
    await bringBack();
    expect(turns(known.task)).toMatchObject([{ exit: "failed", diagnostic: expect.stringContaining("knows nothing of this turn") }]);
    for (const task of [known.task, unknown]) expect(waits(task)).toMatchObject({ kind: "person" });
    expect(events("turn.stray")).toMatchObject([{ task: unknown, ended: true, exit: null }]);
  });
});

describe("a probe", () => {
  /** What an automation has looked at on the other machine. */
  const due = async () => {
    world.automations.create({ schedule: "0 * * * *", goal: "look", agent: "fake", space: world.elsewhere, probe: ["look", "it"] }, PEOPLE.jo);
    await world.pass(HOUR);
    await tick();
  };
  const runs = () => world.rows("select outcome, output from automation_runs order by id");
  const anew = async () => {
    world.kill(there);
    world.startRunner(there);
    await world.settle();
    await tick();
  };
  const finds = async (title: string) => {
    world.looks.at(-1)!.exit({ exit: "ok", findings: JSON.stringify({ key: title, title }) });
    await world.settle();
  };
  const found = () => world.rows("select title from tasks where automation_id is not null").map(({ title }) => title);

  it("whose runner is killed ends before it happens once more, and the second time the run has failed", async () => {
    await due();
    await anew();
    expect(world.looks.map(({ alive }) => alive)).toEqual([false, true]);
    expect(runs()).toMatchObject([{ outcome: "running" }]);
    await anew();
    expect(world.looks.map(({ alive }) => alive)).toEqual([false, false]);
    expect(runs()).toEqual([{ outcome: "error", output: "the runner stopped during this run" }]);
  });

  it("whose order was lost with the connection happens later, and may still be cut off once", async () => {
    order("waits");
    await due();
    expect(runs()).toMatchObject([{ outcome: "running" }]);
    there.life!.wire!.break();
    await world.pass(AGAIN);
    await tick();
    expect(world.looks).toHaveLength(1);
    await anew();
    expect(world.looks.map(({ alive }) => alive)).toEqual([false, true]);
    await finds("F");
    expect(found()).toEqual(["F"]);
  });

  it("hands its findings over once, whether the server or the line was away, and its runner keeps them no longer", async () => {
    await due();
    world.crash();
    await finds("F");
    const kept = () => there.db.prepare("select body ->> '$.outcome.findings' findings from runner_records where findings is not null").all();
    expect(kept()).toHaveLength(1);
    await world.start();
    await back();
    expect(found()).toEqual(["F"]);
    expect(kept()).toEqual([]);

    await world.pass(HOUR);
    await tick();
    there.life!.wire!.fate = () => "breaks after";
    await finds("G");
    await back();
    expect(found()).toEqual(["F", "G"]);
    expect(runs()).toMatchObject([{ outcome: "finding" }, { outcome: "finding" }]);
    expect(kept()).toEqual([]);
  });

  it("that has left something running counts as at work until that has ended, and says so", async () => {
    await due();
    world.looks[0]!.tell.progress({ left: "sleep 60 (4711)" });
    await world.settle();
    expect(runs()).toEqual([{ outcome: "running", output: "the probe has ended, but not all it started: sleep 60 (4711)" }]);
    await finds("F");
    expect(runs()).toEqual([{ outcome: "finding", output: null }]);
  });

  it("of a runner declared lost has failed, and ends without effect before the next one begins", async () => {
    await due();
    world.cut(there);
    await world.settle();
    world.runners.declareLost(there.id, PEOPLE.ann);
    expect(runs()).toEqual([{ outcome: "error", output: "its runner was declared lost" }]);
    await world.pass(HOUR);
    await tick();
    expect(runs().at(-1)).toMatchObject({ outcome: "due" });
    await back();
    await tick();
    const [look] = world.looks;
    expect(look!.stop).toMatchObject({ exit: "stopped" });
    expect(world.looks).toHaveLength(1);
    await finds("F");
    await tick();
    expect(world.looks).toHaveLength(2);
    expect(found()).toEqual([]);
  });
});

describe("a terminal", () => {
  /** A task whose session a person has taken over. */
  const takenOver = async () => {
    const { task, agent } = await begin();
    world.engine.takeOver(task, "now", PEOPLE.jo);
    await world.settle();
    agent.exit({ exit: "ok" });
    await world.settle();
    return task;
  };
  /** Somebody looks at the terminal of a task. */
  const look = async (task: number) => {
    const viewer = world.sees(task);
    await world.settle();
    return (await viewer)!;
  };
  const open = async () => {
    const task = await takenOver();
    const viewer = await look(task);
    return { task, viewer, sitting: world.sittings.at(-1)! };
  };
  const handBack = async (task: number) => {
    world.engine.handBack(task, "n", PEOPLE.jo);
    await world.settle();
    await tick();
  };
  const ended = () => events("session.terminal_ended").map(({ task, why }: Record<string, unknown>) => ({ task, why }));
  const blocked = (task: number) => world.rows("select blocked from tasks where id = ?", task)[0]!.blocked;

  it("goes on while the line is away, and whoever comes back sees what it printed meanwhile", async () => {
    const { task, viewer, sitting } = await open();
    sitting.print("one ");
    await world.settle();
    expect(viewer.seen).toBe("one ");
    world.cut(there);
    await world.settle();
    expect(viewer.over).toBe("the line is lost");
    sitting.print("two ");
    expect(await look(task)).toMatchObject({ run: viewer.run, seen: "", over: expect.stringMatching(/^the machine "there" has not been connected since /) });
    await back();
    expect(await look(task)).toMatchObject({ run: viewer.run, seen: "one two ", over: null });
    expect(world.sittings).toHaveLength(1);
  });

  it("tells whoever looks on that the line is lost, even if the runner is back before the server notices", async () => {
    const { task, viewer, sitting } = await open();
    const first = there.life!.wire!;
    first.noticed = () => MINUTE;
    first.break(0);
    sitting.print("one ");
    await world.pass(AGAIN);
    expect(there.life!.wire).not.toBe(first);
    expect(viewer).toMatchObject({ seen: "", over: "the line is lost" });
    // What the server hears late of the first connection is nothing to those who look on over the second one.
    const next = await look(task);
    await world.pass(MINUTE);
    expect(next).toMatchObject({ run: viewer.run, seen: "one ", over: null });
  });

  it("takes no keys from somebody who lost sight of it, even when the line is there again", async () => {
    const { task, viewer, sitting } = await open();
    const screen = viewer.screen!;
    screen.type("ls ");
    await world.settle();
    expect(sitting.printed).toBe("ls ");
    world.cut(there);
    screen.type("rm ");
    await back();
    screen.type("rm ");
    (await look(task)).screen!.type("pwd ");
    screen.type("rm ");
    await world.settle();
    expect(sitting.printed).toBe("ls pwd ");
  });

  it("goes on while the server is started again, and so does the take-over", async () => {
    const { task, viewer, sitting } = await open();
    sitting.print("one ");
    world.crash();
    sitting.print("two ");
    await world.start();
    await world.pass(AGAIN);
    expect(waits(task)).toMatchObject({ kind: "takeover" });
    expect(await look(task)).toMatchObject({ run: viewer.run, seen: "one two " });
    expect(sitting).toMatchObject({ alive: true, stop: null });
  });

  it("whose session is handed back while the line is away ends as soon as it is there again, and only then the agent goes on", async () => {
    const { task, sitting } = await open();
    world.cut(there);
    await world.settle();
    await handBack(task);
    expect(state(task)).toBe("queued");
    await back();
    await tick();
    expect(sitting.stop).toMatchObject({ exit: "stopped", why: "the session was handed back" });
    expect(startedOf(task)).toBe(1);
    sitting.exit({ exit: "ok" });
    await world.settle();
    await tick();
    expect(startedOf(task)).toBe(2);
    expect(working(task).order.resume).toBe(sitting.order.resume);
    expect(ended()).toEqual([{ task, why: "the session was handed back" }]);
  });

  it("opens with the model the task has now, and the agent goes on with it in the same session", async () => {
    const task = await takenOver();
    world.engine.assign(task, { model: "large" }, PEOPLE.jo);
    await look(task);
    const sitting = world.sittings.at(-1)!;
    expect(sitting.order.model).toBe("large");
    await handBack(task);
    sitting.exit({ exit: "ok" });
    await world.settle();
    await tick();
    expect(working(task).order).toMatchObject({ model: "large", resume: sitting.order.resume });
  });

  it("opens a session with the agent and the model it belongs to, even if the task has gone to another agent meanwhile", async () => {
    const { task, agent } = await begin({ model: "large" });
    world.engine.takeOver(task, "now", PEOPLE.jo);
    await world.settle();
    agent.exit({ exit: "ok" });
    await world.settle();
    world.engine.assign(task, { agent: "other", model: "small" }, PEOPLE.jo);
    await look(task);
    expect(world.sittings.at(-1)!.order).toMatchObject({ agent: "fake", model: "large", resume: world.engine.currentSession(task)!.nativeId });
  });

  it("that has left something running keeps the agent waiting, and the task says for what", async () => {
    const { task, sitting } = await open();
    await handBack(task);
    expect(blocked(task)).toBe("the terminal of its session has not ended yet");
    sitting.tell.progress({ left: "sleep 60 (4711)" });
    await world.settle();
    await tick();
    expect(blocked(task)).toBe("the terminal of its session has not ended yet: sleep 60 (4711)");
    expect(startedOf(task)).toBe(1);
  });

  it("ends with its runner; the session stays with the person, who opens a new one", async () => {
    const { task, viewer, sitting } = await open();
    world.kill(there);
    world.startRunner(there);
    await world.pass(AGAIN);
    expect(sitting.alive).toBe(false);
    expect(viewer.over).toBe("the line is lost");
    expect(ended()).toEqual([{ task, why: "its runner stopped" }]);
    expect(waits(task)).toMatchObject({ kind: "takeover" });
    expect((await look(task)).run).not.toBe(viewer.run);
    expect(world.sittings.map(({ alive }) => alive)).toEqual([false, true]);
  });

  it("whose order was lost with the line is opened by the next one who looks, not by itself", async () => {
    const task = await takenOver();
    order("waits");
    const viewer = world.sees(task);
    await world.settle();
    there.life!.wire!.break();
    await world.pass(AGAIN);
    expect((await viewer)!.over).toEqual(expect.any(String));
    expect(ended()).toEqual([{ task, why: "its runner knows nothing of it" }]);
    expect(world.sittings).toEqual([]);
    await look(task);
    expect(world.sittings).toHaveLength(1);
  });

  it("of a runner declared lost has ended for its task, and really ends before anything starts there", async () => {
    const { task, sitting } = await open();
    world.cut(there);
    await world.settle();
    world.runners.declareLost(there.id, PEOPLE.jo);
    expect(ended()).toEqual([{ task, why: "its runner was declared lost" }]);
    const other = create();
    await back();
    await tick();
    expect(sitting.stop).toMatchObject({ exit: "stopped" });
    expect(startedOf(other)).toBe(0);
    sitting.exit({ exit: "ok" });
    await world.settle();
    await tick();
    expect(startedOf(other)).toBe(1);
    expect(ended()).toHaveLength(1);
  });

  it("opened after the copy a server is brought back from ends before a new one is opened", async () => {
    const task = await takenOver();
    world.save();
    await look(task);
    const [sitting] = world.sittings;
    world.crash();
    world.bringBack();
    await world.start();
    await world.pass(AGAIN);
    expect(sitting!.stop).toMatchObject({ exit: "stopped" });
    expect(await look(task)).toBeUndefined();
    sitting!.exit({ exit: "ok" });
    await world.settle();
    expect(await look(task)).toMatchObject({ over: null });
    expect(world.sittings).toHaveLength(2);
  });

  it("is not opened by a runner on which an agent is at work in the same session, whatever the server believes", async () => {
    const { task, agent } = await begin();
    const session = world.engine.currentSession(task)!;
    world.engine.run("insert into terminals (run, session_id, runner_id) values ('r', ?, ?)", session.id, there.id);
    world.runners.start(there.id, { type: "start", purpose: "terminal", run: "r", ...world.engine.placeOf(world.engine.getTask(task)), account: session.account, model: null, resume: session.nativeId!, session: session.id });
    await world.settle();
    expect(ended()).toEqual([{ task, why: expect.stringContaining("another turn of the same session has not ended yet") }]);
    expect(world.sittings).toEqual([]);
    expect(agent.alive).toBe(true);
  });

  it("whose end cannot be stored has ended all the same", async () => {
    const { task, sitting } = await open();
    world.db.exec("create trigger bad before insert on events when new.payload ->> '$.why' = 'bad' begin select raise(abort, 'this end cannot be stored'); end");
    sitting.exit({ exit: "failed", diagnostic: "bad" });
    await world.settle();
    expect(ended()).toEqual([{ task, why: expect.stringContaining("the end of the run cannot be stored") }]);
    await handBack(task);
    expect(startedOf(task)).toBe(2);
  });

  it("says all it has printed before it says that it has ended, however slowly it is taken", async () => {
    const { viewer, sitting } = await open();
    sitting.print("x".repeat(400_000));
    sitting.exit({ exit: "ok" });
    await world.settle();
    expect(viewer).toMatchObject({ over: "it has ended" });
    expect(viewer.seen).toHaveLength(400_000);
  });
});

describe("a runner declared lost", () => {
  it("gives its tasks to whoever says so; if it comes back, its agents end before anything starts, and have no effect", async () => {
    const { task, agent } = await begin();
    expect(() => world.runners.declareLost(there.id, PEOPLE.kim)).toThrow("this runner is connected");
    world.cut(there);
    await world.settle();
    world.runners.declareLost(there.id, PEOPLE.kim);
    expect(turns(task)).toMatchObject([{ exit: "interrupted", failure: "lost" }]);
    expect(world.engine.getTask(task).person).toBe("kim");
    expect(waits(task)).toMatchObject({ kind: "person" });

    const other = create();
    await back();
    await tick();
    expect(agent.stop).toMatchObject({ exit: "stopped" });
    expect(startedOf(other)).toBe(0);
    agent.exit({ exit: "ok" });
    await world.settle();
    await tick();
    expect(startedOf(other)).toBe(1);
    expect(events("turn.stray")).toMatchObject([{ task, ended: false }, { task, ended: true, exit: "stopped" }]);
    expect(turns(task)).toMatchObject([{ exit: "interrupted", failure: "lost" }]);
    expect(waits(task)).toMatchObject({ kind: "person" });
  });

  it("is lost also for a turn that was to be stopped", async () => {
    const { task } = await begin();
    world.cut(there);
    await world.settle();
    world.engine.stop(task, PEOPLE.jo);
    world.runners.declareLost(there.id, PEOPLE.jo);
    expect(turns(task)).toMatchObject([{ exit: "interrupted", failure: "lost" }]);
    expect(waits(task)).toMatchObject({ kind: "person" });
  });
});

describe("what a runner says of its machine", () => {
  const dock = () => mkdtempSync(join(tmpdir(), "tjorch-dock-"));
  const known = (id: string) => [there, world.here].map((machine) => world.engine.machines.dock(machine.id, id) !== null);

  it("is right again within a minute after a dock has come or gone, and at once where somebody asks", async () => {
    const id = dock();
    directoryDocks({ first: id });
    await tick();
    expect(known(id)).toEqual([false, false]);
    const looked = world.runners.look({ runner: there.id, directories: [], machine: true });
    await world.settle();
    await looked;
    expect(known(id)).toEqual([true, false]);
    await world.pass(MINUTE);
    expect(known(id)).toEqual([true, true]);
    rmSync(id, { recursive: true });
    await world.pass(MINUTE);
    expect(known(id)).toEqual([false, false]);
  });

  it("holds while it is away, so that tasks can be made for it", async () => {
    world.cut(there);
    world.crash();
    await world.start();
    const task = create();
    expect(world.engine.machines.agent(there.id, "other")).toMatchObject({ user: "agent" });
    await back();
    await tick();
    expect(state(task)).toBe("running");
  });

  it("is asked for where the server has lost it", async () => {
    world.crash();
    world.db.exec("update runners set machine = null");
    await world.start();
    await back();
    expect(known(world.root)).toEqual([true, true]);
  });

  it("does not lose the docks because their list cannot be read for a while", async () => {
    there.unreadable = true;
    const looked = world.runners.look({ runner: there.id, directories: [], machine: true });
    await world.settle();
    await looked;
    await world.pass(MINUTE);
    expect(known(world.root)).toEqual([true, true]);
  });
});

describe("a runner that is not the one it says", () => {
  /** What is on the disk of the other machine now. */
  const copyDisk = () => {
    const file = join(world.root, `there-${++world.copies}.db`);
    there.db.exec(`vacuum into '${file}'`);
    return () => {
      const own = `${file}-${++world.copies}`;
      copyFileSync(file, own);
      return openDb(own);
    };
  };
  const letIn = () => world.runners.ready().has(there.id);

  it("is not let in if its disk was set back, whatever number it has reached since", async () => {
    await done((await begin()).agent);
    const disk = copyDisk();
    const { task } = await begin();
    world.kill(there);
    there.db = disk();
    for (let i = 0; i < 4; i++) {
      world.startRunner(there); // each start may write something
      await world.pass(AGAIN);
      expect(letIn()).toBe(false);
      there.db.prepare("update runner_records set rev = rev + 1 where rev = (select max(rev) from runner_records)").run();
      world.kill(there);
    }
    expect(state(task)).toBe("running"); // until a person says that it is lost
  });

  it("is not let in beside the one it was copied from, nor in its place once that has gone on", async () => {
    await done((await begin()).agent);
    const clone: Machine = { ...there, name: "clone", db: copyDisk()(), life: null };
    world.machines.push(clone);
    world.startRunner(clone);
    await world.settle();
    const { task, agent } = await begin();
    expect(agent.machine).toBe(there);
    world.kill(there);
    await world.pass(AGAIN);
    expect(letIn()).toBe(false);
    expect(world.log.some((line) => line.includes("already connected from somewhere else"))).toBe(true);
    expect(world.log.some((line) => line.includes("there are two of it"))).toBe(true);
    expect(state(task)).toBe("running");
  });
});

describe("a record", () => {
  it("of an end that cannot be stored ends the turn all the same, and holds up nothing behind it", async () => {
    const [one, two] = [await begin(), await begin()];
    world.db.exec("create trigger bad before update of exit on turns when new.diagnostic = 'bad' begin select raise(abort, 'this end cannot be stored'); end");
    world.cut(there);
    one.agent.exit({ exit: "failed", diagnostic: "bad" });
    await done(two.agent);
    await back();
    expect(turns(one.task)).toMatchObject([{ exit: "failed", diagnostic: expect.stringContaining("the end of the turn cannot be stored") }]);
    expect(waits(one.task)).toMatchObject({ kind: "person" });
    expect(state(two.task)).toBe("done");
    world.checkRunners();
  });

  it("of an end is tried until the disk of the runner takes it", async () => {
    const { task, agent } = await begin();
    there.full = true;
    await done(agent);
    await world.pass(MINUTE);
    expect(state(task)).toBe("running");
    there.full = false;
    await world.pass(AGAIN);
    expect(state(task)).toBe("done");
  });

  it("of an end stays until the server has had it for a month, and then its name is left", async () => {
    const { task, agent } = await begin();
    const phase = () => there.db.prepare("select body ->> 'phase' phase from runner_records where kind = 'run'").get()!.phase;
    const month = async () => {
      vi.setSystemTime(Date.now() + 31 * DAY);
      await back();
    };
    world.cut(there);
    await done(agent);
    await month();
    expect([state(task), phase()]).toEqual(["done", "ended"]);
    world.cut(there);
    await back();
    expect(phase()).toBe("ended");
    world.cut(there);
    await month();
    expect(phase()).toBe("forgotten");
  });

  it("never puts an end before the start of its turn, whatever the clock of the machine says", async () => {
    const { task, agent } = await begin();
    world.cut(there);
    await done(agent);
    there.db.prepare("update runner_records set body = json_set(body, '$.at', body ->> '$.at' - ?) where kind = 'run'").run(DAY);
    await back();
    const [turn] = world.rows("select started_at, ended_at from turns where task_id = ?", task);
    expect(turn!.ended_at).toBe(turn!.started_at);
    expect(state(task)).toBe("done");
  });
});
