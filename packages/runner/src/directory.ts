import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** What a data directory holds that is nobody else's business. */
export interface Kept {
  directories: string[];
  files: string[];
  databases: string[];
}

/**
 * Keeps what is stored in a data directory to its own user, and returns what would give everything away.
 * Agents of another user pass through the directory to their worktrees, and see nothing on the way.
 */
export function protect(dataDir: string, otherUsers: boolean, kept: Kept): string[] {
  const [directories, files, databases] = [kept.directories, kept.files, kept.databases].map((names) => names.map((name) => join(dataDir, name))) as [string[], string[], string[]];
  for (const directory of directories) mkdirSync(directory, { recursive: true });
  chmodSync(dataDir, otherUsers ? 0o711 : 0o700);
  for (const directory of directories) chmodSync(directory, 0o700);
  // SQLite creates what is missing by the umask, and gives the files beside a database its mode. So the databases are there, and closed to others, before they are opened.
  for (const database of databases) closeSync(openSync(database, "a", 0o600));
  for (const file of [...files, ...databases]) if (existsSync(file)) chmodSync(file, 0o600);
  return [...files, ...databases, ...directories];
}

/**
 * One process per data directory: a second one would end the first one's running agents as leftovers.
 * SQLite holds a lock of the operating system on the file, which is gone the moment the process is.
 */
export function lockDirectory(dataDir: string, file: string): () => void {
  // Whoever only looks is in the way for a moment, on a busy machine for longer.
  const lock = new DatabaseSync(join(dataDir, file), { timeout: 2000 });
  try {
    lock.exec("pragma locking_mode = exclusive; begin exclusive");
  } catch {
    lock.close();
    throw new Error(`tjorch is already running on ${dataDir}`);
  }
  return () => lock.close();
}

/** The directory itself, or the next one above it that is there. */
export const nearest = (directory: string): string => (existsSync(directory) ? directory : nearest(dirname(directory)));

export const freeGb = (directory: string): number => {
  const { bavail, bsize } = statfsSync(directory);
  return (bavail * bsize) / 1e9;
};

/** Why nothing starts, for whoever can make room. */
export const tooFull = (directory: string, free: number, minFreeGb: number): string => `only ${free.toFixed(1)} GB are free on the disk of ${directory}; turns start again above ${minFreeGb} GB (minFreeGb in config.toml)`;

/** Whether a process is running on a data directory. It reads, which the lock does not let anybody do: taking it to find out would keep a process from starting just then. */
export function isHeld(dataDir: string, file: string): boolean {
  if (!existsSync(join(dataDir, file))) return false;
  const lock = new DatabaseSync(join(dataDir, file), { readOnly: true, timeout: 0 });
  try {
    lock.exec("select * from sqlite_schema");
    return false;
  } catch {
    return true;
  } finally {
    lock.close();
  }
}
