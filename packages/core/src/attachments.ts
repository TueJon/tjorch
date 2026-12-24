import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readSync, renameSync, rmSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Engine } from "./engine.js";
import { rowToAttachment } from "./rows.js";
import { CommandError, type Actor, type Attachment } from "./types.js";

export const MAX_BYTES = 25_000_000;
/** How long a file waits for the task it was sent for. */
const WAITS_HOURS = 24;
/** Files that are arriving. */
const INCOMING = "incoming";
/** So many files are removed at once. */
const BATCH = 200;

/** The content of a file that has arrived and belongs to nothing yet. */
export interface Incoming {
  path: string;
  /** SHA-256 of the content. */
  hash: string;
  size: number;
}

/**
 * Files people and agents add to a task. They lie in the data directory, where agents can read them under their own
 * name: `<id>/<name>`. Equal files are one file on the disk with several names (hard links), so it is there until the last of
 * them has gone, and nothing has to count them.
 */
export class Attachments {
  constructor(private readonly engine: Engine, private readonly dir: string) {}

  /** After a start: what was arriving when the server ended never will, and a file that is not there any more takes no room. */
  begin(): void {
    rmSync(join(this.dir, INCOMING), { recursive: true, force: true });
    this.engine.tx(() => {
      for (const row of this.engine.all("select * from attachments where gone = 0")) if (!this.exists(rowToAttachment(row))) this.engine.run("update attachments set gone = 1 where id = ?", row.id as number);
    });
  }

  get(id: number): Attachment {
    const row = this.engine.one("select * from attachments where id = ?", id);
    if (!row) throw new CommandError("not_found", `attachment ${id} does not exist`);
    return rowToAttachment(row);
  }

  of(taskId: number): Attachment[] {
    return this.engine.all("select * from attachments where task_id = ? order by id", taskId).map(rowToAttachment);
  }

  path(attachment: Pick<Attachment, "id" | "name">): string {
    return join(this.dir, String(attachment.id), attachment.name);
  }

  /** What all of them take on the disk. */
  bytes(): number {
    return Number(this.engine.one("select coalesce(sum(size), 0) bytes from (select max(size) size from attachments where gone = 0 group by coalesce(hash, id))")!.bytes);
  }

  /**
   * Writes a file to the disk as it arrives. What cannot be kept is read to its end all the same, so that whoever sends it hears
   * why. The caller calls `discard` in the end, whatever has become of it.
   */
  async receive(chunks: AsyncIterable<Uint8Array>): Promise<Incoming> {
    await mkdir(join(this.dir, INCOMING), { recursive: true, mode: 0o700 });
    const path = join(this.dir, INCOMING, randomUUID());
    const hash = createHash("sha256");
    let size = 0;
    let problem: Error | null = null;
    // Read-only, because equal files share it: an agent that writes into its attachment would change that of another task.
    const file = await open(path, "wx", 0o400);
    try {
      for await (const chunk of chunks) {
        if (problem) continue;
        size += chunk.length;
        hash.update(chunk);
        if (size > MAX_BYTES) problem = new CommandError("invalid_input", `the file is larger than ${MAX_BYTES / 1_000_000} MB`);
        else await file.appendFile(chunk).catch((err: Error) => (problem = notStored(err)));
      }
      if (!size) problem = new CommandError("invalid_input", "the file is empty");
      if (!problem) await file.sync().catch((err: Error) => (problem = notStored(err)));
      if (problem) throw problem;
      return { path, hash: hash.digest("hex"), size };
    } catch (err) {
      await rm(path, { force: true });
      throw err;
    } finally {
      await file.close();
    }
  }

  async discard(content: Incoming): Promise<void> {
    await rm(content.path, { force: true });
  }

  /** Adds a file to a task. Without one it waits for the task that will name it, see `give`. */
  add(taskId: number | null, file: { name: string; mediaType?: string; content: Incoming }, by: Actor): Attachment {
    const { engine } = this;
    const { hash, size } = file.content;
    // Only the last part of a path, without what a file system or a header could misread.
    const name = basename(file.name).replace(/[\0-\x1f"\\/:*?<>|]/g, "_").slice(-120);
    if (!name || name === "." || name === "..") throw new CommandError("invalid_input", "an attachment needs a file name");
    return engine.tx(() => {
      if (taskId !== null) engine.getTask(taskId);
      const equal = engine.one("select * from attachments where hash = ? and gone = 0 order by id desc limit 1", hash);
      const { id } = engine.one("insert into attachments (task_id, name, media_type, size, hash, actor, created_at) values (?, ?, ?, ?, ?, ?, ?) returning id", taskId, name, file.mediaType || "application/octet-stream", size, hash, `${by.kind}:${by.id}`, engine.stamp())!;
      const attachment = this.get(id as number);
      // On the disk before the commit: a row without its file cannot come to be.
      this.place(attachment, file.content, equal && this.path(rowToAttachment(equal)));
      if (taskId !== null) engine.emit(taskId, null, by, "attachment.added", { attachment });
      return attachment;
    });
  }

  private place(attachment: Attachment, content: Incoming, equal: string | undefined): void {
    const directory = join(this.dir, String(attachment.id));
    rmSync(directory, { recursive: true, force: true }); // of an attempt that was not committed
    mkdirSync(directory, { mode: 0o700 });
    // Somebody may have written into the one that is there. And not every file system knows links.
    if (!equal || !holds(equal, content.hash) || !succeeds(() => linkSync(equal, this.path(attachment)))) renameSync(content.path, this.path(attachment));
    for (const changed of [directory, this.dir]) sync(changed);
  }

  /** Gives files that were sent before it to a task, once, and only those of whoever creates it. */
  give(ids: number[], taskId: number, by: Actor): void {
    const { engine } = this;
    engine.tx(() => {
      for (const id of ids) {
        const { changes } = engine.run("update attachments set task_id = ? where id = ? and task_id is null and actor = ?", taskId, id, `${by.kind}:${by.id}`);
        if (!changes) throw new CommandError("invalid_state", `no file ${id} of yours waits for a task; send it with POST /attachments, at most ${WAITS_HOURS} hours before`);
        engine.emit(taskId, null, by, "attachment.added", { attachment: this.get(id) });
      }
    });
  }

  exists(attachment: Attachment): boolean {
    return existsSync(this.path(attachment));
  }

  /** Removes the files of tasks that ended `days` ago; that there were any can still be read. Some at a time: false once there are none left. */
  forget(days: number): boolean {
    const over = this.engine.all("select a.* from attachments a join tasks t on t.id = a.task_id where a.gone = 0 and t.finished_at < ? limit ?", this.engine.hoursFromNow(-days * 24), BATCH);
    this.remove(over.map((row) => row.id as number), "update attachments set gone = 1 where id = ?");
    return over.length > 0;
  }

  /** Removes what was sent for a task that never came. */
  sweep(): void {
    const over = this.engine.all("select id from attachments where task_id is null and created_at < ?", this.engine.hoursFromNow(-WAITS_HOURS));
    this.remove(over.map((row) => row.id as number), "delete from attachments where id = ?");
  }

  /** The file first: if the server ends in between, the row is still there and it happens again. */
  private remove(ids: number[], change: string): void {
    for (const id of ids) rmSync(join(this.dir, String(id)), { recursive: true, force: true });
    if (ids.length) this.engine.tx(() => ids.forEach((id) => this.engine.run(change, id)));
  }
}

const notStored = (err: Error): Error => ((err as NodeJS.ErrnoException).code === "ENOSPC" ? new CommandError("storage_full", "the disk of the server is full, so it takes no new files") : err);

const succeeds = (what: () => void): boolean => {
  try {
    what();
    return true;
  } catch {
    return false;
  }
};

/** Whether a file has this content, read piece by piece. */
function holds(path: string, hash: string): boolean {
  return succeeds(() => {
    const file = openSync(path, "r");
    try {
      const found = createHash("sha256");
      const piece = Buffer.alloc(1 << 20);
      for (let n; (n = readSync(file, piece)) > 0; ) found.update(piece.subarray(0, n));
      if (found.digest("hex") !== hash) throw new Error("it was changed");
    } finally {
      closeSync(file);
    }
  });
}

/** Makes the names in a directory survive a power cut. */
function sync(directory: string): void {
  const entry = openSync(directory, "r");
  fsyncSync(entry);
  closeSync(entry);
}
