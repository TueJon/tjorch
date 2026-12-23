import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MemoryUse, Warning } from "@tjorch/client";
import type { Engine } from "@tjorch/core";
import { Level } from "./level.js";

const MB = 1024 * 1024;
const LOOK_EVERY_MS = 10_000;
/** It has to be high for this long: a build of an agent is no reason to warn. */
const LASTS_MS = 5 * 60_000;
/** How long an end for lack of memory is shown. */
const DAY = 86_400_000;
/** What Node.js writes when its own part of the memory is full, and what a script outside writes when the kernel has ended the server. */
const REPORT = "ended.json";
const NOTE = "ended-for-memory";

const read = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
};

/**
 * The memory of the server and everything it has started, and the limit of the container or service it runs in, as the
 * kernel counts them (cgroup v2). Without what the kernel holds of files, which it gives back. The limit may be that of a
 * group further up; the tightest one counts.
 */
export function readMemory(root = "/sys/fs/cgroup", own = read("/proc/self/cgroup")): MemoryUse {
  const path = /^0::(.*)$/m.exec(own ?? "")?.[1];
  let tightest: MemoryUse | null = null;
  for (let group = path && join(root, path); group && group.length > root.length - 1; group = group === root ? "" : dirname(group)) {
    const limit = Number(read(join(group, "memory.max")) ?? NaN);
    const current = Number(read(join(group, "memory.current")) ?? NaN);
    if (!Number.isFinite(limit) || !Number.isFinite(current)) continue;
    const files = [...(read(join(group, "memory.stat")) ?? "").matchAll(/^(?:in)?active_file (\d+)$/gm)].reduce((sum, [, bytes]) => sum + Number(bytes), 0);
    const use = { usedMb: Math.round((current - files) / MB), limitMb: Math.round(limit / MB) };
    if (!tightest || use.limitMb - use.usedMb < tightest.limitMb! - tightest.usedMb) tightest = use;
  }
  return tightest ?? { usedMb: Math.round(process.memoryUsage.rss() / MB), limitMb: null };
}

/** Where the limit is set, as far as the server can tell. */
const raise = (): string =>
  process.env.TJORCH_MEMORY ? "Raise TJORCH_MEMORY in .env and run `docker compose up -d`." : process.env.INVOCATION_ID ? "Raise MemoryMax in the file of its service and restart it." : "Raise the limit of its container or service.";

/** Lets Node.js leave a report in the data directory if its heap is full, which ends the process. For the program that is the server. */
export function reportFullHeap(dataDir: string): void {
  Object.assign(process.report, { reportOnFatalError: true, directory: dataDir, filename: REPORT, compact: true, excludeEnv: true, excludeNetwork: true });
}

/** What an end for lack of memory has left behind: when it was, and the limit then. */
function endedFor(dataDir: string): { at: string; limitMb: number | null; heapMb?: number } | null {
  const [report, note] = [REPORT, NOTE].map((name) => read(join(dataDir, name)));
  if (note) {
    const [at = "", limit] = note.split(/\s+/);
    return { at, limitMb: Math.round(Number(limit) / MB) || null };
  }
  if (!report) return null;
  try {
    const { header, javascriptHeap } = JSON.parse(report);
    // Anything else that was fatal is in the log.
    return header.trigger === "OOMError" ? { at: new Date(Number(header.dumpEventTimeStamp)).toISOString(), limitMb: null, heapMb: Math.round(javascriptHeap.memoryLimit / MB) } : null;
  } catch {
    return null; // cut off
  }
}

/** Tells operators in time that the memory runs out, and afterwards if it has. */
export class Memory {
  private readonly high: Level;
  private readonly ended: Level;
  private lookedAt = 0;
  private highSince: number | null = null;

  constructor(engine: Engine, private readonly dataDir: string, log: (message: string) => void, private readonly now = readMemory) {
    this.high = new Level(engine, "memory", "server.memory_high", "server.memory_ok", log);
    this.ended = new Level(engine, "ended", "server.memory_exceeded", null, log);
  }

  get use(): MemoryUse {
    return this.now();
  }

  get warnings(): Warning[] {
    return [this.ended.warning, this.high.warning].filter((warning) => warning !== null);
  }

  /** Called once, when the server starts. */
  begin(): void {
    const ended = endedFor(this.dataDir);
    if (ended) {
      const { at, limitMb, heapMb } = ended;
      const has = this.use.limitMb;
      const [size, what] = limitMb ?? has ? [limitMb ?? has, "memory"] : [heapMb, "memory for JavaScript"];
      const advice = limitMb && has && has > limitMb ? `It has ${has} MB now.` : !has && heapMb ? "Raise it with NODE_OPTIONS=--max-old-space-size=<MB> in its environment." : raise();
      this.ended.set(null);
      this.ended.set(`The server was ended at ${at.slice(0, 16).replace("T", " ")} UTC because it needed more than its ${size ? `${size} MB of ` : ""}${what}. ${advice}`, { at, limitMb: size });
    }
    for (const name of [REPORT, NOTE]) if (existsSync(join(this.dataDir, name))) rmSync(join(this.dataDir, name));
  }

  /** Called with every tick. */
  look(): void {
    const now = Date.now();
    if (Math.abs(now - this.lookedAt) < LOOK_EVERY_MS) return;
    this.lookedAt = now;
    const told = this.ended.warning;
    if (told && now - Date.parse(told.since) > DAY) this.ended.set(null);
    const { usedMb, limitMb } = this.use;
    const share = limitMb === null ? 0 : usedMb / limitMb;
    this.highSince = share < 0.8 ? null : (this.highSince ?? now);
    const high = this.high.warning ? share >= 0.7 : this.highSince !== null && now - this.highSince >= LASTS_MS;
    this.high.set(high ? `The server and what it has started use ${usedMb} of ${limitMb} MB of memory. At the limit it is ended and starts again. ${raise()}` : null, { usedMb, limitMb });
  }
}
