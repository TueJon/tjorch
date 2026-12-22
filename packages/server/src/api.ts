import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Automations, CommandError, readEntries, type Disposition, type Engine } from "@tjorch/core";

export interface ApiOptions {
  engine: Engine;
  dataDir: string;
  /** Secret for everything a human or client may do. Agents never get it. */
  operatorToken: string;
  /** Host names the API answers to, e.g. ["127.0.0.1:4580", "localhost:4580"]. Others are refused. */
  allowedHosts: string[];
  /** Names of the configured agents, for the "new task" form. */
  agents: string[];
  defaultAgent?: string;
}

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), "../ui");
const UI_FILES: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

type Handler = (ctx: { params: Record<string, string>; query: URLSearchParams; body: any; res: ServerResponse; actor: string }) => unknown;

const same = (a: string, b: string) => {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
};

/**
 * The HTTP API. Two kinds of caller:
 * - operators (CLI, UI, plugins) present the operator token and may use every route;
 * - a running agent presents its turn token and may only end its own turn (`/api/turn/*`).
 */
export function createApi(options: ApiOptions): Server {
  const { engine } = options;
  const automations = new Automations(engine);
  const routes: Array<{ method: string; pattern: RegExp; keys: string[]; handler: Handler; agent?: boolean }> = [];
  const route = (method: string, path: string, handler: Handler, agent = false) => {
    const keys: string[] = [];
    const pattern = new RegExp("^" + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), "(\\d+)")) + "$");
    routes.push({ method, pattern, keys, handler, agent });
  };
  const id = (params: Record<string, string>, key = "id") => Number(params[key]);

  // ---- operator routes
  route("GET", "/api/meta", () => ({ agents: options.agents, defaultAgent: options.defaultAgent ?? options.agents[0] ?? null }));
  route("GET", "/api/tasks", ({ query }) => {
    const state = query.get("state") ?? undefined;
    const parent = query.get("parent");
    const tasks = engine.listTasks({ state: state as never, parentId: parent ? Number(parent) : undefined });
    return { tasks: tasks.map((t) => ({ ...t, wait: t.state === "waiting" ? engine.activeWait(t.id) : null })) };
  });
  route("POST", "/api/tasks", ({ body, actor }) => ({ task: engine.createTask({ ...body, createdBy: actor }) }));
  route("GET", "/api/tasks/:id", ({ params }) => {
    const task = engine.getTask(id(params));
    return {
      task,
      wait: engine.activeWait(task.id),
      turns: engine.listTurns(task.id),
      children: engine.listTasks({ parentId: task.id }),
      events: engine.events({ taskId: task.id, limit: 2000 }),
    };
  });
  route("POST", "/api/tasks/:id/message", ({ params, body, actor }) => (engine.message(id(params), String(body.text ?? ""), actor), { task: engine.getTask(id(params)) }));
  route("POST", "/api/tasks/:id/answer", ({ params, body, actor }) => {
    const wait = engine.findWait(Number(body.waitId));
    const [result] = engine.answer([{ decision: Number(body.waitId), revision: wait?.decision?.revision ?? 0, text: String(body.answer ?? "") }], actor);
    if (result?.result !== "answered") throw new CommandError("invalid_state", "this decision is no longer open");
    return { task: engine.getTask(id(params)) };
  });
  route("POST", "/api/tasks/:id/resume", ({ params, actor }) => ({ task: engine.resume(id(params), actor) }));
  route("POST", "/api/tasks/:id/stop", ({ params, actor }) => ({ task: engine.stop(id(params), actor) }));
  route("POST", "/api/tasks/:id/reopen", ({ params, body, actor }) => ({ task: engine.reopen(id(params), String(body.instructions ?? ""), actor) }));
  route("GET", "/api/events", ({ query }) => ({ events: engine.events({ after: Number(query.get("after") ?? 0), limit: 500 }) }));
  route("GET", "/api/turns/:id/log", ({ params, res }) => {
    engine.getTurn(id(params));
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(readEntries(options.dataDir, id(params)).map((e) => (e.type === "text" || e.type === "error" ? e.text : JSON.stringify(e))).join("\n") + "\n");
    return undefined;
  });

  route("GET", "/api/automations", () => ({ automations: automations.list() }));
  route("POST", "/api/automations", ({ body }) => ({ automation: automations.create(body) }));
  route("POST", "/api/automations/:id/enable", ({ params }) => ({ automation: automations.setEnabled(id(params), true) }));
  route("POST", "/api/automations/:id/disable", ({ params }) => ({ automation: automations.setEnabled(id(params), false) }));
  route("POST", "/api/automations/:id/run", ({ params, actor }) => ({ task: automations.run(id(params), actor) }));
  route("POST", "/api/automations/:id/remove", ({ params }) => (automations.remove(id(params)), { ok: true }));

  // ---- agent routes: all a running turn may do is create a child task and choose its next action
  route("POST", "/api/turn/tasks", ({ body }) => ({ task: engine.createChildTask(Number(body.turn), String(body.token ?? ""), body.task ?? {}) }), true);
  route(
    "POST",
    "/api/turn/disposition",
    ({ body }) => {
      engine.setDisposition(Number(body.turn), String(body.token ?? ""), body.disposition as Disposition);
      return { ok: true };
    },
    true,
  );

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://local");
      // A browser page on another site can reach 127.0.0.1; the Host check stops DNS rebinding.
      if (!options.allowedHosts.includes(req.headers.host ?? "")) return send(res, 403, { error: "host not allowed" });
      // The UI itself is static and holds no data; everything it shows comes from the API below.
      const ui = req.method === "GET" ? UI_FILES[url.pathname] : undefined;
      if (ui) {
        res.writeHead(200, { "content-type": ui[1], "cache-control": "no-cache", "content-security-policy": "default-src 'self'; frame-ancestors 'none'", "x-content-type-options": "nosniff" });
        return void createReadStream(join(UI_DIR, ui[0])).pipe(res);
      }
      const match = routes.map((r) => ({ r, m: r.method === req.method ? r.pattern.exec(url.pathname) : null })).find((x) => x.m);
      if (!match) return send(res, 404, { error: "not found" });
      const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!match.r.agent && !same(bearer, options.operatorToken)) return send(res, 401, { error: "operator token required" });
      const params = Object.fromEntries(match.r.keys.map((k, i) => [k, match.m![i + 1]!]));
      const body = req.method === "POST" ? await readJson(req) : {};
      const result = match.r.handler({ params, query: url.searchParams, body, res, actor: String(req.headers["x-tjorch-actor"] ?? "local") });
      if (result !== undefined) send(res, 200, result);
    } catch (err) {
      if (err instanceof CommandError) {
        const status = { not_found: 404, invalid_state: 409, invalid_input: 400, forbidden: 403, conflict: 409 }[err.code];
        return send(res, status, { error: err.message, code: err.code });
      }
      if (err instanceof SyntaxError) return send(res, 400, { error: "invalid JSON body" });
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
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
  return text ? JSON.parse(text) : {};
}
