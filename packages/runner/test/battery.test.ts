import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Awake } from "../src/awake.js";
import { battery, batteryOfMac } from "../src/battery.js";

describe("a battery", () => {
  it.skipIf(process.platform === "darwin")("is one of the machine itself, not of its mouse", () => {
    const supplies = mkdtempSync(join(tmpdir(), "tjorch-supplies-"));
    const supply = (name: string, said: Record<string, string>) => {
      mkdirSync(join(supplies, name), { recursive: true });
      for (const [file, text] of Object.entries(said)) writeFileSync(join(supplies, name, file), `${text}\n`);
    };
    expect(battery(join(supplies, "none"))).toBeNull();
    supply("AC", { type: "Mains", online: "0" });
    supply("hidpp_battery_0", { type: "Battery", scope: "Device", status: "Discharging", capacity: "5" });
    expect(battery(supplies)).toBeNull();
    supply("BAT0", { type: "Battery", scope: "System", status: "Discharging", capacity: "10" });
    expect(battery(supplies)).toEqual({ drains: true, left: 0.1 });
    // A second one that is only used when the first is empty.
    supply("BAT1", { type: "Battery", status: "Not charging", capacity: "50" });
    expect(battery(supplies)).toEqual({ drains: true, left: 0.3 });
    supply("BAT0", { status: "Charging" });
    expect(battery(supplies)).toEqual({ drains: false, left: 0.3 });
  });

  it("of a Mac is what `pmset` says of it", () => {
    expect(batteryOfMac("Now drawing from 'AC Power'\n")).toBeNull();
    expect(batteryOfMac("Now drawing from 'AC Power'\n -InternalBattery-0 (id=4653155)\t100%; charged; 0:00 remaining present: true\n")).toEqual({ drains: false, left: 1 });
    expect(batteryOfMac("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=4653155)\t17%; discharging; 1:02 remaining present: true\n")).toEqual({ drains: true, left: 0.17 });
  });
});

describe("the machine is kept awake", () => {
  const bin = mkdtempSync(join(tmpdir(), "tjorch-awake-"));
  /** Notes when it is started and when its input ends, as the real one lets go then. */
  for (const name of ["systemd-inhibit", "caffeinate"]) writeFileSync(join(bin, name), `#!/bin/sh\necho "$@" >> ${bin}/said\ncat\necho over >> ${bin}/said\n`, { mode: 0o755 });
  const said = () => readFileSync(join(bin, "said"), "utf8").trim().split("\n");
  afterEach(() => vi.unstubAllEnvs());

  it("as long as an agent works and there is mains power", async () => {
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    let drains = false;
    const awake = new Awake(() => drains);
    awake.look(false);
    awake.look(true);
    awake.look(true);
    await vi.waitFor(() => expect(said()).toEqual([expect.stringMatching(/idle|-i/)]));
    awake.look(false);
    await vi.waitFor(() => expect(said().slice(1)).toEqual(["over"]));
    drains = true;
    awake.look(true);
    drains = false;
    awake.look(true);
    await vi.waitFor(() => expect(said()).toHaveLength(3));
    drains = true;
    awake.look(true);
    await vi.waitFor(() => expect(said().slice(3)).toEqual(["over"]));
  });

  it("not at all where the program for it is missing", async () => {
    vi.stubEnv("PATH", "/nowhere");
    const awake = new Awake(() => false);
    awake.look(true);
    await new Promise((r) => setTimeout(r, 50));
    awake.look(true);
    awake.look(false);
  });
});
