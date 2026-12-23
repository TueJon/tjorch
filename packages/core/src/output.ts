import { createWriteStream, existsSync, mkdirSync, readFileSync, type WriteStream } from "node:fs";
import { dirname, join } from "node:path";
import type { EntryBody } from "./adapters/types.js";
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

/** Numbers the entries of a turn, appends them to its file and tells the watchers. */
export class Recorder {
  private readonly out: WriteStream;
  private seq = 0;
  private broken = false;

  constructor(private readonly turnId: number, file: string, private readonly hub?: OutputHub) {
    mkdirSync(dirname(file), { recursive: true });
    this.out = createWriteStream(file, { flags: "a" });
    this.out.on("error", () => (this.broken = true)); // a full disk must not end the turn; it goes on unrecorded
  }

  /**
   * Watchers hear of an entry only once it can be read from the file. Whoever connects reads the
   * file first and then listens, so no entry can fall between the two.
   */
  write(body: EntryBody): void {
    const entry = { seq: ++this.seq, at: new Date().toISOString(), ...body } as Entry;
    if (this.broken) this.hub?.publish(this.turnId, entry);
    else this.out.write(JSON.stringify(entry) + "\n", () => this.hub?.publish(this.turnId, entry));
  }

  /** Resolves when everything is on disk, or cannot be. */
  close(): Promise<void> {
    return new Promise((resolve) => (this.broken ? resolve() : (this.out.once("error", () => resolve()), this.out.end(() => resolve()))));
  }
}
