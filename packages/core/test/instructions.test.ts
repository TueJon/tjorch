import { describe, expect, it } from "vitest";
import { protocol, renderBrief, TEXT_LIMITS } from "../src/index.js";
import { ci, jo, kim, setup } from "./helpers.js";

describe("instructions", () => {
  it("reach every agent that starts with an empty context: those of the installation, then those of the space", () => {
    const { engine, create, claim } = setup({ operator: "ann" });
    engine.instructions.save(null, { text: "Tests first.", revision: 0 }, { kind: "person", id: "ann" });
    engine.instructions.save("ws", { text: "  Use the staging server.\n", revision: 0 }, jo);
    const c = claim(create().id);
    expect(renderBrief(engine.briefs.of(c.turn.id))).toContain("## Instructions\nTests first.\n\nUse the staging server.\n\n");
    // Without a text there is no empty heading.
    engine.instructions.save(null, { text: "", revision: 1 }, { kind: "person", id: "ann" });
    engine.instructions.save("ws", { text: "", revision: 1 }, jo);
    const other = create("t", { writes: [] });
    expect(renderBrief(engine.briefs.of(claim(other.id).turn.id))).not.toContain("## Instructions");
  });

  it("say in which language people read", () => {
    const { engine, create, claim } = setup();
    const brief = (id: number) => renderBrief(engine.briefs.of(claim(id).turn.id));
    expect(brief(create().id)).not.toContain("Whatever people read");
    engine.spaces.update("ws", { language: "de-AT", revision: 1 }, jo);
    expect(brief(create("t", { writes: [] }).id)).toMatch(/\n\nWhatever people read, write it in Austrian German\.$/);
  });

  it("are changed only by people: the installation's by who runs it, a space's by its members", () => {
    const { engine } = setup({ operator: "ann" });
    const change = { text: "t", revision: 0 };
    for (const by of [ci, { kind: "agent" as const, id: "1" }]) for (const of of [null, "ws"]) expect(() => engine.instructions.save(of, change, by)).toThrow(/only a person/);
    expect(() => engine.instructions.save(null, change, jo)).toThrow(/only ann, who runs it/);
    expect(() => engine.instructions.save("ws", change, { kind: "person", id: "eve" })).toThrow(/there is no space "ws"/);
    expect(engine.instructions.get("ws")).toEqual({ text: "", revision: 0, by: null, at: null });
  });

  it("are saved on the revision they are based on, and every version can be read and brought back", () => {
    const { engine } = setup();
    const { instructions } = engine;
    instructions.save("ws", { text: "one", revision: 0 }, jo);
    expect(instructions.save("ws", { text: "two", revision: 1 }, kim)).toMatchObject({ text: "two", revision: 2, by: kim, at: expect.any(String) });
    expect(() => instructions.save("ws", { text: "three", revision: 1 }, jo)).toThrow(/changed meanwhile \(they are at revision 2\)/);
    expect(instructions.save("ws", { text: "two\n", revision: 2 }, jo)).toMatchObject({ revision: 2, by: kim }); // nothing is different
    expect(instructions.restore("ws", { version: 1, revision: 2 }, jo)).toMatchObject({ text: "one", revision: 3, by: jo });
    expect(() => instructions.restore("ws", { version: 9, revision: 3 }, jo)).toThrow(/there is no version 9/);
    expect(instructions.versions("ws").items.map((v) => [v.revision, v.text, v.by!.id])).toEqual([[3, "one", "jo"], [2, "two", "kim"], [1, "one", "jo"]]);
    expect(instructions.versions(null).items).toEqual([]);
    expect(engine.events().filter((e) => e.kind === "instructions.changed").map((e) => e.payload)).toEqual([1, 2, 3].map((revision) => ({ space: "ws", revision })));
  });

  it("have a longest length, because every agent reads them each time", () => {
    const { engine } = setup({ texts: { instructions: 10 } });
    engine.instructions.save("ws", { text: "äääääääääö", revision: 0 }, jo);
    expect(() => engine.instructions.save("ws", { text: "12345678901", revision: 1 }, jo)).toThrow(/have 11 characters, 1 too many: at most 10/);
  });

  it("leave a brief small", () => {
    const { engine } = setup();
    const brief = renderBrief(engine.briefs.preview({ space: "ws" }));
    expect(brief).toContain(protocol(TEXT_LIMITS));
    expect(brief).toContain("## Goal\n<goal>");
    expect(Buffer.byteLength(brief)).toBeLessThan(2300);
  });

  it("can be seen as the next agent of a task gets them, with its notes and what is new to it", () => {
    const { engine, create, turn } = setup();
    const task = create("Repair the login");
    turn(task.id, { kind: "stuck", reason: "no access" });
    engine.message(task.id, "the password is changed", jo, { holdSeconds: 0 });
    const brief = renderBrief(engine.briefs.preview({ task: task.id }));
    for (const part of ["Turn 2.", "## Goal\nRepair the login", "the password is changed"]) expect(brief).toContain(part);
    expect(engine.getTask(task.id).notes === null || brief.includes(engine.getTask(task.id).notes!)).toBe(true);
    expect(engine.listTurns(task.id)).toHaveLength(1); // looking starts nothing
  });
});
