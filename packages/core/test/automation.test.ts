import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { cronMatches, Engine, openDb, parseCron } from "../src/index.js";

describe("cron", () => {
  const at = (iso: string) => new Date(iso); // local time
  it("matches minutes, hours, steps, lists and ranges", () => {
    expect(cronMatches("0 8 * * *", at("2026-03-02T08:00:00"))).toBe(true);
    expect(cronMatches("0 8 * * *", at("2026-03-02T08:01:00"))).toBe(false);
    expect(cronMatches("*/15 * * * *", at("2026-03-02T10:45:00"))).toBe(true);
    expect(cronMatches("*/15 * * * *", at("2026-03-02T10:50:00"))).toBe(false);
    expect(cronMatches("30 9,17 * * 1-5", at("2026-03-02T17:30:00"))).toBe(true); // a Monday
    expect(cronMatches("30 9,17 * * 1-5", at("2026-03-01T17:30:00"))).toBe(false); // a Sunday
    expect(cronMatches("0 0 * * 7", at("2026-03-01T00:00:00"))).toBe(true); // 7 is Sunday too
  });
  it("explains what is wrong with a bad expression", () => {
    expect(() => parseCron("0 8 * *")).toThrow(/5 fields/);
    expect(() => parseCron("61 8 * * *")).toThrow(/out of range for the minute field/);
    expect(() => parseCron("a 8 * * *")).toThrow(/cannot read "a"/);
  });
});

describe("automations", () => {
  function setup() {
    let now = new Date("2026-03-02T08:00:05");
    const engine = new Engine(openDb(":memory:"), { now: () => now });
    return { engine, setNow: (iso: string) => (now = new Date(iso)) };
  }
  const daily = { schedule: "0 8 * * *", goal: "Check the nightly build", agent: "fake", workspace: tmpdir() };

  it("creates one ordinary task per scheduled minute, however often it is checked", () => {
    const { engine, setNow } = setup();
    engine.createAutomation(daily);
    expect(engine.runDueAutomations()).toHaveLength(1);
    expect(engine.runDueAutomations()).toHaveLength(0);
    setNow("2026-03-02T08:00:50");
    expect(engine.runDueAutomations()).toHaveLength(0);
    setNow("2026-03-02T09:00:00");
    expect(engine.runDueAutomations()).toHaveLength(0);
    setNow("2026-03-03T08:00:10");
    expect(engine.runDueAutomations()).toHaveLength(1);
    const tasks = engine.listTasks();
    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toMatchObject({ state: "queued", goal: daily.goal, createdBy: "automation 1" });
  });

  it("does nothing while disabled, and can be run by hand", () => {
    const { engine } = setup();
    const a = engine.createAutomation(daily);
    engine.setAutomationEnabled(a.id, false);
    expect(engine.runDueAutomations()).toHaveLength(0);
    expect(engine.runAutomation(a.id).title).toBe("Check the nightly build");
    engine.removeAutomation(a.id);
    expect(engine.listAutomations()).toHaveLength(0);
  });

  it("rejects a schedule it cannot read", () => {
    const { engine } = setup();
    expect(() => engine.createAutomation({ ...daily, schedule: "every day" })).toThrow(/5 fields/);
  });
});
