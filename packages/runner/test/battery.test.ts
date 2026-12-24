import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { hasBattery } from "../src/battery.js";

it.skipIf(process.platform === "darwin")("a machine has a battery when it has one of its own, not when its mouse has", () => {
  const supplies = mkdtempSync(join(tmpdir(), "tjorch-supplies-"));
  const supply = (name: string, type: string, scope?: string) => {
    mkdirSync(join(supplies, name));
    writeFileSync(join(supplies, name, "type"), `${type}\n`);
    if (scope) writeFileSync(join(supplies, name, "scope"), `${scope}\n`);
  };
  expect(hasBattery(join(supplies, "none"))).toBe(false);
  supply("AC", "Mains");
  supply("hidpp_battery_0", "Battery", "Device");
  expect(hasBattery(supplies)).toBe(false);
  supply("BAT0", "Battery", "System");
  expect(hasBattery(supplies)).toBe(true);
});
