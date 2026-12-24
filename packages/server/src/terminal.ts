import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { API_PREFIX, type Identity, type TerminalClientMessage, type TerminalServerMessage } from "@tjorch/client";
import { CommandError, SCREEN, type Engine, type RunOutcome, type Runners, type Screen, type ScreenSize, type Terminals } from "@tjorch/core";
import type { AllowedHosts } from "./hosts.js";
import type { Authentication } from "./identity.js";
import { socketStream, type Stream } from "./stream.js";

export interface TerminalClientsOptions {
  engine: Engine;
  terminals: Terminals;
  runners: Runners;
}

interface Client {
  socket: WebSocket;
  stream: Stream;
  /** Whether it may control the terminal right now. */
  holds(): boolean;
  /** Says how the screen looks, once, and hears what the client has sent before that. */
  greet(): void;
}

/** A terminal, as those who are connected to it see it. */
interface Shown {
  clients: Set<Client>;
  controller: Client | null;
  /** Null until its runner shows it. */
  screen: Screen | null;
  size: ScreenSize;
  /** The end of everything it has printed, for a client that connects. */
  replay: string;
  /** Nothing more comes of it. */
  over: boolean;
}

/** Close codes: the session has no terminal to show; or not now, so try again. */
const REFUSED = 4409;
const LATER = 4503;

/**
 * The people at the terminals of taken-over sessions. A terminal runs where the agent runs, and belongs to no connection: the
 * first client that connects after a take-over opens it, and it goes on until its program ends or the session is handed back.
 * Clients come and go (phones drop a connection within seconds in the background); each one gets the screen so far and then
 * the live output. One client at a time controls the terminal; the others watch.
 */
export class TerminalClients {
  private readonly shown = new Map<number, Shown>();
  private stopping = false;

  constructor(private readonly options: TerminalClientsOptions) {}

  /**
   * Connects a client to the terminal of a session, which is opened if there is none. Only the person who holds the session can
   * control it; anybody else in the space watches. Both are looked up with every message, so a client that is left open types
   * nothing after the session has changed hands, and sees nothing after leaving the space.
   */
  attach(sessionId: number, socket: WebSocket, identity: Identity): void {
    const { engine } = this.options;
    const sees = () => engine.spaces.sees(identity, engine.getTask(engine.getSession(sessionId).taskId).space);
    const holds = () => sees() && identity.kind === "person" && engine.getSession(sessionId).heldBy === identity.id;
    let shown: Shown;
    // Messages may arrive before there is a screen.
    let early: TerminalClientMessage[] | null = [];
    const handle = (message: TerminalClientMessage) => {
      if (early) return void (early.length < 1000 && early.push(message));
      if (shown.over || !holds()) return;
      if (message.type === "control") return this.setController(shown, client);
      if (shown.controller !== client) return; // watchers cannot type
      if (message.type === "input" && typeof message.data === "string") shown.screen?.type(message.data);
      if (message.type === "resize" && message.cols > 0 && message.rows > 0) {
        shown.size = { cols: Math.ceil(Math.min(message.cols, 500)), rows: Math.ceil(Math.min(message.rows, 300)) };
        shown.screen?.resize(shown.size);
      }
    };
    const client: Client = {
      socket,
      stream: socketStream(socket, sees),
      holds,
      greet() {
        if (!early) return;
        const waiting = early;
        early = null;
        try {
          if (!shown.controller && holds()) shown.controller = client;
          say(client, { type: "hello", replay: shown.replay, controller: shown.controller === client, ...shown.size });
          waiting.forEach(handle);
        } catch {
          socket.terminate(); // it cannot be looked up whether they may see it
        }
      },
    };
    socket.on("message", (data: unknown) => {
      if (socket.readyState !== socket.OPEN) return; // it was closed here, for example by signing out, and the other side goes on sending
      try {
        handle(JSON.parse(String(data)) as TerminalClientMessage);
      } catch {
        // not a message of this protocol
      }
    });
    try {
      engine.spaces.require(identity, "sessions", sessionId);
      if (this.stopping) throw new CommandError("busy", "the server is stopping; try again in a moment");
      shown = this.shown.get(sessionId) ?? this.show(sessionId);
    } catch (err) {
      return refuse(client, err);
    }
    shown.clients.add(client);
    socket.on("close", () => {
      // Losing a client changes nothing for the terminal. It goes on; control passes on.
      shown.clients.delete(client);
      if (shown.controller === client) this.setController(shown, [...shown.clients].find((other) => other.holds()) ?? null);
      if (shown.clients.size || shown.over) return;
      this.end(sessionId, shown);
      shown.screen?.close();
    });
    if (shown.screen) client.greet();
  }

  /** Lets everybody go; for shutdown. The sessions stay taken over. */
  closeAll(): void {
    this.stopping = true;
    for (const [sessionId, shown] of this.shown) this.end(sessionId, shown, (client) => close(client, 1001, "the server stops; the session stays taken over"));
  }

  private setController(shown: Shown, controller: Client | null): void {
    shown.controller = controller;
    for (const client of shown.clients) say(client, { type: "control", controller: client === controller });
  }

  /** Opens the terminal of a session, unless it is open, and has its runner show it. */
  private show(sessionId: number): Shown {
    const { terminals, runners } = this.options;
    const { runner, run } = terminals.open(sessionId);
    const shown: Shown = { clients: new Set(), controller: null, screen: null, size: { cols: 120, rows: 40 }, replay: "", over: false };
    this.shown.set(sessionId, shown);
    const end = (tell: (client: Client) => void) => this.end(sessionId, shown, tell);
    const watcher = {
      data(data: string) {
        shown.replay = (shown.replay + data).slice(-SCREEN);
        // Whoever does not read is let go, and gets the screen again when they come back.
        if (shown.screen) for (const client of shown.clients) say(client, { type: "output", data });
      },
      ended: (outcome: RunOutcome | null) => end((client) => told(client, outcome)),
      gone: () => end((client) => close(client, LATER, "the connection to the agent's machine was lost; the terminal goes on there")),
    };
    runners.watch(runner, run, watcher).then(
      (screen) => {
        if (shown.over) return screen.close();
        shown.screen = screen;
        shown.size = { cols: screen.cols, rows: screen.rows };
        for (const client of shown.clients) client.greet();
      },
      (err) => end((client) => refuse(client, err)),
    );
    return shown;
  }

  private end(sessionId: number, shown: Shown, tell?: (client: Client) => void): void {
    if (shown.over) return;
    shown.over = true;
    if (this.shown.get(sessionId) === shown) this.shown.delete(sessionId);
    if (tell) shown.clients.forEach(tell);
  }
}

const say = ({ stream }: Client, message: TerminalServerMessage) => stream.send(JSON.stringify(message));

/** A reason has at most 123 bytes. */
const close = ({ socket }: Client, code: number, reason: string) => socket.close(code, Buffer.from(reason).subarray(0, 120).toString());

const refuse = (client: Client, err: unknown) => close(client, err instanceof CommandError && err.code === "busy" ? LATER : REFUSED, err instanceof Error ? err.message : String(err));

function told(client: Client, outcome: RunOutcome | null): void {
  const why = outcome?.diagnostic ?? "the terminal has ended";
  if (outcome?.exit === "stopped") return close(client, 1000, why);
  if (outcome?.exit !== "ok") return close(client, outcome?.refused?.lasting ? REFUSED : LATER, why);
  client.greet();
  say(client, { type: "exit" });
}

/** Serves `GET /api/v1/sessions/:id/terminal` as a WebSocket with the subprotocol `tjorch-terminal`. */
export function serveTerminals(server: Server, options: { terminals: TerminalClients; authentication: Authentication; allowed: AllowedHosts }): void {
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
      options.terminals.attach(Number(match[1]), ws, caller.identity);
    });
  });
}
