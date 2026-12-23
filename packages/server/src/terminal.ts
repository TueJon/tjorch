import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import pty, { type IPty } from "node-pty";
import { WebSocketServer, type WebSocket } from "ws";
import { API_PREFIX, type Identity, type TerminalClientMessage, type TerminalServerMessage } from "@tjorch/client";
import { CommandError, MARKER, insist, newMarker, untilStored, type Argv, type Engine } from "@tjorch/core";
import { asUser, endMarked, expendable, insistEnded, signalMarked } from "@tjorch/runner";
import type { AllowedHosts } from "./hosts.js";
import type { Authentication } from "./identity.js";
import { socketStream, type Stream } from "./stream.js";

export interface TerminalsOptions {
  engine: Engine;
  /** The command line that opens a task's session for a person; comes from the adapter and the dock. */
  command: (taskId: number) => Promise<Argv & { user?: string | null }>;
  /** Output kept for clients that connect later. Default 256 KB. */
  replayBytes?: number;
  /** Time between asking the CLI to end and killing it. Default 3000 ms. */
  killGraceMs?: number;
  log?: (message: string) => void;
}

interface Terminal {
  process: IPty | null;
  /** The end of everything the terminal has printed, replayed to a client that connects. */
  replay: string;
  /** Connected clients, each with the way to it and whether it may control the terminal right now. */
  clients: Map<WebSocket, { stream: Stream; holds: () => boolean }>;
  controller: WebSocket | null;
  cols: number;
  rows: number;
  /** Marks the processes of the terminal, and says whose they are. */
  marker: string;
  exited: Promise<void>;
  /** It is being ended here, so its clients hear why instead of that the CLI is gone. */
  ending: boolean;
}

/**
 * The terminals of taken-over sessions. A terminal is a PTY that belongs to the server, not to a
 * connection: it starts when the first client connects after a take-over and runs until the CLI
 * exits or the session is handed back. Clients come and go (phones drop a connection within
 * seconds in the background); each one gets the screen so far and then the live output. One client
 * at a time controls the terminal; the others watch.
 */
export class Terminals {
  private terminals = new Map<number, Terminal>();
  private starting = new Map<number, Promise<Terminal>>();
  /** Terminals start only between `ready` and `closeAll`. */
  private accepting = false;

  constructor(private readonly options: TerminalsOptions) {}

  /**
   * Allows terminals to start. Called once the server has ended the processes a predecessor left
   * behind; a terminal started before that could be mistaken for one of them.
   */
  ready(): void {
    this.accepting = true;
  }

  /**
   * Connects a client to the terminal of a session, starting the CLI if it is not running. Only the
   * person who holds the session can control it; anybody else in the space watches. Both are looked up with every
   * message, so a client that is left open types nothing after the session has changed hands, and sees nothing after leaving the space.
   */
  async attach(sessionId: number, socket: WebSocket, identity: Identity): Promise<void> {
    const { engine } = this.options;
    const space = () => engine.getTask(engine.getSession(sessionId).taskId).space;
    const sees = () => engine.spaces.sees(identity, space());
    const holds = () => sees() && identity.kind === "person" && engine.getSession(sessionId).heldBy === identity.id;
    // Messages may arrive while the CLI is still starting; they are handled once the terminal exists.
    let terminal: Terminal | undefined;
    const early: TerminalClientMessage[] = [];
    const handle = (message: TerminalClientMessage) => {
      if (!terminal) return void (early.length < 1000 && early.push(message));
      if (!holds()) return;
      if (message.type === "control") return this.setController(terminal, socket);
      if (terminal.controller !== socket || !terminal.process) return; // watchers cannot type
      if (message.type === "input" && typeof message.data === "string") terminal.process.write(message.data);
      if (message.type === "resize" && message.cols > 0 && message.rows > 0) {
        terminal.cols = Math.min(Math.floor(message.cols), 500);
        terminal.rows = Math.min(Math.floor(message.rows), 300);
        terminal.process.resize(terminal.cols, terminal.rows);
      }
    };
    const receive = (data: unknown) => {
      if (socket.readyState !== socket.OPEN) return; // it was closed here, for example by signing out, and the other side goes on sending
      try {
        handle(JSON.parse(String(data)) as TerminalClientMessage);
      } catch {
        // not a message of this protocol, or the CLI ended a moment ago
      }
    };
    socket.on("message", receive);
    try {
      engine.spaces.require(identity, "sessions", sessionId);
    } catch (err) {
      return socket.close(4409, (err as Error).message);
    }
    if (!this.accepting) return socket.close(4503, "the server is starting or stopping; try again in a moment");
    try {
      terminal = await this.open(sessionId);
    } catch (err) {
      return socket.close(4409, (err instanceof Error ? err.message : String(err)).slice(0, 120));
    }
    // The client may have gone while the CLI was starting. The terminal runs on; the next client gets it.
    if (socket.readyState !== socket.OPEN) return;
    const t = terminal;
    const stream = socketStream(socket, sees);
    t.clients.set(socket, { stream, holds });
    if (!t.controller && holds()) t.controller = socket;
    say(stream, { type: "hello", replay: t.replay, controller: t.controller === socket, cols: t.cols, rows: t.rows, running: t.process !== null });
    socket.on("close", () => {
      // Losing a client changes nothing for the terminal. It keeps running; control passes on.
      t.clients.delete(socket);
      if (t.controller === socket) this.setController(t, [...t.clients].find(([, client]) => client.holds())?.[0] ?? null);
    });
    early.forEach((message) => receive(JSON.stringify(message)));
  }

  private setController(terminal: Terminal, socket: WebSocket | null): void {
    terminal.controller = socket;
    for (const [client, { stream }] of terminal.clients) say(stream, { type: "control", controller: client === socket });
  }

  /** The running terminal of the session, or a new one. Only a taken-over session has a terminal. */
  private open(sessionId: number): Promise<Terminal> {
    const running = this.terminals.get(sessionId);
    if (running?.process) return Promise.resolve(running);
    let starting = this.starting.get(sessionId);
    if (!starting) {
      starting = this.start(sessionId, running).finally(() => this.starting.delete(sessionId));
      this.starting.set(sessionId, starting);
    }
    return starting;
  }

  private async start(sessionId: number, previous: Terminal | undefined): Promise<Terminal> {
    const { engine } = this.options;
    const session = engine.getSession(sessionId);
    if (engine.currentSession(session.taskId)?.id !== sessionId || engine.activeWait(session.taskId)?.kind !== "takeover") {
      throw new CommandError("invalid_state", "take the session over before opening its terminal");
    }
    if (session.terminal) throw new CommandError("invalid_state", "something the last terminal of this session started is still running; it is being ended");
    const argv = await this.options.command(session.taskId);
    // Preparing the command took time; the server may be stopping, or the session handed back, by now.
    if (!this.accepting || engine.activeWait(session.taskId)?.kind !== "takeover") throw new CommandError("invalid_state", "the session is no longer taken over");
    // Stored before anything is started, so that a crash leaves nothing the next server cannot find.
    const marker = newMarker(argv.user ?? null);
    engine.setTerminal(sessionId, marker);
    const terminal: Terminal = previous ?? { process: null, replay: "", clients: new Map(), controller: null, cols: 120, rows: 40, marker, exited: Promise.resolve(), ending: false };
    let child: IPty;
    try {
      const program = asUser(argv.user ?? null, { ...argv, env: { ...argv.env, [MARKER]: marker } });
      child = pty.spawn(program.command, program.args, { name: "xterm-256color", cwd: program.cwd, env: program.env, cols: terminal.cols, rows: terminal.rows });
      expendable(child.pid);
    } catch (err) {
      await untilStored(`that session ${sessionId} has no terminal could not be stored`, () => engine.setTerminal(sessionId, null), this.options.log);
      throw err;
    }
    terminal.process = child;
    terminal.marker = marker;
    const limit = this.options.replayBytes ?? 256 * 1024;
    // Whoever does not read is let go, and gets the screen again when they come back.
    const broadcast = (message: TerminalServerMessage) => terminal.clients.forEach(({ stream }) => say(stream, message));
    child.onData((data) => {
      terminal.replay = (terminal.replay + data).slice(-limit);
      broadcast({ type: "output", data });
    });
    terminal.exited = new Promise((resolve) =>
      child.onExit(async ({ exitCode }) => {
        // The CLI is gone; whatever it started and left behind goes with it.
        await insistEnded(marker, endMarked, (why) => this.options.log?.(`the terminal of session ${sessionId} has not ended yet: ${why}`));
        terminal.process = null;
        await insist(`the end of the terminal of session ${sessionId} could not be stored`, () => engine.setTerminal(sessionId, null));
        if (!terminal.ending) broadcast({ type: "exit", code: exitCode });
        resolve();
      }),
    );
    this.terminals.set(sessionId, terminal);
    return terminal;
  }

  /** Ends the CLI of a session's terminal and waits until it is gone. Clients are disconnected and told why. */
  async end(sessionId: number, [code, reason]: [number, string] = [1000, "the session was handed back"]): Promise<void> {
    await this.starting.get(sessionId)?.catch(() => {});
    const terminal = this.terminals.get(sessionId);
    if (!terminal) return;
    const child = terminal.process;
    terminal.ending = true;
    if (child) {
      // The PTY's process leads its own session, so the negative pid reaches everything it started.
      const signal = (name: NodeJS.Signals) => {
        if (terminal.marker.includes("@")) void signalMarked(terminal.marker, name); // sudo runs as root and is not ours to end
        try {
          process.kill(-child.pid, name);
        } catch {
          // already gone
        }
      };
      signal("SIGHUP");
      const force = setTimeout(() => signal("SIGKILL"), this.options.killGraceMs ?? 3000);
      await terminal.exited;
      clearTimeout(force);
    }
    for (const client of terminal.clients.keys()) client.close(code, reason);
    this.terminals.delete(sessionId);
  }

  /** Ends every terminal; for shutdown. The sessions stay taken over. */
  async closeAll(): Promise<void> {
    this.accepting = false;
    await Promise.allSettled(this.starting.values());
    await Promise.all([...this.terminals.keys()].map((id) => this.end(id, [1001, "the server stops; the session stays taken over"])));
  }

  /** Whether the CLI of the session's terminal is running. */
  running(sessionId: number): boolean {
    return !!this.terminals.get(sessionId)?.process;
  }
}

const say = (stream: Stream, message: TerminalServerMessage) => stream.send(JSON.stringify(message));

/** Serves `GET /api/v1/sessions/:id/terminal` as a WebSocket with the subprotocol `tjorch-terminal`. */
export function serveTerminals(server: Server, options: { terminals: Terminals; authentication: Authentication; allowed: AllowedHosts }): void {
  // `closeTimeout`: whoever does not answer the end of a connection within a second is cut off; a server that stops would wait for them.
  const settings = { noServer: true, maxPayload: 1_000_000, closeTimeout: 1000 };
  const wss = new WebSocketServer({ ...settings, handleProtocols: (protocols) => (protocols.has("tjorch-terminal") ? "tjorch-terminal" : false) });
  const path = new RegExp(`^${API_PREFIX}/sessions/(\\d+)/terminal$`);
  server.on("upgrade", async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // A connection that breaks is an event, not an exception, but Node ends the process if nobody listens.
    socket.on("error", () => socket.destroy());
    const refuse = (status: string) => void socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`, () => socket.destroy());
    // Only pages the server itself or a configured public address serves may open the socket; clients that are no browser send no Origin.
    if (!options.allowed.host(req.headers.host) || !options.allowed.page(req.headers.origin)) return refuse("403 Forbidden");
    const match = path.exec((req.url ?? "").split("?")[0]!);
    if (!match) return refuse("404 Not Found");
    const caller = await options.authentication.identify(req);
    if (!caller) return refuse("401 Unauthorized");
    if (socket.destroyed) return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => ws.terminate());
      if (caller.login) ws.once("close", options.authentication.people.hold(caller.login, () => ws.close(4401, "you are signed out")));
      options.terminals.attach(Number(match[1]), ws, caller.identity).catch(() => ws.terminate());
    });
  });
}
