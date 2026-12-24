import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { packDbAside, packDbNow, TJORCH, type Engine } from "@tjorch/core";
import { freeGb } from "@tjorch/runner";

const DAILY = "daily-";
const BEFORE = "before-schema-";
/** How many copies from before a change of the schema are kept. */
const KEEP_BEFORE = 2;
/** How many weeks before the days of `keep` have one copy left. */
const KEEP_WEEKLY = 4;
const HOUR = 3_600_000;

export interface BackupsOptions {
  dataDir: string;
  /** How many daily copies are kept; 0 makes none. */
  keep: number;
  /** A copy must leave this much room on the disk. */
  minFreeGb: number;
  /** All of them together take no more than this; the latest is kept in any case. */
  maxBytes: number;
  log: (message: string) => void;
}

const RESTORE = 'as docs/operation.md says under "Restore"';

/**
 * Why a data directory cannot begin with an empty database, or null if it can. If turns have left their output, the
 * database that knew them is gone or damaged. An empty one in its place would look like peace, and its daily copies
 * would replace the good ones one after the other.
 */
export function lostDatabase(dataDir: string): string | null {
  const turns = join(dataDir, "turns");
  if (!existsSync(turns) || !readdirSync(turns).length) return null;
  return `there is nothing in ${join(dataDir, "tjorch.db")}, but turns have left their output in ${turns}, so the database that knew them is lost. Bring back a copy from ${join(dataDir, "backups")}, ${RESTORE}. Or, to begin anew, move ${turns} away`;
}

/** The same error, or what to do if it says that the database is damaged. */
export function damagedDatabase(dataDir: string, err: unknown): Error {
  const { errcode = 0, message } = err as Error & { errcode?: number };
  if (![11, 26].includes(errcode & 0xff)) return err as Error;
  return new Error(`${join(dataDir, "tjorch.db")} is damaged (${message}). Bring back a copy from ${join(dataDir, "backups")}, ${RESTORE}`);
}

/** The space of whoever has started the server is made with it. That is the first event, and everything people do makes another one. */
const isUnused = (engine: Engine): boolean => Number(engine.one("select max(id) id from events")?.id ?? 0) <= 1;

/** The week a daily copy is from, as a number. Weeks begin on Monday. */
const weekOf = (name: string): number => Math.floor((Date.parse(name.slice(DAILY.length, DAILY.length + 10)) / 86_400_000 + 3) / 7);

/** Compressed copies of the database in `<dataDir>/backups`: one a day while the server runs, and one before its schema changes. */
export class Backups {
  private readonly directory: string;
  private readonly stopping = new AbortController();
  private work: Promise<void> | null = null;
  private lookAgainAt = 0;

  constructor(private readonly options: BackupsOptions) {
    this.directory = join(options.dataDir, "backups");
    mkdirSync(this.directory, { recursive: true });
    chmodSync(this.directory, 0o700);
    // What a server that was killed left half done.
    this.clean();
  }

  private clean(): void {
    for (const name of readdirSync(this.directory)) if (/\.(part|plain)$/.test(name)) rmSync(join(this.directory, name));
  }

  /** For `openDb`: a schema only changes in one direction, so without this copy there is no way back to the version before. */
  beforeMigration = (schema: number, found: number): void => {
    if (found === 0) {
      const lost = lostDatabase(this.options.dataDir);
      if (lost) throw new Error(lost);
      return;
    }
    const file = join(this.directory, `${BEFORE}${schema}.db.gz`);
    try {
      packDbNow(join(this.options.dataDir, "tjorch.db"), file);
    } catch (err) {
      throw new Error(`the database cannot be copied to ${file}, so it is not changed to the new schema: ${(err as Error).message}`);
    }
    this.options.log(`the schema of the database changes; the copy from before is ${file}`);
    this.prune();
  };

  /** What all of them take on the disk. */
  bytes(): number {
    return readdirSync(this.directory).reduce((sum, name) => sum + statSync(join(this.directory, name)).size, 0);
  }

  /** When the latest daily copy was made. */
  get latest(): string | null {
    const [newest] = this.files(DAILY);
    return newest ? statSync(join(this.directory, newest)).mtime.toISOString() : null;
  }

  /** Begins today's copy if there is none; called with every tick. A new installation gets its first one as soon as there is something in it. */
  daily(engine: Engine): void {
    if (this.options.keep === 0 || this.work || Date.now() < this.lookAgainAt) return;
    if (!this.latest && isUnused(engine)) return;
    this.lookAgainAt = Date.now() + HOUR / 60;
    const name = `${DAILY}${new Date().toISOString().slice(0, 10)}.db.gz`;
    if (this.files(DAILY).includes(name)) return;
    this.work = this.make(name)
      .catch((err: Error) => {
        if (this.stopping.signal.aborted) return;
        this.lookAgainAt = Date.now() + HOUR;
        this.options.log(`today's copy of the database could not be made, trying again in an hour: ${err.message}`);
        engine.tx(() => engine.emit(null, null, TJORCH, "server.backup_failed", { reason: err.message }));
      })
      .catch((err: Error) => this.options.log(err.message)) // the database did not take the event
      .finally(() => (this.work = null));
  }

  private async make(name: string): Promise<void> {
    const { dataDir, minFreeGb } = this.options;
    const database = join(dataDir, "tjorch.db");
    // For a while there are two: as it is, and compressed, which is rarely more than half of it.
    const needed = (statSync(database).size * 1.5) / 1e9;
    if (freeGb(this.directory) - needed < minFreeGb) throw new Error(`it needs ${needed.toFixed(1)} GB for a while, and ${minFreeGb} GB have to stay free on the disk`);
    await packDbAside(database, join(this.directory, name), this.stopping.signal).finally(() => this.clean());
    this.prune();
  }

  /** Newest first. The names of daily copies sort by their day, those from before a change by its number. */
  private files(kind: string): string[] {
    const number = (name: string) => Number(name.slice(kind.length).replace(/\D/g, ""));
    return readdirSync(this.directory).filter((name) => name.startsWith(kind) && name.endsWith(".db.gz")).sort((a, b) => number(b) - number(a));
  }

  /**
   * Of the days before the last `keep` the first copy of each week stays, for some weeks: a mistake may be noticed late. If that
   * is still too much, the oldest go first, but never the latest of a kind.
   */
  private prune(): void {
    const { keep, maxBytes } = this.options;
    const file = (name: string) => statSync(join(this.directory, name));
    const remove = (name: string) => rmSync(join(this.directory, name));
    const older = keep ? this.files(DAILY).slice(keep) : [];
    const firstOf = new Map(this.files(DAILY).map((name) => [weekOf(name), name]));
    const weekly = older.filter((name) => firstOf.get(weekOf(name)) === name).slice(0, KEEP_WEEKLY);
    for (const name of [...older.filter((name) => !weekly.includes(name)), ...this.files(BEFORE).slice(KEEP_BEFORE)]) remove(name);
    const mayGo = [DAILY, BEFORE].flatMap((kind) => this.files(kind).slice(1)).sort((a, b) => file(a).mtimeMs - file(b).mtimeMs);
    for (let bytes = this.bytes(); bytes > maxBytes && mayGo.length; ) {
      const name = mayGo.shift()!;
      bytes -= file(name).size;
      remove(name);
    }
  }

  async close(): Promise<void> {
    this.stopping.abort();
    await this.work;
  }
}
