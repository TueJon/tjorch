import type { End, FromRunner } from "@tjorch/core";
import { WebSocket } from "ws";

/** The longest frame of a connection. Whatever is sent is kept below that where it comes from. */
export const LONGEST_FRAME = 4 * 1024 * 1024;

export interface Pulse {
  /** How often each side asks whether the other is still there. */
  pingMs?: number;
  /** After so long without a sign of it the other side is taken for gone. It has to be enough for the longest frame on a slow line: only then does an answer behind it get through. */
  silentMs?: number;
}

/** One end of a connection over the network. Both sides do the same. */
export function overSocket<Sent>(socket: WebSocket, { pingMs = 20_000, silentMs = 60_000 }: Pulse = {}): End<Sent> {
  let on: Parameters<End<Sent>["open"]>[0] | null = null;
  /** Why it is closed, once it is. */
  let over: string | null = null;
  let seen = Date.now();
  let trouble = "";
  const alive = () => void (seen = Date.now());
  const pulse = setInterval(() => {
    // Also when the clock was set back: a new connection costs less than one that is not known to be dead.
    if (Math.abs(Date.now() - seen) >= silentMs) return end.close("the other side does not answer");
    socket.ping();
  }, pingMs);
  const ended = (why: string) => {
    if (over !== null) return;
    over = why;
    clearInterval(pulse);
    if (on) setImmediate(on.closed, why);
  };
  const end: End<Sent> = {
    send: (message) => void (over ?? socket.send(JSON.stringify(message), () => {})),
    close(why) {
      if (over !== null) return;
      ended(why);
      socket.close(1000, shortened(why));
      setTimeout(() => socket.terminate(), 1000).unref();
    },
    open(listeners) {
      on = listeners;
      if (over !== null) return void setImmediate(on.closed, over);
      socket.resume();
    },
  };
  socket.on("ping", alive).on("pong", alive);
  socket.on("message", (data, isBinary) => {
    alive();
    if (over !== null) return;
    if (isBinary) return end.close("a frame is not text");
    on!.message(String(data));
  });
  socket.on("error", (err) => (trouble = err.message));
  socket.on("close", (_, reason) => ended(String(reason) || trouble || "the line was cut"));
  socket.pause(); // until somebody listens
  return end;
}

/** Opens a connection to a server. */
export async function connectTo(address: string, pulse?: Pulse): Promise<End<FromRunner>> {
  const socket = new WebSocket(address, { maxPayload: LONGEST_FRAME, perMessageDeflate: false, handshakeTimeout: 10_000 });
  return new Promise((resolve, reject) => socket.once("error", reject).once("open", () => resolve(overSocket(socket, pulse))));
}

/** As much of a reason as fits into the last frame of a connection. */
const shortened = (why: string): string => {
  let short = why.slice(0, 123);
  while (Buffer.byteLength(short) > 123) short = short.slice(0, -1);
  return short;
};
