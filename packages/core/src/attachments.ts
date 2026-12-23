import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Engine } from "./engine.js";
import { rowToAttachment } from "./rows.js";
import { CommandError, type Actor, type Attachment } from "./types.js";

const MAX_BYTES = 25_000_000;

/** Files people and agents add to a task. They lie in the data directory, where agents can read them under their own name. */
export class Attachments {
  constructor(private readonly engine: Engine, private readonly dir: string) {}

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

  add(taskId: number, file: { name: string; mediaType?: string; data: Buffer }, by: Actor): Attachment {
    const { engine } = this;
    // Only the last part of a path, without what a file system or a header could misread.
    const name = basename(String(file.name ?? "")).replace(/[\0-\x1f"\\/:*?<>|]/g, "_").slice(-120);
    if (!name || name === "." || name === "..") throw new CommandError("invalid_input", "an attachment needs a file name");
    if (!file.data.length) throw new CommandError("invalid_input", `${name} is empty`);
    if (file.data.length > MAX_BYTES) throw new CommandError("invalid_input", `${name} is larger than ${MAX_BYTES / 1_000_000} MB`);
    return engine.tx(() => {
      engine.getTask(taskId);
      const id = Number(
        engine.run("insert into attachments (task_id, name, media_type, size, actor, created_at) values (?, ?, ?, ?, ?, ?)", taskId, name, file.mediaType || "application/octet-stream", file.data.length, `${by.kind}:${by.id}`, engine.stamp()).lastInsertRowid,
      );
      const attachment = this.get(id);
      // Written before the commit: a row without its file cannot come to be.
      mkdirSync(join(this.dir, String(id)), { recursive: true });
      writeFileSync(this.path(attachment), file.data, { mode: 0o600 });
      engine.emit(taskId, null, by, "attachment.added", { attachment });
      return attachment;
    });
  }

  exists(attachment: Attachment): boolean {
    return existsSync(this.path(attachment));
  }
}
