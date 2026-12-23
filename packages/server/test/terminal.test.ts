import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TjorchClient, type TerminalClientMessage, type TerminalServerMessage } from "@tjorch/client";
import { readEntries } from "@tjorch/core";
import { serve, type Running } from "../src/index.js";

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
    while read -r line; do [ "$line" = exit ] && exit 0; echo "you said: $line"; done ;;
esac
`;

async function start() {
  const home = mkdtempSync(join(tmpdir(), "tjorch-term-home-"));
  const workspace = mkdtempSync(join(tmpdir(), "tjorch-term-ws-"));
  const cli = join(home, "fake-cli");
  writeFileSync(cli, FAKE_CLI);
  chmodSync(cli, 0o755);
  server = await serve({ dataDir: home, port: 0, agents: { fake: { adapter: "claude", command: cli, terminalArgs: ["--fast"] } }, tickMs: 20, run: { killGraceMs: 200 }, log: () => {} });
  const api = new TjorchClient({ url: server.url, token: server.operatorToken, actor: "jo" });
  const { task } = await api.createTask({ goal: "fix it", agent: "fake", workspace });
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
  return { server: server!, engine, api, task, session, workspace, home, connect, takeOver, go: () => writeFileSync(join(workspace, "go"), "") };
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

  it("stops the running turn on take-over now and opens the agent's own session in the workspace", async () => {
    const { engine, task, workspace, connect, takeOver } = await start();
    await takeOver();
    expect(engine.listTurns(task.id)[0]).toMatchObject({ exit: "stopped" });
    const terminal = await connect();
    expect(terminal.hello()).toMatchObject({ controller: true, running: true });
    // The CLI's resume command, the adapter's terminal arguments, the task's directory, and no turn token.
    await until(() => terminal.screen().includes("interactive"), "the CLI's greeting");
    expect(terminal.screen()).toContain(`interactive --fast --resume sess-${task.id} in ${workspace} turn-token=none task=${task.id}`);
    terminal.type("hello there");
    await until(() => terminal.screen().includes("you said: hello there"), "the echo");
    expect(engine.currentSession(task.id)).toMatchObject({ owner: "person:jo", terminal: true });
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
    const pid = engine.leftoverProcesses()[0]!.pid;
    expect(() => engine.handBack(task.id, "note", "jo")).toThrow(/terminal is still running/);
    await expect(api.handBack(session.id, " ")).rejects.toThrow(/with a note/);
    expect(engine.currentSession(task.id)!.terminal).toBe(true); // an empty note ends nothing
    const detail = await api.handBack(session.id, "Rebased by hand. Run the tests, then finish.");
    expect(detail.task.state).toBe("queued");
    expect(() => process.kill(pid, 0)).toThrow(); // the CLI is gone before the agent may continue
    await until(() => terminal.closed() !== null, "the client to be disconnected");
    await until(() => engine.listTurns(task.id).length === 2 && readEntries(home, engine.listTurns(task.id)[1]!.id).length > 0, "the next turn");
    const turn = engine.listTurns(task.id)[1]!;
    expect(turn).toMatchObject({ mode: "resume", sessionId: session.id });
    const said = readEntries(home, turn.id).map((e) => ("text" in e ? e.text : "")).join("\n");
    expect(said).toContain(`--resume sess-${task.id}`);
    expect(said).toContain("handed it back with this note: Rebased by hand. Run the tests, then finish.");
    go();
  });
});
