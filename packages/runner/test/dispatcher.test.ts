import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTask, move, directoryDocks, spaceAt } from "../../core/test/docks.js";
import { Accounts, CommandError, Dispatcher, Engine, MARKER, openDb, renderBrief, type Checkout, type Task, type Docks } from "@tjorch/core";
import { Checkouts, endMarked, RunnerRecords, type AgentConfig } from "../src/index.js";
import type { Ended } from "../src/process.js";
import { endWith, jo } from "../../core/test/helpers.js";
import { dispatcherOf, leaveBehind, placeOf, readEntries, sleep, type Together } from "./helpers.js";

async function until(check: () => boolean, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}

let dispatchers: Dispatcher[] = [];
afterEach(async () => {
  await Promise.all(dispatchers.map((d) => d.stop()));
  dispatchers = [];
});

function setup(options: Partial<Together> = {}, docks: Partial<Docks> = {}) {
  const root = mkdtempSync(join(tmpdir(), "tjorch-dispatch-"));
  const engine = new Engine(openDb(join(root, "tjorch.db")), { holdSeconds: 0 });
  const ws = (name: string) => (mkdirSync(join(root, name), { recursive: true }), join(root, name));
  // The agent appends its task id to a shared file when it starts, waits for its go file, then ends through the API-less shortcut: exit 0.
  const script = join(root, "agent.sh");
  writeFileSync(script, `#!/bin/sh\necho "start $TJORCH_TASK" >> ${root}/order\nwhile [ ! -e ${root}/go-$TJORCH_TASK ] && [ ! -e ${root}/go-all ]; do sleep 0.02; done\necho "end $TJORCH_TASK" >> ${root}/order\n`);
  chmodSync(script, 0o755);
  const agents: Record<string, AgentConfig> = { a: { command: script }, b: { command: script, accounts: ["shared"] }, c: { command: script, accounts: ["shared"] } };
  const make = (extra: Partial<Together> = {}) => {
    const d = dispatcherOf(engine, { agents, docks: directoryDocks(docks), accounts: new Accounts(engine), dataDir: root, tickMs: 20, killGraceMs: 100, maxParallel: 10, ...options, ...extra });
    dispatchers.push(d);
    return d;
  };
  const order = () => (existsSync(join(root, "order")) ? readFileSync(join(root, "order"), "utf8").trim().split("\n") : []);
  const go = (id: number | "all") => writeFileSync(join(root, `go-${id}`), "");
  /** Lets the running turn of a task end with `done`. */
  const finish = (id: number) => (engine.run("update turns set ending = ? where task_id = ? and ended_at is null", JSON.stringify({ kind: "done", result: "r" }), id), go(id));
  const create = (directory: string, extra: object = {}) => createTask(engine, { goal: "g", agent: "a", space: spaceAt(engine, ws(directory)), ...extra }, jo);
  return { root, engine, ws, make, order, go, finish, create };
}

describe("dispatcher", () => {
  it("runs what does not get in each other's way, and frees the slot when a turn is over", async () => {
    const { engine, make, order, finish, create } = setup();
    const [one, two, other] = [create("same"), create("same"), create("other")];
    make().start();
    await until(() => order().length === 2, "two starts");
    expect(order().sort()).toEqual([`start ${one.id}`, `start ${other.id}`]);
    await until(() => engine.getTask(two.id).blocked !== null, "the reason");
    expect(engine.getTask(two.id)).toMatchObject({ state: "queued", blocked: expect.stringContaining(`task ${one.id} is working in ${one.dock} since 20`) });
    finish(one.id);
    await until(() => order().includes(`start ${two.id}`), "the second task in the same checkout");
    expect(engine.getTask(two.id).blocked).toBeNull();
    finish(two.id), finish(other.id);
  });

  it("starts urgent tasks first", async () => {
    const { make, order, go, create } = setup({ maxParallel: 1 });
    const [a, b, c] = [create("a"), create("b"), create("c", { urgent: true })];
    go("all");
    make().start();
    await until(() => [a, b, c].every((t) => order().includes(`start ${t.id}`)), "all three tasks");
    // Each task also gets its reminder turn here, because this agent never chooses a next action.
    expect([...new Set(order().filter((l) => l.startsWith("start")))]).toEqual([`start ${c.id}`, `start ${a.id}`, `start ${b.id}`]);
  });

  it("parks a task that cannot start and goes on with the ones behind it", async () => {
    const { engine, make, order, go, create, ws } = setup();
    const unknownAgent = create("a", { agent: "nope" });
    const goneDock = create("gone", { writes: [] });
    rmdirSync(ws("gone"));
    const badAdapter = create("c", { agent: "weird" });
    const fine = create("d");
    go("all");
    make({ agents: { a: { command: join(fine.dock, "../agent.sh") }, weird: { command: "x", adapter: "martian" } } }).start();
    await until(() => order().length >= 2, "the good task");
    expect(engine.activeWait(unknownAgent.id)!.reason).toBe('could not start: no agent named "nope" is configured');
    expect(engine.activeWait(goneDock.id)!.reason).toMatch(/^could not start: ".*gone" /);
    expect(engine.activeWait(badAdapter.id)!.reason).toContain('unknown adapter "martian"');
  });

  it("starts no agent with more to read than can be sent, and says so", async () => {
    const { engine, make, order, create, go } = setup();
    const [much, little] = [create("much", { goal: "x".repeat(2_100_000) }), create("little")];
    make().start();
    await until(() => engine.getTask(much.id).state === "waiting" && order().length === 1, "the refusal and the other start");
    expect(engine.activeWait(much.id)!.reason).toBe("could not start: the agent would have to read 2.1 MB at once, and more than 2 MB are not sent");
    expect(order()).toEqual([`start ${little.id}`]);
    go("all");
  });

  it("stops a running turn when asked and ends turns as interrupted on shutdown", async () => {
    const { engine, make, order, create } = setup();
    const [stopped, running] = [create("a"), create("b")];
    const d = make();
    d.start();
    await until(() => order().length === 2, "both starts");
    engine.stop(stopped.id, jo);
    await until(() => engine.getTask(stopped.id).state === "waiting", "the stop");
    expect(engine.listTurns(stopped.id)[0]).toMatchObject({ exit: "stopped" });
    await d.stop();
    expect(engine.listTurns(running.id)[0]).toMatchObject({ exit: "interrupted", failure: { kind: "restart", planned: true } });
    expect(d.activeTurns).toBe(0);
  });

  it("goes on with everything else when a record cannot be read, and gives that task to a person", async () => {
    const { engine, make, create, order } = setup();
    const [broken, asking, healthy] = [create("a"), create("b"), create("c")];
    const c = engine.claim(asking.id, { adapter: "generic", account: "a", cwd: "/" })!;
    endWith(engine, c.turn.id, { kind: "ask", notes: "n", decision: { title: "Go on?", background: "Why now." } });
    engine.endTurn(c.turn.id, { exit: "ok" });
    engine.decisions.answer([{ decision: 1, revision: 1, text: "yes" }], jo, 60);
    engine.run("update decisions set answer = '{oops', effective_at = '2020-01-01'");
    engine.run("update tasks set writes = '{oops' where id = ?", broken.id);
    await make().start();
    await until(() => order().includes(`start ${healthy.id}`), "the healthy task");
    expect(engine.activeWait(broken.id)).toMatchObject({ kind: "person", reason: expect.stringContaining("its record could not be read: tasks.writes was {oops.") });
    expect(engine.activeWait(asking.id)).toMatchObject({ kind: "person", reason: expect.stringContaining("decisions.answer was {oops.") });
    expect(engine.lists.tasks({}, {}).items).toHaveLength(3);
    expect(engine.events().filter((e) => e.kind === "record.mended").map((e) => e.payload)).toContainEqual({ table: "tasks", id: broken.id, column: "writes", was: "{oops" });
  });

  it("ends agents left by a crashed server before it recovers their turns", async () => {
    const { engine, make, create } = setup();
    const task = create("a");
    // What a server leaves that dies in the middle of a turn: an open turn, and an agent with its marker.
    const claim = engine.claim(task.id, { adapter: "generic", account: "acc", cwd: "/" })!;
    const mark = leaveBehind(engine, claim);
    const agent = spawn("sleep", ["30"], { detached: true, stdio: "ignore", env: { [MARKER]: mark } });
    await new Promise((r) => agent.once("spawn", r));
    const logs: string[] = [];
    await make({ log: (m) => logs.push(m), maxParallel: 0 }).start();
    expect(logs).toEqual(["ended 1 processes an earlier start had left behind"]);
    expect(await endMarked([mark])).toEqual({ killed: 0, left: [] });
    await until(() => engine.getTurn(claim.turn.id).endedAt !== null, "the end of the turn");
    expect(engine.listTurns(task.id)[0]).toMatchObject({ exit: "interrupted", failure: { kind: "restart", planned: false } });
  });
});

describe("trouble in the dispatcher itself", () => {
  it("is no reason to start beside an agent that may still be there: its turn stays open until it is certainly gone", async () => {
    const { engine, make, create, order } = setup();
    const [task, same, other] = [create("a"), create("a"), create("b")];
    const claim = engine.claim(task.id, { adapter: "generic", account: "acc", cwd: "/" })!;
    const mark = leaveBehind(engine, claim);
    let answer: (markers: string[]) => Ended = (markers) => ({ killed: 0, left: markers, why: "the running processes cannot be listed: no ps" });
    await make({ endProcesses: async (markers) => (markers.includes(mark) ? answer(markers) : { killed: 0, left: [] }) }).start();
    await until(() => order().includes(`start ${other.id}`), "the task with another checkout");
    await sleep(100);
    expect(engine.getTurn(claim.turn.id).endedAt).toBeNull();
    expect(engine.getTask(task.id)).toMatchObject({ state: "running", blocked: "the agent has ended, but not all it started: the running processes cannot be listed: no ps" });
    expect(engine.getTask(same.id).blocked).toContain(`task ${task.id} is working in ${task.dock}`);
    answer = () => ({ killed: 1, left: [] });
    await until(() => engine.getTurn(claim.turn.id).endedAt !== null, "the recovery");
    expect(engine.getTurn(claim.turn.id)).toMatchObject({ exit: "interrupted" });
  });

  it("is logged and keeps no task from starting: a failed start of the server, a failed tick, a failed hook", async () => {
    const { engine, make, order, go, create } = setup();
    const task = create("a");
    const failOnce = (name: "forgetStarts" | "tick") =>
      Object.assign(engine, {
        [name]: () => {
          delete (engine as Partial<Engine>)[name];
          throw new Error(`${name} went wrong`);
        },
      });
    failOnce("forgetStarts"), failOnce("tick");
    const logs: string[] = [];
    let hooks = 0;
    const onTick = () => {
      if (hooks++ === 0) throw new Error("the hook went wrong");
    };
    make({ log: (m) => logs.push(m), onTick }).start();
    await until(() => order().length === 1, "the start");
    expect(logs).toEqual(["what the server before was about to start cannot be forgotten, trying again: forgetStarts went wrong", "dispatcher tick failed: tick went wrong", "tick hook failed: the hook went wrong"]);
    go(task.id);
  });
});

describe("locks", () => {
  it("are kept while a task waits: what it has not committed must not become the start of somebody else's work", async () => {
    const { engine, make, order, go, create } = setup();
    const [one, two] = [create("same"), create("same")];
    go("all"); // the agent never says how its turn ends, so after two turns the task lies with a person
    await make().start();
    await until(() => engine.activeWait(one.id)?.kind === "person", "the first task to wait");
    await sleep(100);
    expect(order()).not.toContain(`start ${two.id}`);
    engine.close(one.id, null, jo);
    await until(() => order().includes(`start ${two.id}`), "the second task, once the first is finished");
  });

  it("are not needed by a task that writes nothing, nor by one with other checkouts, whatever dock they share", async () => {
    const { ws, make, order, create } = setup();
    create("rules");
    create("rules", { writes: [] });
    create("rules", { writes: [{ directory: ws("shop") }] });
    create("rules", { writes: [{ directory: ws("blog") }] });
    await make().start();
    await until(() => order().length === 4, "all four at once");
  });

  it("are taken for the whole repository, by all of a task's checkouts or none", async () => {
    const { engine, ws, make, order, create, finish } = setup();
    const repo = ws("repo");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const one = create("repo/api");
    const two = create("elsewhere", { writes: [{ directory: "." }, { directory: ws("repo/web") }] });
    const three = create("elsewhere");
    await make().start();
    await until(() => order().length === 2, "two starts");
    expect(order().sort()).toEqual([`start ${one.id}`, `start ${three.id}`]); // two holds nothing while it waits for the repository
    await until(() => engine.getTask(two.id).blocked !== null, "the reason");
    expect(engine.getTask(two.id).blocked).toMatch(/^task [13] is working in /);
    finish(one.id), finish(three.id);
    await until(() => order().includes(`start ${two.id}`), "the task with both");
  });

  it("can be looked up: who keeps one, since when, and who waits for it", () => {
    const { engine, create, ws } = setup();
    const [holder, next, apart] = [create("same"), create("same"), create("other")];
    const before = new Date().toISOString();
    for (const task of [holder, next, apart]) engine.lockCheckouts(engine.getTask(task.id));
    const [lock, other] = engine.locks();
    expect(lock).toMatchObject({ path: ws("same"), task: { id: holder.id, title: "g", state: "queued" }, waiting: [next.id] });
    expect(lock!.since >= before && lock!.since <= new Date().toISOString()).toBe(true);
    expect(other).toMatchObject({ path: ws("other"), waiting: [] });
    expect(engine.locks({ task: holder.id })).toEqual([lock]);
    expect(engine.locks({ spaces: [] })).toEqual([]);
    expect(engine.getTask(next.id).blocked).toBe(`task ${holder.id} is working in ${ws("same")} since ${lock!.since}`);
    engine.close(holder.id, null, jo);
    expect(engine.locks({ task: holder.id })).toEqual([]);
  });

  it("let those in whom the holder waits for, and the holder comes first again when it is woken", () => {
    const { engine, create } = setup();
    const parent = create("same");
    const start = (id: number) => engine.lockCheckouts(engine.getTask(id));
    expect(start(parent.id)).toBe(true);
    const c = engine.claim(parent.id, { adapter: "fake", account: "acc", cwd: "/x" })!;
    const child = engine.createChildTask(c.turn.id, { goal: "part" });
    const stranger = create("same");
    expect(start(child.id)).toBe(false); // the parent is still running
    endWith(engine, c.turn.id, { kind: "wait", reason: "the part", forChildren: true, notes: "n" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(start(stranger.id)).toBe(false);
    expect(start(child.id)).toBe(true);
    // The child gets stuck and the parent is woken. It must be able to start, although the child holds the checkout as well.
    const part = engine.claim(child.id, { adapter: "fake", account: "acc", cwd: "/x" })!;
    endWith(engine, part.turn.id, { kind: "stuck", reason: "no access", notes: "n" });
    engine.endTurn(part.turn.id, { exit: "ok" });
    expect(engine.getTask(parent.id).state).toBe("queued");
    expect(start(parent.id)).toBe(true);
    engine.resume(child.id, jo);
    expect(start(child.id)).toBe(false); // now the child waits until the parent does so again
  });
});

describe("one writer per checkout", () => {
  it("holds from the moment a start is prepared: a parent whose deadline passes does not start beside its child", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const started: number[] = [];
    const { engine, ws, make, create } = setup({}, {
      open: async () => (await gate, { directory: "/" }),
      command: async (_cwd, r) => (started.push(r.sessionId), { command: "sleep", args: ["30"], cwd: "/", env: {} }),
    });
    const parent = create("repo");
    const c = engine.claim(parent.id, { adapter: "generic", account: "a", cwd: "/" })!;
    const child = engine.createChildTask(c.turn.id, { goal: "part" });
    endWith(engine, c.turn.id, { kind: "wait", reason: "the part", forChildren: true, notes: "n" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    await make().start();
    await until(() => engine.one("select 1 from locks where admitted = 1") !== undefined, "the child being prepared");
    engine.run("update waits set until = '2020-01-01' where task_id = ?", parent.id);
    await until(() => engine.getTask(parent.id).blocked !== null, "the parent to be woken by its deadline");
    expect(engine.getTask(parent.id)).toMatchObject({ state: "queued", blocked: expect.stringContaining(`task ${child.id} is working in ${ws("repo")}`) });
    expect(engine.claim(parent.id, { adapter: "generic", account: "a", cwd: "/" })).toBeNull(); // whoever asks
    release();
    await until(() => started.length === 1, "the start");
    await sleep(100);
    expect(started.map((id) => engine.getSession(id).taskId)).toEqual([child.id]);
  });

  it("includes the person at the terminal of a taken-over session", () => {
    const { engine, create } = setup();
    const parent = create("same");
    const c = engine.claim(parent.id, { adapter: "fake", account: "acc", cwd: "/x" })!;
    const child = engine.createChildTask(c.turn.id, { goal: "part" });
    endWith(engine, c.turn.id, { kind: "wait", reason: "the part", forChildren: true, notes: "n" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    const part = engine.claim(child.id, { adapter: "fake", account: "acc", cwd: "/x" })!;
    engine.noteProgress(part.turn.id, { nativeId: "s", usage: null });
    engine.takeOver(child.id, "now", jo);
    engine.endTurn(part.turn.id, { exit: "stopped" });
    engine.tick();
    expect(engine.getTask(parent.id).state).toBe("queued"); // its child needs a person
    expect(engine.lockCheckouts(engine.getTask(parent.id))).toBe(false);
    engine.handBack(child.id, "done by hand", jo);
    expect(engine.lockCheckouts(engine.getTask(parent.id))).toBe(true);
  });

  it("are not entered beside a person who has come to the terminal while the start was being prepared", () => {
    const { engine, create } = setup();
    const parent = create("same");
    const start = () => engine.claim(child.id, { adapter: "fake", account: "acc", cwd: "/x" });
    const c = engine.claim(parent.id, { adapter: "fake", account: "acc", cwd: "/x" })!;
    engine.noteProgress(c.turn.id, { nativeId: "s", usage: null });
    const child = engine.createChildTask(c.turn.id, { goal: "part" });
    endWith(engine, c.turn.id, { kind: "wait", reason: "the part", forChildren: true, notes: "n" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.lockCheckouts(engine.getTask(child.id))).toBe(true);
    engine.takeOver(parent.id, "now", jo);
    expect(start()).toBeNull();
    expect(engine.getTask(child.id)).toMatchObject({ state: "queued", blocked: expect.stringContaining(`task ${parent.id} is working in`) });
    engine.handBack(parent.id, "done by hand", jo);
    expect(start()).not.toBeNull();
  });

  it("includes a directory outside of git and whatever lies in it", () => {
    const { engine, ws, create } = setup();
    const [outer, inner, beside] = [create("data"), create("data/reports"), create("data-old")];
    const start = (id: number) => engine.lockCheckouts(engine.getTask(id));
    expect(start(outer.id)).toBe(true);
    expect(start(inner.id)).toBe(false);
    expect(start(beside.id)).toBe(true);
    // A repository within a repository is a checkout of its own.
    for (const dir of ["app", "app/vendor/lib"]) execFileSync("git", ["init", "-q"], { cwd: ws(dir) });
    expect([create("app"), create("app/vendor/lib")].map((t) => start(t.id))).toEqual([true, true]);
  });

  it("looks at the directories before the start where whoever created the task could not wait for that", async () => {
    const { engine, ws, make, create, order } = setup();
    const repo = ws("repo");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    // From before it was written down what is git, and kept by a task that waits: what lies in it is still free for others.
    const waiting = create("repo");
    const c = engine.claim(waiting.id, { adapter: "generic", account: "a", cwd: "/" })!;
    endWith(engine, c.turn.id, { kind: "stuck", reason: "r", notes: "n" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    engine.run("update tasks set writes = json_remove(writes, '$[0].git') where id = ?", waiting.id);
    const within = create("repo/vendor/lib", { writes: [] });
    execFileSync("git", ["init", "-q"], { cwd: within.dock });
    const space = within.space;
    const plugin = (directory: string, extra = {}) => engine.createTask({ goal: "g", agent: "a", space, writes: [{ directory, ...extra }] }, jo);
    const [inner, same, tree, nowhere] = [plugin("."), plugin(join(repo, "vendor")), plugin(ws("plain"), { worktree: true }), plugin("/does/not/exist")];
    expect(same.writes).toEqual([{ directory: join(repo, "vendor"), worktree: false, base: null, git: null }]);
    await make().start();
    await until(() => engine.getTask(nowhere.id).state === "waiting" && engine.getTask(tree.id).state === "waiting" && order().length === 2, "the starts");
    expect(order().sort()).toEqual([`start ${within.id}`, `start ${inner.id}`]);
    await until(() => engine.getTask(same.id).blocked !== null, "the reason");
    expect(engine.getTask(same.id)).toMatchObject({ writes: [{ directory: repo, git: true }], blocked: expect.stringContaining(`task ${waiting.id} is working in ${repo}`) });
    expect(engine.activeWait(tree.id)!.reason).toMatch(/could not start: .*plain is not a git repository/);
    expect(engine.activeWait(nowhere.id)!.reason).toBe('could not start: "/does/not/exist" is not an existing directory');
  });
});

describe("what happens while a start is being prepared", () => {
  /** Starts are held up until `release`; `started` says for each agent what it was started with. */
  function preparing() {
    let release!: () => void;
    let prepared = 0;
    const gate = new Promise<void>((r) => (release = r));
    const started: Array<{ dock: string; cwd: string }> = [];
    const s = setup({}, {
      open: async (directory) => (prepared++, await gate, { directory }),
      command: async (cwd, { dock }) => (started.push({ dock, cwd }), { command: "sleep", args: ["30"], cwd, env: {} }),
    });
    return { ...s, started, release, begun: () => until(() => prepared > 0, "the preparation") };
  }

  it("a task that is moved starts where it is now, and leaves its old checkout to others", async () => {
    const { engine, make, create, ws, started, release, begun } = preparing();
    const [task, to] = [create("from"), spaceAt(engine, ws("to"))];
    await make().start();
    await begun();
    move(engine, task.id, { space: to }, jo);
    const other = create("from");
    release();
    await until(() => started.length === 2, "both starts");
    expect(started.map((s) => s.cwd).sort()).toEqual([ws("from"), ws("to")]);
    expect(engine.locks().map(({ path, task }) => [path, task.id]).sort()).toEqual([[ws("from"), other.id], [ws("to"), task.id]]);
  });

  it("a database that does not take the start is no failure of the task either: it starts as soon as that works, and leaves its checkout alone until then", async () => {
    const { engine, make, create, started, release, begun } = preparing();
    const task = create("x");
    const [claim, leave] = [engine.claim.bind(engine), engine.leaveCheckouts.bind(engine)];
    const busy = (times: number) => () => {
      if (times-- > 0) throw new CommandError("busy", "another program is writing");
    };
    const [claims, leaves] = [busy(2), busy(1)];
    engine.claim = (...args) => (claims(), claim(...args));
    engine.leaveCheckouts = (id) => (leaves(), leave(id));
    await make().start();
    await begun();
    release();
    await until(() => started.length === 1, "the start");
    expect(engine.listTurns(task.id)).toHaveLength(1);
    expect(engine.events({ taskId: task.id }).map((e) => e.kind)).not.toContain("task.waiting");
  });

  it("a task that is given to another agent is started with that one, and its turn says so", async () => {
    const { engine, make, create, started, release, begun } = preparing();
    const task = create("x");
    await make().start();
    await begun();
    engine.assign(task.id, { agent: "b" }, jo);
    release();
    await until(() => started.length === 1, "the start");
    expect(engine.listTurns(task.id).map((t) => [t.agent, t.account])).toEqual([["b", "shared"]]);
  });

  it("a stop of the server, a pause or a held account is no failure of the task: it stays in the queue and starts later", async () => {
    for (const what of ["stop", "pause", "account"] as const) {
      const { engine, make, create, started, release, begun } = preparing();
      const task = create("x");
      const dispatcher = make();
      await dispatcher.start();
      await begun();
      if (what === "pause") engine.pause("a look at the server", jo);
      if (what === "account") engine.run("insert into accounts (runner_id, account, held_until) values (?, 'a', '2099-01-01T00:00:00.000Z')", engine.firstRunner());
      const stopped = what === "stop" ? dispatcher.stop() : null;
      release();
      await (stopped ?? until(() => dispatcher.activeTurns === 0, "the end of the preparation"));
      expect([what, engine.getTask(task.id).state, engine.listTurns(task.id).length, engine.locks()]).toEqual([what, "queued", 0, []]);
      if (what === "pause") engine.unpause(jo);
      if (what === "account") engine.run("delete from accounts");
      if (what === "stop") await make().start();
      await until(() => started.length === 1, "the start");
    }
  });

  it("a stop of the server in the last moment before the agent is started costs the task nothing either", async () => {
    let answer!: () => void;
    const { engine, make, create } = setup({}, { command: (cwd) => new Promise((r) => (answer = () => r({ command: "sleep", args: ["30"], cwd, env: {} }))) });
    const task = create("x");
    const dispatcher = make();
    await dispatcher.start();
    await until(() => answer !== undefined, "the command");
    const stopped = dispatcher.stop();
    answer();
    await stopped;
    expect(engine.getTask(task.id).state).toBe("queued");
    expect(engine.lastTurn(task.id)).toMatchObject({ exit: "interrupted", diagnostic: "tjorch stopped before the agent was started" });
  });
});

describe("a tick", () => {
  it("asks the database the same few questions however many tasks are in the queue", async () => {
    const asked = async (tasks: number) => {
      const { engine, ws, make } = setup();
      const space = spaceAt(engine, ws("dock"));
      const holder = createTask(engine, { goal: "g", agent: "a", space, writes: [{ directory: ws("same") }] }, jo);
      expect(engine.lockCheckouts(holder)).toBe(true);
      engine.stop(holder.id, jo);
      engine.run("insert into accounts (runner_id, account, held_until) values (?, 'a', '2099-01-01T00:00:00.000Z')", engine.firstRunner());
      for (let i = 0; i < tasks; i++) createTask(engine, { goal: "g", agent: "a", writes: i % 2 ? [] : [{ directory: ws("same") }], ...(i % 3 ? { space } : { parentId: holder.id }) }, jo);
      const dispatcher = make({ tickMs: 1e6 });
      await dispatcher.connect();
      dispatcher.tick();
      expect(engine.queue().every((t) => t.blocked !== null)).toBe(true);
      let n = 0;
      for (const name of ["one", "all", "run"] as const) {
        const real = engine[name].bind(engine) as (...args: unknown[]) => never;
        Object.assign(engine, { [name]: (...args: unknown[]) => (n++, real(...args)) });
      }
      dispatcher.tick();
      return n;
    };
    expect(await asked(60)).toBe(await asked(6));
  });

  it("leaves time for everything else while a plugin answers for a full queue", async () => {
    const { engine, make, ws } = setup();
    const space = spaceAt(engine, ws("dock"));
    const accounts = new Accounts(engine);
    let answers = 0;
    accounts.register(async () => (await sleep(5 * Math.random()), answers++, answers % 2 ? { account: "a" } : null));
    engine.run("insert into accounts (runner_id, account, held_until) values (?, 'a', '2099-01-01T00:00:00.000Z')", engine.firstRunner());
    engine.tx(() => { for (let i = 0; i < 500; i++) createTask(engine, { goal: "g", agent: "a", space, writes: [] }, jo); });
    // What this process works, not what a busy machine makes it wait.
    const worked = () => (process.cpuUsage().user + process.cpuUsage().system) / 1000;
    let [worst, last] = [0, worked()];
    const timer = setInterval(() => (([worst, last] = [Math.max(worst, worked() - last), worked()])), 5);
    await make({ accounts, tickMs: 1000 }).start();
    await until(() => engine.queue().every((t) => t.blocked !== null), "an answer for every task", 20_000);
    clearInterval(timer);
    expect(answers).toBeLessThan(2000);
    expect(worst).toBeLessThan(500); // it was 6 seconds
  });
});

describe("a task that cannot start now", () => {
  it("keeps no checkout: whoever is refused an account leaves it to others", async () => {
    const { engine, make, order, create } = setup();
    const accounts = new Accounts(engine);
    accounts.register(({ task }) => (task.id === 1 ? { refuse: "not now" } : null));
    const [refused, other] = [create("same"), create("same")];
    await make({ accounts }).start();
    await until(() => order().includes(`start ${other.id}`), "the other task");
    expect(engine.getTask(refused.id)).toMatchObject({ state: "queued", blocked: expect.any(String) });
  });

  it("keeps no checkout when it was stopped while its start was being prepared and that failed", async () => {
    let fail!: (err: Error) => void;
    const { engine, make, create } = setup({}, { open: () => new Promise((_, reject) => (fail = reject)) });
    const task = create("same");
    await make().start();
    await until(() => fail !== undefined, "the preparation");
    engine.stop(task.id, jo);
    fail(new Error("no such dock"));
    await until(() => engine.one("select 1 from locks") === undefined, "the checkout to be free");
    expect(engine.activeWait(task.id)!.reason).toBe("stopped by jo");
  });

  it("keeps no place: a spent budget is found before anything is prepared", async () => {
    let prepared = 0;
    const { engine, make, order, create } = setup({ maxParallel: 1 }, { open: async (directory) => (prepared++, { directory }) });
    const parent = create("a", { budget: { turns: 1 } });
    const c = engine.claim(parent.id, { adapter: "generic", account: "a", cwd: "/" })!;
    const child = engine.createChildTask(c.turn.id, { goal: "part", writes: [], urgent: true });
    endWith(engine, c.turn.id, { kind: "wait", reason: "the part", forChildren: true, notes: "n" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    const other = create("b");
    await make().start();
    await until(() => order().includes(`start ${other.id}`), "the unrelated task");
    expect(prepared).toBe(1);
    expect(engine.getTask(child.id).blocked).toBe(`the budget of task ${parent.id} is used up`);
    expect(engine.activeWait(parent.id)!.kind).toBe("person");
    engine.resume(parent.id, jo);
    expect(engine.getTask(child.id).blocked).toBeNull(); // what it said is no longer true
  });

  it("does not take a place while a plugin thinks about its account", async () => {
    const { engine, make, order, create } = setup({ maxParallel: 1 });
    const accounts = new Accounts(engine);
    accounts.register(({ task }) => (task.id === 1 ? new Promise(() => {}) : null));
    const [, other] = [create("a"), create("b")];
    await make({ accounts }).start();
    await until(() => order().includes(`start ${other.id}`), "the other task");
  });

  it("gets its checkouts in the end, although others always take one of them", async () => {
    const { engine, ws, make, create } = setup();
    const d = make({ tickMs: 1e6, onTick: undefined });
    const both = create("a", { writes: [{ directory: "." }, { directory: ws("b") }] });
    const holder = create("a");
    expect(engine.lockCheckouts(engine.getTask(holder.id))).toBe(true);
    const later = create("b");
    engine.run("update tasks set queued_at = '2020-01-01' where id = ?", both.id);
    const tried: number[] = [];
    const lock = engine.lockCheckouts.bind(engine);
    engine.lockCheckouts = (task) => (tried.push(task.id), lock(task));
    await d.connect();
    d.tick();
    expect(tried).not.toContain(later.id); // `both` has waited for longer than an hour; `b` is kept for it as long as somebody works in `a`
    expect(engine.getTask(later.id).blocked).toBe(`task ${both.id} has waited longer for ${ws("b")}`);
  });
});

describe("a task that is in its checkout already", () => {
  it("is not kept out for one that waits for it", async () => {
    const { engine, ws, make, create } = setup();
    const d = make({ tickMs: 1e6 });
    const holder = create("a");
    expect(engine.lockCheckouts(engine.getTask(holder.id))).toBe(true); // and then the database refused to write that its turn is over
    const waiting = create("a", { writes: [{ directory: "." }, { directory: ws("b") }] });
    engine.run("update tasks set queued_at = '2020-01-01' where id = ?", waiting.id);
    const tried: number[] = [];
    engine.lockCheckouts = (task) => (tried.push(task.id), false);
    await d.connect();
    d.tick();
    engine.run("update tasks set queued_at = '2021-01-01' where id = ?", holder.id);
    d.tick();
    expect(engine.getTask(waiting.id).blocked).toContain(`task ${holder.id} is working in`);
    expect(tried).toEqual([holder.id, holder.id]);
  });
});

describe("a machine that is away", () => {
  it("is what its queued tasks say they wait for after a minute, until it is back", async () => {
    const { engine, make, create, order, go } = setup();
    const d = make({ tickMs: 1e6, maxParallel: 1 });
    const [one, two] = [create("one"), create("two")];
    const blocked = () => [one, two].map(({ id }) => engine.getTask(id).blocked);
    const events = () => engine.all("select 1 from events where kind = 'task.blocked'").length;
    d.tick();
    expect(blocked()).toEqual([null, null]);
    const minutes = vi.spyOn(engine, "now").mockImplementation(() => new Date(Date.now() + 2 * 60_000));
    d.tick();
    expect(blocked()).toEqual(Array(2).fill('the machine "here" has not connected so far'));
    const before = events();
    d.tick();
    expect(events()).toBe(before);
    minutes.mockRestore();
    await d.start();
    // There is a place for one of them only.
    await until(() => engine.activeTurn(one.id) !== null, "the turn");
    expect(blocked()).toEqual([null, null]);
    go("all");
    await until(() => order().filter((line) => line.startsWith("end")).length === 2, "both turns");
  });

  it("because it is being stopped says so", async () => {
    const { engine, make, create } = setup();
    const d = make({ tickMs: 1e6 });
    await d.connect();
    const drained = d.runner.drain();
    const { id } = create("one");
    await until(() => (d.tick(), engine.getTask(id).blocked !== null), "the reason");
    expect(engine.getTask(id)).toMatchObject({ state: "queued", blocked: 'the machine "here" is being stopped and starts nothing more' });
    await drained;
  });
});

describe("docks", () => {
  it("do not stop other tasks when they hang: the start fails after a while", async () => {
    const { engine, make, create, order, go } = setup({}, { open: (dock) => (dock.endsWith("hangs") ? new Promise(() => {}) : Promise.resolve({ directory: dock })) });
    const [one, two] = [create("hangs", { writes: [] }), create("hangs", { writes: [] })];
    const fine = create("fine");
    go("all");
    await make({ maxParallel: 2, answerTimeoutMs: 80 }).start();
    await until(() => order().includes(`start ${fine.id}`), "the task behind the two that hang");
    expect(engine.activeWait(one.id)!.reason).toBe("could not start: agentdock (open) did not answer within 0.08 seconds");
    await until(() => engine.activeWait(two.id)?.kind === "person", "the second one that hangs");
  });

  it("does not start an agent whose turn was stopped while its command was being prepared", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { engine, make, root, create } = setup({}, { command: async () => (await gate, { command: "sh", args: ["-c", `echo started > ${root}/started`], cwd: "/", env: {} }) });
    const { id } = create("a", { writes: [] });
    make().start();
    await until(() => engine.activeTurn(id) !== null, "the claim");
    engine.stop(id, jo); // no process exists yet
    await sleep(50); // the runner has heard it
    release();
    await until(() => engine.getTask(id).state === "waiting", "the turn to be settled");
    await sleep(100);
    expect(existsSync(join(root, "started"))).toBe(false);
    expect(engine.listTurns(id)[0]).toMatchObject({ exit: "stopped" });
  });

  it("build the command line of a turn, with their environment", async () => {
    const requests: unknown[] = [];
    const { engine, make, root, create } = setup({}, {
      command: async (cwd, request) => (requests.push([cwd, request]), { command: "sh", args: ["-c", 'echo "wrapped $WRAPPED in $PWD: $0 $*"', request.command, ...request.args], cwd: root, env: { WRAPPED: "yes" } }),
    });
    const { id, dock } = create("inner", { writes: [] });
    make({ agents: { a: { command: "my-agent", args: ["--flag"] } } }).start();
    await until(() => engine.listTurns(id)[0]?.endedAt != null, "the turn");
    expect(readEntries(root, engine.listTurns(id)[0]!.id)[0]).toMatchObject({ text: `wrapped yes in ${root}: my-agent --flag` });
    expect(requests[0]).toEqual([dock, { command: "my-agent", args: ["--flag"], mode: "headless", dock, docks: [], sessionId: 1 }]);
  });

  it("may start the agent from elsewhere: a changed file is named from the directory it works in", async () => {
    const said = (dir: string) => [
      { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Write", input: { file_path: join(dir, "src/a.ts"), content: "x" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "ok" }] } },
    ];
    const { engine, make, root, create } = setup({}, {
      command: async (cwd) => ({ command: "printf", args: ["%s\\n", ...said(cwd).map((line) => JSON.stringify(line))], cwd: "/", env: {} }),
    });
    const { id } = create("inner", { writes: [] });
    make({ agents: { a: { adapter: "claude", command: "claude" } } }).start();
    await until(() => engine.listTurns(id)[0]?.endedAt != null, "the turn");
    expect(readEntries(root, engine.listTurns(id)[0]!.id)[0]).toMatchObject({ type: "patch", files: [{ path: "src/a.ts" }] });
  });
});

describe("worktrees", () => {
  function repository() {
    const s = setup();
    const repo = s.ws("repo");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "-q", "-b", "main");
    mkdirSync(join(repo, "api"));
    writeFileSync(join(repo, "api/file.txt"), "hello\n");
    git("add", "."), git("commit", "-q", "-m", "main work");
    const create = (extra: object = {}, base?: string) => createTask(s.engine, { goal: "g", agent: "a", space: spaceAt(s.engine, repo), writes: [{ directory: ".", worktree: true, base }], ...extra }, jo);
    const records = new RunnerRecords(s.engine.db);
    const checkouts = new Checkouts(records, join(s.root, "worktrees"));
    const prepare = async (task: Task, by = checkouts) => {
      const [{ path, ...rest }] = (await by.prepare(placeOf(s.engine, task))) as [Checkout];
      return { ...rest, path: path! };
    };
    return { ...s, repo, git, create, prepare, checkouts, records };
  }

  it("let tasks work on one repository at the same time, start their agents there, and go when the task is done", async () => {
    const { engine, root, repo, git, create, make, finish, order } = repository();
    const [one, two] = [create({ space: spaceAt(engine, join(repo, "api")) }), create()];
    await make().start();
    await until(() => order().length === 2, "both tasks running");
    const [checkout] = engine.worktrees.of(one);
    expect(checkout).toMatchObject({ checkout: repo, path: join(root, "worktrees", `task-${one.id}`, "repo"), branch: `tjorch/task-${one.id}` });
    expect(engine.currentSession(one.id)!.cwd).toBe(join(checkout!.path!, "api")); // the same place, in the worktree
    expect(renderBrief(engine.briefs.of(engine.activeTurn(one.id)!.id), engine.worktrees.of(one))).toContain(`- ${checkout!.path}, your own worktree of ${repo} on the branch tjorch/task-${one.id}`);
    git("-C", checkout!.path!, "commit", "-q", "--allow-empty", "-m", "the work");
    finish(one.id);
    await until(() => !existsSync(checkout!.path!), "the release");
    expect(git("branch", "--list", "tjorch/*")).toContain(`tjorch/task-${one.id}`); // it is nowhere else yet
    finish(two.id);
    await until(() => !git("branch", "--list", "tjorch/*").includes(`tjorch/task-${two.id}`), "the end of a branch without work of its own");
  });

  it("and their branches go later as well, once the work is committed and merged", async () => {
    const { engine, repo, git, create, make, prepare } = repository();
    const [merged, open, dirty] = [create(), create(), create()];
    const paths: string[] = [];
    for (const task of [merged, open, dirty]) {
      const { path } = await prepare(task);
      git("-C", path, "commit", "-q", "--allow-empty", "-m", `work of ${task.id}`);
      paths.push(path);
    }
    const path = paths[2]!;
    writeFileSync(join(path, "new.txt"), "not committed");
    for (const task of [merged, open, dirty]) engine.close(task.id, null, jo);
    git("merge", "-q", "--no-edit", `tjorch/task-${merged.id}`, `tjorch/task-${dirty.id}`);
    const branches = () => git("branch", "--list", "--format=%(refname:short)", "tjorch/*").split("\n");
    // Nobody has told the runner that they are finished: it has them, and the server says so when it hears of them.
    const first = make();
    await first.start();
    await until(() => engine.worktrees.left()[0]?.why != null && engine.worktrees.left().length === 1 && branches().length === 2, "the release");
    expect(branches()).toEqual([`tjorch/task-${open.id}`, `tjorch/task-${dirty.id}`]);
    expect(engine.worktrees.left()).toEqual([{ task: { id: dirty.id, title: "g" }, path, branch: `tjorch/task-${dirty.id}`, uncommitted: 1, why: "1 file is not committed" }]);
    expect(engine.worktrees.left(["somewhere else"])).toEqual([]);
    rmSync(join(path, "new.txt"));
    await first.stop();
    await make().start();
    await until(() => engine.worktrees.left().length === 0 && branches().length === 1, "the next look");
    expect(branches()).toEqual([`tjorch/task-${open.id}`]);
    expect(existsSync(repo)).toBe(true);
  });

  it("start from the default branch, the parent's branch or a named base, never from what happens to be checked out", async () => {
    const { git, create, prepare } = repository();
    git("checkout", "-q", "-b", "experiment"), git("commit", "-q", "--allow-empty", "-m", "half-done experiment");
    const subject = (task: Task) => git("log", "-1", "--format=%s", `tjorch/task-${task.id}`);
    const parent = create();
    const { path } = await prepare(parent);
    expect(subject(parent)).toBe("main work");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "the parent's work"], { cwd: path });
    const child = create({ parentId: parent.id });
    await prepare(child);
    expect(subject(child)).toBe("the parent's work");
    const named = create({}, "experiment");
    await prepare(named);
    expect(subject(named)).toBe("half-done experiment");
    await expect(prepare(create({}, "nope"))).rejects.toThrow(/no branch or commit "nope"/);
  });

  it("start from what is at the remote now; if it cannot be reached, the agent is told", async () => {
    const { git, create, prepare, records, repo, root, engine } = repository();
    const remote = join(root, "remote.git");
    git("clone", "-q", "--bare", repo, remote), git("remote", "add", "origin", remote), git("fetch", "-q", "origin");
    git("commit", "-q", "--allow-empty", "-m", "news"), git("push", "-q", remote, "main"), git("reset", "-q", "--hard", "HEAD~1");
    const subject = (task: Task) => git("log", "-1", "--format=%s", `tjorch/task-${task.id}`);
    const brief = async (task: Task, by?: Checkouts) => {
      const checkout = await prepare(task, by);
      return renderBrief(engine.briefs.of(engine.claim(task.id, { adapter: "a", account: "a", cwd: "/" })!.turn.id), [checkout]);
    };
    const [one, two] = [create(), create()];
    await Promise.all([prepare(one), prepare(two)]);
    expect([subject(one), subject(two)]).toEqual(["news", "news"]);
    expect(await brief(one)).not.toContain("could not be fetched");
    git("remote", "set-url", "origin", join(root, "gone.git"));
    const three = create();
    const told = await brief(three);
    expect(subject(three)).toBe("news");
    expect(told).toMatch(/What is new at origin could not be fetched \(fatal: .*gone\.git.*\), so it may start from an old state/);
    // A remote that does not answer is not waited for.
    git("remote", "set-url", "origin", "ext::sleep 60"), git("config", "protocol.ext.allow", "always");
    const impatient = new Checkouts(records, join(root, "worktrees"), undefined, 200);
    expect(await brief(create(), impatient)).toContain("could not be fetched (no answer within 0.2 seconds)");
    // A child starts from its parent's branch, for which nothing has to be fetched.
    expect((await prepare(create({ parentId: one.id }), impatient)).outdated).toBeNull();
  });

  it("are not taken for a task's own just because the directory has the right name", async () => {
    const { create, prepare, root } = repository();
    const task = create();
    mkdirSync(join(root, "worktrees", `task-${task.id}`, "repo"), { recursive: true }); // left over from something else
    await expect(prepare(task)).rejects.toThrow(/exists but is not the worktree of this task/);
  });

  it("stay when they hold work that is not committed", async () => {
    const { engine, create, prepare, checkouts, records } = repository();
    const task = create();
    const checkout = await prepare(task);
    writeFileSync(join(checkout.path, "new.txt"), "not committed");
    await checkouts.release(engine.refOf(task.id), () => false);
    expect(records.trees(engine.refOf(task.id).key)).toMatchObject([{ state: "there", over: true, uncommitted: 1, why: "1 file is not committed" }]);
    expect(existsSync(join(checkout.path, "new.txt"))).toBe(true);
  });

  it("need a git repository, and are refused at once without one", () => {
    const pretend = setup();
    mkdirSync(join(pretend.ws("outer"), ".git")); // empty, as sandboxes leave it behind; git does not take it for a repository either
    mkdirSync(join(pretend.ws("outer"), "inner"));
    expect(pretend.create("outer/inner").writes[0]!.directory).toBe(join(pretend.root, "outer/inner"));
    const { engine, ws } = setup();
    expect(() => createTask(engine, { goal: "g", agent: "a", space: spaceAt(engine, ws("plain")), writes: [{ directory: ".", worktree: true }] }, jo)).toThrow(/plain is not a git repository/);
  });
});
