import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Entry } from "./types.js";

/** Where the entries of a turn are stored: one JSON object per line. */
export const turnOutputFile = (dataDir: string, turnId: number): string => join(dataDir, "turns", `${turnId}.jsonl`);

/** The stored entries of a turn after `after`, oldest first. */
export function readEntries(dataDir: string, turnId: number, after = 0): Entry[] {
  const file = turnOutputFile(dataDir, turnId);
  if (!existsSync(file)) return [];
  const entries: Entry[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as Entry;
      if (entry.seq > after) entries.push(entry);
    } catch {
      // a line cut off by a crash; everything before it is still good
    }
  }
  return entries;
}

type Listener = (entry: Entry | null) => void;

/** Live output of running turns, for whoever watches. `null` says the turn is over. */
export class OutputHub {
  private listeners = new Map<number, Set<Listener>>();

  publish(turnId: number, entry: Entry | null): void {
    for (const listener of this.listeners.get(turnId) ?? []) listener(entry);
    if (entry === null) this.listeners.delete(turnId);
  }

  /** Returns the function that ends the subscription. */
  subscribe(turnId: number, listener: Listener): () => void {
    const set = this.listeners.get(turnId) ?? new Set();
    this.listeners.set(turnId, set.add(listener));
    return () => void set.delete(listener);
  }
}
