import { createReadStream } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { pipeline } from "node:stream";
import { API_PREFIX, type AccountResponse, type Actor, type Attachment, type Automation, type Body, type HealthResponse, type InstructionsResponse, type OutputResponse, type PluginsResponse, type SearchHit, type Space, type StatusResponse, type StopResponse, type TaskCommand, type TaskDetail, type TaskEvent, type TaskResponse, type TaskState } from "@tjorch/client";
import { accountsOf, CommandError, MAX_EVENT, pageLimit, passes, protocol, renderBrief, usageReport, type Accounts, type Automations, type Checks, type Dispatcher, type Engine, type Entry, type Looked, type PageRequest, type Runners, type ToLookAt } from "@tjorch/core";
import { checkAgent, opensTerminal, turnOutputFile, type AgentConfig, type Agents, type OutputHub } from "@tjorch/runner";
import type { Backups } from "./backups.js";
import type { Gate } from "./gate.js";
import type { AllowedHosts } from "./hosts.js";
import { Router, send, type Request } from "./http.js";
import { sameSecret, type Authentication } from "./identity.js";
import { loginRoutes } from "./login.js";
import type { PluginHttp } from "./plugin-http.js";
import type { Plugins } from "./plugins.js";
import type { Push } from "./push/push.js";
import { pushRoutes } from "./push/routes.js";
import type { Memory } from "./memory.js";
import { metrics } from "./metrics.js";
import type { Storage } from "./storage.js";
import type { createUi } from "./ui.js";
import { LogStream, OutputReader, wantsStream } from "./stream.js";

export interface ApiOptions {
  engine: Engine;
  automations: Automations;
  checks: Checks;
  accounts: Accounts;
  runners: Runners;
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
  pluginHttp: PluginHttp;
  push: Push;
  ui: ReturnType<typeof createUi>;
  gate: Gate;
  backups: Backups;
  storage: Storage;
  memory: Memory;
  /** Opens /metrics to whoever has it. Without it there is no such address. */
  metricsToken?: string;
  version: string;
  build: string;
  log: (message: string) => void;
}

/** Events are read a few at a time, and an answer with a list of them ends at this many bytes; the cursor says where to go on. */
const EVENTS_AT_ONCE = 5;
const MAX_ANSWER = 4_000_000;

/** The entries of a turn after `after`, as many as fit into one answer. */
async function listOutput(output: OutputReader, after: number, running: boolean): Promise<OutputResponse> {
  const entries: Entry[] = [];
  let size = 0;
  for (;;) {
    const some = await output.next(entries.at(-1)?.seq ?? after);
    if (!some.length) return { entries, more: false, running };
    for (const entry of some) {
      entries.push(entry);
      if ((size += JSON.stringify(entry).length) >= MAX_ANSWER) return { entries, more: true, running };
    }
  }
}

const STATES = ["queued", "running", "waiting", "done", "closed"] as const satisfies TaskState[];
const KINDS = ["task", "decision", "automation"] as const satisfies Array<SearchHit["kind"]>;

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
  /** What cannot be asked now is looked at as soon as it can be, before the task starts. */
  const look = (what: ToLookAt): Promise<Looked> => options.runners.look(what).catch((err) => (passes(err) ? new Map() : Promise.reject(err)));
  const router = new Router(engine, options.authentication, options.allowed, () => options.storage.full, look);

  const id = (r: Request) => Number(r.params.id);
  /** Adds a route. Whatever its path names by a number has to be in a space the caller sees; one place looks, so that no route can forget it. */
  const route: Router["add"] = (method, path, handler, more) => {
    const kind = path.split("/")[1] as Parameters<typeof spaces.require>[1];
    const inside = <T>(run: (r: Parameters<typeof handler>[0]) => T) => (path.includes("/:id") ? (r: Parameters<typeof handler>[0]) => (spaces.require(r.by, kind, id(r)), run(r)) : run);
    router.add(method, path, inside(handler), { ...more, look: more?.look && inside(more.look) });
  };
  const text = (r: Request, name: string) => r.query.get(name) || undefined;
  /** What cannot be read is refused: a list that ignores it would answer another question than was asked. */
  const number = (r: Request, name: string) => {
    const given = text(r, name);
    if (given !== undefined && !/^\d{1,15}$/.test(given)) throw new CommandError("invalid_input", `${name} must be a whole number, 0 or more, not "${given}"`);
    return given === undefined ? undefined : Number(given);
  };
  const flag = (r: Request, name: string) => oneOf(r, name, ["true", "false"]) === "true";
  const oneOf = <T extends string>(r: Request, name: string, values: readonly T[]): T | undefined => {
    const given = text(r, name);
    if (given !== undefined && !values.includes(given as T)) throw new CommandError("invalid_input", `${name} must be one of ${values.join(", ")}, not "${given}"`);
    return given as T | undefined;
  };
  const paging = (r: Request): PageRequest => ({ cursor: text(r, "cursor"), limit: number(r, "limit") });
  /** `person=` names a person, `*` everybody. Without it people see what is theirs, and services everything. */
  const person = (r: Request) => {
    const named = text(r, "person") ?? (r.by.kind === "person" ? r.by.id : "*");
    return named === "*" ? undefined : named;
  };
  /** The spaces somebody sees; undefined is all of them. */
  const spacesOf = (by: Actor) => (by.kind === "person" ? spaces.list(by).map((s) => s.id) : undefined);
  /** `space=` names a space. Without it people see what is in theirs, and services everything. */
  const seen = (r: Request) => {
    const named = text(r, "space");
    return named !== undefined ? [spaces.seenBy(r.by, named).id] : spacesOf(r.by);
  };

  /** What every command on a task answers: the task and what it waits for. */
  const answer = (taskId: number): TaskResponse => ({ task: engine.getTask(taskId), wait: engine.activeWait(taskId), decision: engine.activeDecision(taskId) });
  const detail = (by: Actor, taskId: number): TaskDetail => ({
    ...answer(taskId),
    checkouts: engine.worktrees.of(engine.getTask(taskId)),
    locks: engine.locks({ task: taskId }),
    references: references.of(taskId),
    attachments: attachments.of(taskId),
    turns: lists.turns(taskId, { limit: 20 }),
    messages: lists.messages(taskId, { limit: 50 }),
    // A person may have moved one to a space others do not see.
    children: lists.tasks({ parent: taskId, states: [...STATES], spaces: spacesOf(by) }, { limit: 50 }),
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
  route("GET", "/status", ({ by, identity }): StatusResponse => ({
    you: by,
    version: options.version,
    build: options.build,
    apiVersion: 1,
    startedAt,
    activeTurns: options.dispatcher().activeTurns,
    pause: engine.getPause(),
    blocked: options.gate.reason,
    warnings: identity?.operator ? [...options.storage.warnings, ...options.memory.warnings] : [],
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
  route("POST", "/accounts/release", ({ body: { account }, by }): AccountResponse => {
    engine.holds.release(account, by);
    return { account: options.accounts.list(running).find((a) => a.name === account)! };
  });
  loginRoutes(route, options);
  pushRoutes(route, options.push);
  route("GET", "/agents", async (r) => ({ agents: await options.known.list(flag(r, "fresh")), offered: await options.known.offered() }));
  route("GET", "/agents/models", async (r) => ({ models: await options.known.models(text(r, "agent") ?? "") }));
  // Receipts are for the database; what these do is done to files and to the running server. Each can be repeated without harm.
  const plugins = async (): Promise<PluginsResponse> => ({ plugins: options.plugins.list(), offered: await options.plugins.offered() });
  const operator = { external: true, operator: true };
  route("GET", "/storage", ({ by }) => options.storage.report(by), operator);
  route("GET", "/plugins", plugins, operator);
  route("POST", "/plugins/add", async (r) => (await options.plugins.add(r.body.source, r.by), plugins()), operator);
  route("POST", "/plugins/remove", async (r) => (await options.plugins.remove(r.body.id, r.body.data === true, r.by), plugins()), operator);
  route("POST", "/plugins/check", async (r) => (await options.plugins.check(r.body.id), plugins()), operator);
  route("POST", "/plugins/inspect", (r) => options.plugins.inspect(r.body.source), operator);
  route("POST", "/pause", ({ body, by }) => ({ pause: engine.pause(body.reason, by) }));
  route("POST", "/stop", ({ body, by }): StopResponse => {
    if (!(body.minutes >= 0 && body.minutes <= 10_080)) throw new CommandError("invalid_input", "minutes must be a number from 0 to 10080, a week");
    options.gate.stopWhenIdle(body.minutes, by);
    return { activeTurns: options.dispatcher().activeTurns };
  }, operator);
  route("POST", "/unpause", ({ body, by }) => (engine.unpause(by, body.of), { pause: engine.getPause() }));
  route("GET", "/search", (r) => lists.search({ text: text(r, "q") ?? "", kind: oneOf(r, "kind", KINDS), person: person(r), spaces: seen(r), finished: flag(r, "finished") }, paging(r)));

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
  const partOf = (r: Request, named: string | undefined): string | null => {
    const part = r.params.name;
    if (part !== "installation" && part !== "space") throw new CommandError("not_found", `there are no instructions of the kind "${part}"; there are installation and space`);
    return part === "installation" ? null : engine.spaceFor(named, r.by).id;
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
      brief: sized({ text: renderBrief(engine.briefs.preview(task !== undefined ? { task } : { space }), task === undefined ? undefined : engine.worktrees.of(engine.getTask(task)), { user }) }),
    };
  });
  route("GET", "/instructions/:name/versions", (r) => engine.instructions.versions(partOf(r, text(r, "space")), paging(r)));
  route("POST", "/instructions/:name", (r) => ({ instructions: engine.instructions.save(partOf(r, r.body.space), r.body, r.by) }));
  route("POST", "/instructions/:name/restore", (r) => ({ instructions: engine.instructions.restore(partOf(r, r.body.space), r.body, r.by) }));

  // ---- tasks
  const states = (given: string | undefined): TaskState[] | undefined => {
    const unknown = given?.split(",").find((state) => !(STATES as readonly string[]).includes(state));
    if (unknown !== undefined) throw new CommandError("invalid_input", `there is no state "${unknown}"; there are ${STATES.join(", ")}, and several are separated by commas`);
    return given?.split(",") as TaskState[] | undefined;
  };
  route("GET", "/tasks", (r) =>
    lists.tasks(
      {
        states: states(text(r, "state")),
        // The children of a task, and tasks that are named, are listed whomever they work for.
        person: (r.query.has("parent") || r.query.has("ids")) && !r.query.has("person") ? undefined : person(r),
        spaces: seen(r),
        project: text(r, "project"),
        parent: number(r, "parent"),
        automation: number(r, "automation"),
        needsPerson: oneOf(r, "needs", ["person"]) === "person",
        ids: text(r, "ids")?.split(",").map(Number),
        reference: r.query.has("kind") ? { kind: r.query.get("kind")!, id: r.query.get("ref") ?? "" } : undefined,
      },
      paging(r),
    ),
  );
  route("POST", "/tasks", ({ body: { attachments: files = [], ...wanted }, by, looked }) => {
    const task = engine.createTask(wanted, by, looked);
    attachments.give(files, task.id, by);
    checkAgent(options.agents, task.agent, task.model); // which one it is follows from the space; a refusal takes the task back
    return answer(task.id);
  }, { look: (r) => engine.directoriesOf(r.body, r.by) });
  route("GET", "/tasks/:id", (r) => detail(r.by, id(r)));
  route("GET", "/tasks/:id/turns", (r) => lists.turns(id(r), paging(r)));
  route("GET", "/tasks/:id/messages", (r) => lists.messages(id(r), paging(r)));
  route("GET", "/tasks/:id/waits", (r) => lists.waits(id(r), paging(r)));
  route("POST", "/tasks/:id/messages", (r) => {
    const { text, ...options } = r.body;
    const message = engine.message(id(r), text, r.by, options);
    return { message, effect: engine.whenRead(message) };
  });
  route("DELETE", "/messages/:id", (r) => ({ message: engine.cancelMessage(id(r), r.by) }));
  route("POST", "/attachments", (r) => ({ attachment: attachments.add(null, r.file!, r.by) }));
  route("POST", "/tasks/:id/attachments", (r) => ({ attachment: attachments.add(id(r), r.file!, r.by) }));
  const sendFile = (res: ServerResponse, attachment: Attachment): void => {
    if (!attachments.exists(attachment)) throw new CommandError("not_found", `the file of attachment ${attachment.id} is gone`);
    res.writeHead(200, {
      "content-type": INLINE.test(attachment.mediaType) ? attachment.mediaType : "application/octet-stream",
      "content-disposition": `${INLINE.test(attachment.mediaType) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
      "content-length": attachment.size,
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
    });
    pipeline(createReadStream(attachments.path(attachment)), res, () => {}); // a reader who leaves, or an error, ends both
  };
  route("GET", "/attachments/:id", (r) => sendFile(r.res, attachments.get(id(r))));
  route("POST", "/tasks/:id/references", (r) => ({ reference: references.link(id(r), r.body, r.by) }));
  route("DELETE", "/tasks/:id/references", (r) => (references.unlink(id(r), r.body.kind, r.body.id, r.by), answer(id(r))));
  /** A command on a task, which answers with the task as it is then. */
  const command = <C extends TaskCommand["command"]>(name: C, run: (r: Request<Body<`POST /tasks/:id/${C}`>>) => unknown, look?: (r: Request<Body<`POST /tasks/:id/${C}`>>) => ToLookAt) => route("POST", `/tasks/:id/${name}`, (r) => (run(r), answer(id(r))), { look });
  command("resume", (r) => engine.resume(id(r), r.by));
  command("stop", (r) => engine.stop(id(r), r.by));
  command("restart", (r) => engine.restart(id(r), r.by));
  command("close", (r) => engine.close(id(r), r.body.reason ?? null, r.by, r.body.children));
  command("move", (r) => engine.move(id(r), r.body, r.by, r.looked), (r) => engine.docksOfMove(engine.getTask(id(r)), spaces.seenBy(r.by, r.body.space)));
  command("reopen", (r) => engine.reopen(id(r), r.body.instructions, r.by));
  command("urgent", (r) => engine.setUrgent(id(r), r.body.urgent, r.by));
  command("assign", (r) => {
    const task = engine.assign(id(r), r.body, r.by);
    checkAgent(options.agents, task.agent, task.model); // a refusal takes it back
  });
  route("GET", "/locks", (r) => ({ locks: engine.locks({ spaces: seen(r) }) }));
  route("GET", "/worktrees", (r) => ({ worktrees: engine.worktrees.left(seen(r)) }));
  route("GET", "/references", (r) => references.groups({ kind: text(r, "kind"), state: text(r, "state"), finished: flag(r, "finished"), spaces: seen(r) }, paging(r)));
  route("POST", "/references", ({ body, by }) => ({ reference: references.update(body, by) }));

  // ---- decisions and waits
  const seenDecisions = (ids: number[], by: Actor) => (ids.forEach((d) => spaces.require(by, "decisions", d)), ids);
  route("GET", "/decisions", (r) => {
    const state = oneOf(r, "state", ["open", "snoozed", "answered", "withdrawn"]) ?? "open";
    return lists.decisions({ state, task: number(r, "task"), person: person(r), spaces: seen(r), project: text(r, "project"), text: text(r, "q") }, paging(r));
  });
  route("GET", "/decisions/:id", (r) => ({ decision: engine.getDecision(id(r)), task: engine.getTask(engine.getDecision(id(r)).taskId) }));
  route("POST", "/decisions/answers", ({ body, by }) => {
    seenDecisions(body.answers.map((a) => a.decision), by);
    return { results: decisions.answer(body.answers, by, body.holdSeconds) };
  });
  route("POST", "/decisions/answers/take-back", ({ body, by }) => {
    seenDecisions(body.answers.map((a) => a.decision), by);
    return { results: decisions.takeBack(body.answers, by) };
  });
  route("POST", "/decisions/snooze", ({ body: { decisions: ids, ...until }, by }) => {
    if (until.forTask !== undefined) spaces.require(by, "tasks", until.forTask);
    return { decisions: decisions.snooze(seenDecisions(ids, by), until, by) };
  });
  route("POST", "/decisions/unsnooze", ({ body, by }) => ({ decisions: seenDecisions(body.decisions, by).map((d) => decisions.unsnooze(d, by, "brought back")) }));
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
    engine.takeOver(task.id, r.body.when ?? "after_turn", r.by, r.body.from);
    return answer(task.id);
  });
  route("POST", "/sessions/:id/takeover/cancel", (r) => answer(engine.cancelTakeOver(sessionTask(id(r)).id, r.by).id));
  route(
    "POST",
    "/sessions/:id/handback",
    async (r) => {
      // A repeat of a hand-back that already happened must not touch the terminal of a later take-over.
      const seen = engine.receipt<TaskResponse>(r.by, r.key, r.fingerprint);
      if (seen) return seen.result;
      const task = sessionTask(id(r));
      const { note } = r.body;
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
  const withSecret = (by: Actor, automation: Automation) => ({ ...automations.detail(by, automation.id), ...(automation.webhook ? { secret: automations.secretOf(automation.id)! } : {}) });
  /** What a change may bring about. A refusal takes it back. */
  const checked = ({ identity }: Request, automation: Automation, before?: Automation) => {
    // It runs as the user of the agent. Without one of its own that is the server's, who can read the operator token. In another space the same words can mean another program.
    const same = JSON.stringify(automation.probe) === JSON.stringify(before?.probe) && automation.space === before?.space && automation.agent === before.agent;
    if (automation.probe && !same && !identity?.operator) throw new CommandError("forbidden", "only an operator can say which probe runs, for which agent and in which space: it is a program that can run as the user of the server");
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
  route("GET", "/automations", (r) => automations.page(r.by, { person: person(r), spaces: seen(r) }, paging(r)));
  route("POST", "/automations", (r) => withSecret(r.by, checked(r, automations.create(r.body, r.by, r.looked))), { look: (r) => engine.directoriesOf(r.body, r.by) });
  route("GET", "/automations/:id", (r) => automations.detail(r.by, id(r)));
  route("GET", "/automations/:id/runs", (r) => automations.runs(r.by, id(r), paging(r)));
  route("GET", "/automations/:id/findings", (r) => automations.findings.page(automations.get(id(r)), paging(r)));
  // A run may start a probe, which takes time. The request key names the run: asking again with the
  // same key returns the run that exists.
  route("POST", "/automations/:id/run", async (r) => ({ run: await automations.run(id(r), r.by, `manual:${r.key}`) }), { external: true });
  route("POST", "/automations/:id/duplicate", (r) => withSecret(r.by, checked(r, automations.duplicate(id(r), r.by))));
  route("POST", "/automations/:id/secret", (r) => withSecret(r.by, automations.renewSecret(id(r), r.by)));
  route("POST", "/automations/:id/remove", (r) => (automations.remove(id(r), r.by), { ok: true }));
  route("POST", "/automations/:id/update", (r) => {
    const before = automations.get(id(r));
    const updated = checked(r, automations.update(id(r), r.body, r.by, r.looked), before);
    return before.webhook ? automations.detail(r.by, updated.id) : withSecret(r.by, updated);
  }, { look: (r) => engine.directoriesOf({ ...automations.get(id(r)), ...r.body }, r.by) });
  route("POST", "/automations/:id/enable", (r) => (automations.setEnabled(id(r), true, r.by), automations.detail(r.by, id(r))));
  route("POST", "/automations/:id/disable", (r) => (automations.setEnabled(id(r), false, r.by), automations.detail(r.by, id(r))));

  // ---- streams
  /** The last thing a client has seen. */
  const cursor = (r: Request) => {
    const header = r.req.headers["last-event-id"];
    if (header !== undefined && !/^\d{1,15}$/.test(String(header))) throw new CommandError("invalid_input", "Last-Event-ID must be the id of an event");
    return header === undefined ? number(r, "after") : Number(header);
  };
  route("GET", "/events", (r) => {
    const taskId = number(r, "task");
    const task = () => (taskId !== undefined && spaces.require(r.by, "tasks", taskId), true);
    task();
    const newest = engine.lastEventId();
    const given = cursor(r);
    // Whoever has seen more than there is has seen another history, and would wait in silence until this one is as long.
    if (given !== undefined && given > newest) throw new CommandError("cursor_ahead", `the last event is ${newest}, so ${given} is from before the database was brought back from a copy; load everything anew and follow from there`);
    // Live events only say "there is more"; the log is the single source, so nothing is skipped or doubled.
    const read = (after: number, limit: number) => engine.events({ after, taskId, spaces: seen(r), limit });
    if (!wantsStream(r.req)) {
      const wanted = pageLimit(number(r, "limit"), 500, 2000);
      const events: TaskEvent[] = [];
      let size = 0;
      for (let more = true; more && events.length < wanted && size < MAX_ANSWER; ) {
        const batch = read(events.at(-1)?.id ?? given ?? 0, Math.min(EVENTS_AT_ONCE, wanted - events.length));
        for (const event of batch) if (size < MAX_ANSWER) (events.push(event), (size += JSON.stringify(event.payload).length));
        more = batch.length > 0;
      }
      return { events, cursor: events.at(-1)?.id ?? given ?? 0 };
    }
    // Without a cursor the stream starts now; the past is there for whoever asks for it.
    const position = { after: given ?? newest };
    const stream = new LogStream(
      r.res,
      position,
      () => {
        const last = engine.lastEventId();
        const batch = read(position.after, EVENTS_AT_ONCE);
        if (!batch.length) position.after = Math.max(position.after, last); // the rest is not for this reader, and need not be looked through again
        return batch.map((event) => ({ id: event.id, data: event }));
      },
      task,
    );
    stream.onClose(engine.onEvent(() => stream.wake()));
    return undefined;
  });
  route("GET", "/turns/:id/output", (r) => {
    const turn = engine.getTurn(id(r));
    const after = cursor(r) ?? 0;
    const output = new OutputReader(turnOutputFile(options.dataDir, turn.id));
    if (!wantsStream(r.req)) return listOutput(output, after, turn.endedAt === null);
    const position = { after };
    let over = false;
    /** Entries that were not written down because the disk is full. Everything else is in the file before anybody hears of it. */
    let heard: Entry[] = [];
    const stream: LogStream = new LogStream(
      r.res,
      position,
      async () => {
        const last = over;
        const stored = await output.next(position.after);
        const entries = stored.length ? stored : heard.filter((entry) => entry.seq > position.after);
        if (!stored.length) heard = [];
        if (!entries.length && last) stream.end();
        return entries.map((entry) => ({ id: entry.seq, data: entry }));
      },
      () => (spaces.require(r.by, "turns", turn.id), true),
    );
    // Listen first, then look whether the turn is over: its end cannot fall between the two.
    stream.onClose(
      options.hub.subscribe(turn.id, (entry) => {
        if (entry === null) over = true;
        else if (heard.length < 100) heard.push(entry);
        stream.wake();
      }),
    );
    if (engine.getTurn(turn.id).endedAt !== null) (over = true), stream.wake();
    return undefined;
  });

  // ---- what a running agent may do, on its own task except for `tell`
  // The router has checked the turn before it read the body; the commands check it again, because it may have ended since.
  const turn = <P extends string>(path: P, run: (r: Request<Body<`POST /turn/${P}`>>) => unknown, more: { look?: (r: Request<Body<`POST /turn/${P}`>>) => ToLookAt } = {}) => route("POST", `/turn/${path}`, run, { agent: true, ...more });
  const own = ({ turn: { id, token } }: Request) => {
    const { taskId } = engine.authorizeTurn(id, token);
    return { taskId, by: { kind: "agent" as const, id: String(taskId) } };
  };
  turn("end", ({ turn: { id, token }, body }) => (engine.endWith(id, token, body.ending), { ok: true }));
  turn("checkpoint", ({ turn: { id, token }, body }) => (engine.checkpoint(id, token, body.notes), { ok: true }));
  turn("tell", ({ turn: { id, token }, body }) => {
    const message = engine.tell(id, token, body.task, body.text);
    return { message, effect: engine.whenRead(message) };
  });
  turn("tasks", (r) => {
    const { agent, model } = r.body.task;
    const parent = engine.getTask(own(r).taskId).agent;
    if (agent || model) checkAgent(options.agents, agent ?? parent, model);
    // Or an agent that is kept from the server's files would ask one that is not to read them.
    const { user } = options.agents[parent] ?? {};
    if (user && options.agents[agent ?? parent]!.user !== user) throw new CommandError("forbidden", `this agent runs as the user "${user}"; its child tasks need an agent that does so too`);
    return answer(engine.createChildTask(r.turn.id, r.turn.token, r.body.task, r.looked).id);
  }, {
    // Without writes of its own it writes where its parent does, and there somebody has looked.
    look: (r) => engine.directoriesOf({ space: engine.getTask(own(r).taskId).space, ...r.body.task, writes: r.body.task.writes ?? [] }, own(r).by),
  });
  turn("references", (r) => ({ reference: references.link(own(r).taskId, r.body.reference, own(r).by) }));
  turn("attachments", (r) => ({ attachment: attachments.add(own(r).taskId, r.file!, own(r).by) }));
  // For an agent that runs as another user and cannot read the server's files.
  router.add("GET", "/turn/attachments/:id", (r) => {
    const attachment = attachments.get(id(r));
    if (attachment.taskId !== own(r).taskId) throw new CommandError("forbidden", `attachment ${attachment.id} belongs to another task`);
    return sendFile(r.res, attachment);
  }, { agent: true });

  const server = createServer((req, res) => {
    // A page on another site can make its own name point here; the Host it sends gives it away.
    if (!options.allowed.host(req.headers.host)) return send(res, 403, { error: "host not allowed", code: "forbidden" });
    const url = URL.parse(req.url ?? "/", "http://local");
    if (!url) return send(res, 400, { error: "this is not an address", code: "invalid_input" });
    if (options.pluginHttp.handle(req, res, url)) return;
    if (req.method === "HEAD") {
      // Like GET. Node.js leaves the body out by itself; a stream would never end.
      req.method = "GET";
      delete req.headers.accept;
    }
    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/alive")) {
      const health = healthOf(options);
      return send(res, health.ready || url.pathname === "/alive" ? 200 : 503, health);
    }
    if (req.method === "GET" && url.pathname === "/metrics" && options.metricsToken) {
      const [, token = ""] = /^Bearer (.+)$/.exec(req.headers.authorization ?? "") ?? [];
      if (!sameSecret(token, options.metricsToken)) return send(res, 401, { error: "present the metricsToken of config.toml as `Authorization: Bearer <token>`", code: "unauthorized" });
      return void res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" }).end(metrics({ ...options, activeTurns: options.dispatcher().activeTurns, ready: healthOf(options).ready }));
    }
    if (req.method === "GET" && !url.pathname.startsWith(`${API_PREFIX}/`) && options.ui(req, res, url.pathname)) return;
    void router.handle(req, res, url);
  });
  // Above the idle timeout of common reverse proxies, so the proxy never reuses a connection the server just closed.
  server.keepAliveTimeout = 120_000;
  return server;
}

/** Whether turns can be started and their results be stored. Everybody may read it, so it names no path. */
function healthOf({ dispatcher, gate, memory, build }: ApiOptions): HealthResponse {
  const { tickedAt } = dispatcher();
  const tickAgeSeconds = tickedAt === null ? null : Math.round((Date.now() - tickedAt) / 1000);
  const late = tickAgeSeconds === null ? "the server is starting" : tickAgeSeconds >= 60 ? `the tasks could not be looked through for ${tickAgeSeconds} seconds; the log says why` : null;
  const reason = gate.trouble ?? late;
  return { ready: reason === null, reason, build, tickAgeSeconds, memory: memory.use };
}
