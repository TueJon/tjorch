import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const read = (file: string): string => {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
};

/** Whether this machine has a battery of its own, as laptops do. Those of a mouse or a keyboard say that they are of a device. */
export function hasBattery(supplies = "/sys/class/power_supply"): boolean {
  try {
    if (process.platform === "darwin") return execFileSync("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 5_000 }).includes("InternalBattery");
    return readdirSync(supplies).some((name) => read(join(supplies, name, "type")) === "Battery" && read(join(supplies, name, "scope")) !== "Device");
  } catch {
    return false;
  }
}
