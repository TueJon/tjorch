import { execFile } from "node:child_process";
import { statfsSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import type { Actor, StorageResponse, StorageUse, Warning } from "@tjorch/client";
import type { Engine, Pairing, Runners } from "@tjorch/core";
import { Level } from "./level.js";
import type { Measured, There } from "./measure.js";

const GB = 1e9;
const DAY = 86_400_000;
const LOOK_EVERY_MS = 60_000;
/** From these shares on there is a warning, it is over, and no new files are taken. */
const [HIGH, OVER, FULL] = [0.8, 0.75, 0.95];
/** How long what was measured is good enough. */
const MEASURED_MS = 10 * 60_000;
const GROWTH_DAYS = 30;
/** A machine that has not said by then what it has counts as if it was not connected. */
const TOLD_MS = 90_000;

export interface StorageOptions {
  engine: Engine;
  pairing: Pairing;
  runners: Runners;
  dataDir: string;
  /** For database, attachments and copies together; 0 is no limit. */
  maxGb: number;
  /** What the copies of the database take, in bytes. */
  copies: () => number;
  log: (message: string) => void;
}

const inGb = (bytes: number): string => (bytes / GB).toFixed(1);
const sizeOf = (file: string): number => statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const dayOf = (time: number): string => new Date(time).toISOString().slice(0, 10);

/** What the server stores, how much of that there may be, and what it says and does when it gets tight. */
export class Storage {
  private readonly stored: Level;
  private readonly disk: Level;
  private readonly stopping = new AbortController();
  private lookedAt = 0;
  private measured: { at: number; result: Promise<Measured> } | null = null;

  constructor(private readonly options: StorageOptions) {
    const { engine, log } = options;
    this.stored = new Level(engine, "storage", "server.storage_high", "server.storage_ok", log);
    this.disk = new Level(engine, "disk", "server.storage_high", "server.storage_ok", log);
  }

  get warnings(): Warning[] {
    return [this.stored.warning, this.disk.warning].filter((warning) => warning !== null);
  }

  use(): StorageUse {
    const { engine, dataDir, maxGb, copies } = this.options;
    const pragma = (name: string) => Number(Object.values(engine.db.prepare(`pragma ${name}`).get()!)[0]);
    const file = join(dataDir, "tjorch.db");
    const database = { bytes: sizeOf(file) + sizeOf(`${file}-wal`), free: pragma("freelist_count") * pragma("page_size") };
    const stored = { attachments: engine.attachments.bytes(), copies: copies() };
    const { blocks, bfree, bavail, bsize } = statfsSync(dataDir);
    return {
      database,
      ...stored,
      total: database.bytes - database.free + stored.attachments + stored.copies,
      limit: maxGb ? maxGb * GB : null,
      disk: { bytes: (blocks - bfree + bavail) * bsize, free: bavail * bsize },
    };
  }

  /** Why no new files are taken, or null. Everything else goes on: what an agent has done has to be stored. */
  get full(): string | null {
    const use = this.use();
    return this.storedFull(use) ?? this.diskFull(use);
  }

  private storedFull({ total, limit }: StorageUse): string | null {
    return limit !== null && total >= limit * FULL ? `The storage of this server is nearly full (${inGb(total)} of ${limit / GB} GB), so it takes no new files. An operator can make room or raise maxStorageGb.` : null;
  }

  private diskFull(use: StorageUse): string | null {
    return diskShare(use) >= FULL ? `The disk of this server is nearly full (${inGb(use.disk.free)} of ${inGb(use.disk.bytes)} GB are free), so it takes no new files. An operator has to make room on it.` : null;
  }

  /** Called with every tick. */
  look(): void {
    const now = Date.now();
    if (Math.abs(now - this.lookedAt) < LOOK_EVERY_MS) return;
    this.lookedAt = now;
    const use = this.use();
    const { total, limit, disk } = use;
    this.options.engine.tx(() => {
      this.options.engine.run("insert into storage_days (day, bytes) values (?, ?) on conflict do nothing", dayOf(now), total);
      this.options.engine.run("delete from storage_days where day < ?", dayOf(now - (GROWTH_DAYS + 1) * DAY));
    });
    const above = (level: Level, share: number) => share >= (level.warning ? OVER : HIGH);
    const stored = limit !== null && above(this.stored, total / limit);
    this.stored.set(stored ? (this.storedFull(use) ?? `The storage of this server is filling up: ${inGb(total)} of ${limit / GB} GB are taken. From ${inGb(limit * FULL)} GB on it takes no new files. \`tjorch storage\` says what takes the room; the limit is maxStorageGb in config.toml.`) : null, { bytes: total, limit });
    this.disk.set(above(this.disk, diskShare(use)) ? (this.diskFull(use) ?? `The disk of this server is filling up: ${inGb(disk.free)} of ${inGb(disk.bytes)} GB are free. Below ${inGb(disk.bytes * (1 - FULL))} GB it takes no new files.`) : null, { bytes: disk.bytes - disk.free, limit: disk.bytes });
  }

  /** What takes how much, and what would make room. The titles of tasks are for those who see their space. */
  async report(by: Actor): Promise<StorageResponse> {
    const { engine } = this.options;
    const { at, runners, spaces, tasks, room } = await this.measure();
    const use = this.use();
    return {
      ...use,
      growth: this.growth(use),
      runners,
      spaces,
      tasks: tasks.map(({ space, ...task }) => ({ ...task, space, title: engine.spaces.sees(by, space) ? engine.getTask(task.id).title : null })),
      room,
      measuredAt: at,
    };
  }

  private growth({ total, limit }: StorageUse): StorageResponse["growth"] {
    const now = Date.now();
    const first = this.options.engine.one("select day, bytes from storage_days where day >= ? order by day limit 1", dayOf(now - GROWTH_DAYS * DAY)) as { day: string; bytes: number } | undefined;
    const days = first ? (now - Date.parse(first.day)) / DAY : 0;
    if (!first || days < 1) return null;
    const bytes = total - first.bytes;
    const left = limit === null || bytes <= 0 ? Infinity : ((limit - total) / bytes) * days;
    return { since: first.day, bytes, limitOn: left < 3650 ? dayOf(now + Math.max(left, 0) * DAY) : null };
  }

  /** It reads the whole database and looks at every file, so a process of its own does that, and not every time somebody asks. */
  private measure(): Promise<Measured> {
    if (this.measured && Math.abs(Date.now() - this.measured.at) < MEASURED_MS) return this.measured.result;
    const others = this.others();
    const run = promisify(execFile)(process.execPath, ["--no-warnings", fileURLToPath(new URL("../dist/measure-process.js", import.meta.url)), this.options.dataDir], { signal: this.stopping.signal, maxBuffer: 1e8 });
    const { stdin } = run.child;
    stdin!.on("error", () => {}); // it has ended already, which `run` says
    void others.then((said) => stdin!.end(JSON.stringify(said)));
    const result = run.then(({ stdout }) => JSON.parse(stdout) as Measured);
    this.measured = { at: Date.now(), result };
    result.catch(() => (this.measured = null));
    return result;
  }

  /** What the machines have that the server does not run on. */
  private others(): Promise<There[]> {
    const { pairing, runners } = this.options;
    const there = pairing.list().filter(({ builtIn, revokedAt }) => !builtIn && revokedAt === null);
    return Promise.all(
      there.map(async ({ id, name }) => {
        const late = setTimeout(TOLD_MS, null, { ref: false });
        return { name, stored: await Promise.race([runners.ask(id, "storage", null), late]).catch(() => null) };
      }),
    );
  }

  close(): void {
    this.stopping.abort();
  }
}

/** How full the disk is. As long as it has room for all that the server may store, it is no matter how full it is of other things. */
function diskShare({ limit, disk }: StorageUse): number {
  return limit !== null && disk.free >= limit ? 0 : 1 - disk.free / disk.bytes;
}
