import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebSocket } from "ws";
import type { Entry } from "@tjorch/client";

const PING_MS = 25_000;
/** How much may lie here for somebody who does not read. */
const MAX_UNREAD = 4_000_000;

/** What server-sent events and WebSockets have in common. */
interface Connection {
  open(): boolean;
  write(text: string): void;
  /** Bytes the other side has not taken yet. */
  unread(): number;
  /** Asks for a sign of life, and calls `answered` when there is one. */
  ping(answered: () => void): void;
  /** Ends it, because the reader may no longer see what it shows. */
  dismiss(): void;
  /** Ends it at once, whatever has not arrived. */
  destroy(): void;
  onClose(done: () => void): void;
}

/**
 * A connection that stays open. The same holds for each: whoever may no longer see what it shows is let go, also
 * while there is nothing to show; it does not keep more than a few MB for somebody who does not read; and it ends when the
 * other side has said nothing between two pings.
 */
export class Stream {
  private answered = true;

  /** `sees` is asked before everything that is sent. If it throws, that is a no: whoever still may connects again. */
  constructor(protected readonly connection: Connection, private readonly sees: () => boolean) {
    const heartbeat = setInterval(() => {
      if (!this.answered) return connection.destroy();
      if (!this.allowed()) return;
      this.answered = false;
      connection.ping(() => (this.answered = true));
    }, PING_MS);
    heartbeat.unref();
    connection.onClose(() => clearInterval(heartbeat));
  }

  /** False if it did not go out, and nothing will any more. */
  send(text: string): boolean {
    if (!this.connection.open() || !this.allowed()) return false;
    if (this.connection.unread() > MAX_UNREAD) return this.connection.destroy(), false;
    this.connection.write(text);
    return true;
  }

  /** Lets go of a reader who may see this no longer. */
  protected allowed(): boolean {
    try {
      if (this.sees()) return true;
    } catch {
      // the database does not answer now
    }
    this.connection.dismiss();
    return false;
  }
}

/** The stream of a WebSocket. */
export const socketStream = (socket: WebSocket, sees: () => boolean): Stream =>
  new Stream(
    {
      open: () => socket.readyState === socket.OPEN,
      write: (text) => socket.send(text),
      unread: () => socket.bufferedAmount,
      ping: (answered) => (socket.once("pong", answered), socket.ping()),
      dismiss: () => socket.close(4409, "you do not see this any more"),
      destroy: () => socket.terminate(),
      onClose: (done) => socket.on("close", done),
    },
    sees,
  );

interface Logged {
  id: number;
  data: unknown;
}

/** A log a client follows with server-sent events. It is read piece by piece, as fast as the client takes it. */
export class LogStream extends Stream {
  private pumping = false;
  private more = false;

  /**
   * `position.after` is the last thing the client has. `read` returns some of what comes after that, or nothing if that is
   * all; then `wake` has to be called when there is more.
   */
  constructor(private readonly res: ServerResponse, private readonly position: { after: number }, private readonly read: () => Logged[] | Promise<Logged[]>, sees: () => boolean) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
    const connection: Connection = {
      open: () => !res.destroyed && !res.writableEnded,
      write: (text) => void res.write(text),
      unread: () => 0, // `pump` waits for the reader
      // With where it is, so that a client that has not been told of anything for long does not begin far back.
      ping: (answered) => void res.write(`: ping\nid: ${position.after}\n\n`, answered),
      dismiss: () => void res.end(),
      destroy: () => void res.destroy(),
      onClose: (done) => void res.on("close", done),
    };
    super(connection, sees);
    res.write(`: connected\nid: ${position.after}\n\n`);
    this.wake();
  }

  onClose(done: () => void): void {
    this.connection.onClose(done);
  }

  /** There may be more. */
  wake(): void {
    this.more = true;
    if (!this.pumping) void this.pump();
  }

  /** There will never be more. */
  end(): void {
    this.res.end("event: end\ndata: {}\n\n");
  }

  private async pump(): Promise<void> {
    this.pumping = true;
    try {
      while (this.more && this.connection.open() && this.allowed()) {
        this.more = false;
        for (let batch = await this.read(); batch.length; batch = await this.read()) {
          for (const { id, data } of batch) {
            if (!this.send(`id: ${id}\ndata: ${JSON.stringify(data)}\n\n`)) return;
            this.position.after = id;
            if (this.res.writableNeedDrain) break; // the rest is read again when there is room for it
          }
          await this.drained();
        }
      }
    } catch {
      this.res.destroy(); // the client connects again with its cursor
    } finally {
      this.pumping = false;
    }
  }

  /** Resolves when the client has taken what was sent so far, or is gone; never in the same moment, so that other requests get their turn. */
  private drained(): Promise<void> {
    const { res } = this;
    return new Promise((resolve) => {
      if (!res.writableNeedDrain || res.destroyed) return void setImmediate(resolve);
      const done = () => (res.off("drain", done), res.off("close", done), resolve());
      res.on("drain", done).on("close", done);
    });
  }
}

export const wantsStream = (req: IncomingMessage): boolean => (req.headers.accept ?? "").includes("text/event-stream");

const PIECE = 256 * 1024;

/** The output of a turn, read from its file piece by piece. */
export class OutputReader {
  private offset = 0;
  /** The beginning of a line whose end is in the next piece. */
  private begun = "";
  private entries: Entry[] = [];
  private readonly decoder = new TextDecoder();

  constructor(private readonly file: string) {}

  /** Some of the entries after `after`; none if that is all there is now. */
  async next(after: number): Promise<Entry[]> {
    for (;;) {
      this.entries = this.entries.filter((entry) => entry.seq > after);
      if (this.entries.length) return this.entries;
      const piece = await this.piece();
      if (piece === null) return [];
      const lines = (this.begun + piece).split("\n");
      this.begun = lines.pop()!;
      for (const line of lines) {
        try {
          this.entries.push(JSON.parse(line) as Entry);
        } catch {
          // a line cut off by a crash; everything else is still good
        }
      }
    }
  }

  private async piece(): Promise<string | null> {
    const handle = await open(this.file).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null; // nothing was printed yet
      throw err;
    });
    if (!handle) return null;
    try {
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(PIECE), 0, PIECE, this.offset);
      if (bytesRead === 0) return null;
      this.offset += bytesRead;
      return this.decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
    } finally {
      await handle.close();
    }
  }
}
