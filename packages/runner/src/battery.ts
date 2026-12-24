import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Battery {
  /** The machine lives on it now. */
  drains: boolean;
  /** What is left in it, from 0 to 1. */
  left: number;
}

const read = (file: string): string => {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
};

/** What `pmset -g batt` says. */
export function batteryOfMac(said: string): Battery | null {
  const percent = /InternalBattery\S*[^%\n]*?(\d+)%/.exec(said)?.[1];
  return percent === undefined ? null : { drains: said.includes("'Battery Power'"), left: Number(percent) / 100 };
}

/** The battery of this machine, as laptops have one; null if there is none. Those of a mouse or a keyboard say that they are of a device. Two of them are taken as one. */
export function battery(supplies = "/sys/class/power_supply"): Battery | null {
  try {
    if (process.platform === "darwin") return batteryOfMac(execFileSync("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 5_000 }));
    const own = readdirSync(supplies).filter((name) => read(join(supplies, name, "type")) === "Battery" && read(join(supplies, name, "scope")) !== "Device");
    // One that does not say how full it is keeps nothing from starting.
    const left = own.map((name) => Number(read(join(supplies, name, "capacity")) || 100) / 100);
    return own.length ? { drains: own.some((name) => read(join(supplies, name, "status")) === "Discharging"), left: left.reduce((sum, one) => sum + one, 0) / own.length } : null;
  } catch {
    return null;
  }
}
