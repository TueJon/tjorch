// What turns have used, added up by day and by what they were for.
import { createTask, limited, nobodyThere } from "./docks.js";
import { describe, expect, it } from "vitest";
import { Automations, usageReport, type UsageQuery } from "@tjorch/core";
import { jo, kim, setup, usage } from "./helpers.js";

function start() {
  const s = setup();
  const { engine, create, turn, clock } = s;
  const automation = new Automations(engine, nobodyThere(engine)).create({ goal: "look", title: "Morning look", agent: "fake", schedule: "0 7 * * *", writes: [] }, jo);
  const [web, plain, hers] = [create("web", { project: "web", writes: [] }), create("plain", { automationId: automation.id, writes: [] } as object), createTask(engine, { goal: "hers", agent: "other", model: "big", writes: [] }, kim)];
  const next = { kind: "fresh" } as const;
  turn(web.id, next, { exit: "ok", usage: { inputTokens: 100, cachedTokens: 80, outputTokens: 10, contextTokens: 110 } });
  turn(plain.id, next, { exit: "ok", usage: usage(50, 5) });
  turn(plain.id, next, { exit: "ok" }); // an agent that reports nothing
  clock.advance(86_400_000);
  turn(web.id, next, { exit: "failed", usage: usage(1000, 1) });
  const claim = engine.claim(hers.id, { adapter: "fake", account: "acc", model: "big", cwd: "/" })!;
  engine.noteProgress(claim.turn.id, { nativeId: null, usage: usage(7) }); // it still runs
  const report = (query: UsageQuery = {}) => usageReport(engine, query);
  const short = (query: UsageQuery) => report(query).rows.map((r) => [...(r.day ? [r.day] : []), ...(r.key === undefined ? [] : [r.key]), r.turns, r.totalTokens]);
  return { ...s, automation, web, plain, hers, report, short };
}

describe("usage", () => {
  it("is added up by day, with what is cached, and with the turns that said nothing", () => {
    expect(start().report()).toEqual({
      from: "2025-12-04",
      to: "2026-01-02",
      by: ["day"],
      rows: [
        { day: "2026-01-02", turns: 2, unknownTurns: 0, totalTokens: 1008, inputTokens: 1007, cachedTokens: 0, outputTokens: 1 },
        { day: "2026-01-01", turns: 3, unknownTurns: 1, totalTokens: 165, inputTokens: 150, cachedTokens: 80, outputTokens: 15 },
      ],
      total: { turns: 5, unknownTurns: 1, totalTokens: 1173, inputTokens: 1157, cachedTokens: 80, outputTokens: 16 },
      rowsLeftOut: 0,
    });
  });

  it("can be told apart by anything a turn or its task has, the biggest first, and by day as well", () => {
    const { short, report, web, plain, hers, automation } = start();
    expect(short({ by: ["project"] })).toEqual([["web", 2, 1111], [null, 3, 62]]);
    expect(short({ by: ["task"] })).toEqual([[web.id, 2, 1111], [plain.id, 2, 55], [hers.id, 1, 7]]);
    expect(short({ by: ["agent"] })).toEqual([["fake", 4, 1166], ["other", 1, 7]]);
    expect(short({ by: ["model"] })).toEqual([[null, 4, 1166], ["big", 1, 7]]);
    expect(short({ by: ["project", "day"] })).toEqual([["2026-01-02", "web", 1, 1001], ["2026-01-02", null, 1, 7], ["2026-01-01", "web", 1, 110], ["2026-01-01", null, 2, 55]]);
    expect(report({ by: ["project", "day", "day"] }).by).toEqual(["day", "project"]);
    expect(report({ by: ["automation"] }).rows.map((r) => [r.key, r.title])).toEqual([[null, null], [automation.id, "Morning look"]]);
    expect(report({ by: ["space"] }).rows.map((r) => r.title)).toEqual(["ws", "kim"]);
    expect(report({ by: ["task"] }).rows.map((r) => r.title)).toEqual([web.title, plain.title, hers.title]);
  });

  it("covers the days that are named and the spaces that are seen, and says what it leaves out", () => {
    const { short, report, hers } = start();
    expect(short({ from: "2026-01-01", to: "2026-01-01" })).toEqual([["2026-01-01", 3, 165]]);
    expect(short({ by: ["task"], spaces: [hers.space] })).toEqual([[hers.id, 1, 7]]);
    expect(report({ spaces: [] })).toMatchObject({ rows: [], total: { turns: 0, totalTokens: 0 }, rowsLeftOut: 0 });
    expect(report({ by: ["task"], limit: 1 })).toMatchObject({ rows: [{ turns: 2 }], total: { turns: 5, totalTokens: 1173 }, rowsLeftOut: 2 });
  });

  it("refuses what it does not understand", () => {
    const { report } = start();
    for (const by of [["week"], ["project", "agent"], [""], ["toString"]]) expect(() => report({ by }), by.join()).toThrow(/by must be day, one of project/);
    for (const from of ["2026-02-30", "yesterday", "2026-01-01T00:00:00Z"]) expect(() => report({ from }), from).toThrow(/is not a day/);
    expect(() => report({ from: "2026-01-02", to: "2026-01-01" })).toThrow(/is after/);
  });
});

describe("quotas", () => {
  it("say of every window what is used, or that nobody knows any more", () => {
    const { engine, clock } = setup();
    const accounts = limited(engine, { main: { reserve: 0.2 } });
    const at = (hours: number) => new Date(Date.parse("2026-01-01T00:00:00Z") + hours * 3_600_000).toISOString();
    accounts.note("main", { quotas: [{ window: "5h", used: 0.5, resetAt: at(5), seenAt: at(0) }, { window: "7d", used: 0.3, resetAt: at(100), seenAt: at(0) }] });
    accounts.note("old", { quotas: [{ window: "quota", used: 1, resetAt: null, seenAt: at(0) }] });
    clock.advance(6 * 3_600_000);
    const { agents, accounts: said } = accounts.quotas([{ name: "a", accounts: ["main", "old"] }, { name: "c", accounts: ["c"] }], () => 0);
    expect(agents).toEqual([{ name: "a", accounts: ["main", "old"], next: "main" }, { name: "c", accounts: ["c"], next: "c" }]);
    const nothing = { reserve: 0, used: null, credits: null, creditsDownTo: null, heldUntil: null, trouble: null, problem: null };
    expect(said).toEqual([
      { ...nothing, account: "c", state: "unknown", windows: [] },
      { ...nothing, account: "main", reserve: 0.2, state: "current", used: 0.3, windows: [{ window: "7d", state: "current", used: 0.3, resetAt: at(100), measuredAt: at(0) }, { window: "5h", state: "expired", used: null, resetAt: at(5), measuredAt: at(0) }] },
      { ...nothing, account: "old", state: "expired", windows: [{ window: "quota", state: "expired", used: null, resetAt: null, measuredAt: at(0) }] },
    ]);
  });

  it("are used on each machine as far as its own settings say, also by accounts of the same name", () => {
    const { engine } = setup();
    engine.run("insert into runners (id, name) values ('far', 'far')");
    const near = limited(engine, { main: { parallel: 1 } });
    limited(engine, { main: { reserve: 0.5 } }, "far");
    const far = near.on("far");
    for (const accounts of [near, far]) accounts.note("main", { quotas: [{ window: "7d", used: 0.6, resetAt: null, seenAt: engine.stamp() }] });
    expect([near.refusal("main", 0), near.refusal("main", 1)]).toEqual([null, expect.anything()]);
    expect([far.refusal("main", 0), far.refusal("main", 1)]).toEqual([expect.anything(), expect.anything()]);
    expect([near, far].map((accounts) => accounts.quotas([{ name: "a", accounts: ["main"] }], () => 0).accounts[0]!.reserve)).toEqual([0, 0.5]);
  });
});
