import { createReadStream, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AccountResponse, Actor, Automation, HealthResponse, InstructionsResponse, NewTask, PluginsResponse, SearchHit, Space, StatusResponse, StopResponse, TaskDetail, TaskResponse, TaskState } from "@tjorch/client";
import { accountsOf, checkAgent, CommandError, MAX_EVENT, opensTerminal, pageLimit, protocol, readEntries, renderBrief, usageReport, type Accounts, type AgentConfig, type Agents, type Automations, type Checkouts, type Checks, type Dispatcher, type Engine, type Entry, type OutputHub, type PageRequest } from "@tjorch/core";
import type { Backups } from "./backups.js";
import type { Gate } from "./gate.js";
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
  /** The version of agentdock that comes along. */
  agentdock: string;
  dataDir: string;
  authentication: Authentication;
  allowed: AllowedHosts;
  agents: Record<string, AgentConfig>;
  /** What is known about them. */
  known: Agents;
  defaultAgent?: string;
  plugins: Plugins;
  gate: Gate;
  backups: Backups;
  version: string;
  build: string;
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
  const { decisions, references, attachments, lists, spaces } = engine;
  const startedAt = new Date().toISOString();
  const router = new Router(engine, options.authentication, options.allowed);

  const id = (r: Request) => Number(r.params.id);
  /** Adds a route. Whatever its path names by a number has to be in a space the caller sees; one place looks, so that no route can forget it. */
  const route: Router["add"] = (method, path, handler, more) => {
    const kind = path.split("/")[1] as Parameters<typeof spaces.require>[1];
    router.add(method, path, path.includes("/:id") ? (r) => (spaces.require(r.by, kind, id(r)), handler(r)) : handler, more);
  };
  const paging = (r: Request): PageRequest => ({ cursor: r.query.get("cursor") ?? undefined, limit: r.query.has("limit") ? Number(r.query.get("limit")) : undefined });
  const text = (r: Request, name: string) => r.query.get(name) || undefined;
  const number = (r: Request, name: string) => (r.query.has(name) ? Number(r.query.get(name)) : undefined);
  /** `person=` names a person, `*` everybody. Without it people see what is theirs, and services everything. */
  const person = (r: Request) => {
    const named = text(r, "person") ?? (r.by.kind === "person" ? r.by.id : "*");
    return named === "*" ? undefined : named;
  };
  /** `space=` names a space. Without it people see what is in theirs, and services everything. */
  const seen = (r: Request) => {
    const named = text(r, "space");
    return named !== undefined ? [spaces.seenBy(r.by, named).id] : r.by.kind === "person" ? spaces.list(r.by).map((s) => s.id) : undefined;
  };

  /** What every command on a task answers: the task and what it waits for. */
  const answer = (taskId: number): TaskResponse => ({ task: engine.getTask(taskId), wait: engine.activeWait(taskId), decision: engine.activeDecision(taskId) });
  const detail = (taskId: number): TaskDetail => ({
    ...answer(taskId),
    checkouts: options.checkouts.of(engine.getTask(taskId)),
    locks: engine.locks({ task: taskId }),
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
  // ---- the server
  const running = (account: string) => options.dispatcher().running(account);
  /** The configured agents and those of plugins, each with the accounts it runs on. */
  const agentAccounts = () => Object.entries(options.agents).map(([name, config]) => ({ name, accounts: accountsOf(name, config) }));
  route("GET", "/status", ({ by }): StatusResponse => ({
    you: by,
    version: options.version,
    build: options.build,
    apiVersion: 1,
    startedAt,
    activeTurns: options.dispatcher().activeTurns,
    pause: engine.getPause(),
    blocked: options.gate.reason,
    agents: Object.entries(options.agents).map(([name, config]) => ({ name, adapter: config.adapter ?? "generic", model: config.model ?? null, accounts: accountsOf(name, config), takeOver: opensTerminal(config) })),
    accounts: options.accounts.list(running, agentAccounts().flatMap((a) => a.accounts)),
    defaultAgent: options.defaultAgent ?? Object.keys(options.agents)[0] ?? null,
    lastBackup: options.backups.latest,
    agentdock: options.agentdock,
    texts: engine.texts,
    checks: options.checks.names(),
    plugins: options.plugins.names,
  }));
  route("GET", "/usage", (r) => usageReport(engine, { from: text(r, "from"), to: text(r, "to"), by: text(r, "by")?.split(","), spaces: seen(r), limit: number(r, "limit") }));
  route("GET", "/quotas", () => options.accounts.quotas(agentAccounts(), running));
  route("POST", "/accounts/release", ({ body, by }): AccountResponse => {
    const account = String(body.account ?? "");
    engine.holds.release(account, by);
    return { account: options.accounts.list(running).find((a) => a.name === account)! };
  });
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
  route("POST", "/stop", ({ body, by }): StopResponse => {
    if (typeof body.minutes !== "number" || !(body.minutes >= 0 && body.minutes <= 10_080)) throw new CommandError("invalid_input", "minutes must be a number from 0 to 10080, a week");
    options.gate.stopWhenIdle(body.minutes, by);
    return { activeTurns: options.dispatcher().activeTurns };
  }, operator);
  route("POST", "/unpause", ({ body, by }) => (engine.unpause(by, body.of), { pause: engine.getPause() }));
  route("GET", "/search", (r) => lists.search({ text: text(r, "q") ?? "", kind: text(r, "kind") as SearchHit["kind"], person: person(r), spaces: seen(r), finished: r.query.get("finished") === "true" }, paging(r)));

  // ---- spaces and docks
  const checkSpaceAgent = (space: Space) => (space.agent !== null && checkAgent(options.agents, space.agent, space.model), { space });
  route("GET", "/spaces", ({ by }) => ({ spaces: spaces.list(by) }));
  route("POST", "/spaces", ({ body, by }) => checkSpaceAgent(spaces.create(body, by)));
  route("GET", "/spaces/:name", (r) => ({ space: spaces.seenBy(r.by, r.params.name!) }));
  route("POST", "/spaces/:name/update", (r) => checkSpaceAgent(spaces.update(r.params.name!, r.body, r.by)));
  /** The operator, who gives docks to spaces, sees all of them. */
  route("GET", "/docks", ({ by }) => {
    const reached = by.kind !== "person" || by.id === engine.operator ? null : spaces.list(by).flatMap((s) => [s.dock, ...s.docks.map((d) => d.id)]);
    return { docks: engine.docks.list().filter((d) => reached === null || reached.includes(d.id)) };
  });

  // ---- instructions
  /** The space a text belongs to: null for the installation, otherwise the one that is named or the caller's own. */
  const partOf = (r: Request, named: unknown): string | null => {
    const part = r.params.name;
    if (part !== "installation" && part !== "space") throw new CommandError("not_found", `there are no instructions of the kind "${part}"; there are installation and space`);
    return part === "installation" ? null : engine.spaceFor(named === undefined ? undefined : String(named), r.by).id;
  };
  route("GET", "/instructions", (r): InstructionsResponse => {
    const task = number(r, "task");
    if (task !== undefined) spaces.require(r.by, "tasks", task);
    const space = task !== undefined ? engine.getTask(task).space : engine.spaceFor(text(r, "space"), r.by).id;
    const user = task === undefined ? null : (options.agents[engine.getTask(task).agent]?.user ?? null);
    const sized = <T extends { text: string }>(part: T) => ({ ...part, bytes: Buffer.byteLength(part.text) });
    return {
      space,
      parts: { protocol: sized({ text: protocol(engine.texts) }), installation: sized(engine.instructions.get(null)), space: sized(engine.instructions.get(space)) },
      brief: sized({ text: renderBrief(engine.briefs.preview(task !== undefined ? { task } : { space }), task === undefined ? undefined : options.checkouts.of(engine.getTask(task)), { user }) }),
    };
  });
  route("GET", "/instructions/:name/versions", (r) => engine.instructions.versions(partOf(r, text(r, "space")), paging(r)));
  route("POST", "/instructions/:name", (r) => ({ instructions: engine.instructions.save(partOf(r, r.body.space), r.body, r.by) }));
  route("POST", "/instructions/:name/restore", (r) => ({ instructions: engine.instructions.restore(partOf(r, r.body.space), r.body, r.by) }));

  // ---- tasks
  route("GET", "/tasks", (r) =>
    lists.tasks(
      {
        states: text(r, "state")?.split(",") as TaskState[] | undefined,
        // The children of a task are listed whomever they work for.
        person: r.query.has("parent") && !r.query.has("person") ? undefined : person(r),
        spaces: seen(r),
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
    // Only what a caller may say; which run of an automation a task belongs to is not among it.
    const { goal, agent, model, space, docks, writes, title, parentId, urgent, budget, project, person } = body as NewTask;
    const task = engine.createTask({ goal, agent, model, space, docks, writes, title, parentId, urgent, budget, project, person }, by);
    checkAgent(options.agents, task.agent, task.model); // which one it is follows from the space; a refusal takes the task back
    return answer(task.id);
  });
  route("GET", "/tasks/:id", (r) => detail(id(r)));
  route("GET", "/tasks/:id/turns", (r) => lists.turns(id(r), paging(r)));
  route("GET", "/tasks/:id/messages", (r) => lists.messages(id(r), paging(r)));
  route("GET", "/tasks/:id/waits", (r) => lists.waits(id(r), paging(r)));
  route("POST", "/tasks/:id/messages", (r) => {
    const { holdSeconds, attachments, wake } = r.body;
    const message = engine.message(id(r), String(r.body.text ?? ""), r.by, { holdSeconds, attachments, wake });
    return { message, effect: engine.whenRead(message) };
  });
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
      close: () => engine.close(id(r), body.reason ?? null, by, body.children),
      move: () => engine.move(id(r), { space: String(body.space ?? ""), docks: body.docks }, by),
      reopen: () => engine.reopen(id(r), String(body.instructions ?? ""), by),
      urgent: () => engine.setUrgent(id(r), body.urgent !== false, by),
      assign: () => {
        const task = engine.assign(id(r), { agent: body.agent, model: body.model }, by);
        checkAgent(options.agents, task.agent, task.model); // a refusal takes it back
      },
    };
    if (!Object.hasOwn(commands, r.params.command!)) throw new CommandError("not_found", `unknown task command "${r.params.command}"`);
    commands[r.params.command!]!();
    return answer(id(r));
  });
  route("GET", "/locks", (r) => ({ locks: engine.locks({ spaces: seen(r) }) }));
  route("GET", "/worktrees", async (r) => ({ worktrees: await options.dispatcher().leftWorktrees(seen(r)) }));
  route("GET", "/references", (r) => references.groups({ kind: text(r, "kind"), state: text(r, "state"), finished: r.query.get("finished") === "true", spaces: seen(r) }, paging(r)));
  route("POST", "/references", ({ body, by }) => ({ reference: references.update(body, by) }));

  // ---- decisions and waits
  /** The decisions a request names. */
  const named = ({ body, by }: Request): number[] => {
    if (!Array.isArray(body.decisions) || body.decisions.length === 0) throw new CommandError("invalid_input", "decisions must be a list with at least one id");
    return seenDecisions(body.decisions.map(Number), by);
  };
  const seenDecisions = (ids: number[], by: Actor) => (ids.forEach((d) => spaces.require(by, "decisions", d)), ids);
  route("GET", "/decisions", (r) => {
    const state = text(r, "state") ?? "open";
    if (!["open", "snoozed", "answered", "withdrawn"].includes(state)) throw new CommandError("invalid_input", 'state must be "open", "snoozed", "answered" or "withdrawn"');
    return lists.decisions({ state: state as "open", person: person(r), spaces: seen(r), project: text(r, "project"), text: text(r, "q") }, paging(r));
  });
  route("GET", "/decisions/:id", (r) => ({ decision: engine.getDecision(id(r)), task: engine.getTask(engine.getDecision(id(r)).taskId) }));
  route("POST", "/decisions/answers", ({ body, by }) => {
    if (!Array.isArray(body.answers) || body.answers.length === 0) throw new CommandError("invalid_input", "answers must be a list with at least one answer");
    seenDecisions(body.answers.map((a: { decision?: unknown }) => Number(a?.decision)), by);
    return { results: decisions.answer(body.answers, by, body.holdSeconds) };
  });
  route("POST", "/decisions/answers/take-back", ({ body, by }) => {
    if (!Array.isArray(body.answers) || body.answers.length === 0) throw new CommandError("invalid_input", "answers must be a list with at least one decision and its revision");
    seenDecisions(body.answers.map((a: { decision?: unknown }) => Number(a?.decision)), by);
    return { results: decisions.takeBack(body.answers, by) };
  });
  route("POST", "/decisions/snooze", (r) => {
    if (r.body.forTask !== undefined) spaces.require(r.by, "tasks", Number(r.body.forTask));
    return { decisions: decisions.snooze(named(r), r.body, r.by) };
  });
  route("POST", "/decisions/unsnooze", (r) => ({ decisions: named(r).map((d) => decisions.unsnooze(d, r.by, "brought back")) }));
  route("POST", "/decisions/:id/revise", (r) => ({ decision: decisions.revise(id(r), r.body, r.by) }));
  route("GET", "/waits", (r) => lists.waitGroups({ person: person(r), spaces: seen(r) }, paging(r)));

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
  /** Whoever makes a webhook gets its secret with the answer. */
  const withSecret = (automation: Automation) => ({ ...automations.detail(automation.id), ...(automation.webhook ? { secret: automations.secretOf(automation.id)! } : {}) });
  /** What an automation names has to be here. A refusal takes the change back. */
  const checked = (automation: Automation) => {
    checkAgent(options.agents, automation.agent);
    const plugin = automation.event?.split(":")[0];
    if (plugin !== undefined && !options.plugins.names.includes(plugin)) throw new CommandError("invalid_input", `there is no plugin "${plugin}" here that could send the event "${automation.event}"; there are: ${options.plugins.names.join(", ") || "none"}`);
    return automation;
  };
  router.add("POST", "/webhooks/:id", (r) => {
    const bearer = /^Bearer (.+)$/.exec(r.req.headers.authorization ?? "")?.[1];
    const header = (name: string) => r.req.headers[name] as string | undefined;
    const run = automations.webhook(Number(r.params.id), { body: r.text, bearer, signature: header("x-hub-signature-256"), key: header("idempotency-key") ?? header("webhook-id") ?? header("x-github-delivery") });
    return { run: run.id, outcome: run.outcome }; // whoever sends events is told no more about what comes of them
  }, { webhook: true, maxBody: MAX_EVENT });
  route("GET", "/automations", (r) => automations.page({ person: person(r), spaces: seen(r) }, paging(r)));
  route("POST", "/automations", ({ body, by }) => withSecret(checked(automations.create(body, by))));
  route("GET", "/automations/:id", (r) => automations.detail(id(r)));
  route("GET", "/automations/:id/runs", (r) => automations.runs(id(r), paging(r)));
  route("GET", "/automations/:id/findings", (r) => automations.findings.page(automations.get(id(r)), paging(r)));
  // A run may start a probe, which takes time. The request key names the run: asking again with the
  // same key returns the run that exists.
  route("POST", "/automations/:id/run", async (r) => ({ run: await automations.run(id(r), r.by, `manual:${r.key}`) }), { external: true });
  route("POST", "/automations/:id/:command", (r) => {
    const { command } = r.params;
    if (command === "duplicate") return withSecret(automations.duplicate(id(r), r.by));
    if (command === "secret") return withSecret(automations.renewSecret(id(r), r.by));
    if (command === "remove") return automations.remove(id(r), r.by), { ok: true };
    if (command === "update") {
      const had = automations.get(id(r)).webhook;
      const updated = checked(automations.update(id(r), r.body, r.by));
      return had ? automations.detail(updated.id) : withSecret(updated);
    }
    if (command === "enable" || command === "disable") automations.setEnabled(id(r), command === "enable", r.by);
    else throw new CommandError("not_found", `unknown automation command "${command}"`);
    return automations.detail(id(r));
  });

  // ---- streams
  route("GET", "/events", (r) => {
    const taskId = number(r, "task");
    if (taskId !== undefined) spaces.require(r.by, "tasks", taskId);
    const given = r.req.headers["last-event-id"] ?? r.query.get("after");
    if (!wantsStream(r.req)) {
      const after = Number(given ?? 0);
      const events = engine.events({ after, taskId, spaces: seen(r), limit: pageLimit(number(r, "limit"), 500, 2000) });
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
          const last = engine.lastEventId();
          const batch = engine.events({ after: cursor, taskId, spaces: seen(r), limit: 200 });
          if (!batch.length) {
            cursor = Math.max(cursor, last); // the rest is not for this reader, and need not be looked through again
            break;
          }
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

  // ---- what a running agent may do, on its own task except for `tell`
  // The router has checked the turn before it read the body; the commands check it again, because it may have ended since.
  const turn = (path: string, command: (r: Request) => unknown, maxBody?: number) => route("POST", `/turn/${path}`, command, { agent: true, maxBody });
  const own = ({ turn: { id, token } }: Request) => {
    const { taskId } = engine.authorizeTurn(id, token);
    return { taskId, by: { kind: "agent" as const, id: String(taskId) } };
  };
  turn("end", ({ turn: { id, token }, body }) => (engine.endWith(id, token, body.ending), { ok: true }));
  turn("checkpoint", ({ turn: { id, token }, body }) => (engine.checkpoint(id, token, String(body.notes ?? "")), { ok: true }));
  turn("tell", ({ turn: { id, token }, body }) => {
    const message = engine.tell(id, token, Number(body.task), String(body.text ?? ""));
    return { message, effect: engine.whenRead(message) };
  });
  turn("tasks", (r) => {
    const { goal, title, agent, model, space, docks, writes, urgent } = (r.body.task ?? {}) as NewTask;
    const parent = engine.getTask(own(r).taskId).agent;
    if (agent || model) checkAgent(options.agents, agent ?? parent, model);
    // Or an agent that is kept from the server's files would ask one that is not to read them.
    const { user } = options.agents[parent] ?? {};
    if (user && options.agents[agent ?? parent]!.user !== user) throw new CommandError("forbidden", `this agent runs as the user "${user}"; its child tasks need an agent that does so too`);
    return answer(engine.createChildTask(r.turn.id, r.turn.token, { goal, title, agent, model, space, docks, writes, urgent }).id);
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
    if (req.method === "GET" && url.pathname === "/health") {
      const { tickedAt } = options.dispatcher();
      const tickAgeSeconds = tickedAt === null ? null : Math.round((Date.now() - tickedAt) / 1000);
      const ready = tickAgeSeconds !== null && tickAgeSeconds < 60;
      return send(res, ready ? 200 : 503, { ready, build: options.build, tickAgeSeconds } satisfies HealthResponse);
    }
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
