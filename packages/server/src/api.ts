import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { API_PREFIX, type StatusResponse, type TaskDetail } from "@tjorch/client";
import { CommandError, adapterOf, readEntries, type AgentConfig, type Automations, type Checks, type Dispatcher, type Engine, type Entry, type OutputHub, type TaskEvent, type WorkspaceProvider } from "@tjorch/core";
import type { AllowedHosts } from "./hosts.js";

export interface ApiOptions {
  engine: Engine;
  automations: Automations;
  checks: Checks;
  dispatcher: () => Dispatcher;
  /** Ends the terminal of a session, if one runs. */
  terminals: { end(sessionId: number): Promise<void> };
  hub: OutputHub;
  providers: () => WorkspaceProvider[];
  dataDir: string;
  /** Secret for everything a person or client may do. Agents never get it. */
  operatorToken: string;
  allowed: AllowedHosts;
  agents: Record<string, AgentConfig>;
  defaultAgent?: string;
  plugins: () => string[];
  version: string;
}

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), "../ui");
const UI_FILES: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

interface Context {
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
  actor: string;
  /** The request key and what identifies the request, for writes. */
  key: string;
  request: string;
  req: IncomingMessage;
  res: ServerResponse;
}

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  /** Called by a running agent with its turn token instead of by an operator. */
  agent: boolean;
  /**
   * A write with effects outside the database (ending a terminal, running a probe). It cannot be one
   * transaction with its receipt, so its handler is asynchronous and sees to it itself that a repeated
   * request has no second effect.
   */
  external: boolean;
  handler: (ctx: Context) => unknown;
}

/** Compares secrets without telling by timing how much of one was right. */
export const sameSecret = (a: string, b: string): boolean => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/**
 * The HTTP API, version 1 (the routes are described in `@tjorch/client`). Two kinds of caller:
 * - operators (CLI, UI, apps) present the operator token and may use every route;
 * - a running agent presents its turn token and may only use `/turn/*`.
 */
export function createApi(options: ApiOptions): Server {
  const { engine, automations } = options;
  const startedAt = new Date().toISOString();
  const routes: Route[] = [];
  const route = (method: string, path: string, handler: Route["handler"], extra: Partial<Pick<Route, "agent" | "external">> = {}) => {
    const keys: string[] = [];
    const pattern = new RegExp("^" + API_PREFIX + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), k === "command" ? "([a-z]+)" : "(\\d+)")) + "$");
    routes.push({ method, pattern, keys, handler, agent: false, external: false, ...extra });
  };
  const id = (ctx: Context, key = "id") => Number(ctx.params[key]);

  const detail = (taskId: number): TaskDetail => {
    const task = engine.getTask(taskId);
    return {
      task,
      wait: engine.activeWait(taskId),
      turns: engine.listTurns(taskId),
      children: engine.listTasks({ parentId: taskId }),
      messages: engine.listMessages(taskId),
      session: engine.currentSession(taskId),
      takeOverRequestedBy: engine.pendingTakeOver(taskId),
      usage: engine.subtreeUsage(taskId),
    };
  };
  /** The task whose current session is `sessionId`; an older session of a task is history and cannot be acted on. */
  const sessionTask = (sessionId: number) => {
    const session = engine.getSession(sessionId);
    if (engine.currentSession(session.taskId)?.id !== session.id) throw new CommandError("invalid_state", `session ${sessionId} is no longer the current session of task ${session.taskId}`);
    return engine.getTask(session.taskId);
  };

  route("GET", "/status", (): StatusResponse => ({
    version: options.version,
    apiVersion: 1,
    startedAt,
    activeTurns: options.dispatcher().activeTurns,
    agents: Object.entries(options.agents).map(([name, config]) => ({ name, adapter: config.adapter ?? "generic", account: config.account ?? name, takeOver: !!adapterOf(config)?.terminal })),
    defaultAgent: options.defaultAgent ?? Object.keys(options.agents)[0] ?? null,
    providers: options.providers().map((p) => p.id),
    checks: options.checks.names(),
    plugins: options.plugins(),
  }));

  // ---- tasks
  route("GET", "/tasks", ({ query }) => {
    const number = (key: string) => (query.get(key) ? Number(query.get(key)) : undefined);
    const tasks = engine.listTasks({ state: (query.get("state") as never) ?? undefined, parentId: number("parent"), automationId: number("automation") });
    return { tasks: tasks.map((t) => ({ ...t, wait: t.state === "waiting" ? engine.activeWait(t.id) : null })) };
  });
  route("POST", "/tasks", ({ body, actor }) => {
    const provider = body.provider ?? "directory";
    if (!options.providers().some((p) => p.id === provider)) throw new CommandError("invalid_input", `no workspace provider named "${provider}"; available: ${options.providers().map((p) => p.id).join(", ")}`);
    if (!options.agents[body.agent]) throw new CommandError("invalid_input", `no agent named "${body.agent}"; configured: ${Object.keys(options.agents).join(", ") || "none"}`);
    return detail(engine.createTask({ ...body, automationId: undefined, createdBy: actor }).id);
  });
  route("GET", "/tasks/:id", (ctx) => detail(id(ctx)));
  route("POST", "/tasks/:id/messages", (ctx) => ({ message: engine.message(id(ctx), String(ctx.body.text ?? ""), ctx.actor) }));
  route("POST", "/tasks/:id/:command", (ctx) => {
    switch (ctx.params.command) {
      case "resume":
        engine.resume(id(ctx), ctx.actor);
        break;
      case "stop":
        engine.stop(id(ctx), ctx.actor);
        break;
      case "reopen":
        engine.reopen(id(ctx), String(ctx.body.instructions ?? ""), ctx.actor);
        break;
      case "urgent":
        engine.setUrgent(id(ctx), ctx.body.urgent !== false, ctx.actor);
        break;
      default:
        throw new CommandError("not_found", `unknown task command "${ctx.params.command}"`);
    }
    return detail(id(ctx));
  });
  route("DELETE", "/messages/:id", (ctx) => ({ message: engine.cancelMessage(id(ctx), ctx.actor) }));

  // ---- decisions and waits
  route("GET", "/decisions", () => ({ decisions: engine.openDecisions().map((wait) => ({ wait, task: engine.getTask(wait.taskId) })) }));
  route("POST", "/decisions/answers", ({ body, actor }) => {
    if (!Array.isArray(body.answers) || body.answers.length === 0) throw new CommandError("invalid_input", "answers must be a list with at least one answer");
    return { results: engine.answer(body.answers, actor) };
  });
  route("POST", "/decisions/:id/revise", (ctx) => ({ wait: engine.reviseDecision(id(ctx), ctx.body, ctx.actor) }));
  route("GET", "/waits", () => ({ waits: engine.waitGroups() }));

  // ---- sessions
  route("GET", "/sessions/:id", (ctx) => {
    const session = engine.getSession(id(ctx));
    return { session, task: engine.getTask(session.taskId) };
  });
  route("POST", "/sessions/:id/takeover", (ctx) => {
    const task = sessionTask(id(ctx));
    if (!options.dispatcher().canTakeOver(task)) throw new CommandError("invalid_state", `the agent "${task.agent}" has no session a person could open in a terminal`);
    engine.takeOver(task.id, ctx.body.when === "now" ? "now" : "after_turn", ctx.actor);
    return detail(task.id);
  });
  route(
    "POST",
    "/sessions/:id/handback",
    async (ctx) => {
      // A repeat of a hand-back that already happened must not touch the terminal of a later take-over.
      const seen = engine.receipt<TaskDetail>(ctx.actor, ctx.key, ctx.request);
      if (seen) return seen.result;
      const task = sessionTask(id(ctx));
      const note = String(ctx.body.note ?? "");
      if (engine.activeWait(task.id)?.kind !== "takeover") throw new CommandError("invalid_state", "this task's session is not taken over");
      if (!note.trim()) throw new CommandError("invalid_input", "hand back with a note that says what you did and what comes next");
      // Never two writers on one session: the terminal is gone before the agent may continue.
      await options.terminals.end(id(ctx));
      return engine.once(ctx.actor, ctx.key, ctx.request, () => (engine.handBack(task.id, note, ctx.actor), detail(task.id)));
    },
    { external: true },
  );

  route("GET", "/workspaces", async ({ actor }) => {
    const results = await Promise.all(options.providers().map((p) => p.list(actor).then((list) => ({ list }), (err: Error) => ({ error: { provider: p.id, error: err.message } }))));
    return { workspaces: results.flatMap((r) => ("list" in r ? r.list : [])), errors: results.flatMap((r) => ("error" in r ? [r.error] : [])) };
  });

  // ---- automations
  route("GET", "/automations", () => ({ automations: automations.list() }));
  route("POST", "/automations", ({ body }) => {
    if (!options.agents[body.agent]) throw new CommandError("invalid_input", `no agent named "${body.agent}"; configured: ${Object.keys(options.agents).join(", ") || "none"}`);
    return automations.detail(automations.create(body).id);
  });
  route("GET", "/automations/:id", (ctx) => automations.detail(id(ctx)));
  // A run may start a probe, which takes time. The request key names the run: asking again with the
  // same key returns the run that exists.
  route("POST", "/automations/:id/run", async (ctx) => ({ run: await automations.run(id(ctx), ctx.actor, `manual:${ctx.key}`) }), { external: true });
  route("POST", "/automations/:id/:command", (ctx) => {
    switch (ctx.params.command) {
      case "enable":
      case "disable":
        automations.setEnabled(id(ctx), ctx.params.command === "enable");
        return automations.detail(id(ctx));
      case "update":
        automations.update(id(ctx), ctx.body);
        return automations.detail(id(ctx));
      case "remove":
        automations.remove(id(ctx));
        return { ok: true };
      default:
        throw new CommandError("not_found", `unknown automation command "${ctx.params.command}"`);
    }
  });

  // ---- streams
  route("GET", "/events", (ctx) => {
    const task = ctx.query.get("task") ? Number(ctx.query.get("task")) : undefined;
    const given = ctx.req.headers["last-event-id"] ?? ctx.query.get("after");
    if (!wantsStream(ctx.req)) {
      const after = Number(given ?? 0);
      const events = engine.events({ after, taskId: task, limit: Math.min(Number(ctx.query.get("limit") ?? 500), 2000) });
      return { events, cursor: events.at(-1)?.id ?? after };
    }
    const stream = openStream(ctx);
    // Without a cursor the stream starts now; the past is there for whoever asks for it.
    let cursor = given === null || given === undefined ? engine.lastEventId() : Number(given);
    let pumping = false;
    // Live events only say "there is more"; the log is the single source, so nothing is skipped or
    // doubled. A slow reader is waited for, and other requests get their turn between two batches.
    const pump = async () => {
      if (pumping) return;
      pumping = true;
      try {
        while (stream.open()) {
          const batch = engine.events({ after: cursor, taskId: task, limit: 200 });
          if (!batch.length) break;
          for (const event of batch) stream.send(event, event.id);
          cursor = batch.at(-1)!.id;
          await stream.drained();
        }
      } catch {
        stream.end(); // the client connects again with its cursor
      } finally {
        pumping = false;
      }
    };
    stream.onClose(engine.onEvent(() => void pump()));
    void pump();
    return undefined;
  });
  route("GET", "/turns/:id/output", (ctx) => {
    const turn = engine.getTurn(id(ctx));
    const after = Number(ctx.req.headers["last-event-id"] ?? ctx.query.get("after") ?? 0);
    if (!wantsStream(ctx.req)) return { entries: readEntries(options.dataDir, turn.id, after), running: turn.endedAt === null };
    const stream = openStream(ctx);
    let last = after;
    const push = (entry: Entry) => {
      if (entry.seq <= last) return;
      last = entry.seq;
      stream.send(entry, entry.seq);
    };
    // Subscribe first, then read what is stored: an entry written in between arrives twice and is dropped by its number.
    const live: Entry[] = [];
    let replayed = false;
    stream.onClose(
      options.hub.subscribe(turn.id, (entry) => {
        if (entry === null) return stream.end();
        if (replayed) push(entry);
        else live.push(entry);
      }),
    );
    readEntries(options.dataDir, turn.id, after).forEach(push);
    live.forEach(push);
    replayed = true;
    if (engine.getTurn(turn.id).endedAt !== null) stream.end();
    return undefined;
  });

  // ---- agent routes: all a running turn may do is save a checkpoint, create a child task and choose its next action
  route("POST", "/turn/end", ({ body }) => (engine.endWith(Number(body.turn), String(body.token ?? ""), body.ending), { ok: true }), { agent: true });
  route("POST", "/turn/checkpoint", ({ body }) => (engine.checkpoint(Number(body.turn), String(body.token ?? ""), String(body.notes ?? "")), { ok: true }), { agent: true });
  route("POST", "/turn/tasks", ({ body }) => detail(engine.createChildTask(Number(body.turn), String(body.token ?? ""), body.task ?? {}).id), { agent: true });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://local");
      // A browser page on another site can reach 127.0.0.1; the Host check stops DNS rebinding.
      if (!options.allowed.host(req.headers.host)) return send(res, 403, { error: "host not allowed" });
      // The UI itself is static and holds no data; everything it shows comes from the API below.
      const ui = req.method === "GET" ? UI_FILES[url.pathname] : undefined;
      if (ui) {
        res.writeHead(200, { "content-type": ui[1], "cache-control": "no-cache", "content-security-policy": "default-src 'self'; frame-ancestors 'none'", "x-content-type-options": "nosniff" });
        return void createReadStream(join(UI_DIR, ui[0])).on("error", () => res.end()).pipe(res);
      }
      const match = routes.map((r) => ({ r, m: r.method === req.method ? r.pattern.exec(url.pathname) : null })).find((x) => x.m);
      if (!match) return send(res, 404, { error: "not found", code: "not_found" });
      const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!match.r.agent && !sameSecret(bearer, options.operatorToken)) return send(res, 401, { error: "operator token required" });
      const write = req.method !== "GET";
      const params = Object.fromEntries(match.r.keys.map((k, i) => [k, match.m![i + 1]!]));
      const body = write ? await readJson(req) : {};
      // An agent acts as its turn; its token is checked by the command itself.
      const actor = match.r.agent ? `turn:${Number(body.turn)}` : String(req.headers["x-tjorch-actor"] ?? "local");
      const key = req.headers["idempotency-key"];
      if (write && (typeof key !== "string" || !key.trim())) throw new CommandError("invalid_input", "every write needs an Idempotency-Key header");
      const ctx: Context = { params, query: url.searchParams, body, actor, req, res, key: String(key ?? ""), request: `${req.method} ${url.pathname} ${JSON.stringify(body)}` };
      // A write and its receipt are one transaction: a repeat returns the first answer and changes nothing.
      const result = write && !match.r.external ? engine.once(actor, ctx.key, ctx.request, () => match.r.handler(ctx)) : await match.r.handler(ctx);
      if (result !== undefined) send(res, 200, result);
    } catch (err) {
      if (err instanceof CommandError) {
        const status = { not_found: 404, invalid_state: 409, invalid_input: 400, forbidden: 403, conflict: 409 }[err.code];
        return send(res, status, { error: err.message, code: err.code });
      }
      if (err instanceof SyntaxError) return send(res, 400, { error: "invalid JSON body", code: "invalid_input" });
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  // Above the idle timeout of common reverse proxies, so the proxy never reuses a connection the server just closed.
  server.keepAliveTimeout = 120_000;
  return server;
}

const wantsStream = (req: IncomingMessage) => (req.headers.accept ?? "").includes("text/event-stream");

/** A server-sent event stream with a heartbeat, so proxies and phones keep it open. */
function openStream(ctx: Context) {
  const { req, res } = ctx;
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
    send: (data: unknown, eventId: number) => void res.write(`id: ${eventId}\ndata: ${JSON.stringify(data)}\n\n`),
    open: () => !res.destroyed && !res.writableEnded,
    /** Resolves when the client has taken what was sent so far, or is gone; never in the same moment. */
    drained: () => new Promise<void>((resolve) => (res.writableNeedDrain && !res.destroyed ? (res.once("drain", resolve), res.once("close", resolve)) : setImmediate(resolve))),
    end: () => void res.end("event: end\ndata: {}\n\n"),
    onClose: (fn: () => void) => void cleanups.push(fn),
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 1_000_000) throw new CommandError("invalid_input", "request body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  const body = text ? JSON.parse(text) : {};
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new CommandError("invalid_input", "the request body must be a JSON object");
  return body;
}
