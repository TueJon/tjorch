// The door for runners on other machines: how one is paired over HTTP and let in over a real socket.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TjorchClient } from "@tjorch/client";
import { newKey, PROTOCOL, signed, type End, type FromRunner, type ToRunner } from "@tjorch/core";
import { connectTo, doorOf } from "@tjorch/runner";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running } from "../src/index.js";

let server: Running | undefined;
const open: Array<End<FromRunner>> = [];
afterEach(async () => {
  for (const end of open.splice(0)) end.close("the test is over");
  await server?.close();
  server = undefined;
});

async function start() {
  const directory = mkdtempSync(join(tmpdir(), "tjorch-runners-ws-"));
  server = await serve({ dataDir: mkdtempSync(join(tmpdir(), "tjorch-runners-")), port: 0, person: "jo", login: "password", docks: directoryDocks({ first: directory }), agents: {}, log: () => {} });
  const { url } = server;
  return { url, operator: new TjorchClient({ url, token: server.operatorToken }), nobody: new TjorchClient({ url }) };
}

const key = newKey();
const machine = { id: "far", key: key.public, name: null, host: "far.local", rev: 0, boots: [] };

/** Connects to the door and says who it is, signing for `host`; gives what the server says to that. */
async function connect(url: string, host = doorOf(url).host) {
  const end = await connectTo(doorOf(url).address);
  open.push(end);
  const heard: ToRunner[] = [];
  let closed: string | null = null;
  let next = () => {};
  end.open({ message: (text) => (heard.push(JSON.parse(text) as ToRunner), next()), closed: (why) => ((closed = why), next()) });
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise<void>((resolve) => (next = resolve));
  };
  await until(() => heard.length === 1);
  const { nonce } = heard[0] as { nonce: string };
  end.send({ type: "hello", protocol: PROTOCOL, build: "1.2.3", runner: "far", signature: signed(key, { host, nonce, runner: "far" }), boot: "boot", rev: 0, boots: [], tasks: [] });
  await until(() => heard.length === 2);
  return { answer: heard[1]!, gone: () => until(() => closed !== null).then(() => closed), last: () => heard.at(-1) };
}

describe("a runner on another machine", () => {
  it("is invited by an operator, paired by whoever has the code, and let in with its key", async () => {
    const { url, operator, nobody } = await start();
    const { code, until, address } = await operator.inviteRunner({ name: "laptop" });
    expect(address).toBe(url);
    expect(await nobody.pairRunner(code)).toEqual({ operator: "jo", build: expect.any(String), protocol: PROTOCOL, invitation: { name: "laptop", replaces: null, until }, runner: null });
    expect((await connect(url)).answer).toMatchObject({ type: "refused", why: "unknown" });
    expect(await nobody.pairRunner(code, machine)).toMatchObject({ invitation: null, runner: { id: "far", name: "laptop" } });
    expect((await connect(url, "other.example.com")).answer).toMatchObject({ type: "refused", why: "unknown" });
    const line = await connect(url);
    expect(line.answer).toMatchObject({ type: "welcome", have: 0, open: [] });
    expect((await operator.runners()).runners).toMatchObject([{ name: "here", builtIn: true, connected: true }, { id: "far", name: "laptop", builtIn: false, connected: true }]);
    expect((await operator.revokeRunner("laptop")).runners).toMatchObject([{ name: "here" }, { id: "far", connected: false, revokedAt: expect.any(String) }]);
    expect(await line.gone()).toBe("this runner was revoked at the server");
    expect(line.last()).toMatchObject({ type: "refused", why: "revoked" });
  });

  it("is a matter of operators, and of nobody without a code", async () => {
    const { operator, nobody } = await start();
    for (const refused of [nobody.runners(), nobody.inviteRunner({}), nobody.revokeRunner("here")]) await expect(refused).rejects.toMatchObject({ status: 401 });
    await expect(nobody.pairRunner("AAAA-BBBB")).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/this code is wrong/) });
    await expect(operator.revokeRunner("here")).rejects.toMatchObject({ message: expect.stringMatching(/part of this server/) });
  });

  it("gets no connection through a page of somebody else", async () => {
    const { url } = await start();
    const answer = await new Promise<string>((resolve) => {
      const socket = new WebSocket(doorOf(url).address, { headers: { origin: "https://evil.example.com" } } as unknown as string[]);
      socket.addEventListener("error", () => resolve("refused"));
      socket.addEventListener("open", () => resolve("open"));
    });
    expect(answer).toBe("refused");
  });
});
