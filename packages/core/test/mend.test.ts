// One record that is broken keeps nothing else from going on.
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Automations, Engine, openDb } from "../src/index.js";
import { directoryDocks } from "./docks.js";
import { jo, setup } from "./helpers.js";

describe("a record that cannot be read", () => {
  it("does not keep another task from ending, whose end it waited for", () => {
    const { engine, create, turn } = setup();
    const [target, waiting, other] = ["a", "b", "c"].map((name) => create(name, { writes: [] }));
    for (const t of [waiting!, other!]) turn(t.id, { kind: "wait", reason: "needs it", forTask: target!.id });
    engine.run("update waits set evidence = '[' where task_id = ?", waiting!.id);
    turn(target!.id, { kind: "done", result: "Ready." });
    expect(engine.getTask(target!.id).state).toBe("done");
    engine.tick();
    expect(engine.getTask(other!.id).state).toBe("queued");
    expect(engine.activeWait(waiting!.id)).toMatchObject({ kind: "person", reason: expect.stringContaining("waits.evidence was [.") });
    // Whoever has looked sends it on, and it waits on as before.
    engine.resume(waiting!.id, jo);
    expect(engine.getTask(waiting!.id).state).toBe("queued");
  });

  it("is mended with its text kept, also in a finished task", () => {
    const { engine, create } = setup();
    const task = create();
    engine.close(task.id, "not needed", jo);
    engine.run("update tasks set closed = 'not needed'");
    expect(() => engine.getTask(task.id)).toThrow();
    expect(engine.mend()).toBe(1);
    expect(engine.getTask(task.id)).toMatchObject({ state: "closed", closed: null });
    expect(engine.events().at(-1)).toMatchObject({ kind: "record.mended", payload: { was: "not needed" } });
    expect(engine.mend()).toBe(0);
  });

  it("goes to a person once with everything that was lost, however many of its values were broken", () => {
    const { engine, create, turn } = setup();
    const task = create();
    turn(task.id, { kind: "wait", reason: "r", check: { name: "test:x" } });
    engine.run("update tasks set writes = '{oops', docks = 'x' where id = ?", task.id);
    engine.run("update waits set check_args = '{', evidence = '['");
    expect(engine.mend()).toBe(4);
    const { reason } = engine.activeWait(task.id)!;
    for (const what of ["tasks.docks was x", "tasks.writes was {oops", "waits.check_args was {", "waits.evidence was ["]) expect(reason).toContain(what);
    expect(engine.events().filter((e) => e.kind === "task.waiting" && (e.payload as { kind?: string }).kind === "person").length).toBeLessThanOrEqual(1);
  });

  it("keeps everything paused if it was the pause, says so, and anybody may lift it", () => {
    const { engine } = setup();
    for (const value of ["{oops", "[]", '{"reason":"r"}']) {
      engine.run("insert into meta (key, value) values ('pause', ?)", value);
      expect(engine.mend()).toBe(1);
      expect(engine.getPause()).toMatchObject({ by: { kind: "tjorch" }, reason: expect.stringContaining(value) });
      expect(engine.mend()).toBe(0);
      engine.unpause(jo);
      expect(engine.getPause()).toBeNull();
    }
  });

  it("switches an automation off, which could do anything without what is missing", () => {
    const { engine } = setup();
    const automations = new Automations(engine);
    const [one, two] = ["one", "two"].map((title) => automations.create({ title, goal: "look", schedule: "0 8 * * *", agent: "fake", writes: [], probe: ["true"] }, jo));
    engine.run("update automations set probe = 'true' where id = ?", one!.id);
    engine.mend();
    expect(automations.list()).toMatchObject([{ id: one!.id, enabled: false, error: { text: expect.stringContaining("automations.probe was true.") } }, { id: two!.id, enabled: true }]);
  });
});

describe("a database in which another program writes", () => {
  it("refuses in words, and takes it when the other one is through", () => {
    const path = join(mkdtempSync(join(tmpdir(), "tjorch-busy-")), "tjorch.db");
    const engine = new Engine(openDb(path), { docks: directoryDocks() });
    const other = new DatabaseSync(path);
    engine.db.exec("pragma busy_timeout = 10");
    other.exec("begin immediate");
    expect(() => engine.pause("a look", jo)).toThrow(expect.objectContaining({ code: "busy", message: expect.stringContaining("another program is writing to the database") }));
    other.exec("rollback");
    expect(engine.pause("a look", jo).reason).toBe("a look");
  });
});

describe("what fails for another reason", () => {
  it("goes to a person, and the others go on", () => {
    const { engine, create, turn, clock, later } = setup();
    const [broken, other] = ["a", "b"].map((name) => create(name, { writes: [] }));
    turn(broken!.id, { kind: "ask", decision: { title: "Which one?", background: "Why now." } });
    turn(other!.id, { kind: "wait", reason: "the night", until: later(60_000) });
    engine.run("update waits set decision_id = null, until = ? where task_id = ?", later(0), broken!.id); // no command can do this
    clock.advance(120_000);
    engine.tick();
    expect(engine.getTask(other!.id).state).toBe("queued");
    expect(engine.activeWait(broken!.id)).toMatchObject({ kind: "person", reason: expect.stringContaining("it cannot go on: ") });
    expect(engine.activeDecision(broken!.id)).toBeNull();
  });
});
