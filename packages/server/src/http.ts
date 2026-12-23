import type { IncomingMessage, ServerResponse } from "node:http";
import { API_PREFIX, type Actor, type ErrorCode, type Identity } from "@tjorch/client";
import { CommandError, type Engine } from "@tjorch/core";
import type { AllowedHosts } from "./hosts.js";
import type { Authentication } from "./identity.js";

export interface Request {
  params: Record<string, string>;
  query: URLSearchParams;
  // Checked where it is used: the commands of the engine refuse what they cannot take.
  body: any;
  /** The body as it was sent, for a signature. */
  text: string;
  /** Who asks: verified by the server, never claimed by the caller. Where nobody has to be known it may be `NOBODY`. */
  by: Actor;
  /** The same with name and rights; null for `NOBODY` and for agents. */
  identity: Identity | null;
  /** The login of the browser, if it has one. */
  login: string | null;
  /** What a running agent presented; for its routes only. */
  turn: { id: number; token: string };
  /** The request key and what identifies the request, for writes. */
  key: string;
  fingerprint: string;
  req: IncomingMessage;
  res: ServerResponse;
}

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: (request: Request) => unknown;
  /** Called by a running agent, which presents its turn, instead of by a person or service. */
  agent?: boolean;
  /**
   * A write with effects outside the database (ending a terminal, running a probe). It cannot be one
   * transaction with its receipt, so its handler sees to it itself that a repeated request has no
   * second effect.
   */
  external?: boolean;
  /** For somebody who is not logged in, too: logging in itself. Everything else holds as for any other route. */
  anybody?: boolean;
  /**
   * Called by another service, by its own rules: nobody is identified, no page or request key is asked for,
   * and `text` is all there is of the body. The handler itself finds out whether the caller may, and what a repeat does.
   */
  webhook?: boolean;
  /** Only for operators. */
  operator?: boolean;
  /** Largest body in bytes. Default 1 MB. */
  maxBody?: number;
}

/** Somebody who is not known. A person without a name is a member of no space, so whatever forgets to ask shows them nothing. */
const NOBODY: Actor = { kind: "person", id: "" };

const STATUS: Record<ErrorCode, number> = { invalid_input: 400, unauthorized: 401, forbidden: 403, not_found: 404, invalid_state: 409, conflict: 409, unfinished_children: 409 };

/** Finds the route of a request, the caller and the body, and turns results and errors into responses. */
export class Router {
  private readonly routes: Route[] = [];

  constructor(private readonly engine: Engine, private readonly authentication: Authentication, private readonly allowed: AllowedHosts) {}

  /** `:id` stands for a number, `:command` for a word, `:name` for a word or the id of a space. The first route that matches is taken. */
  add(method: string, path: string, handler: Route["handler"], options: Omit<Route, "method" | "pattern" | "keys" | "handler"> = {}): void {
    const keys: string[] = [];
    const pattern = new RegExp(`^${API_PREFIX}${path.replace(/:(\w+)/g, (_, key: string) => (keys.push(key), ({ command: "([a-z-]+)", name: "([a-z0-9_-]+)" })[key] ?? "(\\d+)"))}$`);
    this.routes.push({ method, pattern, keys, handler, ...options });
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const found = this.routes.map((route) => ({ route, match: route.method === req.method ? route.pattern.exec(url.pathname) : null })).find((f) => f.match);
      if (!found) throw new CommandError("not_found", "there is no such route");
      const { route, match } = found;
      const write = req.method !== "GET";
      // A browser sends the cookie of a login with whatever another page makes it do.
      if (write && !route.webhook && !this.allowed.page(req.headers.origin)) throw new CommandError("forbidden", "a page of another site cannot do this");
      const caller = route.agent || route.webhook ? null : await this.authentication.identify(req);
      const { identity = null, login = null } = caller ?? {};
      if (!identity && !route.agent && !route.webhook && !route.anybody) throw new CommandError("unauthorized", "the server does not know who you are; present the operator token or log in");
      if (route.operator && !identity?.operator) throw new CommandError("forbidden", "only an operator can do this");
      if (identity?.kind === "person") this.engine.spaces.own(identity.id); // everybody has a space of their own from the first login
      const turn = route.agent ? turnOf(req) : { id: 0, token: "" };
      if (route.agent) this.engine.authorizeTurn(turn.id, turn.token);
      const text = write ? await readText(req, route.maxBody ?? 1_000_000) : "";
      // Whoever sends slowly may have been signed out or removed in between.
      if (login && !this.authentication.people.has(login)) throw new CommandError("unauthorized", "you are signed out");
      const body = route.webhook ? {} : asJson(text);
      const key = req.headers["idempotency-key"];
      if (write && !route.webhook && (typeof key !== "string" || !key.trim())) throw new CommandError("invalid_input", "every write needs an Idempotency-Key header");
      const request: Request = {
        params: Object.fromEntries(route.keys.map((k, i) => [k, match![i + 1]!])),
        query: url.searchParams,
        body,
        text,
        by: identity ? { kind: identity.kind, id: identity.id } : route.agent ? { kind: "agent", id: `turn ${turn.id}` } : NOBODY,
        identity,
        login,
        turn,
        key: String(key ?? ""),
        fingerprint: `${req.method} ${url.pathname} ${JSON.stringify(body)}`,
        req,
        res,
      };
      if (login && wantsStream(req)) res.once("close", this.authentication.people.hold(login, () => res.destroy()));
      // A write and its receipt are one transaction: a repeat returns the first answer and changes nothing.
      const result = write && !route.external && !route.webhook ? this.engine.once(request.by, request.key, request.fingerprint, () => route.handler(request)) : await route.handler(request);
      if (result !== undefined) send(res, 200, result);
    } catch (err) {
      if (err instanceof CommandError) return send(res, STATUS[err.code], { error: err.message, code: err.code });
      try {
        this.engine.mend(err); // the next request finds nothing in its way
      } catch {
        // the database does not answer now
      }
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

export function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return void res.destroy(); // a stream had begun; the client connects again
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
}

/** The turn an agent says it is working in. */
function turnOf(req: IncomingMessage): Request["turn"] {
  const [, id, token] = /^Turn (\d+)\.(.+)$/.exec(req.headers.authorization ?? "") ?? [];
  if (!id || !token) throw new CommandError("unauthorized", "a running agent presents its turn as `Authorization: Turn <id>.<token>`");
  return { id: Number(id), token };
}

async function readText(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new CommandError("invalid_input", `the request body is larger than ${max / 1000} kB`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function asJson(text: string): any {
  let body: unknown = {};
  try {
    if (text) body = JSON.parse(text);
  } catch {
    throw new CommandError("invalid_input", "the body is not valid JSON");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new CommandError("invalid_input", "the request body must be a JSON object");
  return body;
}

export const wantsStream = (req: IncomingMessage): boolean => (req.headers.accept ?? "").includes("text/event-stream");

/** A stream of server-sent events with a heartbeat, so that proxies and phones keep it open. */
export function openStream({ req, res }: Pick<Request, "req" | "res">) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
  res.write(": connected\n\n");
  const cleanups: Array<() => void> = [];
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 25_000);
  heartbeat.unref();
  req.on("close", () => {
    clearInterval(heartbeat);
    cleanups.forEach((fn) => fn());
  });
  return {
    send: (data: unknown, id: number) => void res.write(`id: ${id}\ndata: ${JSON.stringify(data)}\n\n`),
    open: () => !res.destroyed && !res.writableEnded,
    /** Resolves when the client has taken what was sent so far, or is gone; never in the same moment. */
    drained: () => new Promise<void>((resolve) => {
      if (!res.writableNeedDrain || res.destroyed) return void setImmediate(resolve);
      const done = () => (res.off("drain", done), res.off("close", done), resolve());
      res.on("drain", done).on("close", done);
    }),
    end: () => void res.end("event: end\ndata: {}\n\n"),
    onClose: (fn: () => void) => void cleanups.push(fn),
  };
}
