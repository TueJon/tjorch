import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { person } from "@tjorch/core";
import { TjorchClient, type TerminalClientMessage, type TerminalServerMessage } from "@tjorch/client";
import { readEntries } from "../../runner/test/helpers.js";
import { EventEmitter } from "node:events";
import WS from "ws";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, Terminals, type Running } from "../src/index.js";

const jo = person("jo");
let server: Running | undefined;
let sockets: WebSocket[] = [];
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

/**
 * A stand-in for an agent CLI with sessions. Headless (`-p`) it names its session, shows the brief it
 * got and runs until the file `go` exists. Opened for a person it echoes what is typed until `exit`.
 */
const FAKE_CLI = `#!/bin/sh
case " $* " in
  *" -p "*)
    brief=$(cat)
    printf '{"type":"system","subtype":"init","session_id":"sess-%s"}\\n' "$TJORCH_TASK"
    printf '{"type":"assistant","message":{"content":[{"type":"text","text":"ARGS %s BRIEF %s"}]}}\\n' "$*" "$(printf '%s' "$brief" | tr '\\n"\\\\' ' ..')"
    while [ ! -e go ]; do sleep 0.02; done ;;
  *)
    echo "interactive $* in $PWD turn-token=\${TJORCH_TOKEN:-none} task=$TJORCH_TASK"
    while read -r line; do
      [ "$line" = exit ] && exit 0
      [ "$line" = flood ] && yes "$(printf %0900d 0)" | head -c 80000000
      [ "$line" = helper ] && { (trap '' HUP TERM; exec sleep 300) & echo "helper=$!"; continue; }
      echo "you said: $line"
    done ;;
esac
`;

async function start({ login = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "tjorch-term-home-"));
  const directory = mkdtempSync(join(tmpdir(), "tjorch-term-ws-"));
  const cli = join(home, "fake-cli");
  writeFileSync(cli, FAKE_CLI);
  chmodSync(cli, 0o755);
  writeFileSync(join(home, "login.mjs"), `export default { name: "login", apiVersion: 2, register(api) { api.identity.register(({ headers }) => (headers["x-login"] ? { kind: "person", id: String(headers["x-login"]) } : null)); } };`);
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: directory }), agents: { fake: { adapter: "claude", command: cli, terminalArgs: ["--fast"] } }, tickMs: 20, run: { killGraceMs: 200 }, log: () => {}, ...(login ? { login: "login", plugins: ["./login.mjs"] } : {}) });
  const api = new TjorchClient({ url: server.url, token: server.operatorToken });
  const { task } = await api.createTask({ goal: "fix it", agent: "fake" });
  const engine = server.engine;
  await until(() => !!engine.currentSession(task.id)?.nativeId, "the session to be named");
  const session = engine.currentSession(task.id)!;

  /** A terminal client: collects what it is sent and can type. */
  const connect = async (token = server!.operatorToken) => {
    const { url, protocols } = new TjorchClient({ url: server!.url, token }).terminal(session.id);
    const socket = new WebSocket(url, protocols);
    sockets.push(socket);
    const messages: TerminalServerMessage[] = [];
    let closed: { code: number; reason: string } | null = null;
    socket.addEventListener("message", (e) => messages.push(JSON.parse(String(e.data)) as TerminalServerMessage));
    socket.addEventListener("close", (e) => (closed = { code: e.code, reason: e.reason }));
    socket.addEventListener("error", () => (closed ??= { code: 0, reason: "refused" }));
    await until(() => messages.length > 0 || closed !== null, "the terminal to answer");
    const send = (message: TerminalClientMessage) => socket.send(JSON.stringify(message));
    const screen = () => messages.map((m) => (m.type === "hello" ? m.replay : m.type === "output" ? m.data : "")).join("");
    return { socket, messages, send, screen, type: (line: string) => send({ type: "input", data: line + "\n" }), closed: () => closed, hello: () => messages[0] as Extract<TerminalServerMessage, { type: "hello" }> };
  };
  const takeOver = async () => {
    await api.takeOver(session.id, "now");
    await until(() => engine.activeWait(task.id)?.kind === "takeover", "the take-over");
  };
  return { server: server!, engine, api, task, session, directory, home, connect, takeOver, go: () => writeFileSync(join(directory, "go"), "") };
}

describe("terminal of a taken-over session", () => {
  it("is refused until the session is taken over, and without the operator token", async () => {
    const { connect, takeOver } = await start();
    const early = await connect();
    await until(() => early.closed() !== null, "the refusal");
    expect(early.closed()).toMatchObject({ code: 4409, reason: "take the session over before opening its terminal" });
    await takeOver();
    const stranger = await connect("wrong-token");
    expect(stranger.closed()).not.toBeNull();
    expect(stranger.messages).toEqual([]);
  });

  it("stops the running turn on take-over now and opens the agent's own session in the directory", async () => {
    const { engine, task, directory, connect, takeOver } = await start();
    await takeOver();
    expect(engine.listTurns(task.id)[0]).toMatchObject({ exit: "stopped" });
    const terminal = await connect();
    expect(terminal.hello()).toMatchObject({ controller: true, running: true });
    // The CLI's resume command, the adapter's terminal arguments, the task's directory, and no turn token.
    await until(() => terminal.screen().includes("interactive"), "the CLI's greeting");
    expect(terminal.screen()).toContain(`interactive --fast --resume sess-${task.id} in ${directory} turn-token=none task=${task.id}`);
    terminal.type("hello there");
    await until(() => terminal.screen().includes("you said: hello there"), "the echo");
    expect(engine.currentSession(task.id)).toMatchObject({ heldBy: "jo", terminal: true });
  });

  it("survives a lost connection and replays the screen on reconnect", async () => {
    const { engine, task, connect, takeOver } = await start();
    await takeOver();
    const first = await connect();
    first.type("before the tunnel");
    await until(() => first.screen().includes("you said: before the tunnel"), "the echo");
    first.socket.close();
    await until(() => first.closed() !== null, "the connection to drop");
    await new Promise((r) => setTimeout(r, 100));
    expect(engine.currentSession(task.id)!.terminal).toBe(true); // the CLI is still running on the server
    const second = await connect();
    expect(second.hello().replay).toContain("you said: before the tunnel");
    expect(second.hello().controller).toBe(true);
    second.type("after the tunnel");
    await until(() => second.screen().includes("you said: after the tunnel"), "typing after the reconnect");
  });

  it("has one controlling client; the others watch until they ask for control", async () => {
    const { connect, takeOver } = await start();
    await takeOver();
    const desk = await connect();
    const phone = await connect();
    expect([desk.hello().controller, phone.hello().controller]).toEqual([true, false]);
    phone.type("from the phone");
    desk.type("from the desk");
    await until(() => phone.screen().includes("you said: from the desk"), "the watcher to see the output");
    expect(desk.screen()).not.toContain("from the phone");
    phone.send({ type: "control" });
    await until(() => desk.messages.some((m) => m.type === "control" && !m.controller), "the desk to lose control");
    expect(phone.messages).toContainEqual({ type: "control", controller: true });
    phone.type("now the phone");
    desk.type("ignored");
    await until(() => desk.screen().includes("you said: now the phone"), "the phone's input");
    expect(desk.screen()).not.toContain("you said: ignored");
  });

  it("never lets the agent continue because a window was closed or the CLI was quit", async () => {
    const { engine, task, connect, takeOver, go } = await start();
    await takeOver();
    go(); // a turn, if one started, would end at once
    const terminal = await connect();
    terminal.type("exit");
    await until(() => terminal.messages.some((m) => m.type === "exit"), "the CLI to end");
    terminal.socket.close();
    await new Promise((r) => setTimeout(r, 200)); // several dispatcher ticks
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.kind).toBe("takeover");
    expect(engine.listTurns(task.id)).toHaveLength(1);
    // Opening the terminal again starts the CLI again on the same session.
    const again = await connect();
    expect(again.hello().running).toBe(true);
    expect(again.hello().replay).toContain("interactive");
  });

  it("ends the terminal on hand-back and gives the note to the agent, which continues the same session", async () => {
    const { engine, api, task, session, home, connect, takeOver, go } = await start();
    await takeOver();
    const terminal = await connect();
    await until(() => terminal.screen().includes("interactive"), "the CLI");
    expect(engine.leftoverMarkers()).toHaveLength(1);
    expect(() => engine.handBack(task.id, "note", jo)).toThrow(/terminal is still running/);
    await expect(api.handBack(session.id, " ")).rejects.toThrow(/with a note/);
    expect(engine.currentSession(task.id)!.terminal).toBe(true); // an empty note ends nothing
    const detail = await api.handBack(session.id, "Rebased by hand. Run the tests, then finish.");
    expect(detail.task.state).toBe("queued");
    expect(engine.currentSession(task.id)!.terminal).toBe(false); // the CLI is gone before the agent may continue
    await until(() => terminal.closed() !== null, "the client to be disconnected");
    await until(() => engine.listTurns(task.id).length === 2 && readEntries(home, engine.listTurns(task.id)[1]!.id).length > 0, "the next turn");
    const turn = engine.listTurns(task.id)[1]!;
    expect(turn).toMatchObject({ mode: "resume", sessionId: session.id });
    const said = readEntries(home, turn.id).map((e) => ("text" in e ? e.text : "")).join("\n");
    expect(said).toContain(`--resume sess-${task.id}`);
    expect(said).toContain("handed it back with this note: Rebased by hand. Run the tests, then finish.");
    go();
  });

  it("does not let a repeated hand-back end the terminal of a later take-over", async () => {
    const { engine, api, task, session, connect, takeOver } = await start();
    await takeOver();
    await connect();
    const first = await api.handBack(session.id, "first hand-back", { requestKey: "hb-1" });
    // The answer got lost on the way. Meanwhile the agent ran on, and the person took over again.
    await until(() => engine.activeTurn(task.id) !== null, "the next turn");
    await takeOver();
    const terminal = await connect();
    await until(() => terminal.screen().includes("interactive"), "the new terminal");
    expect(await api.handBack(session.id, "first hand-back", { requestKey: "hb-1" })).toEqual(first);
    await expect(api.handBack(session.id, "another note", { requestKey: "hb-1" })).rejects.toMatchObject({ status: 409, code: "conflict" });
    await new Promise((r) => setTimeout(r, 150));
    expect(engine.currentSession(task.id)!.terminal).toBe(true);
    expect(engine.activeWait(task.id)!.kind).toBe("takeover");
    expect(terminal.closed()).toBeNull();
  });

  it("ends everything the CLI started, also a helper that ignores the hang-up", async () => {
    const { api, session, connect, takeOver } = await start();
    await takeOver();
    const terminal = await connect();
    await until(() => terminal.screen().includes("interactive"), "the CLI");
    terminal.type("helper");
    await until(() => /helper=\d+/.test(terminal.screen()), "the helper");
    const helper = Number(/helper=(\d+)/.exec(terminal.screen())![1]);
    await api.handBack(session.id, "done");
    await new Promise((r) => setTimeout(r, 100));
    expect(() => process.kill(helper, 0)).toThrow();
  });

  it("lets go of a client that does not read, and does not keep for it what the CLI prints", async () => {
    const { server, session, connect, takeOver } = await start();
    await takeOver();
    const reader = await connect();
    const { url, protocols } = new TjorchClient({ url: server.url, token: server.operatorToken }).terminal(session.id);
    const stuck = new WS(url, protocols);
    let got = 0;
    const closed = new Promise<void>((resolve) => stuck.on("close", () => resolve()));
    stuck.on("message", (data: Buffer) => (got += data.length)).on("error", () => {});
    await new Promise((resolve) => stuck.once("message", resolve));
    stuck.pause();
    reader.type("flood");
    reader.type("after the flood");
    await until(() => reader.screen().includes("you said: after the flood"), "the end of the output", 60_000);
    stuck.resume();
    await closed;
    expect(got).toBeLessThan(40_000_000);
    expect(reader.closed()).toBeNull();
  }, 90_000); // a busy machine needs a while for all that

  it("shows nothing more to somebody who has left the space, and takes nothing from them", async () => {
    const { server, engine, api, task, session, connect, takeOver } = await start({ login: true });
    const { space } = await api.createSpace({ id: "team", title: "Team", dock: engine.getTask(task.id).dock, members: ["kim"] });
    await takeOver();
    await api.handBack(session.id, "it moves");
    await until(() => engine.activeTurn(task.id) !== null, "the next turn");
    await takeOver();
    engine.run("update tasks set space_id = 'team' where id = ?", task.id);
    const desk = await connect();
    const kim = new WS(new TjorchClient({ url: server.url }).terminal(session.id).url, ["tjorch-terminal"], { headers: { "x-login": "kim" } });
    let seen = "";
    const closed = new Promise<number>((resolve) => kim.on("close", resolve));
    kim.on("message", (data: Buffer) => (seen += data.toString()));
    desk.type("for both");
    await until(() => seen.includes("you said: for both"), "the watcher");
    await api.updateSpace("team", { members: ["jo"], revision: space.revision });
    desk.type("for jo alone");
    expect(await closed).toBe(4409);
    await until(() => desk.screen().includes("you said: for jo alone"), "the echo");
    expect(seen).not.toContain("for jo alone");
  });

  it("does not hold up the end of the server when a client does not answer, connected or refused", async () => {
    const { server: running, session, connect, takeOver } = await start();
    const { url, protocols } = new TjorchClient({ url: running.url, token: running.operatorToken }).terminal(session.id);
    /** Shakes hands and says nothing from then on. */
    const mute = () => new Promise<void>((resolve) => {
      const socket = new WS(url, protocols);
      socket.on("error", () => {}).once("open", () => (socket.pause(), resolve()));
    });
    await mute(); // refused: nobody has taken the session over
    await takeOver();
    await connect();
    await mute();
    const began = Date.now();
    await running.close();
    server = undefined;
    expect(Date.now() - began).toBeLessThan(4000);
  });

  it("tells whoever attached from the command line why it ended, also by the exit code", async () => {
    const { server: running, home, task, takeOver } = await start();
    await takeOver();
    const attach = () => {
      const child = spawn(join(import.meta.dirname, "../../cli/bin/tjorch"), ["session", "attach", String(task.id)], { env: { ...process.env, TJORCH_HOME: home, TJORCH_TURN: "" } });
      const said = { text: "" };
      for (const from of [child.stdout, child.stderr]) from.on("data", (data: Buffer) => (said.text += data));
      return { child, said, code: new Promise<number | null>((resolve) => child.once("exit", resolve)) };
    };
    const first = attach();
    await until(() => first.said.text.includes("interactive"), "the terminal");
    first.child.stdin.write("\x1d");
    expect(await first.code).toBe(0);
    expect(first.said.text).toContain(`detached. The agent stays stopped until: tjorch session handback ${task.id}`);
    const second = attach();
    await until(() => second.said.text.includes("interactive"), "the terminal");
    await running.close();
    server = undefined;
    expect(await second.code).toBe(1);
    expect(second.said.text).toContain("tjorch: the server stops; the session stays taken over");
  });

  it("refuses a browser page of another origin", async () => {
    const { server, session, takeOver } = await start();
    await takeOver();
    const { url, protocols } = new TjorchClient({ url: server.url, token: server.operatorToken }).terminal(session.id);
    const outcome = (origin: string) =>
      new Promise<string>((resolve) => {
        const socket = new WS(url, protocols, { origin });
        socket.on("open", () => (socket.close(), resolve("open")));
        socket.on("error", (err) => resolve(err.message));
      });
    expect(await outcome("https://evil.example")).toContain("403");
    expect(await outcome(server.url)).toBe("open");
  });
});

/** A WebSocket as far as the terminals need one. */
function fakeSocket() {
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    sent: [] as Array<Record<string, unknown>>,
    closedWith: null as number | null,
    send(text: string) {
      socket.sent.push(JSON.parse(text));
    },
    close(code = 1000) {
      if (socket.readyState !== 1) return;
      socket.readyState = 3;
      socket.closedWith = code;
      socket.emit("close");
    },
  });
  return socket;
}

describe("terminal lifecycle", () => {
  /** Terminals on a running server's engine, with a command that takes a while to prepare. */
  async function slow() {
    const s = await start();
    await s.takeOver();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const terminals = new Terminals({ engine: s.engine, killGraceMs: 100, command: async () => (await gate, { command: "sh", args: ["-c", "echo ready; cat"], cwd: s.directory, env: {} }) });
    return { ...s, terminals, release };
  }
  const attach = (terminals: Terminals, sessionId: number) => {
    const socket = fakeSocket();
    return { socket, attached: terminals.attach(sessionId, socket as never, { kind: "person", id: "jo" }) };
  };

  it("does not start before the server has cleaned up after its predecessor", async () => {
    const { terminals, session, release } = await slow();
    release();
    const { socket, attached } = attach(terminals, session.id);
    await attached;
    expect(socket.closedWith).toBe(4503);
    expect(terminals.running(session.id)).toBe(false);
  });

  it("gives control to a client that is still there when the one that started the terminal has left", async () => {
    const { terminals, session, release } = await slow();
    terminals.ready();
    const gone = attach(terminals, session.id);
    gone.socket.close(); // the phone went to the background while the CLI was starting
    release();
    await gone.attached;
    const here = attach(terminals, session.id);
    await here.attached;
    expect(here.socket.sent[0]).toMatchObject({ type: "hello", controller: true, running: true });
    await terminals.closeAll();
  });

  it("starts nothing after shutdown has begun, and waits for a start that was under way", async () => {
    const { terminals, engine, task, session, release } = await slow();
    terminals.ready();
    const pending = attach(terminals, session.id);
    const closing = terminals.closeAll();
    release();
    await closing;
    await pending.attached;
    expect(terminals.running(session.id)).toBe(false);
    expect(engine.currentSession(task.id)!.terminal).toBe(false);
    const late = attach(terminals, session.id);
    await late.attached;
    expect(late.socket.closedWith).toBe(4503);
  });
});
