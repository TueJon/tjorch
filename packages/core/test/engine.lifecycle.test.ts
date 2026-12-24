import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CommandError, openDb, renderBrief } from "@tjorch/core";
import { createTask, spaceAt } from "./docks.js";
import { jo, kim, setup } from "./helpers.js";

describe("task lifecycle", () => {
  it("runs a task to done through an explicit ending", () => {
    const { engine, create, claim } = setup();
    const task = create();
    expect(task.state).toBe("queued");
    const c = claim(task.id);
    expect(c.task.state).toBe("running");
    engine.endWith(c.turn.id, c.token, { kind: "done", result: "shipped" });
    expect(engine.getTask(task.id).state).toBe("running"); // takes effect when the process is gone
    const after = engine.endTurn(c.turn.id, { exit: "ok" });
    expect(after).toMatchObject({ state: "done", result: "shipped" });
    expect(engine.queue()).toEqual([]);
  });

  it("never runs two turns of one task at once", () => {
    const { engine, create, claim } = setup();
    const task = create();
    claim(task.id);
    expect(engine.claim(task.id, { adapter: "fake", account: "acc", cwd: task.dock })).toBeNull();
  });

  it("keeps the first ending: repeating is fine, changing is refused", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    engine.endWith(c.turn.id, c.token, { kind: "done", result: "a" });
    engine.endWith(c.turn.id, c.token, { kind: "done", result: "a" });
    expect(() => engine.endWith(c.turn.id, c.token, { notes: "n", kind: "stuck", reason: "b" })).toThrow(/already ended with "done"/);
  });

  it("takes a wait that names no time twice, and counts its deadline from the end of the turn", () => {
    const { engine, create, claim, clock, later } = setup({ waitHours: 6 });
    const c = claim(create().id);
    const wait = { kind: "wait" as const, reason: "the build is running", check: { name: "test:build" }, notes: "n" };
    engine.endWith(c.turn.id, c.token, wait);
    clock.advance(3 * 3_600_000);
    engine.endWith(c.turn.id, c.token, wait);
    expect(() => engine.endWith(c.turn.id, c.token, { ...wait, until: later(3_600_000) })).toThrow(/already ended with "wait"/);
    const ended = later(0);
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(Date.parse(engine.activeWait(c.task.id)!.until!) - Date.parse(ended)).toBeGreaterThanOrEqual(6 * 3_600_000);
  });

  it("accepts an ending only from the running turn with its token", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    expect(() => engine.endWith(c.turn.id, "wrong", { kind: "done", result: "x" })).toThrow(/wrong turn token/);
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(() => engine.endWith(c.turn.id, c.token, { kind: "done", result: "x" })).toThrow(/already ended/);
  });

  it("gives one reminder turn when the agent chose nothing, then hands to a person", () => {
    const { engine, create, turn, claim } = setup();
    const task = create();
    turn(task.id, null);
    expect(engine.getTask(task.id).state).toBe("queued");
    const reminder = claim(task.id);
    expect(reminder.turn.reminder).toBe(true);
    expect(renderBrief(engine.briefs.of(reminder.turn.id))).toContain("ended without a next action");
    // A login shell may have set its own PATH, so the command could not be found.
    expect(renderBrief(engine.briefs.of(reminder.turn.id), [], { binDir: "/opt/tjorch/bin" })).toContain("run /opt/tjorch/bin/tjorch");
    engine.endTurn(reminder.turn.id, { exit: "ok" });
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "person", reason: expect.stringContaining("ended twice") });
  });

  it("hands a failed turn to a person and names what the agent had chosen", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    engine.endWith(c.turn.id, c.token, { kind: "done", result: "x" });
    const after = engine.endTurn(c.turn.id, { exit: "failed", diagnostic: "exit code 7" });
    expect(after.state).toBe("waiting"); // a process exit is not an ending, and a failed one applies none
    expect(engine.activeWait(after.id)!.reason).toBe('the turn failed: exit code 7 (the agent had chosen "done")');
  });

  it("settles a turn once: a second end changes nothing", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    engine.endWith(c.turn.id, c.token, { kind: "done", result: "x" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.endTurn(c.turn.id, { exit: "failed" }).state).toBe("done");
    expect(engine.getTurn(c.turn.id).exit).toBe("ok");
  });

  it("stops a running turn on request, even if the agent exits cleanly first", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    engine.endWith(c.turn.id, c.token, { kind: "done", result: "x" });
    engine.stop(c.task.id, jo);
    const after = engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.getTurn(c.turn.id).exit).toBe("stopped");
    expect(after.state).toBe("waiting");
  });

  it("takes a queued task out of the queue on stop, and reopens a done one with instructions", () => {
    const { engine, create, turn, claim } = setup();
    const task = create();
    engine.stop(task.id, jo);
    expect(engine.activeWait(task.id)).toMatchObject({ kind: "person", reason: "stopped by jo" });
    engine.resume(task.id, jo);
    turn(task.id, { kind: "done", result: "v1" });
    expect(() => engine.message(task.id, "more", jo)).toThrow(/reopen/);
    engine.reopen(task.id, "also do v2", jo);
    const c = claim(task.id);
    expect(renderBrief(engine.briefs.of(c.turn.id))).toContain("also do v2");
  });

  it("stores the canonical path of what a task writes and refuses a missing directory", () => {
    const { engine, ws, root } = setup();
    const real = ws("real");
    symlinkSync(real, join(root, "link"));
    const create = (directory: string) => createTask(engine, { goal: "g", space: spaceAt(engine, root), writes: [{ directory }] }, jo);
    expect(create(join(root, "link")).writes).toEqual([{ directory: real, worktree: false, base: null, git: false }]);
    expect(create("real").writes).toEqual([{ directory: real, worktree: false, base: null, git: false }]); // counted from the entry dock
    expect(() => create(join(root, "nope"))).toThrow(CommandError);
  });

  it("makes a child of the calling turn's task, in the same directory", () => {
    const { engine, create, claim } = setup();
    const parent = create("parent", { urgent: true });
    const c = claim(parent.id);
    const child = engine.createChildTask(c.turn.id, c.token, { goal: "part one" });
    expect(child).toMatchObject({ parentId: parent.id, space: parent.space, dock: parent.dock, writes: parent.writes, agent: "fake", urgent: true, createdBy: { kind: "agent", id: String(parent.id) }, person: "jo" });
    expect(() => engine.createChildTask(c.turn.id, "wrong", { goal: "x" })).toThrow(/wrong turn token/);
  });

  it("runs a write once per actor and request key", () => {
    const { engine, create } = setup();
    const task = create();
    const first = engine.once(jo, "k1", "m", () => engine.message(task.id, "hello", jo));
    const again = engine.once(jo, "k1", "m", () => engine.message(task.id, "hello", jo));
    expect(again).toEqual(first);
    expect(engine.listMessages(task.id)).toHaveLength(1);
    engine.once(kim, "k1", "m", () => engine.message(task.id, "hello", kim));
    expect(engine.listMessages(task.id)).toHaveLength(2);
  });

  it("rolls a failed command back completely and reports events only after commit", () => {
    const { engine, create } = setup();
    const seen: string[] = [];
    engine.onEvent((e) => seen.push(e.kind));
    const task = create();
    expect(seen).toEqual(["task.created"]);
    expect(() => engine.once(jo, "k", "m", () => (engine.message(task.id, "kept?", jo), engine.resume(task.id, jo)))).toThrow(/not waiting/);
    expect(engine.listMessages(task.id)).toEqual([]);
    expect(seen).toEqual(["task.created"]);
  });

  it("enforces foreign keys and refuses a database of tjorch 0.1", () => {
    const { engine } = setup();
    expect(() => engine.db.prepare("insert into turns (task_id, seq, agent, runner_id, account, token_hash, run, started_at) values (999, 1, 'a', ?, 'a', 'h', 'r', 'now')").run(engine.firstRunner())).toThrow(/FOREIGN KEY/);
    const { root } = setup();
    const old = openDb(join(root, "old.db"));
    old.exec("pragma application_id = 0; pragma user_version = 1"); // as tjorch 0.1 left it
    old.close();
    expect(() => openDb(join(root, "old.db"))).toThrow(/from the first published source of tjorch .* start with a new data directory/);
  });
});

describe("closing", () => {
  it("ends a task without a result, whatever it was doing, and tells who did it and why", () => {
    const { engine, create, turn, claim } = setup();
    const asked = create("asked", { directory: "a" });
    turn(asked.id, { kind: "ask", decision: { title: "Go on?", background: "Why now." } });
    const decision = engine.activeDecision(asked.id)!;
    engine.close(asked.id, "not needed any more", jo);
    expect(engine.getTask(asked.id)).toMatchObject({ state: "closed", result: null, closed: { cause: "closed", by: jo, reason: "not needed any more" } });
    expect(engine.getDecision(decision.id).state).toBe("withdrawn");
    expect(engine.activeWait(asked.id)).toBeNull();
    const running = create("running", { directory: "b" });
    const c = claim(running.id);
    engine.close(running.id, null, jo);
    expect(engine.getTurn(c.turn.id).stopRequested).toBe(true);
    engine.endWith(c.turn.id, c.token, { kind: "done", result: "too late" });
    expect(engine.endTurn(c.turn.id, { exit: "ok" })).toMatchObject({ state: "closed", result: null });
    expect(() => engine.close(running.id, null, jo)).toThrow(/already closed/);
    engine.reopen(running.id, "after all", jo);
    expect(engine.getTask(running.id)).toMatchObject({ state: "queued", closed: null, finishedAt: null });
  });
});

describe("notes for whoever continues", () => {
  const endings = [
    { kind: "ask", decision: { title: "Merge?", background: "Why now." } },
    { kind: "wait", reason: "deploy window", until: "2030-01-01T00:00:00Z" },
    { kind: "stuck", reason: "no access" },
    { kind: "fresh" },
  ] as const;

  it("are required before a turn may end in anything but done", () => {
    for (const ending of endings) {
      const { engine, create, claim } = setup();
      const c = claim(create().id);
      expect(() => engine.endWith(c.turn.id, c.token, ending)).toThrow(/save your notes/);
      expect(engine.getTurn(c.turn.id).ending).toBeNull();
      engine.checkpoint(c.turn.id, c.token, "tests are green, the merge is left");
      engine.endWith(c.turn.id, c.token, ending);
      expect(engine.getTurn(c.turn.id).ending).toEqual(expect.objectContaining({ kind: ending.kind }));
    }
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    engine.endWith(c.turn.id, c.token, { kind: "done", result: "ok" });
  });

  it("can come with the ending itself, and are saved only when the ending is accepted", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    expect(() => engine.endWith(c.turn.id, c.token, { kind: "ask", decision: { title: " ", background: "Why now." }, notes: "lost" })).toThrow(/needs a title/);
    expect(engine.getTask(c.task.id).notes).toBeNull();
    engine.endWith(c.turn.id, c.token, { kind: "ask", decision: { title: "Merge?", background: "Why now." }, notes: "tests are green" });
    expect(engine.getTask(c.task.id).notes).toBe("tests are green");
  });

  it("of an earlier turn do not count: they say nothing about what this turn did", () => {
    const { engine, create, turn, claim } = setup();
    const task = create();
    turn(task.id, { kind: "fresh", notes: "turn 1" });
    const c = claim(task.id);
    expect(() => engine.endWith(c.turn.id, c.token, { kind: "stuck", reason: "stuck" })).toThrow(/save your notes/);
  });

  it("reach the fresh agent that continues after an answer an hour later", () => {
    const { engine, create, turn, claim, clock } = setup();
    const task = create();
    turn(task.id, { kind: "ask", decision: { title: "Merge?", background: "Why now." }, notes: "PR 12 is ready, only the merge is left" });
    clock.advance(62 * 60_000);
    engine.decisions.answer([{ decision: engine.activeDecision(task.id)!.id, revision: 1, text: "yes" }], jo);
    const next = claim(task.id);
    expect(next.turn.mode).toBe("fresh");
    expect(renderBrief(engine.briefs.of(next.turn.id))).toContain("PR 12 is ready, only the merge is left");
  });
});

describe("checkpoint", () => {
  it("saves the notes without ending the turn, and may be repeated", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    engine.checkpoint(c.turn.id, c.token, "step 1 done");
    engine.checkpoint(c.turn.id, c.token, "step 2 done, tests next");
    expect(engine.getTask(c.task.id)).toMatchObject({ state: "running", notes: "step 2 done, tests next" });
    expect(engine.getTurn(c.turn.id)).toMatchObject({ endedAt: null, ending: null });
    // The turn can still end with any ending, and a note after it is accepted.
    engine.endWith(c.turn.id, c.token, { kind: "done", result: "ok" });
    engine.checkpoint(c.turn.id, c.token, "final notes");
    expect(engine.endTurn(c.turn.id, { exit: "ok" }).state).toBe("done");
  });

  it("survives a failed turn, so the next fresh agent starts from the notes", () => {
    const { engine, create, claim } = setup();
    const task = create();
    const c = claim(task.id, null);
    engine.checkpoint(c.turn.id, c.token, "migration written, not yet applied");
    engine.endTurn(c.turn.id, { exit: "failed", diagnostic: "exit code 1" });
    engine.resume(task.id, jo);
    const brief = renderBrief(engine.briefs.of(claim(task.id).turn.id));
    expect(brief).toContain("migration written, not yet applied");
    expect(brief).toContain("Your previous turn failed: exit code 1");
  });

  it("needs the turn token and a text", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    expect(() => engine.checkpoint(c.turn.id, "wrong", "x")).toThrow(/wrong turn token/);
    expect(() => engine.checkpoint(c.turn.id, c.token, " ")).toThrow(/needs the notes/);
  });
});

describe("a task with unfinished children", () => {
  function family() {
    const s = setup();
    const parent = s.create("parent", { writes: [] });
    const c = s.claim(parent.id);
    const [one, two] = ["one", "two"].map((goal) => s.engine.createChildTask(c.turn.id, c.token, { goal }));
    const inner = s.claim(one!.id);
    const deep = s.engine.createChildTask(inner.turn.id, inner.token, { goal: "deep" });
    const states = () => [parent, one!, two!, deep].map((t) => s.engine.getTask(t.id).state);
    return { ...s, parent, c, one: one!, two: two!, deep, inner, states };
  }

  it("is done only with a reason why they go on", () => {
    const { engine, c, parent, one, two } = family();
    const done = (childrenGoOn?: string) => engine.endWith(c.turn.id, c.token, { kind: "done", result: "The plan stands.", childrenGoOn });
    expect(() => done()).toThrow(`2 tasks created from this one are not finished (${one.id} "one", ${two.id} "two"). Wait with: tjorch turn wait`);
    done("they only tidy up");
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.getTask(parent.id)).toMatchObject({ state: "done", result: "The plan stands.\n\nChild tasks go on: they only tidy up" });
  });

  it("is closed with one answer to what becomes of all of them", () => {
    const { engine, c, parent, deep, states, inner } = family();
    engine.endWith(c.turn.id, c.token, { kind: "wait", reason: "both", forChildren: true, notes: "n" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(() => engine.close(parent.id, null, jo)).toThrow(/^3 tasks created from task 1 are not finished \(.*\)\. Are they closed too, or do they go on\?$/);
    expect(states()).toEqual(["waiting", "running", "queued", "queued"]);
    engine.close(parent.id, "not needed", jo, "close");
    engine.endTurn(inner.turn.id, { exit: "stopped" }); // the turn of one ran
    expect(states()).toEqual(["closed", "closed", "closed", "closed"]);
    expect(engine.getTask(deep.id).closed).toMatchObject({ reason: "not needed", by: jo });
    const other = family();
    other.engine.close(other.two.id, null, jo);
    other.engine.endTurn(other.c.turn.id, { exit: "stopped" });
    other.engine.close(other.parent.id, null, jo, "keep");
    expect(other.states()).toEqual(["closed", "running", "closed", "queued"]);
  });

  it("leaves nothing behind that its agent would still create while it is being stopped", () => {
    const { engine, c, parent } = family();
    engine.close(parent.id, null, jo, "close");
    expect(() => engine.createChildTask(c.turn.id, c.token, { goal: "one more" })).toThrow(/is being closed/);
    engine.endTurn(c.turn.id, { exit: "stopped" });
    expect(engine.listTasks({}).filter((t) => t.state === "queued" || t.state === "waiting")).toEqual([]);
  });

  it("is rejected with the same answer to what becomes of them", () => {
    const rejected = (children?: "close" | "keep", text?: string) => {
      const f = family();
      f.engine.endWith(f.c.turn.id, f.c.token, { kind: "ask", decision: { title: "Go on?", background: "It costs more than planned." }, notes: "n" });
      f.engine.endTurn(f.c.turn.id, { exit: "ok" });
      const { id } = f.engine.activeDecision(f.parent.id)!;
      const reject = (what: object) => () => f.engine.decisions.answer([{ decision: id, revision: 1, text, ...what }], jo);
      expect(reject({ reject: true })).toThrow(/^3 tasks created from task 1 are not finished \(.*\)\. Are they closed too, or do they go on\?$/);
      expect(reject({ text: "yes", children: "close" })).toThrow(/only a rejection says/);
      expect(f.engine.getDecision(id).state).toBe("open");
      reject({ reject: true, children })();
      return f;
    };
    const all = rejected("close");
    all.engine.endTurn(all.inner.turn.id, { exit: "stopped" });
    expect(all.states()).toEqual(["closed", "closed", "closed", "closed"]);
    expect(all.engine.getTask(all.parent.id).closed).toMatchObject({ cause: "rejected", by: jo });
    expect(all.engine.getTask(all.deep.id).closed).toMatchObject({ cause: "closed", reason: "task 1 was rejected", by: jo });
    expect(rejected("keep", "too dear").states()).toEqual(["closed", "running", "queued", "queued"]);
  });
});
