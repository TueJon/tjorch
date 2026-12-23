import { createReadStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { API_PREFIX, type Actor, type StatusResponse, type TaskDetail } from "@tjorch/client";
import { CommandError, adapterOf, readEntries, type AgentConfig, type Accounts, type Automations, type Checks, type Dispatcher, type Engine, type Entry, type OutputHub, type TaskEvent, type ContextProvider } from "@tjorch/core";
import type { AllowedHosts } from "./hosts.js";
import type { Authentication } from "./identity.js";

export interface ApiOptions {
  engine: Engine;
  automations: Automations;
  checks: Checks;
  accounts: Accounts;
  dispatcher: () => Dispatcher;
  /** Ends the terminal of a session, if one runs. */
  terminals: { end(sessionId: number): Promise<void> };
  hub: OutputHub;
  contexts: () => ContextProvider[];
  dataDir: string;
  authentication: Authentication;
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
  /** Who asks: verified by the server, never claimed by the caller. */
  by: Actor;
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

/**
 * The HTTP API, version 1 (the routes are described in `@tjorch/client`). Two kinds of caller:
 * - people and services (CLI, UI, apps) are identified by the server's authentication and may use every route;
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
  /** The decisions a request names. */
  const ids = (body: { decisions?: unknown }): number[] => {
    if (!Array.isArray(body.decisions) || body.decisions.length === 0) throw new CommandError("invalid_input", "decisions must be a list with at least one id");
    return body.decisions.map(Number);
  };

  const detail = (taskId: number): TaskDetail => {
    const task = engine.getTask(taskId);
    return {
      task,
      wait: engine.activeWait(taskId),
      decision: engine.activeDecision(taskId),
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

  route("GET", "/status", ({ by }): StatusResponse => ({
    you: by,
    version: options.version,
    apiVersion: 1,
    startedAt,
    activeTurns: options.dispatcher().activeTurns,
    agents: Object.entries(options.agents).map(([name, config]) => ({ name, adapter: config.adapter ?? "generic", account: config.account ?? name, takeOver: !!adapterOf(config)?.terminal })),
    accounts: options.accounts.list((account) => options.dispatcher().running(account), Object.entries(options.agents).map(([name, config]) => config.account ?? name)),
    pause: engine.getPause(),
    defaultAgent: options.defaultAgent ?? Object.keys(options.agents)[0] ?? null,
    contexts: options.contexts().map((c) => c.id),
    checks: options.checks.names(),
    plugins: options.plugins(),
  }));

  route("POST", "/pause", ({ body, by }) => ({ pause: engine.pause(String(body.reason ?? ""), by) }));
  route("POST", "/unpause", ({ body, by }) => (engine.unpause(by, body.of), { pause: engine.getPause() }));

  // ---- tasks
  /** Refuses an agent nobody configured, and a model for an agent that cannot be told one. */
  const checkAgent = (agent: string, model?: string | null) => {
    const config = options.agents[agent];
    if (!config) throw new CommandError("invalid_input", `no agent named "${agent}"; configured: ${Object.keys(options.agents).join(", ") || "none"}`);
    if (model && !adapterOf(config)?.models) throw new CommandError("invalid_input", `the agent "${agent}" cannot be told which model to use`);
  };
  route("GET", "/tasks", ({ query }) => {
    const number = (key: string) => (query.get(key) ? Number(query.get(key)) : undefined);
    const tasks = engine.listTasks({ state: (query.get("state") as never) ?? undefined, parentId: number("parent"), automationId: number("automation") });
    return { tasks: tasks.map((t) => ({ ...t, wait: t.state === "waiting" ? engine.activeWait(t.id) : null })) };
  });
  route("POST", "/tasks", ({ body, by }) => {
    const provider = body.context?.provider ?? "directory";
    if (!options.contexts().some((c) => c.id === provider)) throw new CommandError("invalid_input", `no plugin provides contexts of the kind "${provider}"; available: ${options.contexts().map((c) => c.id).join(", ")}`);
    checkAgent(body.agent, body.model);
    return detail(engine.createTask({ ...body, automationId: undefined }, by).id);
  });
  route("GET", "/tasks/:id", (ctx) => detail(id(ctx)));
  route("POST", "/tasks/:id/messages", (ctx) => ({ message: engine.message(id(ctx), String(ctx.body.text ?? ""), ctx.by, ctx.body.holdSeconds) }));
  route("POST", "/tasks/:id/:command", (ctx) => {
    switch (ctx.params.command) {
      case "resume":
        engine.resume(id(ctx), ctx.by);
        break;
      case "stop":
        engine.stop(id(ctx), ctx.by);
        break;
      case "reopen":
        engine.reopen(id(ctx), String(ctx.body.instructions ?? ""), ctx.by);
        break;
      case "urgent":
        engine.setUrgent(id(ctx), ctx.body.urgent !== false, ctx.by);
        break;
      case "restart":
        engine.restart(id(ctx), ctx.by);
        break;
      case "assign":
        checkAgent(ctx.body.agent ?? engine.getTask(id(ctx)).agent, ctx.body.model);
        engine.assign(id(ctx), ctx.body, ctx.by);
        break;
      case "close":
        engine.close(id(ctx), ctx.body.reason ?? null, ctx.by);
        break;
      default:
        throw new CommandError("not_found", `unknown task command "${ctx.params.command}"`);
    }
    return detail(id(ctx));
  });
  route("DELETE", "/messages/:id", (ctx) => ({ message: engine.cancelMessage(id(ctx), ctx.by) }));

  // ---- decisions and waits
  route("GET", "/decisions", () => ({ decisions: engine.openDecisions().map((decision) => ({ decision, task: engine.getTask(decision.taskId) })) }));
  route("POST", "/decisions/answers", ({ body, by }) => {
    if (!Array.isArray(body.answers) || body.answers.length === 0) throw new CommandError("invalid_input", "answers must be a list with at least one answer");
    return { results: engine.decisions.answer(body.answers, by, body.holdSeconds) };
  });
  route("POST", "/decisions/answers/take-back", ({ body, by }) => ({ results: engine.decisions.takeBack(ids(body), by) }));
  route("POST", "/decisions/snooze", ({ body, by }) => ({ decisions: engine.decisions.snooze(ids(body), body, by) }));
  route("POST", "/decisions/unsnooze", ({ body, by }) => ({ decisions: ids(body).map((d) => engine.decisions.unsnooze(d, by, "brought back")) }));
  route("POST", "/decisions/:id/revise", (ctx) => ({ decision: engine.decisions.revise(id(ctx), ctx.body, ctx.by) }));
  route("GET", "/waits", () => ({ waits: engine.waitGroups() }));

  // ---- rules
  const rule = (ruleId: number) => ({ rule: engine.rules.get(ruleId), uses: engine.rules.uses(ruleId) });
  route("GET", "/rules/:id", (ctx) => rule(id(ctx)));
  route("POST", "/rules", ({ body, by }) => rule(engine.rules.create(body, by).id));
  route("POST", "/rules/:id/:command", (ctx) => {
    const { command } = ctx.params;
    if (command === "update") engine.rules.update(id(ctx), ctx.body, ctx.by);
    else if (command === "pause" || command === "activate" || command === "revoke") engine.rules.setState(id(ctx), command, ctx.by);
    else throw new CommandError("not_found", `unknown rule command "${command}"`);
    return rule(id(ctx));
  });

  // ---- sessions
  route("GET", "/sessions/:id", (ctx) => {
    const session = engine.getSession(id(ctx));
    return { session, task: engine.getTask(session.taskId) };
  });
  route("POST", "/sessions/:id/takeover", (ctx) => {
    const task = sessionTask(id(ctx));
    if (!options.dispatcher().canTakeOver(task)) throw new CommandError("invalid_state", `the agent "${task.agent}" has no session a person could open in a terminal`);
    engine.takeOver(task.id, ctx.body.when === "now" ? "now" : "after_turn", ctx.by, ctx.body.from);
    return detail(task.id);
  });
  route(
    "POST",
    "/sessions/:id/handback",
    async (ctx) => {
      // A repeat of a hand-back that already happened must not touch the terminal of a later take-over.
      const seen = engine.receipt<TaskDetail>(ctx.by, ctx.key, ctx.request);
      if (seen) return seen.result;
      const task = sessionTask(id(ctx));
      const note = String(ctx.body.note ?? "");
      if (engine.activeWait(task.id)?.kind !== "takeover") throw new CommandError("invalid_state", "this task's session is not taken over");
      engine.requireHolder(engine.getSession(id(ctx)), ctx.by);
      if (!note.trim()) throw new CommandError("invalid_input", "hand back with a note that says what you did and what comes next");
      // Never two writers on one session: the terminal is gone before the agent may continue.
      await options.terminals.end(id(ctx));
      return engine.once(ctx.by, ctx.key, ctx.request, () => (engine.handBack(task.id, note, ctx.by), detail(task.id)));
    },
    { external: true },
  );

  route("GET", "/contexts", async ({ by }) => {
    const results = await Promise.all(options.contexts().map((p) => p.list(by.id).then((list) => ({ list }), (err: Error) => ({ error: { provider: p.id, error: err.message } }))));
    return { contexts: results.flatMap((r) => ("list" in r ? r.list : [])), errors: results.flatMap((r) => ("error" in r ? [r.error] : [])) };
  });

  // ---- automations
  route("GET", "/automations", () => ({ automations: automations.list() }));
  route("POST", "/automations", ({ body, by }) => {
    checkAgent(body.agent);
    return automations.detail(automations.create(body, by).id);
  });
  route("GET", "/automations/:id", (ctx) => automations.detail(id(ctx)));
  // A run may start a probe, which takes time. The request key names the run: asking again with the
  // same key returns the run that exists.
  route("POST", "/automations/:id/run", async (ctx) => ({ run: await automations.run(id(ctx), ctx.by, `manual:${ctx.key}`) }), { external: true });
  route("POST", "/automations/:id/:command", (ctx) => {
    switch (ctx.params.command) {
      case "enable":
      case "disable":
        automations.setEnabled(id(ctx), ctx.params.command === "enable", ctx.by);
        return automations.detail(id(ctx));
      case "update":
        automations.update(id(ctx), ctx.body, ctx.by);
        return automations.detail(id(ctx));
      case "remove":
        automations.remove(id(ctx), ctx.by);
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
      const write = req.method !== "GET";
      const identity = match.r.agent ? null : await options.authentication.identify(req);
      if (!match.r.agent && !identity) return send(res, 401, { error: "the server does not know who you are; present the operator token or log in", code: "unauthorized" });
      const params = Object.fromEntries(match.r.keys.map((k, i) => [k, match.m![i + 1]!]));
      const body = write ? await readJson(req) : {};
      // An agent acts for its turn; its token is checked by the command itself.
      const by: Actor = identity ? { kind: identity.kind, id: identity.id } : { kind: "agent", id: `turn ${Number(body.turn)}` };
      const key = req.headers["idempotency-key"];
      if (write && (typeof key !== "string" || !key.trim())) throw new CommandError("invalid_input", "every write needs an Idempotency-Key header");
      const ctx: Context = { params, query: url.searchParams, body, by, req, res, key: String(key ?? ""), request: `${req.method} ${url.pathname} ${JSON.stringify(body)}` };
      // A write and its receipt are one transaction: a repeat returns the first answer and changes nothing.
      const result = write && !match.r.external ? engine.once(by, ctx.key, ctx.request, () => match.r.handler(ctx)) : await match.r.handler(ctx);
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
