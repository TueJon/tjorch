import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import { battery } from "./battery.js";

/** Keeps the machine from falling asleep for lack of input for as long as its own input is open, which is no longer than this process lives. */
const HOLD = process.platform === "darwin" ? ["caffeinate", "-i", "cat"] : ["systemd-inhibit", "--what=idle", "--who=tjorch", "--why=an agent is at work", "cat"];

/** Keeps the machine awake while agents work. A closed lid still ends that, and nothing is held on battery. */
export class Awake {
  private letGo: (() => void) | null = null;

  constructor(private readonly drains = () => battery()?.drains ?? false) {}

  /** To be called when an agent starts, and now and then: the mains may have come or gone. */
  look(busy: boolean): void {
    if (!busy || this.drains()) {
      this.letGo?.();
      this.letGo = null;
    } else if (!this.letGo) {
      const [command, ...args] = HOLD;
      const child = spawn(command!, args, { stdio: ["pipe", "ignore", "ignore"] });
      // Where this program is missing or not let to do it, as in a container, nothing is held, and it is not tried again before all agents have ended.
      child.on("error", () => {});
      child.stdin.on("error", () => {});
      child.unref();
      (child.stdin as Socket).unref();
      this.letGo = () => child.stdin.end();
    }
  }
}
