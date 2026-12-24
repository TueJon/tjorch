import { createWriteStream, mkdirSync, rmSync, type WriteStream } from "node:fs";
import { open, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PIECE, type Entry } from "@tjorch/core";
import type { EntryBody } from "./adapters/types.js";

/** What is kept of one turn, in bytes. An agent that works for a day stays far below it; one that prints without end is not to fill the disk. */
const MAX_OUTPUT = 32_000_000;
/** What is kept of the end of a turn that printed more, because that is where it says what went wrong. */
const TAIL = { entries: 100, bytes: 1_000_000 };
/** How long somebody who reads may wait for more. */
const WAIT_MS = 20_000;

/** The latest of many lines. */
class Tail {
  readonly lines: Array<{ entry: Entry; line: string }> = [];
  private bytes = 0;
  leftOut = 0;

  add(entry: Entry, line: string): void {
    this.lines.push({ entry, line });
    this.bytes += line.length;
    while (this.lines.length > TAIL.entries || (this.bytes > TAIL.bytes && this.lines.length > 1)) (this.bytes -= this.lines.shift()!.line.length), this.leftOut++;
  }
}

/** Numbers the entries of a turn, writes them to its file, and says so. */
export class Recorder {
  private readonly out: WriteStream;
  private seq = 0;
  private broken = false;
  private bytes = 0;
  private isFull = false;
  /** What did not find room any more. */
  private readonly end = new Tail();
  /** What the disk did not take. */
  private readonly unwritten = new Tail();
  /** Bytes that were read and not kept since the last wait. */
  private unkept = 0;

  /** `said` is called whenever there is more to read. */
  constructor(file: string, private readonly said: () => void = () => {}, private readonly maxBytes = MAX_OUTPUT) {
    mkdirSync(dirname(file), { recursive: true });
    // Another turn can have had the number: one that a server brought back from a copy does not know.
    rmSync(file, { force: true });
    this.out = createWriteStream(file);
    this.out.on("error", () => (this.broken = true)); // a full disk must not end the turn; it goes on unrecorded
  }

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
    this.end.add(entry, line);
    this.unkept += line.length;
  }

  private append(entry: Entry, line: string): void {
    this.bytes += Buffer.byteLength(line);
    const done = (err?: Error | null) => {
      if (err) this.unwritten.add(entry, line);
      this.said();
    };
    if (this.broken) done(new Error("the disk does not take it"));
    else this.out.write(line, done);
  }

  /** Entries that are in no file, for whoever reads while the turn runs. */
  lost(after: number): Entry[] {
    return this.unwritten.lines.map(({ entry }) => entry).filter(({ seq }) => seq > after);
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
    const { lines, leftOut } = this.end;
    if (leftOut) this.mark(lines[0]!.entry.seq - 1, `${leftOut} entries were left out here.`);
    for (const { entry, line } of lines.splice(0)) this.append(entry, line);
    return new Promise((resolve) => (this.broken ? resolve() : (this.out.once("error", () => resolve()), this.out.end(() => resolve()))));
  }
}

/** Some of what a turn has printed. */
export interface Page {
  entries: Entry[];
  /** Where in the file they end. Whoever goes on from there does not read all that is before it again. */
  at: number;
}

/** The longest line of a file that is handed out as it is, in characters. */
const LONGEST_ENTRY = 1_000_000;

/** The entries in a file after one of them, from a place in it on: 256 KB of them, or one that is longer. */
async function entriesIn(file: string, after: number, at: number): Promise<Page> {
  const handle = await open(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null; // nothing was printed yet, or it was removed
    throw err;
  });
  if (!handle) return { entries: [], at };
  try {
    /** The beginning of a line whose end is further on. */
    let begun: Buffer[] = [];
    for (let from = at; ; ) {
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(PIECE), 0, PIECE, from);
      if (bytesRead === 0) return { entries: [], at };
      from += bytesRead;
      const piece = buffer.subarray(0, bytesRead);
      const end = piece.lastIndexOf("\n") + 1;
      if (end === 0) {
        begun.push(piece);
        continue;
      }
      const lines = Buffer.concat([...begun, piece.subarray(0, end)]).toString().split("\n");
      begun = [];
      at = from -= bytesRead - end;
      const entries = lines.flatMap((line) => entryOf(line) ?? []).filter(({ seq }) => seq > after);
      if (entries.length) return { entries, at };
    }
  } finally {
    await handle.close();
  }
}

/** Null for a line cut off by a crash; everything else is still good. */
function entryOf(line: string): Entry | null {
  try {
    const entry = JSON.parse(line) as Entry;
    if (line.length <= LONGEST_ENTRY) return entry;
    const { seq, at } = entry;
    return { seq, at, type: "text", text: `${("text" in entry ? entry.text : line).slice(0, 100_000)}\n… (${Math.round(line.length / 1e6)} MB; all of it is in the file of this turn)` };
  } catch {
    return null;
  }
}

/** What the turns on this machine have printed: a file for each, with one entry in a line. */
export class Outputs {
  private readonly printing = new Map<number, Recorder>();
  /** Whom to tell when there is more of a turn. */
  private readonly waiting = new Map<number, Set<() => void>>();

  constructor(private readonly directory: string, private readonly options: { maxBytes?: number; waitMs?: number } = {}) {}

  private file(turn: number): string {
    if (!Number.isSafeInteger(turn)) throw new Error("this is not the number of a turn");
    return join(this.directory, `${turn}.jsonl`);
  }

  /** For a turn that begins now. */
  record(turn: number): Recorder {
    const recorder = new Recorder(this.file(turn), () => this.waiting.get(turn)?.forEach((go) => go()), this.options.maxBytes);
    this.printing.set(turn, recorder);
    return recorder;
  }

  /** A turn has ended. What is in no file can still be read for a minute. */
  forget(turn: number): void {
    if (this.printing.get(turn)?.lost(0).length) setTimeout(() => this.printing.delete(turn), 60_000).unref();
    else this.printing.delete(turn);
  }

  /** Removes what turns have printed that ended this long ago, which is when the last line was written. */
  async drop(days: number): Promise<void> {
    for (const name of await readdir(this.directory).catch(() => [])) {
      const [, turn] = /^(\d+)\.jsonl$/.exec(name) ?? [];
      const written = turn && (await stat(join(this.directory, name)).catch(() => null))?.mtimeMs;
      if (written && written < Date.now() - days * 86_400_000 && !this.printing.has(Number(turn))) await rm(join(this.directory, name), { force: true });
    }
  }

  /** What a turn has printed after an entry. If that is nothing yet, it waits a while, unless the turn ends or none is given that could. */
  async read(turn: number, after: number, at: number, ends?: Promise<unknown>): Promise<Page> {
    // It listens before it looks, so that nothing falls between the two.
    let go = () => {};
    const more = new Promise<void>((resolve) => (go = resolve));
    const waiting = this.waiting.get(turn) ?? new Set();
    this.waiting.set(turn, waiting.add(go));
    const timer = setTimeout(go, this.options.waitMs ?? WAIT_MS).unref();
    try {
      const page = await this.now(turn, after, at);
      if (page.entries.length || !ends) return page;
      await Promise.race([more, ends]);
      return await this.now(turn, after, page.at);
    } finally {
      clearTimeout(timer);
      waiting.delete(go);
      if (!waiting.size) this.waiting.delete(turn);
    }
  }

  private async now(turn: number, after: number, at: number): Promise<Page> {
    const page = await entriesIn(this.file(turn), after, at);
    return page.entries.length ? page : { ...page, entries: this.printing.get(turn)?.lost(after) ?? [] };
  }
}
