/**
 * Random runs over the engine, the dispatcher and the runners. A seed makes a person, agents, the clock, checks, the
 * database, the lines and the machines do things in an order nobody has thought of, and after each step it is checked
 * whether what tjorch promises holds. A failure prints its seed: `TJORCH_SEEDS=17 npx vitest run packages/runner/test/random.test.ts`
 * repeats it, `TJORCH_SEEDS=1-500` looks for more, `TJORCH_EVENTS=1` prints all there was, with the events. `faults.test.ts` has the
 * cases that are worth a name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PEOPLE, stopTheClock, World } from "./simulator.js";

const [from = 1, to = from] = (process.env.TJORCH_SEEDS ?? "1-12").split("-").map(Number);
const SEEDS = Array.from({ length: to - from + 1 }, (_, i) => from + i);
const STEPS = Number(process.env.TJORCH_STEPS ?? 500);

beforeEach(() => void stopTheClock());
afterEach(() => void vi.useRealTimers());

describe("whatever happens, in whatever order", () => {
  it.each(SEEDS)("one writer per checkout, no effect without a permission, nothing lost, nothing stuck in silence (%i)", async (seed) => {
    const world = new World(seed);
    try {
      await world.start();
      world.startRunner(world.there);
      const automations = [
        { schedule: "*/20 * * * *", agent: "fake", writes: [{ directory: world.dirs[3]! }] },
        { schedule: "0 */3 * * *", agent: "fake" },
        { schedule: "30 2 * * *", agent: "fake" },
        { schedule: "15 * * * *", agent: "fake", probe: ["look", "one"] },
        { schedule: "45 */2 * * *", agent: "other", probe: ["look", "two"], space: world.elsewhere },
      ];
      for (const automation of automations) {
        // The docks may not have been readable; the runner looks again. What it says then may be held up on its line, which only a step would let go.
        while (!world.tryTo("new automation", () => world.automations.create({ timezone: "Europe/Vienna", goal: "look", ...automation }, PEOPLE.jo))) {
          if (world.there.life?.wire) world.there.life.wire.held = false;
          await world.pass(60_000);
        }
      }
      for (let i = 0; i < STEPS; i++) {
        await world.step();
        world.check();
        if (i % 10 === 0 && !world.down) {
          world.dispatcher.tick();
          await world.settle();
          world.dispatcher.tick();
          world.check();
          if (!world.log.at(-1)!.includes("the database takes no writes") && !world.log.at(-2)!.includes("the database takes no writes")) world.checkReasons();
        }
      }
      world.chaos = 0;
      if (world.down) await world.start();
      world.dispatcher.tick();
      const servedUntil = Math.floor(Date.now() / 60_000);
      await world.settle();
      await world.drain();
      world.checkNothingLost(servedUntil);
      world.checkRunners();
      expect(world.started.size).toBeGreaterThan(5); // it was not all refusals
    } catch (err) {
      throw new Error(`seed ${seed}: ${(err as Error).message}\n${world.log.slice(process.env.TJORCH_EVENTS ? 0 : -40).join("\n")}`, { cause: err });
    }
  }, 60_000);
});
