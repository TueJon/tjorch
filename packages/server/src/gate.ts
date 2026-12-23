import { rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TJORCH, type Actor, type Engine } from "@tjorch/core";

const GB = 1e9;
const TRY_EVERY_MS = 10_000;

export interface GateOptions {
  engine: Engine;
  /** The directory whose disk is looked at. */
  dataDir: string;
  /** Below this no turn starts; 0 looks at nothing. */
  minFreeGb: number;
  /** Turns running now. */
  running: () => number;
  log: (message: string) => void;
}

export const freeGb = (directory: string): number => {
  const { bavail, bsize } = statfsSync(directory);
  return (bavail * bsize) / GB;
};

/** Why nothing can be written to a directory, or null. Free space does not tell: a volume may be read-only, or have no inodes or quota left. */
export function unwritable(directory: string): string | null {
  const file = join(directory, "write-test");
  try {
    writeFileSync(file, Buffer.alloc(65_536));
    rmSync(file);
    return null;
  } catch (err) {
    try {
      rmSync(file, { force: true });
    } catch {
      // what kept it from being written keeps it from being removed
    }
    return (err as Error).message.split(", ")[0]!; // without the path
  }
}

/**
 * What lets no turn start, whatever the tasks are: a disk that is nearly full or takes nothing any more, or
 * a stop that waits for the running turns. Those go on in every case. Unlike a pause, which a person sets and lifts, it ends by itself.
 */
export class Gate {
  private free: number | null = null;
  private refused: string | null = null;
  private triedAt = 0;
  private stopBy: number | null = null;
  private timer: NodeJS.Timeout | undefined;
  private stop!: () => void;
  /** Resolves when somebody has asked for a stop and the turns it waited for are over. */
  readonly stopNow = new Promise<void>((resolve) => (this.stop = resolve));

  constructor(private readonly options: GateOptions) {}

  /** Why no turn starts, or null if they may. */
  get reason(): string | null {
    const stop = this.stopBy === null ? null : `the server stops as soon as the running turns have ended, at ${new Date(this.stopBy).toISOString()} at the latest`;
    return [stop, this.noWriting ?? this.lowDisk].filter((reason) => reason !== null).join("; ") || null;
  }

  /** What is wrong with the disk, for anybody who asks: without its place and size. */
  get trouble(): string | null {
    return this.refused ? `nothing can be written to the disk: ${this.refused}` : this.free !== null ? "the disk is nearly full, so no turn starts" : null;
  }

  private get noWriting(): string | null {
    return this.refused && `nothing can be written to ${this.options.dataDir}: ${this.refused}; turns start again when that is possible`;
  }

  private get lowDisk(): string | null {
    return this.free === null ? null : `only ${this.free.toFixed(1)} GB are free on the disk of ${this.options.dataDir}; turns start again above ${this.options.minFreeGb} GB (minFreeGb in config.toml)`;
  }

  /** Looks at the disk; called with every tick. */
  look(): void {
    const { engine, dataDir, minFreeGb, log } = this.options;
    if (this.refused || Math.abs(Date.now() - this.triedAt) >= TRY_EVERY_MS) {
      const before = this.refused;
      this.triedAt = Date.now();
      this.refused = unwritable(dataDir);
      if (this.refused && !before) log(`no turn starts: ${this.noWriting}`);
      if (before && !this.refused) log(`${dataDir} can be written again; turns start`);
    }
    if (this.refused) return; // an event about the room on the disk could not be stored either
    const free = freeGb(dataDir);
    // A little more than the limit is needed to go on, or it would change with every file.
    const low = free < minFreeGb * (this.free === null ? 1 : 1.1);
    const changed = low !== (this.free !== null);
    this.free = low ? free : null;
    if (!changed) return;
    log(low ? `no turn starts: ${this.lowDisk}` : "there is room on the disk again; turns start");
    engine.tx(() => engine.emit(null, null, TJORCH, low ? "server.disk_low" : "server.disk_ok", { freeGb: Math.round(free * 10) / 10, minFreeGb }));
  }

  /** Lets no turn start any more, and stops the server when the last one has ended, or after `minutes` all the same. Asked again, the new time counts. */
  stopWhenIdle(minutes: number, by: Actor): void {
    const { engine, running, log } = this.options;
    this.stopBy = Date.now() + minutes * 60_000;
    this.timer ??= setInterval(() => {
      if (running() > 0 && Date.now() < this.stopBy!) return;
      this.close();
      this.stop();
    }, 200);
    try {
      engine.tx(() => engine.emit(null, null, by, "server.stopping", { until: new Date(this.stopBy!).toISOString() }));
    } catch (err) {
      log(`the server stops, which could not be written down: ${(err as Error).message}`); // a full disk is a good reason to stop
    }
  }

  close(): void {
    clearInterval(this.timer);
  }
}
