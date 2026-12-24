import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { actorText } from "./actors.js";
import { passes } from "./mend.js";
import type { Row } from "./rows.js";
import { CommandError, type Actor, type TaskEvent } from "./types.js";

export const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
export const blank = (text: string | undefined | null): text is undefined | null | "" => !text?.trim();

/** Why a database does not answer now, in words, by the number of SQLite's error. Whatever was refused has changed nothing, and can be asked for again. */
const NOT_NOW: Record<number, string> = {
  5: "another program is writing to the database of tjorch, so nothing was changed; try again in a moment",
  6: "another program is writing to the database of tjorch, so nothing was changed; try again in a moment",
  8: "the database of tjorch cannot be written, so nothing was changed; its disk or its files are read-only",
  10: "the disk with the database of tjorch reports an error, so nothing was changed",
  13: "the disk with the database of tjorch is full, so nothing was changed; make room and try again",
};

function inWords(err: unknown): unknown {
  const { code, errcode } = (err ?? {}) as { code?: unknown; errcode?: number };
  const words = code === "ERR_SQLITE_ERROR" ? NOT_NOW[(errcode ?? 0) & 0xff] : undefined;
  return words ? new CommandError("busy", words) : err;
}

/**
 * The database with what every command needs: transactions, events that reach listeners only after
 * commit, and receipts that make a write repeatable.
 */
export class Store {
  private readonly clock: () => Date;
  private listeners: Array<(event: TaskEvent) => void> = [];
  private statements = new Map<string, StatementSync>();
  private pending: TaskEvent[] = [];
  private inTx = false;

  constructor(readonly db: DatabaseSync, clock?: () => Date, private readonly log?: (message: string) => void) {
    this.clock = clock ?? (() => new Date());
  }

  now(): Date {
    return this.clock();
  }

  stamp(): string {
    return this.now().toISOString();
  }

  /** Called after each committed event. Listener errors never affect the command; they are logged. Returns the function that removes the listener. */
  onEvent(listener: (event: TaskEvent) => void): () => void {
    this.listeners.push(listener);
    return () => void (this.listeners = this.listeners.filter((l) => l !== listener));
  }

  /** Writes an event in the current transaction. */
  emit(taskId: number | null, turnId: number | null, actor: Actor, kind: string, payload: Record<string, unknown>): void {
    const at = this.stamp();
    const res = this.run("insert into events (task_id, turn_id, actor, kind, payload, at) values (?, ?, ?, ?, ?, ?)", taskId, turnId, actorText(actor), kind, JSON.stringify(payload), at);
    this.pending.push({ id: Number(res.lastInsertRowid), taskId, turnId, actor, kind, payload, at });
  }

  /** Runs `fn` in one transaction and delivers its events to listeners only after commit. */
  tx<T>(fn: () => T): T {
    if (this.inTx) return fn();
    this.ask(() => this.db.exec("begin immediate")); // if this throws, nothing has changed, here or in the database
    this.inTx = true;
    let result: T;
    try {
      result = fn();
      this.ask(() => this.db.exec("commit"));
    } catch (err) {
      this.pending = [];
      try {
        this.db.exec("rollback");
      } catch {
        // SQLite has already rolled back by itself (e.g. disk full); the first error is the one to report
      }
      throw err;
    } finally {
      this.inTx = false;
    }
    const events = this.pending;
    this.pending = [];
    for (const event of events) {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (err) {
          // A listener must never break a committed command.
          this.log?.(`what follows from ${event.kind} went wrong: ${(err as Error).message}`);
        }
      }
    }
    return result;
  }

  /**
   * Runs a part of a command that can fail without the rest: then it has changed nothing, and `failed` says what to do
   * instead. If the database itself does not work, the whole command fails.
   */
  apart(part: () => void, failed: (err: unknown) => void): void {
    this.tx(() => {
      const events = this.pending.length;
      this.db.exec("savepoint apart");
      try {
        part();
      } catch (err) {
        if (passes(err)) throw err;
        this.db.exec("rollback to apart");
        this.pending.length = events;
        failed(err);
      }
      this.db.exec("release apart");
    });
  }

  /**
   * Runs a write once per actor and request key. A repeat returns what the first call returned and
   * changes nothing, also when the first call's effect has long moved on. `request` describes what is
   * asked for; the same key with another request is a mistake of the caller and is refused.
   */
  once<T>(actor: Actor, requestKey: string, request: string, command: () => T): T {
    return this.tx(() => {
      const seen = this.receipt<T>(actor, requestKey, request);
      if (seen) return seen.result;
      const result = command();
      this.run("insert into receipts (actor, request_id, fingerprint, result, at) values (?, ?, ?, ?, ?)", actorText(actor), requestKey, hash(request), JSON.stringify(result ?? null), this.stamp());
      return result;
    });
  }

  /**
   * What an earlier request with this key returned, or null if there was none. For writes that
   * have effects outside the database: they look here first, so a repeat causes none of them again.
   */
  receipt<T>(actor: Actor, requestKey: string, request: string): { result: T } | null {
    const seen = this.one("select result, fingerprint from receipts where actor = ? and request_id = ?", actorText(actor), requestKey);
    if (seen && seen.fingerprint !== hash(request)) throw new CommandError("conflict", `request key "${requestKey}" was already used for another request`);
    return seen ? { result: JSON.parse(seen.result as string) as T } : null;
  }

  run(sql: string, ...args: SQLInputValue[]) {
    return this.ask(() => this.prepare(sql).run(...args));
  }

  one(sql: string, ...args: SQLInputValue[]): Row | undefined {
    return this.ask(() => this.prepare(sql).get(...args)) as Row | undefined;
  }

  all(sql: string, ...args: SQLInputValue[]): Row[] {
    return this.ask(() => this.prepare(sql).all(...args)) as Row[];
  }

  private ask<T>(work: () => T): T {
    try {
      return work();
    } catch (err) {
      throw inWords(err);
    }
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, (statement = this.db.prepare(sql)));
    return statement;
  }
}
