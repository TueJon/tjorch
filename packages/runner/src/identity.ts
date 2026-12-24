import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hashedCode, newKey, type DatabaseKind, type Key } from "@tjorch/core";

/** The database of a runner by itself. A runner within a server has the same tables for its records in that of the server. */
export const RUNNER_DATABASE: DatabaseKind = {
  applicationId: 0x746a7272, // "tjrr"
  migrations: [
    `
  create table runner_records (
    kind text not null, -- run, tree, account, machine
    name text not null,
    rev integer not null unique,
    body text not null,
    primary key (kind, name)
  ) without rowid;
  create table runner_boots (
    first integer primary key, -- the number of the first record this start of the runner wrote
    boot text not null
  );
  create index runner_records_others on runner_records(rev) where kind = 'run' and body ->> 'purpose' <> 'turn';
  create table identity (
    one integer primary key check (one = 1),
    id text not null,
    server text, -- its address; null until it has let this runner in
    key text, -- both halves, as JSON
    code text, -- the one it was let in with, hashed
    asked text -- a key that was sent to a server whose answer has not come
  );
  create table state ( -- of the latest start, for other processes of the machine
    one integer primary key check (one = 1),
    started text not null,
    since text not null, -- the connection is there, or is not, since then
    why text, -- there is none; null while there is one
    have integer not null default 0, -- the number of the latest record the server is known to have
    stop_by integer, -- somebody wants it stopped by then, in ms
    stops_by integer -- the runner knows that, and takes nothing more
  );
  `,
  ],
};

/** The server a runner by itself works for, and the key by which that knows it. */
export interface Paired {
  server: string;
  key: Key;
}

/** Looks into the database of a data directory's runner, which may run at the same time. Null where there is none. */
export function lookInto<T>(dataDir: string, look: (db: DatabaseSync) => T): T | null {
  const file = join(dataDir, "runner.db");
  if (!statSync(file, { throwIfNoEntry: false })?.size) return null;
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    // What makes it may have been cut off before there were tables, or anything in them.
    return db.prepare("select 1 from sqlite_master where name = 'identity'").get() && db.prepare("select 1 from identity").get() ? look(db) : null;
  } finally {
    db.close();
  }
}

/** Looks at who that runner is. */
export const identityAt = <T>(dataDir: string, look: (identity: Identity) => T): T | null => lookInto(dataDir, (db) => look(new Identity(db)));

/** Address of the server a data directory's runner works for. Null where no server has let one in. */
export const serverOf = (dataDir: string): string | null => identityAt(dataDir, ({ paired }) => paired?.server ?? null);

/** Who a runner by itself is. */
export class Identity {
  constructor(private readonly db: DatabaseSync) {
    if (!db.prepare("select 1 from identity").get()) db.prepare("insert into identity (one, id) values (1, ?)").run(randomBytes(16).toString("hex"));
  }

  private get row() {
    return this.db.prepare("select * from identity").get()! as { id: string; server: string | null; key: string | null; code: string | null; asked: string | null };
  }

  get id(): string {
    return this.row.id;
  }

  get paired(): Paired | null {
    const { server, key } = this.row;
    return server === null ? null : { server, key: JSON.parse(key!) as Key };
  }

  /** Whether it was this code with which this server has let the runner in. */
  isPairedWith(server: string, code: string): boolean {
    const { row } = this;
    return row.server === server && row.code === hashedCode(code);
  }

  /** The key to be let in with: a new one, or the one of the last attempt, whose answer may have been lost. The server knows the runner by it then. */
  ask(): Key {
    const { asked } = this.row;
    if (asked) return JSON.parse(asked) as Key;
    const key = newKey();
    this.db.prepare("update identity set asked = ?").run(JSON.stringify(key));
    return key;
  }

  /** The server has let the runner in, with the key it was asked with and as `id`. */
  letIn({ server, id, code }: { server: string; id: string; code: string }): void {
    this.db.prepare("update identity set id = ?, server = ?, key = asked, code = ?, asked = null").run(id, server, hashedCode(code));
  }
}
