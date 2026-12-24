import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, existsSync, fsyncSync, openSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createGunzip, createGzip } from "node:zlib";

/** A server that starts with a copy says so once. */
const markCopied = (copy: DatabaseSync): void => void copy.prepare("insert or replace into meta (key, value) values ('copied_at', ?)").run(new Date().toISOString());

/**
 * Writes a copy of a database to `target`, replacing what is there: as the database is at one moment, however
 * much others write to it meanwhile, all or nothing, checked, and readable for its owner only. A big one takes seconds,
 * in which this thread does nothing else. `finish` changes the copy before it is checked.
 */
export function copyDbFile(path: string, target: string, finish: (copy: DatabaseSync) => void = markCopied): void {
  if (!existsSync(path)) throw new Error(`there is no database ${path}`);
  const part = `${target}.part`;
  rmSync(part, { force: true });
  closeSync(openSync(part, "wx", 0o600)); // SQLite would create it by the umask; into an empty file it writes as well
  try {
    using(path, true, (db) => db.prepare("vacuum into ?").run(part));
    using(part, false, finish);
    const [wrong] = using(part, true, (copy) => copy.prepare("pragma quick_check(1)").all()).map((row) => Object.values(row)[0]).filter((said) => said !== "ok");
    if (wrong) throw new Error(`the copy is damaged: ${String(wrong)}`);
    const file = openSync(part, "r+");
    fsyncSync(file);
    closeSync(file);
    renameSync(part, target);
  } catch (err) {
    rmSync(part, { force: true });
    throw err;
  }
}

/** Works with a database that is not open here; a server may be running on it. */
function using<T>(path: string, readOnly: boolean, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly, timeout: 5000 });
  try {
    return work(db);
  } finally {
    db.close();
  }
}

/** When the copy was made that this database is, or null if it is none, or has said so before. */
export function broughtBack(db: DatabaseSync): string | null {
  return (db.prepare("delete from meta where key = 'copied_at' returning value").get()?.value as string | undefined) ?? null;
}

/** Like `copyDbFile`, compressed with gzip. What was written is unpacked once more and compared, before it takes the place of anything. */
export async function packDbFile(path: string, target: string): Promise<void> {
  const plain = `${target}.plain`;
  const part = `${target}.part`;
  const copied = createHash("sha256");
  const unpacked = createHash("sha256");
  try {
    copyDbFile(path, plain);
    await pipeline(
      createReadStream(plain),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) copied.update(chunk), yield chunk;
      },
      createGzip(),
      createWriteStream(part, { mode: 0o600, flush: true }),
    );
    await pipeline(createReadStream(part), createGunzip(), unpacked);
    if (copied.digest("hex") !== unpacked.digest("hex")) throw new Error("the compressed copy does not have what the database has");
    renameSync(part, target);
  } finally {
    for (const file of [plain, `${plain}.part`, part]) rmSync(file, { force: true });
  }
}

const PROCESS = ["--no-warnings", fileURLToPath(new URL("./backup-process.js", import.meta.url))];
const reason = (err: unknown): Error => new Error((err as { stderr?: string }).stderr?.trim() || (err as Error).message);

/** Makes a compressed copy in a process of its own, for a server that has other things to do. The signal ends it; whoever sends it removes what is left. */
export async function packDbAside(path: string, target: string, signal: AbortSignal): Promise<void> {
  await promisify(execFile)(process.execPath, [...PROCESS, path, target], { signal }).catch((err) => {
    throw reason(err);
  });
}

/** The same for a server that has nothing else to do before. */
export function packDbNow(path: string, target: string): void {
  try {
    execFileSync(process.execPath, [...PROCESS, path, target], { encoding: "utf8", stdio: "pipe" });
  } catch (err) {
    throw reason(err);
  }
}
