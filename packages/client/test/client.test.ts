import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { TjorchClient } from "../src/index.js";

let server: Server;
afterEach(() => {
  vi.useRealTimers();
  server?.closeAllConnections();
  server?.close();
});

/** Something that speaks as the server does: `answer` gets every request, with its number. */
async function start(answer: (res: ServerResponse, path: string, n: number) => void) {
  const asked: string[] = [];
  server = createServer((req, res) => answer(res, req.url!, asked.push(req.url!)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}
const stream = (res: ServerResponse, ...ids: number[]) => {
  res.writeHead(200, { "content-type": "text/event-stream" }).write(": connected\nid: 10\n\n");
  for (const id of ids) res.write(`id: ${id}\ndata: ${JSON.stringify({ id })}\n\n`);
};
const refuse = (res: ServerResponse, status: number, code: string) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: code, code }));

it("an address may end with a slash", async () => {
  const { url, asked } = await start((res) => res.end("{}"));
  const client = new TjorchClient({ url: `${url}/`, token: "t" });
  await client.status();
  expect(asked).toEqual(["/api/v1/status"]);
  expect(client.terminal(3).url).toBe(`${url.replace("http", "ws")}/api/v1/sessions/3/terminal`);
});

it("a machine is paired with the server that was named, and with none that it is sent on to", async () => {
  const other: string[] = [];
  const elsewhere = createServer((req, res) => (other.push(req.url!), res.end("{}")));
  await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
  const there = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/api/v1/runner/pair`;
  const { url } = await start((res) => res.writeHead(307, { location: there }).end());
  await expect(new TjorchClient({ url }).pairRunner("AAAA-BBBB")).rejects.toThrow(`${url} sends this on to ${there}; if that is the right server, name its address yourself`);
  elsewhere.close();
  expect(other).toEqual([]);
});

it("a stream of events goes on where it was when its connection breaks, also before the first event", async () => {
  const { url, asked } = await start((res, _, n) => {
    if (n === 1) stream(res), setTimeout(() => res.destroy(), 20);
    if (n === 2) refuse(res, 500, "error"); // it is just starting again
    if (n === 3) stream(res, 11, 12), setTimeout(() => res.destroy(), 20);
    if (n === 4) stream(res, 13);
  });
  const seen: number[] = [];
  const alive: boolean[] = [];
  for await (const event of new TjorchClient({ url }).followEvents(undefined, undefined, (connected) => connected !== alive.at(-1) && alive.push(connected))) if (seen.push(event.id) === 3) break;
  expect(seen).toEqual([11, 12, 13]);
  expect(alive).toEqual([true, false, true, false, true]);
  expect(asked).toEqual(["/api/v1/events", "/api/v1/events?after=10", "/api/v1/events?after=10", "/api/v1/events?after=12"]);
});

it("a stream of output says that it is there before anything was printed", async () => {
  const { url } = await start((res) => stream(res));
  const over = new AbortController();
  const said: boolean[] = [];
  const printed = new TjorchClient({ url }).followOutput(1, 0, over.signal, (connected) => (said.push(connected), over.abort()));
  await expect(printed.next()).rejects.toThrow();
  expect(said).toEqual([true]);
});

it("a stream is refused with the reason: when it begins, and when the server says so later", async () => {
  const { url } = await start((res, _, n) => (n === 2 ? (stream(res, 11), setTimeout(() => res.destroy(), 20)) : refuse(res, 409, "cursor_ahead")));
  const client = new TjorchClient({ url });
  await expect(client.followEvents(99).next()).rejects.toMatchObject({ code: "cursor_ahead" });
  const events = client.followEvents(10);
  expect((await events.next()).value).toMatchObject({ id: 11 });
  await expect(events.next()).rejects.toMatchObject({ code: "cursor_ahead" });
});

it("a stream that nobody can reach at first is not waited for, and one is ended by its signal", async () => {
  await expect(new TjorchClient({ url: "http://127.0.0.1:9" }).followEvents().next()).rejects.toMatchObject({ code: "unreachable" });
  const { url } = await start((res) => stream(res, 11));
  const stop = new AbortController();
  const events = new TjorchClient({ url }).followEvents(undefined, stop.signal);
  await events.next();
  setTimeout(() => stop.abort(), 20);
  await expect(events.next()).rejects.toMatchObject({ name: "AbortError" });
});

it("a connection that has died without a word is noticed and replaced", async () => {
  vi.useFakeTimers();
  const asked: string[] = [];
  const text = new TextEncoder();
  const silent = ((input: string, { signal }: RequestInit) => {
    asked.push(input);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(text.encode(asked.length === 1 ? ": connected\nid: 4\n\n" : 'id: 5\ndata: {"id":5}\n\n'));
        signal!.addEventListener("abort", () => controller.error(signal!.reason));
      },
    });
    return Promise.resolve(new Response(body));
  }) as typeof fetch;
  const next = new TjorchClient({ url: "http://t", fetch: silent }).followEvents().next();
  await vi.advanceTimersByTimeAsync(70_000);
  expect((await next).value).toEqual({ id: 5 });
  expect(asked).toEqual(["http://t/api/v1/events", "http://t/api/v1/events?after=4"]);
});
