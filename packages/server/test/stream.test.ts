import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogStream, OutputReader, socketStream } from "../src/stream.js";

let server: Server | undefined;
afterEach(() => {
  vi.useRealTimers();
  server?.closeAllConnections();
  server?.close();
});

/** A WebSocket as far as a stream needs one; it answers a ping when told to. */
function socket() {
  const listeners = new Map<string, () => void>();
  const ws = { OPEN: 1, readyState: 1, bufferedAmount: 0, sent: [] as string[], log: [] as string[], answers: true, send: (text: string) => void ws.sent.push(text), ping: () => (ws.log.push("ping"), ws.answers && listeners.get("pong")!()), close: (code: number) => ((ws.readyState = 3), ws.log.push(`close ${code}`)), terminate: () => ((ws.readyState = 3), ws.log.push("terminate"), listeners.get("close")!()), on: (name: string, run: () => void) => listeners.set(name, run), once: (name: string, run: () => void) => listeners.set(name, run) };
  return ws;
}

describe("a stream", () => {
  it("ends when the other side says nothing between two pings, and not before", () => {
    vi.useFakeTimers();
    const ws = socket();
    const stream = socketStream(ws as never, () => true);
    vi.advanceTimersByTime(80_000);
    expect(ws.log).toEqual(["ping", "ping", "ping"]);
    ws.answers = false;
    vi.advanceTimersByTime(50_000);
    expect(ws.log.at(-1)).toBe("terminate");
    expect(stream.send("too late")).toBe(false);
    vi.advanceTimersByTime(100_000);
    expect(ws.log).toHaveLength(5);
  });

  it("ends for whoever may not see it any more, also while there is nothing to show, and when nobody can tell", () => {
    vi.useFakeTimers();
    for (const sees of [() => false, () => { throw new Error("the database is locked"); }]) {
      const [quiet, busy] = [socket(), socket()];
      socketStream(quiet as never, sees);
      vi.advanceTimersByTime(25_000);
      expect(quiet.log).toEqual(["close 4409"]);
      expect(socketStream(busy as never, sees).send("secret")).toBe(false);
      expect(busy).toMatchObject({ sent: [], log: ["close 4409"] });
    }
  });

  it("does not keep more than a few MB for somebody who does not read", () => {
    const ws = socket();
    const stream = socketStream(ws as never, () => true);
    ws.bufferedAmount = 3_000_000;
    expect(stream.send("x")).toBe(true);
    ws.bufferedAmount = 5_000_000;
    expect(stream.send("x")).toBe(false);
    expect(ws.log).toEqual(["terminate"]);
  });

  it("reads a log only as fast as the client takes it, and goes on when it does", async () => {
    const position = { after: 0 };
    const text = "x".repeat(20_000);
    server = createServer((_, res) => new LogStream(res, position, () => (position.after >= 5000 ? [] : Array.from({ length: 50 }, (_, i) => ({ id: position.after + i + 1, data: text }))), () => true));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const client = connect((server.address() as AddressInfo).port, "127.0.0.1", () => client.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n"));
    client.pause();
    let last = -1;
    await vi.waitUntil(() => position.after > 0 && last === (last = position.after), { interval: 200, timeout: 5000 });
    expect(position.after).toBeLessThan(1000); // what lies in the buffers of the system
    let got = "";
    client.resume().on("data", (data) => (got = (got + data.toString()).slice(-50_000)));
    await vi.waitUntil(() => got.includes("id: 5000\n"), { timeout: 10_000 });
    client.destroy();
  });
});

it("the output of a turn is read piece by piece, whole lines only, and goes on when the file grows", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "tjorch-output-")), "1.jsonl");
  const reader = new OutputReader(file);
  expect(await reader.next(0)).toEqual([]);
  const line = (seq: number) => JSON.stringify({ seq, type: "text", text: "ü".repeat(5000) }) + "\n";
  writeFileSync(file, Array.from({ length: 100 }, (_, i) => line(i + 1)).join("") + '{"seq": 101, "ty');
  const seen: number[] = [];
  for (let entries = await reader.next(2); entries.length; entries = await reader.next(seen.at(-1)!)) {
    expect(entries.length).toBeLessThan(40);
    seen.push(...entries.map((e) => e.seq));
  }
  expect(seen).toEqual(Array.from({ length: 98 }, (_, i) => i + 3));
  appendFileSync(file, 'pe": "text"}\n' + line(102));
  expect((await reader.next(100)).map((e) => e.seq)).toEqual([101, 102]);
});
