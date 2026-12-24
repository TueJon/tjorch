import type { Warning } from "@tjorch/client";
import { TJORCH, type Engine } from "@tjorch/core";

const KEY = "warning:";

/**
 * Something operators are told once when it begins, by an event that plugins and push deliver, and shown as long as it
 * lasts. It is stored, so a restart does not tell it again.
 */
export class Level {
  private readonly key: string;
  private stored: { event: number; since: string; text: string } | null;

  /** `over` is the event of its end, if anybody has to know of that. `about` tells several of a kind apart. */
  constructor(private readonly engine: Engine, private readonly kind: Warning["kind"], private readonly begins: string, private readonly over: string | null, private readonly log: (message: string) => void, about?: string) {
    this.key = KEY + kind + (about === undefined ? "" : `:${about}`);
    const row = engine.one("select value from meta where key = ?", this.key);
    this.stored = row ? JSON.parse(row.value as string) : null;
  }

  /** What it says now; null while there is nothing to say. */
  get warning(): Warning | null {
    return this.stored && { kind: this.kind, text: this.stored.text, since: this.stored.since };
  }

  /** `text` is what is wrong now, or null if nothing is. Only the change from one to the other is an event. */
  set(text: string | null, numbers: Record<string, unknown> = {}): void {
    if (text !== null && this.stored) this.stored.text = text;
    if ((this.stored === null) === (text === null)) return;
    const { engine, key, kind, begins, over, log } = this;
    this.stored = engine.tx(() => {
      if (text === null) {
        if (over) engine.emit(null, null, TJORCH, over, { of: kind, ...numbers });
        engine.run("delete from meta where key = ?", key);
        return null;
      }
      engine.emit(null, null, TJORCH, begins, { of: kind, text, ...numbers });
      const stored = { event: engine.lastEventId(), since: engine.stamp(), text };
      engine.run("insert into meta (key, value) values (?, ?)", key, JSON.stringify(stored));
      return stored;
    });
    if (text !== null) log(text);
  }
}

/** Whether what an event has told is still so. */
export const stillSo = (engine: Engine, event: number): boolean => engine.one(`select 1 from meta where key glob '${KEY}*' and json_extract(value, '$.event') = ?`, event) !== undefined;
