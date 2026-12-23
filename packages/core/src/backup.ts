import { execFile } from "node:child_process";
import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/**
 * Writes a copy of a database to `target`, replacing what is there: as the database is at one moment, however
 * much others write to it meanwhile, all or nothing, and readable for its owner only. A big one takes seconds,
 * in which this thread does nothing else.
 */
export function copyDb(db: DatabaseSync, target: string): void {
  const part = `${target}.part`;
  rmSync(part, { force: true });
  closeSync(openSync(part, "wx", 0o600)); // SQLite would create it by the umask; into an empty file it writes as well
  try {
    db.prepare("vacuum into ?").run(part);
    const file = openSync(part, "r+");
    fsyncSync(file);
    closeSync(file);
    renameSync(part, target);
  } catch (err) {
    rmSync(part, { force: true });
    throw err;
  }
}

/** The same for a database that is not open here; a server may be running on it. */
export function copyDbFile(path: string, target: string): void {
  if (!existsSync(path)) throw new Error(`there is no database ${path}`);
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    copyDb(db, target);
  } finally {
    db.close();
  }
}

/** The same in a process of its own, for a server that has other things to do. The signal ends it. */
export async function copyDbAside(path: string, target: string, signal: AbortSignal): Promise<void> {
  await promisify(execFile)(process.execPath, ["--no-warnings", fileURLToPath(new URL("./backup-process.js", import.meta.url)), path, target], { signal }).catch((err: Error & { stderr?: string }) => {
    rmSync(`${target}.part`, { force: true });
    throw new Error(err.stderr?.trim() || err.message);
  });
}
