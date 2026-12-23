import { createReadStream, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NewTask, PluginsResponse, SearchHit, StatusResponse, TaskDetail, TaskResponse, TaskState } from "@tjorch/client";
import { adapterOf, CommandError, opensTerminal, pageLimit, readEntries, type Accounts, type AgentConfig, type Agents, type Automations, type Checkouts, type Checks, type ContextProvider, type Dispatcher, type Engine, type Entry, type OutputHub, type PageRequest } from "@tjorch/core";
import type { AllowedHosts } from "./hosts.js";
import { openStream, Router, send, wantsStream, type Request } from "./http.js";
import type { Authentication } from "./identity.js";
import { loginRoutes } from "./login.js";
import type { Plugins } from "./plugins.js";

export interface ApiOptions {
  engine: Engine;
  automations: Automations;
  checks: Checks;
  accounts: Accounts;
  checkouts: Checkouts;
  dispatcher: () => Dispatcher;
  /** Ends the terminal of a session, if one runs. */
  terminals: { end(sessionId: number): Promise<void> };
  hub: OutputHub;
  contexts: () => ContextProvider[];
  dataDir: string;
  authentication: Authentication;
  allowed: AllowedHosts;
  agents: Record<string, AgentConfig>;
  /** What is known about them. */
  known: Agents;
  defaultAgent?: string;
  plugins: Plugins;
  version: string;
  log: (message: string) => void;
}

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), "../ui");
const UI_FILES: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

/** Pictures a browser can show without running anything in them. Everything else is a download. */
const INLINE = /^image\/(png|jpeg|gif|webp)$/;

/**
 * The HTTP API, version 1. Its routes are described in `@tjorch/client`. People and services may use
 * all of them; a running agent, known by its turn token, only `/turn/*`.
 */
export function createApi(options: ApiOptions): Server {
  const { engine, automations } = options;
  const { decisions, rules, references, attachments, lists } = engine;
  const startedAt = new Date().toISOString();
  const router = new Router(engine, options.authentication, options.allowed);
  const route = router.add.bind(router);

  const id = (r: Request) => Number(r.params.id);
  const paging = (r: Request): PageRequest => ({ cursor: r.query.get("cursor") ?? undefined, limit: r.query.has("limit") ? Number(r.query.get("limit")) : undefined });
  const text = (r: Request, name: string) => r.query.get(name) || undefined;
  const number = (r: Request, name: string) => (r.query.has(name) ? Number(r.query.get(name)) : undefined);
  /** `person=` names a person, `*` everybody. Without it people see what is theirs, and services everything. */
  const person = (r: Request) => {
    const named = text(r, "person") ?? (r.by.kind === "person" ? r.by.id : "*");
    return named === "*" ? undefined : named;
  };

  /** What every command on a task answers: the task and what it waits for. */
  const answer = (taskId: number): TaskResponse => ({ task: engine.getTask(taskId), wait: engine.activeWait(taskId), decision: engine.activeDecision(taskId) });
  const detail = (taskId: number): TaskDetail => ({
    ...answer(taskId),
    checkouts: options.checkouts.of(engine.getTask(taskId)),
    references: references.of(taskId),
    attachments: attachments.of(taskId),
    turns: lists.turns(taskId, { limit: 20 }),
    messages: lists.messages(taskId, { limit: 50 }),
    children: lists.tasks({ parent: taskId, states: ["queued", "running", "waiting", "done", "closed"] }, { limit: 50 }),
    session: engine.currentSession(taskId),
    takeOverRequestedBy: engine.pendingTakeOver(taskId),
    usage: engine.subtreeUsage(taskId),
  });
  /** The task whose current session is `sessionId`; an older session of a task is history and cannot be acted on. */
  const sessionTask = (sessionId: number) => {
    const session = engine.getSession(sessionId);
    if (engine.currentSession(session.taskId)?.id !== session.id) throw new CommandError("invalid_state", `session ${sessionId} is no longer the current session of task ${session.taskId}`);
    return engine.getTask(session.taskId);
  };
  /** Refuses an agent nobody configured, and a model for an agent that cannot be told one. */
  const checkAgent = (agent: string, model?: string | null) => {
    const config = options.agents[agent];
    if (!config) throw new CommandError("invalid_input", `no agent named "${agent}"; configured: ${Object.keys(options.agents).join(", ") || "none"}`);
    if (model && !adapterOf(config)?.models) throw new CommandError("invalid_input", `the agent "${agent}" cannot be told which model to use`);
  };
  const checkContext = (provider = "directory") => {
    const known = options.contexts().map((c) => c.id);
    if (!known.includes(provider)) throw new CommandError("invalid_input", `no plugin provides contexts of the kind "${provider}"; available: ${known.join(", ")}`);
  };

  // ---- the server
  route("GET", "/status", ({ by }): StatusResponse => ({
    you: by,
    version: options.version,
    apiVersion: 1,
    startedAt,
    activeTurns: options.dispatcher().activeTurns,
    pause: engine.getPause(),
    agents: Object.entries(options.agents).map(([name, config]) => ({ name, adapter: config.adapter ?? "generic", model: config.model ?? null, account: config.account ?? name, takeOver: opensTerminal(config) })),
    accounts: options.accounts.list((account) => options.dispatcher().running(account), Object.entries(options.agents).map(([name, config]) => config.account ?? name)),
    defaultAgent: options.defaultAgent ?? Object.keys(options.agents)[0] ?? null,
    contexts: options.contexts().map((c) => c.id),
    checks: options.checks.names(),
    plugins: options.plugins.names,
  }));
  loginRoutes(route, options);
  route("GET", "/agents", async (r) => ({ agents: await options.known.list(r.query.get("fresh") === "true"), offered: await options.known.offered() }));
  route("GET", "/agents/models", async (r) => ({ models: await options.known.models(text(r, "agent") ?? "") }));
  // Receipts are for the database; what these do is done to files and to the running server. Each can be repeated without harm.
  const plugins = async (): Promise<PluginsResponse> => ({ plugins: options.plugins.list(), offered: await options.plugins.offered() });
  const operator = { external: true, operator: true };
  route("GET", "/plugins", plugins, operator);
  route("POST", "/plugins/add", async (r) => (await options.plugins.add(String(r.body.source ?? ""), r.by), plugins()), operator);
  route("POST", "/plugins/remove", async (r) => (await options.plugins.remove(String(r.body.id ?? ""), r.by), plugins()), operator);
  route("POST", "/plugins/check", async (r) => (await options.plugins.check(r.body.id), plugins()), operator);
  route("POST", "/plugins/inspect", (r) => options.plugins.inspect(String(r.body.source ?? "")), operator);
  route("POST", "/pause", ({ body, by }) => ({ pause: engine.pause(String(body.reason ?? ""), by) }));
  route("POST", "/unpause", ({ body, by }) => (engine.unpause(by, body.of), { pause: engine.getPause() }));
  route("GET", "/contexts", async ({ by }) => {
    const results = await Promise.all(options.contexts().map((c) => c.list(by.id).then((list) => ({ list }), (err: Error) => ({ error: { provider: c.id, error: err.message } }))));
    return { contexts: results.flatMap((r) => ("list" in r ? r.list : [])), errors: results.flatMap((r) => ("error" in r ? [r.error] : [])) };
  });
  route("GET", "/search", (r) => lists.search({ text: text(r, "q") ?? "", kind: text(r, "kind") as SearchHit["kind"], person: person(r), finished: r.query.get("finished") === "true" }, paging(r)));

  // ---- tasks
  route("GET", "/tasks", (r) =>
    lists.tasks(
      {
        states: text(r, "state")?.split(",") as TaskState[] | undefined,
        // The children of a task are listed whomever they work for.
        person: r.query.has("parent") && !r.query.has("person") ? undefined : person(r),
        project: text(r, "project"),
        parent: number(r, "parent"),
        automation: number(r, "automation"),
        needsPerson: r.query.get("needs") === "person",
        reference: r.query.has("kind") ? { kind: r.query.get("kind")!, id: r.query.get("ref") ?? "" } : undefined,
      },
      paging(r),
    ),
  );
  route("POST", "/tasks", ({ body, by }) => {
    checkContext(body.context?.provider);
    checkAgent(body.agent, body.model);
    // Only what a caller may say; which run of an automation a task belongs to is not among it.
    const { goal, agent, model, context, writes, title, parentId, urgent, budget, project, person } = body as NewTask;
    return answer(engine.createTask({ goal, agent, model, context, writes, title, parentId, urgent, budget, project, person }, by).id);
  });
  route("GET", "/tasks/:id", (r) => detail(id(r)));
  route("GET", "/tasks/:id/turns", (r) => lists.turns(id(r), paging(r)));
  route("GET", "/tasks/:id/messages", (r) => lists.messages(id(r), paging(r)));
  route("GET", "/tasks/:id/waits", (r) => lists.waits(id(r), paging(r)));
  route("POST", "/tasks/:id/messages", (r) => ({ message: engine.message(id(r), String(r.body.text ?? ""), r.by, r.body.holdSeconds, r.body.attachments) }));
  route("DELETE", "/messages/:id", (r) => ({ message: engine.cancelMessage(id(r), r.by) }));
  route("POST", "/tasks/:id/attachments", (r) => ({ attachment: attachments.add(id(r), readFile(r.body), r.by) }), { maxBody: 35_000_000 });
  route("GET", "/attachments/:id", (r) => {
    const attachment = attachments.get(id(r));
    if (!attachments.exists(attachment)) throw new CommandError("not_found", `the file of attachment ${attachment.id} is gone`);
    r.res.writeHead(200, {
      "content-type": INLINE.test(attachment.mediaType) ? attachment.mediaType : "application/octet-stream",
      "content-disposition": `${INLINE.test(attachment.mediaType) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
    });
    createReadStream(attachments.path(attachment)).on("error", () => r.res.destroy()).pipe(r.res);
    return undefined;
  });
  route("POST", "/tasks/:id/references", (r) => ({ reference: references.link(id(r), r.body, r.by) }));
  route("DELETE", "/tasks/:id/references", (r) => (references.unlink(id(r), String(r.body.kind), String(r.body.id), r.by), answer(id(r))));
  route("POST", "/tasks/:id/:command", (r) => {
    const { body, by } = r;
    const commands: Record<string, () => unknown> = {
      resume: () => engine.resume(id(r), by),
      stop: () => engine.stop(id(r), by),
      restart: () => engine.restart(id(r), by),
      close: () => engine.close(id(r), body.reason ?? null, by),
      reopen: () => engine.reopen(id(r), String(body.instructions ?? ""), by),
      urgent: () => engine.setUrgent(id(r), body.urgent !== false, by),
      assign: () => {
        checkAgent(body.agent ?? engine.getTask(id(r)).agent, body.model);
        engine.assign(id(r), { agent: body.agent, model: body.model }, by);
      },
    };
    if (!Object.hasOwn(commands, r.params.command!)) throw new CommandError("not_found", `unknown task command "${r.params.command}"`);
    commands[r.params.command!]!();
    return answer(id(r));
  });
  route("GET", "/references", (r) => references.groups({ kind: text(r, "kind"), state: text(r, "state"), finished: r.query.get("finished") === "true" }, paging(r)));
  route("POST", "/references", ({ body, by }) => ({ reference: references.update(body, by) }));

  // ---- decisions and waits
  /** The decisions a request names. */
  const named = (body: { decisions?: unknown }): number[] => {
    if (!Array.isArray(body.decisions) || body.decisions.length === 0) throw new CommandError("invalid_input", "decisions must be a list with at least one id");
    return body.decisions.map(Number);
  };
  route("GET", "/decisions", (r) => {
    const state = text(r, "state") ?? "open";
    if (!["open", "snoozed", "answered", "withdrawn"].includes(state)) throw new CommandError("invalid_input", 'state must be "open", "snoozed", "answered" or "withdrawn"');
    return lists.decisions({ state: state as "open", person: person(r), project: text(r, "project"), text: text(r, "q") }, paging(r));
  });
  route("GET", "/decisions/:id", (r) => ({ decision: engine.getDecision(id(r)), task: engine.getTask(engine.getDecision(id(r)).taskId) }));
  route("POST", "/decisions/answers", ({ body, by }) => {
    if (!Array.isArray(body.answers) || body.answers.length === 0) throw new CommandError("invalid_input", "answers must be a list with at least one answer");
    return { results: decisions.answer(body.answers, by, body.holdSeconds) };
  });
  route("POST", "/decisions/answers/take-back", ({ body, by }) => {
    if (!Array.isArray(body.answers) || body.answers.length === 0) throw new CommandError("invalid_input", "answers must be a list with at least one decision and its revision");
    return { results: decisions.takeBack(body.answers, by) };
  });
  route("POST", "/decisions/snooze", ({ body, by }) => ({ decisions: decisions.snooze(named(body), body, by) }));
  route("POST", "/decisions/unsnooze", ({ body, by }) => ({ decisions: named(body).map((d) => decisions.unsnooze(d, by, "brought back")) }));
  route("POST", "/decisions/:id/revise", (r) => ({ decision: decisions.revise(id(r), r.body, r.by) }));
  route("GET", "/waits", (r) => lists.waitGroups({ person: person(r) }, paging(r)));

  // ---- rules
  const rule = (ruleId: number) => ({ rule: rules.get(ruleId), uses: rules.uses(ruleId).items });
  route("GET", "/rules", (r) => lists.rules({ person: person(r), revoked: r.query.get("revoked") === "true" }, paging(r)));
  route("GET", "/rules/:id", (r) => rule(id(r)));
  route("GET", "/rules/:id/uses", (r) => rules.uses(id(r), paging(r)));
  route("POST", "/rules/draft", ({ body, by }) => ({ draft: rules.draft(body, by) }));
  route("POST", "/rules", ({ body, by }) => rule(rules.create(body, by).id));
  route("POST", "/rules/:id/:command", (r) => {
    const { command } = r.params;
    if (command === "update") rules.update(id(r), r.body, r.by);
    else if (command === "pause" || command === "activate" || command === "revoke") rules.setState(id(r), command, r.by, r.body.revision);
    else throw new CommandError("not_found", `unknown rule command "${command}"`);
    return rule(id(r));
  });

  // ---- sessions
  route("GET", "/sessions/:id", (r) => {
    const session = engine.getSession(id(r));
    return { session, task: engine.getTask(session.taskId) };
  });
  route("POST", "/sessions/:id/takeover", (r) => {
    const task = sessionTask(id(r));
    if (!options.dispatcher().canTakeOver(task)) throw new CommandError("invalid_state", `the agent "${task.agent}" has no session a person could open in a terminal`);
    engine.takeOver(task.id, r.body.when === "now" ? "now" : "after_turn", r.by, r.body.from);
    return answer(task.id);
  });
  route(
    "POST",
    "/sessions/:id/handback",
    async (r) => {
      // A repeat of a hand-back that already happened must not touch the terminal of a later take-over.
      const seen = engine.receipt<TaskResponse>(r.by, r.key, r.fingerprint);
      if (seen) return seen.result;
      const task = sessionTask(id(r));
      const note = String(r.body.note ?? "");
      if (engine.activeWait(task.id)?.kind !== "takeover") throw new CommandError("invalid_state", "this task's session is not taken over");
      engine.requireHolder(engine.getSession(id(r)), r.by);
      if (!note.trim()) throw new CommandError("invalid_input", "hand back with a note that says what you did and what comes next");
      // Never two writers on one session: the terminal is gone before the agent may continue.
      await options.terminals.end(id(r));
      return engine.once(r.by, r.key, r.fingerprint, () => (engine.handBack(task.id, note, r.by), answer(task.id)));
    },
    { external: true },
  );

  // ---- automations
  route("GET", "/automations", (r) => automations.page({ person: person(r) }, paging(r)));
  route("POST", "/automations", ({ body, by }) => {
    checkContext(body.context?.provider);
    checkAgent(body.agent);
    return automations.detail(automations.create(body, by).id);
  });
  route("GET", "/automations/:id", (r) => automations.detail(id(r)));
  route("GET", "/automations/:id/runs", (r) => automations.runs(id(r), paging(r)));
  route("GET", "/automations/:id/findings", (r) => automations.findings.page(automations.get(id(r)), paging(r)));
  // A run may start a probe, which takes time. The request key names the run: asking again with the
  // same key returns the run that exists.
  route("POST", "/automations/:id/run", async (r) => ({ run: await automations.run(id(r), r.by, `manual:${r.key}`) }), { external: true });
  route("POST", "/automations/:id/:command", (r) => {
    const { command } = r.params;
    if (command === "remove") return automations.remove(id(r), r.by), { ok: true };
    if (command === "update") automations.update(id(r), r.body, r.by);
    else if (command === "enable" || command === "disable") automations.setEnabled(id(r), command === "enable", r.by);
    else throw new CommandError("not_found", `unknown automation command "${command}"`);
    return automations.detail(id(r));
  });

  // ---- streams
  route("GET", "/events", (r) => {
    const taskId = number(r, "task");
    const given = r.req.headers["last-event-id"] ?? r.query.get("after");
    if (!wantsStream(r.req)) {
      const after = Number(given ?? 0);
      const events = engine.events({ after, taskId, limit: pageLimit(number(r, "limit"), 500, 2000) });
      return { events, cursor: events.at(-1)?.id ?? after };
    }
    const stream = openStream(r);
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
          const batch = engine.events({ after: cursor, taskId, limit: 200 });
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
  route("GET", "/turns/:id/output", (r) => {
    const turn = engine.getTurn(id(r));
    const after = Number(r.req.headers["last-event-id"] ?? r.query.get("after") ?? 0);
    if (!wantsStream(r.req)) return { entries: readEntries(options.dataDir, turn.id, after), running: turn.endedAt === null };
    const stream = openStream(r);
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

  // ---- what a running agent may do, all of it on its own task
  const turn = (path: string, command: (r: { turnId: number; token: string; body: any }) => unknown, maxBody?: number) =>
    route("POST", `/turn/${path}`, ({ body }) => command({ turnId: Number(body.turn), token: String(body.token ?? ""), body }), { agent: true, maxBody });
  const own = ({ turnId, token }: { turnId: number; token: string }) => {
    const { taskId } = engine.authorizeTurn(turnId, token);
    return { taskId, by: { kind: "agent" as const, id: String(taskId) } };
  };
  turn("end", ({ turnId, token, body }) => (engine.endWith(turnId, token, body.ending), { ok: true }));
  turn("checkpoint", ({ turnId, token, body }) => (engine.checkpoint(turnId, token, String(body.notes ?? "")), { ok: true }));
  turn("tasks", ({ turnId, token, body }) => {
    const { goal, title, agent, model, context, writes, urgent } = (body.task ?? {}) as NewTask;
    if (context) checkContext(context.provider);
    const own = engine.getTask(engine.authorizeTurn(turnId, token).taskId).agent;
    if (agent || model) checkAgent(agent ?? own, model);
    // Or an agent that is kept from the server's files would ask one that is not to read them.
    const { user } = options.agents[own] ?? {};
    if (user && options.agents[agent ?? own]!.user !== user) throw new CommandError("forbidden", `this agent runs as the user "${user}"; its child tasks need an agent that does so too`);
    return answer(engine.createChildTask(turnId, token, { goal, title, agent, model, context, writes, urgent }).id);
  });
  turn("references", (r) => ({ reference: references.link(own(r).taskId, r.body.reference, own(r).by) }));
  turn("attachments", (r) => ({ attachment: attachments.add(own(r).taskId, readFile(r.body), own(r).by) }), 35_000_000);
  // For an agent that runs as another user and cannot read the server's files.
  turn("attachments/fetch", (r) => {
    const attachment = attachments.get(Number(r.body.id));
    if (attachment.taskId !== own(r).taskId) throw new CommandError("forbidden", `attachment ${attachment.id} belongs to another task`);
    return { attachment, data: readFileSync(attachments.path(attachment)).toString("base64") };
  });

  const server = createServer((req, res) => {
    // A page on another site can make its own name point here; the Host it sends gives it away.
    if (!options.allowed.host(req.headers.host)) return send(res, 403, { error: "host not allowed", code: "forbidden" });
    const url = URL.parse(req.url ?? "/", "http://local");
    if (!url) return send(res, 400, { error: "this is not an address", code: "invalid_input" });
    // The UI itself is static and holds no data; everything it shows comes from the API.
    const ui = req.method === "GET" ? UI_FILES[url.pathname] : undefined;
    if (!ui) return void router.handle(req, res, url);
    res.writeHead(200, { "content-type": ui[1], "cache-control": "no-cache", "content-security-policy": "default-src 'self'; img-src 'self' blob: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", "x-content-type-options": "nosniff", "referrer-policy": "same-origin" });
    createReadStream(join(UI_DIR, ui[0])).on("error", () => res.end()).pipe(res);
  });
  // Above the idle timeout of common reverse proxies, so the proxy never reuses a connection the server just closed.
  server.keepAliveTimeout = 120_000;
  return server;
}

/** The file in a request: its name, its type and its content as base64. */
function readFile(body: { name?: unknown; mediaType?: unknown; data?: unknown }): { name: string; mediaType: string; data: Buffer } {
  if (typeof body.data !== "string") throw new CommandError("invalid_input", "an attachment needs its content as base64 in data");
  return { name: String(body.name ?? ""), mediaType: String(body.mediaType ?? ""), data: Buffer.from(body.data, "base64") };
}
