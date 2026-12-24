// Machines that are not connected: when people are told, what the line says, and that it is one line and one event.
import { describe, expect, it } from "vitest";
import { Accounts, AgentCalls, person, Runners } from "@tjorch/core";
import { jo } from "../../core/test/helpers.js";
import { MINUTE, server } from "../../core/test/pairing.js";
import { Absences } from "../src/absences.js";

const HOUR = 60 * MINUTE;
const operator = person("operator");

/** A machine that all spaces are on, connected until it leaves. */
async function world({ battery = false } = {}) {
  const paired = server({ builtIn: true });
  const { engine, machine, first, runners, events } = paired;
  const far = machine("a", { name: "workshop" });
  const { id } = far.pair();
  engine.machines.says(id, { ...engine.machines.of(first)!, battery });
  engine.run("update spaces set runner_id = ?", id);
  const line = await far.connect();
  const absences = new Absences(engine, runners, () => {});
  const texts = (spaces?: string[]) => (absences.look(), absences.warnings(spaces).map(({ text }) => text));
  /** Opens a turn on the machine. */
  const work = (directory: string) => {
    const { turn } = paired.claim(paired.create(`works in ${directory}`, { directory }).id);
    engine.run("update turns set runner_id = ? where id = ?", id, turn.id);
    return turn.id;
  };
  return { ...paired, far, id, line, absences, texts, work, told: () => [events("runner.away").length, events("runner.ok").length] };
}

describe("a machine that is not connected", () => {
  it("is missed after ten minutes, in one line for all that waits for it, and people are told once", async () => {
    const { line, clock, create, work, texts, told, events, absences, far, id } = await world();
    work("one");
    create("waits", { directory: "two" });
    clock.advance(HOUR);
    expect(texts()).toEqual([]);
    line.cut();
    clock.advance(9 * MINUTE);
    expect(texts()).toEqual([]);
    expect(absences.list()).toMatchObject([{ id, name: "workshop", connected: false, seenAt: expect.stringMatching(/T/) }]);
    clock.advance(MINUTE);
    expect(texts()).toEqual(['The machine "workshop" is not connected. 1 turn was running, 1 task waits for it.']);
    expect(events("runner.away")).toEqual([{ of: "runner", runner: id, text: texts()[0] }]);
    create("waits too", { directory: "three" });
    expect(texts()).toEqual(['The machine "workshop" is not connected. 1 turn was running, 2 tasks wait for it.']);
    expect(absences.warnings()[0]).toMatchObject({ kind: "runner", since: absences.list()[0]!.seenAt });
    expect(told()).toEqual([1, 0]);
    await far.connect();
    expect(texts()).toEqual([]);
    expect(told()).toEqual([1, 1]);
  });

  it("with a battery is only missed when a turn has been open on it for a day", async () => {
    const { line, clock, create, work, texts, told, engine } = await world({ battery: true });
    create("waits", { directory: "two" });
    const turn = work("one");
    line.cut();
    clock.advance(23 * HOUR);
    expect(texts()).toEqual([]);
    clock.advance(2 * HOUR);
    expect(texts()).toEqual(['The machine "workshop" is not connected. 1 turn was running, 1 task waits for it.']);
    engine.endTurn(turn, { exit: "interrupted" });
    expect(texts()).toEqual([]);
    clock.advance(48 * HOUR);
    expect(texts()).toEqual([]);
    expect(told()).toEqual([1, 1]);
  });

  it("because this server does not let it in is missed for that reason, battery or not", async () => {
    const { line, clock, far, id, engine, texts } = await world({ battery: true });
    engine.run("update runners set rev = 5 where id = ?", id);
    line.cut();
    expect((await far.connect({ rev: 1 })).answer).toMatchObject({ type: "refused", why: "behind" });
    expect(texts()).toEqual([]);
    clock.advance(11 * MINUTE);
    expect(texts()).toEqual([expect.stringMatching(/^The machine "workshop" is not let in: [^.]+\.$/)]);
  });

  it("stays missed over a restart of the server, and one that was not gets ten minutes to come back", async () => {
    const { line, clock, engine, texts, told } = await world();
    const restarted = () => {
      const runners = new Runners(engine, new Accounts(engine), new AgentCalls(engine, { full: () => null, log: () => {} }));
      const absences = new Absences(engine, runners, () => {});
      return () => (absences.look(), absences.warnings().length);
    };
    line.cut();
    clock.advance(HOUR);
    const early = restarted();
    expect(early()).toBe(0);
    clock.advance(10 * MINUTE);
    expect(early()).toBe(1);
    expect(restarted()()).toBe(1);
    expect(texts()).toHaveLength(1);
    expect(told()).toEqual([1, 0]);
  });

  it("is of interest only to those who see a space on it, who hear of their own tasks", async () => {
    const { line, clock, engine, create, texts, absences, first, id, ws } = await world();
    const other = engine.spaces.create({ title: "other", dock: ws(), members: ["jo"], runner: id }, operator).id;
    const near = engine.spaces.create({ title: "near", dock: ws(), members: ["jo"], runner: first }, operator).id;
    create("waits", { directory: "one" });
    line.cut();
    clock.advance(HOUR);
    expect(texts([other])).toEqual(['The machine "workshop" is not connected.']);
    // The first machine has not come either since this server has started.
    expect(absences.list([near]).map(({ id, spaces }) => [id, spaces])).toEqual([[first, [near]]]);
    expect(texts([])).toEqual([]);
    expect(texts()).toHaveLength(2);
  });

  it("is not missed when it was revoked, or when no space is on it", async () => {
    const { line, clock, engine, texts, told, pairing, first, absences } = await world();
    line.cut();
    clock.advance(HOUR);
    expect(texts()).toHaveLength(1);
    expect(absences.list()).toMatchObject([{ name: "workshop", revokedAt: null }]);
    pairing.revoke("workshop", jo);
    expect(texts()).toEqual([]);
    expect(absences.list()).toMatchObject([{ name: "workshop", connected: false, revokedAt: expect.any(String) }]);
    engine.run("update runners set revoked_at = null");
    engine.run("update spaces set runner_id = ?", first);
    engine.run("update runners set seen_at = ? where id = ?", engine.stamp(), first);
    expect(texts()).toEqual([]);
    expect(told()).toEqual([1, 1]);
  });
});
