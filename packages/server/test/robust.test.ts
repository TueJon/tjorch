// The server must not fall over: not because of a request, an odd line of an agent, a lock on the
// database or a plugin that hangs. An exception nobody catches fails the test run by itself.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { person } from "@tjorch/core";
import WS from "ws";
import { TjorchClient } from "@tjorch/client";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";
import { endWith } from "../../core/test/helpers.js";

const jo = person("jo");
let servers: Running[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
const folder = () => mkdtempSync(join(tmpdir(), "tjorch-robust-"));
const script = (body: string) => {
  const file = join(folder(), "agent.sh");
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};

async function start(options: Partial<ServeOptions> = {}, files: Record<string, string> = {}) {
  const home = options.dataDir ?? folder();
  for (const [name, text] of Object.entries(files)) writeFileSync(join(home, name), text);
  const logs: string[] = [];
  const server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: folder() }), agents: {}, tickMs: 20, run: { killGraceMs: 100 }, stopWithinMs: 200, log: (m) => logs.push(m), ...options });
  servers.push(server);
  const api = new TjorchClient({ url: server.url, token: server.operatorToken });
  const create = async (agent: string) => (await api.createTask({ goal: "g", agent, writes: [{ directory: folder() }] })).task.id;
  return { server, api, home, logs, create, engine: server.engine };
}

describe("requests", () => {
  /** What a raw connection gets back for these bytes; the client then breaks the connection. */
  const raw = (url: string, bytes: string) =>
    new Promise<string>((resolve) => {
      const socket = connect(Number(new URL(url).port), "127.0.0.1", () => socket.write(bytes));
      socket.once("data", (data) => (socket.resetAndDestroy(), resolve(data.toString().split("\r\n")[0]!)));
      socket.on("error", () => resolve("broken"));
      socket.on("close", () => resolve("closed"));
    });
  const upgrade = (host: string, path: string, protocol = "tjorch-terminal") =>
    `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: ${protocol}\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`;

  it("that ask for a WebSocket in any odd way are refused, and the server goes on", async () => {
    const { server, api } = await start();
    const { host } = new URL(server.url);
    expect(await raw(server.url, upgrade(host, "//"))).toContain("404");
    expect(await raw(server.url, upgrade("evil.example", "//"))).toContain("403");
    for (let i = 0; i < 5; i++) expect(await raw(server.url, upgrade(host, "/api/v1/sessions/1/terminal"))).toContain("401");
    await sleep(50);
    expect((await api.status()).apiVersion).toBe(1);
  });

  it("that send an invalid frame after login lose their connection, and nobody else does", async () => {
    const { server, api } = await start();
    const { host, port } = new URL(server.url);
    const socket = connect(Number(port), "127.0.0.1", () => socket.write(upgrade(host, "/api/v1/sessions/1/terminal", `tjorch-terminal, token.${server.operatorToken}`)));
    await new Promise<void>((resolve) => socket.once("data", () => (socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff])), resolve())));
    socket.on("error", () => {});
    await new Promise((resolve) => socket.once("close", resolve));
    expect((await api.status()).apiVersion).toBe(1);
  });

  it("reach the server and its terminal under a configured public address, and under no other", async () => {
    const { server } = await start({ publicUrls: ["https://tjorch.example.com"] });
    const { url, protocols } = new TjorchClient({ url: server.url, token: server.operatorToken }).terminal(1);
    const open = (origin: string, host?: string) =>
      new Promise<string>((resolve) => {
        const socket = new WS(url, protocols, { origin, headers: host ? { host } : {} });
        socket.on("open", () => (socket.close(), resolve("open")));
        socket.on("error", (err) => resolve(err.message));
      });
    expect(await open("https://tjorch.example.com")).toBe("open"); // the proxy rewrote the Host
    expect(await open("https://tjorch.example.com", "tjorch.example.com")).toBe("open"); // or passed it on
    expect(await open("https://evil.example")).toContain("403");
    expect(await open("https://tjorch.example.com", "evil.example")).toContain("403");
  });
});

describe("agents and the database", () => {
  it("a lock held by another process ends neither the server nor the running turn", async () => {
    const { api, engine, home, create } = await start({ agents: { a: { adapter: "claude", command: script(`cat >/dev/null; echo '{"type":"system","session_id":"x"}'; sleep 0.3; echo '{"type":"assistant","message":{"id":"m","content":[],"usage":{"input_tokens":7}}}'; echo oops >&2; exit 3`) } } });
    engine.db.exec("pragma busy_timeout = 50");
    const id = await create("a");
    await until(() => engine.currentSession(id)?.nativeId === "x", "the session");
    const other = new DatabaseSync(join(home, "tjorch.db"));
    other.exec("begin immediate");
    await sleep(700); // the agent prints and exits in this time
    expect(engine.getTask(id).state).toBe("running"); // nothing could be written yet
    other.exec("rollback");
    other.close();
    await until(() => engine.getTask(id).state === "waiting", "the turn to be settled after all");
    expect(engine.listTurns(id)[0]).toMatchObject({ exit: "failed", diagnostic: "the agent ended with exit code 3: oops", usage: { inputTokens: 7 } });
    expect((await api.status()).activeTurns).toBe(0);
  });

  it("get only the environment they are meant to get, turn and terminal alike", async () => {
    process.env.MY_BOT_TOKEN = "secret";
    process.env.MY_AGENT_KEY = "wanted";
    const { api, server, engine, create } = await start({
      binDir: "/opt/tjorch/bin",
      passEnv: ["MY_AGENT_*"],
      agents: { a: { adapter: "claude", command: script(`[ "$1" = -p ] && { cat >/dev/null; echo '{"type":"system","session_id":"x"}'; }; echo "PATH=$PATH BOT=$MY_BOT_TOKEN KEY=$MY_AGENT_KEY TURN=$TJORCH_TURN COMMAND=$TJORCH_COMMAND"; [ "$1" = -p ] || sleep 5`), env: { PATH: "/opt/agent/bin:/usr/bin:/bin" } } },
    });
    delete process.env.MY_BOT_TOKEN;
    const id = await create("a");
    await until(() => engine.listTurns(id)[0]?.endedAt != null, "the turn");
    const said = (await api.output(1)).entries.map((e) => ("text" in e ? e.text : "")).join("\n");
    expect(said).toContain("PATH=/opt/tjorch/bin:/opt/agent/bin:/usr/bin:/bin BOT= KEY=wanted TURN=1 COMMAND=/opt/tjorch/bin/tjorch");
    await until(() => engine.activeWait(id)?.kind === "person", "the reminder turn to pass");
    engine.takeOver(id, "now", jo);
    const { url, protocols } = api.terminal(engine.currentSession(id)!.id);
    let screen = "";
    const socket = new WebSocket(url, protocols);
    socket.addEventListener("message", (e) => (screen += e.data));
    await until(() => screen.includes("KEY="), "the terminal");
    delete process.env.MY_AGENT_KEY;
    expect(screen).toContain("PATH=/opt/tjorch/bin:/opt/agent/bin:/usr/bin:/bin BOT= KEY=wanted TURN=");
    expect(screen).not.toContain("TURN=1");
    socket.close();
    void server;
  });

  it("can be taken over after the task was finished and reopened", async () => {
    const { api, engine, create } = await start({ agents: { a: { adapter: "claude", command: script(`case " $* " in *" -p "*) cat >/dev/null; echo '{"type":"system","session_id":"x"}'; sleep 0.2;; *) echo "hello again"; sleep 5;; esac`) } } });
    const id = await create("a");
    await until(() => engine.activeTurn(id) !== null, "the turn");
    engine.run("update turns set ending = ? where task_id = ?", JSON.stringify({ kind: "done", result: "r" }), id);
    await until(() => engine.getTask(id).state === "done", "the end");
    engine.tx(() => (engine.reopen(id, "one more", jo), engine.takeOver(id, "now", jo)));
    const { url, protocols } = api.terminal(engine.currentSession(id)!.id);
    let screen = "";
    const socket = new WebSocket(url, protocols);
    socket.addEventListener("message", (e) => (screen += e.data));
    await until(() => screen.includes("hello again"), "the terminal");
    socket.close();
  });
});

describe("one server per data directory", () => {
  it("is a lock of the operating system: a file left behind by a dead server does not block the start", async () => {
    const home = folder();
    const server = join(import.meta.dirname, "../dist/index.js");
    const dies = `import(${JSON.stringify(server)}).then(async (m) => { await m.serve({ dataDir: ${JSON.stringify(home)}, port: 0, person: "jo", holdSeconds: 0, agents: {}, log() {} }); process.kill(process.pid, "SIGKILL"); })`;
    expect(spawnSync(process.execPath, ["--no-warnings", "-e", dies], { timeout: 10_000 }).signal).toBe("SIGKILL");
    await start({ dataDir: home });
    await expect(start({ dataDir: home })).rejects.toThrow(/already running/);
  });
});

describe("plugins", () => {
  const plugin = (body: string) => `export default { name: "p", apiVersion: 2, register(api) { ${body} } };`;
  const decision = async (s: Awaited<ReturnType<typeof start>>, question: string) => {
    const task = s.engine.createTask({ goal: question, agent: "a", writes: [{ directory: folder() }] }, jo);
    const claim = s.engine.claim(task.id, { adapter: "generic", account: "acc", cwd: "/" })!;
    endWith(s.engine, claim.turn.id, { kind: "ask", decision: { title: question, background: "Why now." }, notes: "n" });
    s.engine.endTurn(claim.turn.id, { exit: "ok" });
    return task.id;
  };

  it("that cannot handle one event get the later ones all the same, and a person can see what was set aside", async () => {
    const heard: string[] = ((globalThis as Record<string, unknown>).heard = []);
    const s = await start({ plugins: ["./p.mjs"], pluginRetryMs: 10, maxParallel: 0 }, { "p.mjs": plugin(`api.onEvent((e) => { if (e.kind !== "decision.asked") return; if (e.payload.decision.title === "first?") throw new Error("cannot send this one"); globalThis.heard.push(e.payload.decision.title); });`) });
    await decision(s, "first?");
    await decision(s, "second?");
    await until(() => heard.includes("second?"), "the event after the one that fails");
    expect(s.engine.events({ limit: 1000 }).filter((e) => e.kind === "plugin.failed")).toMatchObject([{ payload: { plugin: "p", error: "Error: cannot send this one" } }]);
  });

  it("added later hear what happens from then on, not the whole past", async () => {
    const heard: string[] = ((globalThis as Record<string, unknown>).heard2 = []);
    const first = await start({ maxParallel: 0 });
    await decision(first, "long ago?");
    await first.server.close();
    servers = [];
    const s = await start({ dataDir: first.home, plugins: ["./p.mjs"], maxParallel: 0 }, { "p.mjs": plugin(`api.onEvent((e) => { if (e.kind === "decision.asked") globalThis.heard2.push(e.payload.decision.title); });`) });
    await decision(s, "now?");
    await until(() => heard.length > 0, "the new question");
    expect(heard).toEqual(["now?"]);
  });

  it("start the automations that listen to their events, and no other plugin can be listened to", async () => {
    const s = await start({ plugins: ["./p.mjs"], maxParallel: 0, agents: { a: { command: "true" } } }, { "p.mjs": plugin(`api.onEvent((e) => { if (e.kind === "automation.changed") api.automations.event("push", { key: "7", payload: { branch: "main" }, spaces: "*" }); });`) });
    await expect(s.api.createAutomation({ goal: "g", event: "q:push", writes: [] })).rejects.toThrow('there is no plugin "q" here that could send the event "q:push"; there are: p');
    const { automation } = await s.api.createAutomation({ goal: "g", event: "p:push", writes: [] });
    await s.api.setAutomationEnabled(automation.id, true); // the plugin hears of a second change and says the same again
    await until(() => s.engine.listTasks().length > 0, "the task");
    await sleep(100);
    expect(s.engine.listTasks()).toMatchObject([{ automationId: automation.id, goal: expect.stringContaining('"branch": "main"') }]);
  });

  it("that hang keep the server neither from working nor from stopping", async () => {
    const s = await start({ plugins: ["./p.mjs"], maxParallel: 0 }, { "p.mjs": plugin(`api.checks.register("c", { spaces: "*", poll: () => new Promise(() => {}) }); api.onEvent(() => new Promise(() => {}));`) });
    const task = s.engine.createTask({ goal: "g", agent: "a", writes: [{ directory: folder() }] }, jo);
    const claim = s.engine.claim(task.id, { adapter: "generic", account: "acc", cwd: "/" })!;
    endWith(s.engine, claim.turn.id, { kind: "wait", reason: "r", check: { name: "p:c" }, until: "2099-01-01T00:00:00Z", notes: "n" });
    s.engine.endTurn(claim.turn.id, { exit: "ok" });
    await sleep(60);
    expect((await s.api.status()).checks).toContain("p:c");
    const began = Date.now();
    await s.server.close();
    servers = [];
    expect(Date.now() - began).toBeLessThan(2000);
    expect(s.logs.at(-1)).toContain("stopping anyway");
  });
});

describe("the event stream", () => {
  it("starts now when no cursor is given, and does not block other requests when it starts from the beginning", async () => {
    const { api, engine, server } = await start();
    engine.tx(() => {
      for (let i = 0; i < 60_000; i++) engine.run("insert into events (actor, kind, payload, at) values ('a', 'old', ?, 't')", `{"x":"${"n".repeat(300)}"}`);
    });
    const abort = new AbortController();
    const response = await fetch(`${server.url}/api/v1/events?after=0`, { headers: { authorization: `Bearer ${server.operatorToken}`, accept: "text/event-stream" }, signal: abort.signal });
    // Nobody reads this stream. The server must neither push everything into memory nor stand still.
    const slowest = await (async () => {
      let worst = 0;
      for (let i = 0; i < 10; i++) {
        const began = performance.now();
        await api.status();
        worst = Math.max(worst, performance.now() - began);
      }
      return worst;
    })();
    expect(slowest).toBeLessThan(250);
    abort.abort();
    void response;
    const seen: string[] = [];
    const stop = new AbortController();
    const following = (async () => {
      try {
        for await (const event of api.followEvents(undefined, stop.signal)) seen.push(event.kind);
      } catch {
        // aborted below
      }
    })();
    await sleep(100);
    engine.tx(() => engine.emit(null, null, jo, "new", {}));
    await until(() => seen.length > 0, "the new event");
    expect(seen).toEqual(["new"]);
    stop.abort();
    await following;
  });
});
