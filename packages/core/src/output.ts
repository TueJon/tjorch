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

/** What is kept of one turn, in bytes. An agent that works for a day stays far below it; one that prints without end is not to fill the disk. */
const MAX_OUTPUT = 32_000_000;
/** What is kept of the end of a turn that printed more, because that is where it says what went wrong. */
const TAIL = { entries: 100, bytes: 1_000_000 };

/** Numbers the entries of a turn, appends them to its file and tells the watchers. */
export class Recorder {
  private readonly out: WriteStream;
  private seq = 0;
  private broken = false;
  private bytes = 0;
  private isFull = false;
  /** The latest entries that did not find room any more. */
  private tail: Array<{ entry: Entry; line: string }> = [];
  private tailBytes = 0;
  private leftOut = 0;
  /** Bytes that were read and not kept since the last wait. */
  private unkept = 0;

  constructor(private readonly turnId: number, file: string, private readonly hub?: OutputHub, private readonly maxBytes = MAX_OUTPUT) {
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
    const line = JSON.stringify(entry) + "\n";
    if (!this.isFull && this.bytes + Buffer.byteLength(line) <= this.maxBytes) return this.append(entry, line);
    if (!this.isFull) {
      // Its own number is taken by the mark; the entry comes after it.
      this.isFull = true;
      this.mark(entry.seq, `The output is larger than ${Math.round(this.maxBytes / 1e6)} MB. What comes now is not kept, except for the end; the agent goes on.`);
      return this.write(body);
    }
    this.tail.push({ entry, line });
    this.tailBytes += line.length;
    this.unkept += line.length;
    while (this.tail.length > TAIL.entries || (this.tailBytes > TAIL.bytes && this.tail.length > 1)) (this.tailBytes -= this.tail.shift()!.line.length), this.leftOut++;
  }

  private append(entry: Entry, line: string): void {
    this.bytes += Buffer.byteLength(line);
    if (this.broken) this.hub?.publish(this.turnId, entry);
    else this.out.write(line, () => this.hub?.publish(this.turnId, entry));
  }

  private mark(seq: number, text: string): void {
    const entry: Entry = { seq, at: new Date().toISOString(), type: "error", text };
    this.append(entry, JSON.stringify(entry) + "\n");
  }

  /** Not null while whoever writes should wait: until the disk has taken what is there, and a moment after each megabyte once nothing more is kept, so that an agent that prints without end does not keep the server busy. */
  full(): Promise<void> | null {
    if (this.unkept > 1_000_000) return (this.unkept = 0), new Promise((resolve) => setTimeout(resolve, 50));
    if (this.broken || !this.out.writableNeedDrain) return null;
    return new Promise((resolve) => {
      const go = () => (this.out.off("drain", go).off("error", go), resolve());
      this.out.on("drain", go).on("error", go);
    });
  }

  /** Resolves when everything is on disk, or cannot be. */
  close(): Promise<void> {
    // The last entry that was left out gives its number to the mark, so that the numbers go up.
    if (this.leftOut) this.mark(this.tail[0]!.entry.seq - 1, `${this.leftOut} entries were left out here.`);
    for (const { entry, line } of this.tail) this.append(entry, line);
    this.tail = [];
    return new Promise((resolve) => (this.broken ? resolve() : (this.out.once("error", () => resolve()), this.out.end(() => resolve()))));
  }
}
