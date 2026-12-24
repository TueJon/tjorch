// The connection of a runner to its server: how it comes back, what it believes of what it hears, and the socket below.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { openDb, PROTOCOL, type End, type FromRunner, type ToRunner } from "@tjorch/core";
import { connectTo, LONGEST_FRAME, overSocket, Runner, RunnerRecords, type Launcher, type Pulse } from "../src/index.js";

afterEach(() => void vi.useRealTimers());

/** A runner that can start nothing, and whose server is the test. The clock stands still. */
async function alone() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const nothing = async () => {};
  const launcher = { worktrees: "/worktrees", dock: "", agents: () => [], docks: () => [], users: () => [null], user: () => null, marks: async () => [], tidy: nothing, release: nothing, close: nothing, models: async (agent: string) => [`${agent}-1`] };
  const logs: string[] = [];
  /** Each connection it has opened: what it said there, why it was closed, and what the server says there. */
  const lines: Array<{ sent: FromRunner[]; closed: string[]; say(frame: object | string): Promise<void>; cut(why: string): void }> = [];
  let away: string | null = null;
  const runner = new Runner({
    id: "one",
    records: new RunnerRecords(openDb(":memory:")),
    launcher: launcher as unknown as Launcher,
    places: 2,
    log: (line) => logs.push(line),
    dial: async () => {
      if (away) throw new Error(away);
      const sent: FromRunner[] = [];
      const closed: string[] = [];
      let on: Parameters<End<FromRunner>["open"]>[0];
      const settled = () => new Promise<void>((resolve) => void setImmediate(resolve));
      lines.push({ sent, closed, say: (frame) => (on.message(typeof frame === "string" ? frame : JSON.stringify(frame)), settled()), cut: (why) => on.closed(why) });
      return { send: (message) => void sent.push(message), close: (why) => void (closed.push(why), on.closed(why)), open: (listeners) => void (on = listeners) };
    },
  });
  await runner.start();
  onTestFinished(() => runner.stop(0));
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  await pass(0);
  const texts = { questionTitle: 1, background: 1, effect: 1, taskTitle: 1, resultLine: 1, instructions: 1 };
  const welcome = { type: "welcome", have: 0, open: [], stop: [], texts } satisfies ToRunner;
  return { lines, line: () => lines.at(-1)!, logs, pass, welcome, leave: (why: string | null) => (away = why) };
}
const CHALLENGE = { type: "challenge", protocol: PROTOCOL, build: "1.2.3", nonce: "n" };

describe("the connection of a runner", () => {
  it("answers the greeting of the server with who it is, and says what it has once it is let in", async () => {
    const { line, welcome } = await alone();
    expect(line().sent).toEqual([]);
    await line().say(CHALLENGE);
    expect(line().sent).toEqual([expect.objectContaining({ type: "hello", protocol: PROTOCOL, build: expect.any(String), runner: "one", signature: null })]);
    await line().say(welcome);
    expect(line().sent.slice(1)).toEqual([expect.objectContaining({ type: "record", record: expect.objectContaining({ kind: "machine", places: 2 }) }), { type: "current" }]);
  });

  it("is opened again after a quarter of a second, and ever more rarely down to every 30 seconds while it fails", async () => {
    const { lines, line, logs, pass, welcome, leave } = await alone();
    leave("connect ECONNREFUSED");
    line().cut("the line was cut");
    await pass(3_600_000);
    expect(lines).toHaveLength(1);
    // Once for each reason, however often it is tried.
    expect(logs).toEqual(["no connection to the server: the line was cut", "no connection to the server: connect ECONNREFUSED"]);
    leave(null);
    await pass(30_000);
    expect(lines).toHaveLength(2);
    await line().say(CHALLENGE);
    await line().say(welcome);
    line().cut("the line was cut");
    await pass(250);
    expect(lines).toHaveLength(3);
    expect(logs).toHaveLength(3);
  });

  it("is closed with the words of the server when that refuses the runner, which asks again later", async () => {
    const { lines, line, logs, pass } = await alone();
    for (const wait of [250, 500, 1000]) {
      await line().say(CHALLENGE);
      await line().say({ type: "refused", why: "behind", text: "there are two of it" });
      expect(line().closed).toEqual(["there are two of it"]);
      const before = lines.length;
      await pass(wait - 1);
      expect(lines).toHaveLength(before);
      await pass(1);
      expect(lines).toHaveLength(before + 1);
    }
    expect(logs).toEqual(["no connection to the server: there are two of it"]);
  });

  it("is closed with the reason when the server says what cannot be understood, and nothing of that is done", async () => {
    const { line, pass, welcome } = await alone();
    for (const [frame, why] of [["{", /^a frame is not JSON$/], [{ type: "format" }, /^a frame is of no known type$/], [{ ...welcome, have: "all" }, /^welcome\.have /]] as const) {
      await line().say(CHALLENGE);
      await line().say(frame);
      expect(line().closed).toEqual([expect.stringMatching(why)]);
      expect(line().sent).toHaveLength(1);
      await pass(30_000);
    }
  });

  it("goes on after an order or a question that makes no sense: the order is refused for good, the question is answered with that", async () => {
    const { line, welcome } = await alone();
    await line().say(CHALLENGE);
    await line().say(welcome);
    await line().say({ type: "start", run: "r", agent: "a", purpose: "turn", cwd: 7 });
    expect(line().sent.at(-1)).toMatchObject({ type: "record", record: { kind: "run", run: "r", phase: "ended", outcome: { refused: { lasting: true }, diagnostic: expect.stringMatching(/^could not start: the order\./) } } });
    await line().say({ type: "ask", id: 1, name: "models", body: { agent: ["a"] } });
    expect(line().sent.at(-1)).toEqual({ type: "answer", id: 1, error: { code: null, message: expect.stringMatching(/^the question\.agent /) } });
    await line().say({ type: "ask", id: 2, name: "models", body: { agent: "a" } });
    expect(line().sent.at(-1)).toEqual({ type: "answer", id: 2, ok: ["a-1"] });
    expect(line().closed).toEqual([]);
  });
});

/** The two ends of a line over a real socket; `raw` is the one of the runner as `ws` has it, if the test wants to misuse that. */
async function line({ pulse, raw }: { pulse?: Pulse; raw?: ConstructorParameters<typeof WebSocket>[2] } = {}) {
  const http = createServer((_, res) => void res.writeHead(404).end());
  const sockets = new WebSocketServer({ server: http, maxPayload: LONGEST_FRAME, perMessageDeflate: false });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => (sockets.clients.forEach((socket) => socket.terminate()), void http.close()));
  const address = `ws://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const arrived = new Promise<WebSocket>((resolve) => sockets.once("connection", resolve));
  const server = arrived.then((socket) => {
    const end = overSocket<ToRunner>(socket, pulse);
    end.send(challenge(0)); // before anybody listens at the other side
    return end;
  });
  if (raw) {
    const socket = new WebSocket(address, raw);
    await new Promise((resolve) => socket.once("open", resolve));
    return { server: await server, socket };
  }
  return { runner: await connectTo(address, pulse), server: await server, socket: await arrived };
}
const challenge = (protocol: number, build = ""): ToRunner => ({ type: "challenge", protocol, build, nonce: "" });
/** What one end hears, and why it was closed. */
function heard<Sent>(end: End<Sent>) {
  const messages: string[] = [];
  const closed = new Promise<string>((resolve) => end.open({ message: (text) => void messages.push(text), closed: resolve }));
  return { messages, closed, numbers: () => messages.map((text) => JSON.parse(text).protocol) };
}
const until = async (check: () => boolean) => {
  while (!check()) await new Promise((r) => setTimeout(r, 5));
};

describe("a connection over the network", () => {
  it("brings everything in order, also what came before somebody listened, and up to the longest frame there is", async () => {
    const { runner, server } = await line();
    for (let n = 1; n < 200; n++) server.send(challenge(n));
    server.send(challenge(200, "ü".repeat(LONGEST_FRAME / 2 - 100)));
    await new Promise((r) => setTimeout(r, 50));
    const [there, here] = [heard(runner!), heard(server)];
    runner!.send({ type: "current" });
    await until(() => there.messages.length === 201 && here.messages.length === 1);
    expect(there.numbers()).toEqual(Array.from({ length: 201 }, (_, n) => n));
    expect(here.messages).toEqual(['{"type":"current"}']);
  });

  it("tells the other side why it is closed, as far as that fits, and both hear of it once", async () => {
    const { runner, server } = await line();
    const [there, here] = [heard(runner!), heard(server)];
    const why = "ä".repeat(200);
    server.close(why);
    server.close("again");
    server.send(challenge(1));
    expect(await here.closed).toBe(why);
    expect(await there.closed).toBe("ä".repeat(61));
    runner!.send({ type: "current" }); // to nobody
    expect(there.numbers()).toEqual([0]);
  });

  it("is over when the line is cut, also for one who listens only then", async () => {
    const { runner, server, socket } = await line();
    socket.terminate();
    expect(await heard(runner!).closed).toBe("the line was cut");
    expect(await heard(server).closed).toBe("the line was cut");
  });

  it("is closed by a frame that is too long or no text", async () => {
    const [long, binary] = await Promise.all([line({ raw: {} }), line({ raw: {} })]);
    const [one, other] = [heard(long.server), heard(binary.server)];
    long.socket.on("error", () => {}).send("x".repeat(LONGEST_FRAME + 1));
    binary.socket.send(Buffer.from("{}"));
    expect(await one.closed).toMatch(/payload/i);
    expect(await other.closed).toBe("a frame is not text");
    expect([one.messages, other.messages]).toEqual([[], []]);
  });

  it("is closed when the other side has gone without a word, and stays while it only has nothing to say", async () => {
    const pulse = { pingMs: 20, silentMs: 300 };
    const [gone, quiet] = await Promise.all([line({ pulse, raw: { autoPong: false } }), line({ pulse })]);
    let over = false;
    const kept = heard(quiet.server);
    void kept.closed.then(() => (over = true));
    heard(quiet.runner!);
    expect(await heard(gone.server).closed).toBe("the other side does not answer");
    await new Promise((r) => setTimeout(r, 300));
    expect(over).toBe(false);
  });

  it("does not come about with whoever is no server of it, and says why", async () => {
    const http = createServer((_, res) => void res.writeHead(404).end());
    http.on("upgrade", (_, socket) => void socket.end("HTTP/1.1 404 Not Found\r\n\r\n"));
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const address = `ws://127.0.0.1:${(http.address() as AddressInfo).port}`;
    await expect(connectTo(address)).rejects.toThrow(/404/);
    await new Promise((resolve) => http.close(resolve));
    await expect(connectTo(address)).rejects.toThrow(/ECONNREFUSED/);
  });
});
