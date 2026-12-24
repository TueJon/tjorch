import type { IncomingMessage, ServerResponse } from "node:http";
import { API_PREFIX, BODIES, FILE, type Actor, type Body, type Identity, type Schema } from "@tjorch/client";
import { CommandError, type Engine, type Incoming, type Looked, type Scouted, type ToLookAt } from "@tjorch/core";
import { asJson, mediaTypeOf, readBody, send, STATUS } from "@tjorch/runner";
import type { AllowedHosts } from "./hosts.js";
import type { Authentication } from "./identity.js";
import { wantsStream } from "./stream.js";

export interface Request<B = unknown> {
  params: Record<string, string>;
  query: URLSearchParams;
  /** Fits the schema of the route in `BODIES`. */
  body: B;
  /** The body as it was sent, for a signature. */
  text: string;
  /** What was sent to a route that takes a file. */
  file: { name: string; mediaType: string; content: Incoming } | null;
  /** Who asks: verified by the server, never claimed by the caller. Where nobody has to be known it may be `NOBODY`. */
  by: Actor;
  /** The same with name and rights; null for `NOBODY`. */
  identity: Identity | null;
  /** The login of the browser, if it has one. */
  login: string | null;
  /** What the machine says about the directories the route wanted to have looked at. */
  looked: Looked;
  /** What the machines have said, if the write takes something from one to another. */
  scouted: Scouted | null;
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
  /** What the body has to be; null for a webhook, which reads `text`. */
  body: Schema | null;
  handler: (request: Request<never>) => unknown;
  /**
   * A write with effects outside the database (ending a terminal, running a probe). It cannot be one
   * transaction with its receipt, so its handler sees to it itself that a repeated request has no
   * second effect.
   */
  external?: boolean;
  /** The directories a write names. They are looked at before it begins, because its transaction waits for nothing. */
  look?: (request: Request<never>) => ToLookAt;
  /** The same for a write that may take something to another machine; null if it does not. */
  scout?: (request: Request<never>) => Promise<Scouted> | null;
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

/** Finds the route of a request, the caller and the body, and turns results and errors into responses. */
export class Router {
  private readonly routes: Route[] = [];

  /** `full` says why no new files are taken, or null; `look` asks the machine the directories are on. */
  constructor(private readonly engine: Engine, private readonly authentication: Authentication, private readonly allowed: AllowedHosts, private readonly full: () => string | null, private readonly look: (what: ToLookAt) => Promise<Looked>) {}

  /** `:id` stands for a number, `:name` for a word or the id of a space. The first route that matches is taken. */
  add<M extends string, P extends string>(method: M, path: P, handler: (request: Request<Body<`${M} ${P}`>>) => unknown, options: Omit<Route, "method" | "pattern" | "keys" | "handler" | "body" | "look" | "scout"> & { look?: (request: Request<Body<`${M} ${P}`>>) => ToLookAt; scout?: (request: Request<Body<`${M} ${P}`>>) => Promise<Scouted> | null } = {}): void {
    const keys: string[] = [];
    const pattern = new RegExp(`^${API_PREFIX}${path.replace(/:(\w+)/g, (_, key: string) => (keys.push(key), key === "name" ? "([a-z0-9_-]+)" : "(\\d+)"))}$`);
    const body = (BODIES as Record<string, Schema>)[`${method} ${path}`] ?? null;
    if (method !== "GET" && !options.webhook && !body) throw new Error(`nothing says what the body of ${method} ${path} holds`);
    this.routes.push({ method, pattern, keys, body, handler, ...options });
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    let file: Request["file"] = null;
    try {
      const found = this.routes.map((route) => ({ route, match: route.method === req.method ? route.pattern.exec(url.pathname) : null })).find((f) => f.match);
      if (!found) throw new CommandError("not_found", "there is no such route");
      const { route, match } = found;
      const write = req.method !== "GET";
      // A browser sends the cookie of a login with whatever another page makes it do.
      if (write && !route.webhook && !this.allowed.page(req.headers.origin)) throw new CommandError("forbidden", "a page of another site cannot do this");
      const caller = route.webhook ? null : await this.authentication.identify(req);
      const { identity = null, login = null } = caller ?? {};
      if (!identity && !route.webhook && !route.anybody) throw new CommandError("unauthorized", "the server does not know who you are; present the operator token or log in");
      if (route.operator && !identity?.operator) throw new CommandError("forbidden", "only an operator can do this");
      if (identity?.kind === "person") this.engine.spaces.welcome(identity.id);
      if (route.body === FILE) file = await this.receive(req, url);
      const text = write && !file ? (await readBody(req, route.maxBody)).toString("utf8") : "";
      // Whoever sends slowly may have been signed out or removed in between, or while the machine was asked.
      const stillThere = () => {
        if (login && !this.authentication.people.has(login)) throw new CommandError("unauthorized", "you are signed out");
      };
      stillThere();
      const body = route.webhook ? {} : asJson(text);
      const wrong = write && route.body?.check(body, "");
      if (wrong) throw new CommandError("invalid_input", wrong);
      const key = req.headers["idempotency-key"];
      if (write && !route.webhook && (typeof key !== "string" || !key.trim())) throw new CommandError("invalid_input", "every write needs an Idempotency-Key header");
      const request: Request = {
        params: Object.fromEntries(route.keys.map((k, i) => [k, match![i + 1]!])),
        query: url.searchParams,
        body,
        text,
        file,
        by: identity ? { kind: identity.kind, id: identity.id } : NOBODY,
        identity,
        login,
        looked: new Map(),
        scouted: null,
        key: String(key ?? ""),
        fingerprint: `${req.method} ${url.pathname} ${file ? `${url.search} ${file.content.hash}` : JSON.stringify(body)}`,
        req,
        res,
      };
      if (login && wantsStream(req)) res.once("close", this.authentication.people.hold(login, () => res.destroy()));
      if ((route.look || route.scout) && !this.engine.receipt(request.by, request.key, request.fingerprint)) {
        if (route.look) request.looked = await this.look(route.look(request as Request<never>));
        if (route.scout) request.scouted = await route.scout(request as Request<never>);
        stillThere();
      }
      // A write and its receipt are one transaction: a repeat returns the first answer and changes nothing.
      const result = write && !route.external && !route.webhook ? this.engine.once(request.by, request.key, request.fingerprint, () => route.handler(request as Request<never>)) : await route.handler(request as Request<never>);
      if (result !== undefined) send(res, 200, result);
    } catch (err) {
      if (err instanceof CommandError) return send(res, STATUS[err.code], { error: err.message, code: err.code });
      try {
        this.engine.mend(err); // the next request finds nothing in its way
      } catch {
        // the database does not answer now
      }
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    } finally {
      if (file) await this.engine.attachments.discard(file.content);
    }
  }

  /** A file goes to the disk as it arrives; nothing holds the whole of it. */
  private async receive(req: IncomingMessage, url: URL): Promise<Request["file"]> {
    const full = this.full();
    if (full) throw new CommandError("storage_full", full);
    return { name: url.searchParams.get("name") ?? "", mediaType: mediaTypeOf(req), content: await this.engine.attachments.receive(req) };
  }
}
