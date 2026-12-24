import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { API_PREFIX } from "@tjorch/client";
import type { Runners } from "@tjorch/core";
import { LONGEST_FRAME, overSocket } from "@tjorch/runner";
import type { AllowedHosts } from "./hosts.js";
import type { Authentication } from "./identity.js";
import type { TerminalClients } from "./terminal.js";

const TERMINAL = new RegExp(`^${API_PREFIX}/sessions/(\\d+)/terminal$`);
const RUNNER = `${API_PREFIX}/runner`;

/** `closeTimeout`: whoever does not answer the end of a connection within a second is cut off; a server that stops would wait for them. */
const SETTINGS = { noServer: true, closeTimeout: 1000 };

/** The WebSockets of the server: `/sessions/:id/terminal` for people, with the subprotocol `tjorch-terminal`, and `/runner` for the runners on other machines. */
export function serveSockets(server: Server, options: { terminals: TerminalClients; runners: Runners; authentication: Authentication; allowed: AllowedHosts }): void {
  const { terminals, runners, authentication, allowed } = options;
  const forPeople = new WebSocketServer({ ...SETTINGS, maxPayload: 1_000_000, handleProtocols: (protocols) => (protocols.has("tjorch-terminal") ? "tjorch-terminal" : false) });
  const forRunners = new WebSocketServer({ ...SETTINGS, maxPayload: LONGEST_FRAME, perMessageDeflate: false });
  server.on("upgrade", async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // A connection that breaks is an event, not an exception, but Node ends the process if nobody listens.
    socket.on("error", () => socket.destroy());
    const refuse = (status: string) => void socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`, () => socket.destroy());
    const open = (sockets: WebSocketServer, opened: (ws: WebSocket) => void) => sockets.handleUpgrade(req, socket, head, (ws) => (ws.on("error", () => ws.terminate()), opened(ws)));
    // Only pages the server itself or a configured public address serves may open the socket; clients that are no browser send no Origin.
    if (!allowed.host(req.headers.host) || !allowed.page(req.headers.origin)) return refuse("403 Forbidden");
    const path = (req.url ?? "").split("?")[0]!;
    // A runner says who it is in its first frame, and proves it. A proxy may have changed the name it has called the server by.
    if (path === RUNNER) return open(forRunners, (ws) => runners.accept(overSocket(ws), allowed.hosts));
    const terminal = TERMINAL.exec(path);
    if (!terminal) return refuse("404 Not Found");
    const caller = await authentication.identify(req);
    if (!caller) return refuse("401 Unauthorized");
    if (socket.destroyed) return;
    open(forPeople, (ws) => {
      if (caller.login) ws.once("close", authentication.people.hold(caller.login, () => ws.close(4401, "you are signed out")));
      terminals.attach(Number(terminal[1]), ws, caller.identity);
    });
  });
}
