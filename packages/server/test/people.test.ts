// Who did something is what the server verified, never what a caller claims.
import { createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WS from "ws";
import { API_PREFIX, TjorchClient, type TerminalServerMessage } from "@tjorch/client";
import { person } from "@tjorch/core";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running } from "../src/index.js";

let server: Running | undefined;
let sockets: WS[] = [];
afterEach(async () => {
  sockets.forEach((s) => s.close());
  sockets = [];
  await server?.close();
  server = undefined;
});

async function until(check: () => boolean, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const KEY = "key of the login in front";
const sign = (who: string) => `${who}.${createHmac("sha256", KEY).update(who).digest("hex")}`;

/** A login in front of the server, as a company has one: it signs who the caller is into a header. */
const LOGIN = `
import { createHmac } from "node:crypto";
export default {
  name: "login",
  apiVersion: 2,
  register(api) {
    api.identity.register(({ headers }) => {
      const [who, signature] = String(headers["x-login"] ?? "").split(".");
      if (!signature || createHmac("sha256", ${JSON.stringify(KEY)}).update(who).digest("hex") !== signature) return null;
      return who.startsWith("bot-") ? { kind: "service", id: who } : { kind: "person", id: who };
    });
    api.identity.register(() => { throw new Error("this one is broken"); });
    api.identity.register(() => ({ kind: "person", id: { no: "text" } }));
  },
};
`;

async function start() {
  const home = mkdtempSync(join(tmpdir(), "tjorch-people-"));
  const directory = mkdtempSync(join(tmpdir(), "tjorch-people-ws-"));
  writeFileSync(join(home, "login.mjs"), LOGIN);
  const cli = join(home, "cli");
  writeFileSync(cli, `#!/bin/sh\ncase " $* " in *" -p "*) cat >/dev/null; echo '{"type":"system","session_id":"s"}'; sleep 30;; *) echo ready; while read -r l; do echo "said $l"; done;; esac\n`, { mode: 0o755 });
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: directory }), login: "login", plugins: ["./login.mjs"], agents: { a: { adapter: "claude", command: cli } }, tickMs: 20, run: { killGraceMs: 100 }, log: () => {} });
  const { url, engine } = server;
  engine.spaces.create({ title: "team", dock: directory, members: ["kim", "lee"] }, person("jo"));
  /** The client of somebody who came through the login. */
  const as = (who: string, header = sign(who)) => new TjorchClient({ url, fetch: (input, init) => fetch(input, { ...init, headers: { ...(init!.headers as Record<string, string>), "x-login": header } }) });
  const terminal = async (sessionId: number, who: string) => {
    const socket = new WS(`${url.replace("http", "ws")}${API_PREFIX}/sessions/${sessionId}/terminal`, ["tjorch-terminal"], { headers: { "x-login": sign(who) } });
    sockets.push(socket);
    const messages: TerminalServerMessage[] = [];
    socket.on("message", (data) => messages.push(JSON.parse(String(data)) as TerminalServerMessage));
    await until(() => messages.length > 0, `the terminal for ${who}`);
    return { messages, type: (text: string) => socket.send(JSON.stringify({ type: "input", data: `${text}\n` })), control: () => socket.send(JSON.stringify({ type: "control" })), screen: () => messages.map((m) => (m.type === "hello" ? m.replay : m.type === "output" ? m.data : "")).join("") };
  };
  return { engine, url, directory, as, terminal, operator: new TjorchClient({ url, token: server.operatorToken }) };
}

describe("identity", () => {
  it("is the operator for the token, whoever the login signed otherwise, and nobody without either", async () => {
    const { operator, as } = await start();
    expect((await operator.status()).you).toEqual({ kind: "person", id: "jo" });
    expect((await as("kim").status()).you).toEqual({ kind: "person", id: "kim" });
    expect((await as("bot-ci").status()).you).toEqual({ kind: "service", id: "bot-ci" });
    await expect(as("kim", "kim.forged").status()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });

  it("is not taken from a header the caller sets", async () => {
    const { url, directory } = await start();
    const res = await fetch(`${url}${API_PREFIX}/tasks`, { method: "POST", headers: { authorization: `Bearer ${server!.operatorToken}`, "idempotency-key": "k", "x-tjorch-actor": "kim" }, body: JSON.stringify({ goal: "g", agent: "a" }) });
    expect(await res.json()).toMatchObject({ task: { createdBy: { kind: "person", id: "jo" }, person: "jo" } });
  });

  it("decides whom a task works for: its creator, whoever is named, or the operator for a service", async () => {
    const { as, directory } = await start();
    const create = async (who: string, extra: object = {}) => (await as(who).createTask({ goal: "g", agent: "a", space: "team", ...extra })).task;
    expect(await create("kim")).toMatchObject({ person: "kim", createdBy: person("kim") });
    expect(await create("kim", { person: "lee" })).toMatchObject({ person: "lee", createdBy: person("kim") });
    expect(await create("bot-ci")).toMatchObject({ person: "jo", createdBy: { kind: "service", id: "bot-ci" } });
  });
});

describe("a question", () => {
  it("is answered by whom it is addressed to, whoever else is let in", async () => {
    const { engine, as, directory } = await start();
    const { task } = await as("kim").createTask({ goal: "g", agent: "a", space: "team", writes: [] });
    await until(() => engine.activeTurn(task.id) !== null, "the turn");
    const turn = engine.activeTurn(task.id)!;
    engine.run("update turns set ending = ? where id = ?", JSON.stringify({ kind: "ask", decision: { title: "Deploy?", background: "Why now." } }), turn.id);
    engine.endTurn(turn.id, { exit: "ok" });
    const answers = [{ decision: 1, revision: 1, text: "yes" }];
    for (const who of ["lee", "bot-ci"]) await expect(as(who).answer(answers)).rejects.toMatchObject({ status: 403, message: expect.stringContaining("addressed to kim") });
    expect((await as("kim").answer(answers)).results[0]).toMatchObject({ result: "answered" });
  });
});

describe("a taken-over session", () => {
  it("belongs to one person: others watch, only the holder types and hands back", async () => {
    const { engine, as, terminal, directory } = await start();
    const { task } = await as("kim").createTask({ goal: "g", agent: "a", space: "team" });
    await until(() => !!engine.currentSession(task.id)?.nativeId, "the session");
    const { id } = engine.currentSession(task.id)!;
    await expect(as("bot-ci").takeOver(id, "now")).rejects.toMatchObject({ status: 403 });
    await as("kim").takeOver(id, "now");
    await until(() => engine.activeWait(task.id)?.kind === "takeover", "the take-over");
    const lee = await terminal(id, "lee"); // connects first, and still does not control anything
    const kim = await terminal(id, "kim");
    expect(lee.messages[0]).toMatchObject({ type: "hello", controller: false });
    expect(kim.messages[0]).toMatchObject({ type: "hello", controller: true });
    lee.control();
    lee.type("from lee");
    kim.type("from kim");
    await until(() => lee.screen().includes("said from kim"), "what kim typed");
    expect(lee.screen()).not.toContain("from lee");
    await expect(as("lee").handBack(id, "done")).rejects.toMatchObject({ status: 403 });
    // Lee can take it over, but only by naming whom from.
    await expect(as("lee").takeOver(id, "now")).rejects.toThrow(/kim holds the session/);
    await as("lee").takeOver(id, "now", { from: "kim" });
    expect(engine.getSession(id).heldBy).toBe("lee");
    kim.type("still here?"); // a window left open types nothing any more
    lee.control();
    await until(() => lee.messages.some((m) => m.type === "control" && m.controller), "control");
    lee.type("mine now");
    await until(() => kim.screen().includes("said mine now"), "what lee typed");
    expect(kim.screen()).not.toContain("still here?");
    await as("lee").handBack(id, "done by hand");
    expect(engine.getTask(task.id).state).not.toBe("waiting");
  });
});
