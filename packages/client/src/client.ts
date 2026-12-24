import {
  API_PREFIX,
  type AccountResponse,
  type AgentModelsResponse,
  type AgentsResponse,
  type AnswersResponse,
  type AttachmentResponse,
  type AutomationDetail,
  type AutomationRunResponse,
  type ConfirmedDeviceResponse,
  type DeclareLostResponse,
  type DeviceLoginResponse,
  type DocksResponse,
  type SpaceResponse,
  type SpacesResponse,
  type DecisionQuery,
  type DecisionResponse,
  type EventsResponse,
  type InspectPluginResponse,
  type InstructionsPart,
  type InstructionsResponse,
  type InstructionsSaved,
  type InvitationResponse,
  type InviteResponse,
  type InviteRunnerResponse,
  type LoggedInResponse,
  type LoginResponse,
  type LoginsResponse,
  type LogoutResponse,
  type LocksResponse,
  type WorktreesResponse,
  type MessageResponse,
  type OutputResponse,
  type PageQuery,
  type PauseResponse,
  type StopResponse,
  type PairResponse,
  type PeopleResponse,
  type PluginsResponse,
  type PushResponse,
  type PushSubscribedResponse,
  type QuotasResponse,
  type ReferenceResponse,
  type RemovedPersonResponse,
  type RunnersResponse,
  type SentMessageResponse,
  type SessionResponse,
  type StatusResponse,
  type StorageResponse,
  type TakeBackResponse,
  type TaskDetail,
  type TaskQuery,
  type TaskResponse,
  type TurnAuth,
  type TurnSaid,
  type UsageResponse,
} from "./api.js";
import type {
  AutomationRun,
  AutomationSummary,
  Decision,
  DecisionSummary,
  Entry,
  ErrorCode,
  Finding,
  InstructionsText,
  Message,
  Page,
  PushSettings,
  ReferenceGroup,
  SearchHit,
  SpaceMove,
  TaskEvent,
  TaskSummary,
  Turn,
  UsageBy,
  Wait,
  WaitGroup,
} from "./types.js";

import type { AnswerInput, AnswerRef, ChildTask, CreateTaskRequest, EndTurn, NewAttachment, NewAutomation, NewRunner, NewSpace, PushSubscription, ReferenceInput, ReviseDecisionRequest, SnoozeInput, SpacePatch, TaskCommand, UpdateAutomationRequest } from "./requests.js";

/** The server says something at least every 25 seconds. A connection that is silent for longer than this is none any more. */
const SILENCE_MS = 60_000;
/** How long to wait before a server whose database is busy is asked again, each time. */
const BUSY_MS = [250, 500, 1000, 2000, 4000];
/** How long to wait before a stream that broke is opened again: at first, and at most. */
const PAUSE_MS = [250, 10_000] as const;

/** A request the server refused, with its explanation. */
export class TjorchError extends Error {
  constructor(message: string, readonly status: number, readonly code: ErrorCode | "error") {
    super(message);
    this.name = "TjorchError";
  }
}

export interface ClientOptions {
  /** Base URL of the server, e.g. `http://127.0.0.1:4580`. */
  url: string;
  /** The operator token. Leave empty behind a login of your own, and for a client that only uses the `turn` calls. */
  token?: string;
  fetch?: typeof fetch;
}

/** Options of a single write. */
export interface WriteOptions {
  /** Reuse the key to repeat a request whose answer was lost; by default every call gets a new one. */
  requestKey?: string;
}

export interface HoldOptions {
  /** How long the answer or message can be taken back before it takes effect. */
  holdSeconds?: number;
}

/** What a request carries besides its path. */
interface Asked {
  /** Sent as JSON, a file as it is. */
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** "manual": it is for the server that was named, and goes to no other one. */
  redirect?: "manual";
}

/**
 * A small client for the tjorch API v1, for Node and browsers. Every write sends a request key, so a
 * call that is repeated after a lost connection has its effect once.
 */
export class TjorchClient {
  /** Where the API is. */
  private readonly base: string;

  constructor(private readonly options: ClientOptions) {
    this.base = options.url.replace(/\/+$/, "") + API_PREFIX;
  }

  status = () => this.get<StatusResponse>("/status");
  /** The configured agents, whether each can work now, and those that could be added. */
  agents = (fresh = false, runner?: string) => this.get<AgentsResponse>("/agents", { fresh, runner });
  agentModels = (agent: string, runner?: string) => this.get<AgentModelsResponse>("/agents/models", { agent, runner });
  pause = (reason: string, o?: WriteOptions) => this.post<PauseResponse>("/pause", { reason }, o);
  /** Lets no turn start any more and stops the server when the running ones have ended, after `minutes` at the latest. */
  stop = (minutes: number) => this.post<StopResponse>("/stop", { minutes });
  unpause = (of?: string, o?: WriteOptions) => this.post<PauseResponse>("/unpause", { of }, o);

  /** What is stored, for whom, and what would make room. Only for operators. */
  storage = () => this.get<StorageResponse>("/storage");
  /** Tokens and turns by day, by something else, or both. Days are `2026-01-31`. */
  usage = (query: { from?: string; to?: string; by?: UsageBy[]; space?: string; limit?: number } = {}) => this.get<UsageResponse>("/usage", { ...query, by: query.by?.join(",") });
  /** What is known about the quota of every account. */
  quotas = () => this.get<QuotasResponse>("/quotas");

  /** Lifts what holds an account: it works again, or there is more quota. */
  /** On the machine of `runner`; the first one if none is named. */
  releaseAccount = (account: string, runner?: string, o?: WriteOptions) => this.post<AccountResponse>("/accounts/release", { account, runner }, o);

  /** How people log in here, and who you are. */
  login = () => this.get<LoginResponse>("/login");
  /** Logs this browser in: the answer sets its cookie. */
  logIn = (person: string, password: string) => this.post<LoggedInResponse>("/login", { person, password });
  /** Where to send the browser when a login service does it, and the path here it comes back to. */
  loginStart = (returnTo = "/"): string => `${this.options.url}${API_PREFIX}/login/start?return=${encodeURIComponent(returnTo)}`;
  /** Whom an invitation is for. With a password it is accepted, and this browser logged in. */
  invitation = (token: string, accept?: { password: string; name?: string }) => this.post<InvitationResponse>("/login/invitation", { token, ...accept });
  logOut = (everywhere = false) => this.post<LogoutResponse>("/logout", { everywhere });
  /** Changes your own password. */
  changePassword = (old: string, password: string) => this.post<LoggedInResponse>("/login/password", { old, new: password });
  /** Asks for the login of a command line. `token` is the SHA-256, in hex, of the one it will use. */
  askForLogin = (name: string, token: string) => this.post<DeviceLoginResponse>("/login/device", { name, token });
  /** Lets the command line in that has shown this code. */
  confirmLogin = (code: string) => this.post<ConfirmedDeviceResponse>("/login/device/confirm", { code });
  /** Where you are logged in. */
  logins = () => this.get<LoginsResponse>("/logins");
  endLogin = (login: string) => this.post<LoginsResponse>("/logins/end", { login });
  people = () => this.get<PeopleResponse>("/people");
  /** Changes how you are called. */
  rename = (name: string) => this.post<PeopleResponse>("/people/name", { name });
  invite = (id: string, options: { name?: string; operator?: boolean } = {}) => this.post<InviteResponse>("/people/invite", { id, ...options });
  removePerson = (id: string) => this.post<RemovedPersonResponse>("/people/remove", { id });

  /** The machines with the agents. */
  runners = () => this.get<RunnersResponse>("/runners");
  /** A code with which one more machine can be paired, or one instead of a runner that is gone. */
  inviteRunner = (options: { name?: string; replaces?: string } = {}) => this.post<InviteRunnerResponse>("/runners/invite", options);
  revokeRunner = (runner: string) => this.post<RunnersResponse>("/runners/revoke", { runner });
  /** New spaces that name no machine are on this one from now on. */
  makeRunnerDefault = (runner: string) => this.post<RunnersResponse>("/runners/default", { runner });
  declareRunnerLost = (runner: string) => this.post<DeclareLostResponse>("/runners/lost", { runner });
  /** What such a code is good for. With a machine it is used. */
  pairRunner = async (code: string, machine?: NewRunner) =>
    (await (await this.request("POST", "/runner/pair", { body: { code, machine }, headers: { "idempotency-key": crypto.randomUUID() }, redirect: "manual" })).json()) as PairResponse;

  /** On which of your devices you are told what waits for you or is done, and what you want to be told. */
  push = () => this.get<PushResponse>("/push");
  setPush = (settings: Partial<PushSettings>) => this.post<PushResponse>("/push/settings", settings);
  /** Adds this browser, or says its new address. */
  subscribePush = (subscription: PushSubscription) => this.post<PushSubscribedResponse>("/push/subscribe", subscription);
  removePush = (device: number) => this.post<PushResponse>("/push/remove", { device });
  testPush = (device: number) => this.post<PushResponse>("/push/test", { device });

  plugins = () => this.get<PluginsResponse>("/plugins");
  addPlugin = (source: string) => this.post<PluginsResponse>("/plugins/add", { source });
  /** `data`: also what it has kept in its own directory. */
  removePlugin = (id: string, data = false) => this.post<PluginsResponse>("/plugins/remove", { id, data });
  checkPlugins = (id?: string) => this.post<PluginsResponse>("/plugins/check", { id });
  inspectPlugin = (source: string) => this.post<InspectPluginResponse>("/plugins/inspect", { source });

  search = (q: string, filter: PageQuery & { kind?: SearchHit["kind"]; person?: string; space?: string; finished?: boolean } = {}) => this.get<Page<SearchHit>>("/search", { ...filter, q });

  spaces = () => this.get<SpacesResponse>("/spaces");
  space = (id: string) => this.get<SpaceResponse>(`/spaces/${id}`);
  createSpace = (space: NewSpace, o?: WriteOptions) => this.post<SpaceResponse>("/spaces", space, o);
  updateSpace = (id: string, patch: SpacePatch, o?: WriteOptions) => this.post<SpaceResponse>(`/spaces/${id}/update`, patch, o);
  /** What it would mean to update a space with these. `docks` are ids. */
  spaceMove = (id: string, to: { runner: string; dock?: string; docks?: string[]; agent?: string; model?: string }) => this.get<SpaceMove>(`/spaces/${id}/move`, { ...to, docks: to.docks?.join(",") });
  instructions = (of: { space?: string; task?: number } = {}) => this.get<InstructionsResponse>("/instructions", of);
  saveInstructions = (part: InstructionsPart, change: { space?: string; text: string; revision: number }, o?: WriteOptions) => this.post<InstructionsSaved>(`/instructions/${part}`, change, o);
  restoreInstructions = (part: InstructionsPart, change: { space?: string; version: number; revision: number }, o?: WriteOptions) => this.post<InstructionsSaved>(`/instructions/${part}/restore`, change, o);
  instructionsVersions = (part: InstructionsPart, query: PageQuery & { space?: string } = {}) => this.get<Page<InstructionsText>>(`/instructions/${part}/versions`, query);
  docks = () => this.get<DocksResponse>("/docks");

  tasks = (query: TaskQuery = {}) => this.get<Page<TaskSummary>>("/tasks", query);
  createTask = (task: CreateTaskRequest, o?: WriteOptions) => this.post<TaskResponse>("/tasks", task, o);
  task = (id: number) => this.get<TaskDetail>(`/tasks/${id}`);
  turns = (taskId: number, query: PageQuery = {}) => this.get<Page<Turn>>(`/tasks/${taskId}/turns`, query);
  messages = (taskId: number, query: PageQuery = {}) => this.get<Page<Message>>(`/tasks/${taskId}/messages`, query);
  waitHistory = (taskId: number, query: PageQuery = {}) => this.get<Page<Wait>>(`/tasks/${taskId}/waits`, query);
  taskCommand = (id: number, { command, ...body }: TaskCommand, o?: WriteOptions) => this.post<TaskResponse>(`/tasks/${id}/${command}`, body, o);
  message = (taskId: number, text: string, o?: WriteOptions & HoldOptions & { attachments?: number[]; wake?: boolean }) => this.post<SentMessageResponse>(`/tasks/${taskId}/messages`, { text, holdSeconds: o?.holdSeconds, attachments: o?.attachments, wake: o?.wake }, o);
  cancelMessage = (id: number, o?: WriteOptions) => this.write<MessageResponse>("DELETE", `/messages/${id}`, undefined, o);

  attach = (taskId: number, file: NewAttachment, o?: WriteOptions) => this.send(`/tasks/${taskId}/attachments`, file, o);
  /** Sends a file for a task that does not exist yet; `createTask` names it in `attachments`. */
  upload = (file: NewAttachment, o?: WriteOptions) => this.send("/attachments", file, o);
  attachment = async (id: number): Promise<Blob> => (await this.request("GET", `/attachments/${id}`)).blob();
  references = (query: PageQuery & { space?: string; kind?: string; state?: string; finished?: boolean } = {}) => this.get<Page<ReferenceGroup>>("/references", query);
  updateReference = (reference: ReferenceInput, o?: WriteOptions) => this.post<ReferenceResponse>("/references", reference, o);
  link = (taskId: number, reference: ReferenceInput, o?: WriteOptions) => this.post<ReferenceResponse>(`/tasks/${taskId}/references`, reference, o);
  unlink = (taskId: number, { kind, id }: Pick<ReferenceInput, "kind" | "id">, o?: WriteOptions) => this.write<TaskResponse>("DELETE", `/tasks/${taskId}/references`, { kind, id }, o);

  decisions = (query: DecisionQuery = {}) => this.get<Page<DecisionSummary>>("/decisions", query);
  decision = (id: number) => this.get<DecisionResponse>(`/decisions/${id}`);
  answer = (answers: AnswerInput[], o?: WriteOptions & HoldOptions) => this.post<AnswersResponse>("/decisions/answers", { answers, holdSeconds: o?.holdSeconds }, o);
  takeBack = (answers: AnswerRef[], o?: WriteOptions) => this.post<TakeBackResponse>("/decisions/answers/take-back", { answers }, o);
  snooze = (decisions: number[], until: SnoozeInput, o?: WriteOptions) => this.post<{ decisions: Decision[] }>("/decisions/snooze", { ...until, decisions }, o);
  unsnooze = (decisions: number[], o?: WriteOptions) => this.post<{ decisions: Decision[] }>("/decisions/unsnooze", { decisions }, o);
  reviseDecision = (id: number, patch: ReviseDecisionRequest, o?: WriteOptions) => this.post<{ decision: Decision }>(`/decisions/${id}/revise`, patch, o);
  worktrees = () => this.get<WorktreesResponse>("/worktrees");
  locks = () => this.get<LocksResponse>("/locks");
  waits = (query: PageQuery & { person?: string; space?: string } = {}) => this.get<Page<WaitGroup>>("/waits", query);

  session = (id: number) => this.get<SessionResponse>(`/sessions/${id}`);
  takeOver = (sessionId: number, when: "now" | "after_turn" = "after_turn", o?: WriteOptions & { from?: string }) => this.post<TaskResponse>(`/sessions/${sessionId}/takeover`, { when, from: o?.from }, o);
  /** Takes back the wish to take the session over when the running turn ends. */
  cancelTakeOver = (sessionId: number, o?: WriteOptions) => this.post<TaskResponse>(`/sessions/${sessionId}/takeover/cancel`, {}, o);
  handBack = (sessionId: number, note: string, o?: WriteOptions) => this.post<TaskResponse>(`/sessions/${sessionId}/handback`, { note }, o);
  /** Where the terminal of a session is served, and the subprotocols that authenticate the WebSocket. */
  terminal(sessionId: number): { url: string; protocols: string[] } {
    return { url: `${this.base.replace(/^http/, "ws")}/sessions/${sessionId}/terminal`, protocols: this.options.token ? ["tjorch-terminal", `token.${this.options.token}`] : ["tjorch-terminal"] };
  }

  automations = (query: PageQuery & { person?: string; space?: string } = {}) => this.get<Page<AutomationSummary>>("/automations", query);
  automationRuns = (id: number, query: PageQuery = {}) => this.get<Page<AutomationRun>>(`/automations/${id}/runs`, query);
  automationFindings = (id: number, query: PageQuery = {}) => this.get<Page<Finding>>(`/automations/${id}/findings`, query);
  automation = (id: number) => this.get<AutomationDetail>(`/automations/${id}`);
  createAutomation = (automation: NewAutomation, o?: WriteOptions) => this.post<AutomationDetail>("/automations", automation, o);
  updateAutomation = (id: number, patch: UpdateAutomationRequest, o?: WriteOptions) => this.post<AutomationDetail>(`/automations/${id}/update`, patch, o);
  setAutomationEnabled = (id: number, enabled: boolean, o?: WriteOptions) => this.post<AutomationDetail>(`/automations/${id}/${enabled ? "enable" : "disable"}`, {}, o);
  runAutomation = (id: number, o?: WriteOptions) => this.post<AutomationRunResponse>(`/automations/${id}/run`, {}, o);
  /** A copy, switched off. */
  duplicateAutomation = (id: number, o?: WriteOptions) => this.post<AutomationDetail>(`/automations/${id}/duplicate`, {}, o);
  /** A new secret for its webhook; the old one ends. */
  renewSecret = (id: number, o?: WriteOptions) => this.post<AutomationDetail>(`/automations/${id}/secret`, {}, o);
  /** It starts nothing any more and is in no list; what it did can still be read. */
  removeAutomation = (id: number, o?: WriteOptions) => this.post<{ ok: true }>(`/automations/${id}/remove`, {}, o);

  events = (filter: { after?: number; task?: number; limit?: number } = {}) => this.get<EventsResponse>("/events", filter);
  /**
   * The event log as a stream, after `after` or from now on, until `signal` ends it. A connection that breaks is opened again
   * where it was, and nothing is skipped. Throws what the server refuses; `cursor_ahead` means that its log ends before
   * `after`, because its database was brought back from a copy: load anew what you know, and follow without a cursor.
   * `alive` hears `true` whenever something arrives, which is every 25 seconds at the latest, and `false` when a connection
   * breaks.
   */
  followEvents = (after?: number, signal?: AbortSignal, alive?: (connected: boolean) => void) => this.follow<TaskEvent>("/events", after, signal, alive);
  output = (turnId: number, after = 0) => this.get<OutputResponse>(`/turns/${turnId}/output`, { after });
  /**
   * A turn's output as a stream: what is stored, then live entries until the turn ends. It goes on over connections that break.
   * `alive` is as with the events: its first `true` says that the output is there, also when nothing was printed so far.
   */
  followOutput = (turnId: number, after = 0, signal?: AbortSignal, alive?: (connected: boolean) => void) => this.follow<Entry>(`/turns/${turnId}/output`, after, signal, alive);

  /** What a running agent may do. `turn` and `token` are in its environment. */
  turn({ turn, token }: TurnAuth) {
    const headers = { authorization: `Turn ${turn}.${token}` };
    const post = <T>(path: string, body: unknown, o?: WriteOptions) => this.write<T>("POST", `/turn/${path}`, body, o, headers);
    return {
      end: (ending: EndTurn, o?: WriteOptions) => post<TurnSaid>("end", { ending }, o),
      checkpoint: (notes: string, o?: WriteOptions) => post<TurnSaid>("checkpoint", { notes }, o),
      tell: (task: number, text: string, o?: WriteOptions) => post<SentMessageResponse>("tell", { task, text }, o),
      createTask: (task: ChildTask, o?: WriteOptions) => post<TaskResponse>("tasks", { task }, o),
      link: (reference: ReferenceInput, o?: WriteOptions) => post<ReferenceResponse>("references", { reference }, o),
      /** A file of the task, and what it is called. */
      fetch: async (id: number): Promise<{ name: string; data: ReadableStream<Uint8Array> }> => {
        const res = await this.request("GET", `/turn/attachments/${id}`, { headers });
        return { name: decodeURIComponent(/filename\*=UTF-8''(.+)$/.exec(res.headers.get("content-disposition") ?? "")![1]!), data: res.body! };
      },
      attach: (file: NewAttachment, o?: WriteOptions) => this.send("/turn/attachments", file, o, headers),
    };
  }

  private headers(): Record<string, string> {
    return this.options.token ? { authorization: `Bearer ${this.options.token}` } : {};
  }

  /** What the server refuses because its database is busy has changed nothing, and is asked for again, with the same request key, for some seconds. */
  private async request(method: string, path: string, init: Asked = {}): Promise<Response> {
    for (const pause of BUSY_MS) {
      try {
        return await this.ask(method, path, init);
      } catch (err) {
        if (!(err instanceof TjorchError && err.code === "busy")) throw err;
        await sleep(pause, init.signal);
      }
    }
    return this.ask(method, path, init);
  }

  private async ask(method: string, path: string, init: Asked): Promise<Response> {
    let res: Response;
    try {
      res = await (this.options.fetch ?? fetch)(this.base + path, {
        method,
        headers: { ...this.headers(), ...(init.body === undefined || init.body instanceof Blob ? {} : { "content-type": "application/json" }), ...init.headers },
        body: init.body === undefined || init.body instanceof Blob ? init.body : JSON.stringify(init.body),
        signal: init.signal,
        redirect: init.redirect,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err;
      throw new TjorchError(`cannot reach tjorch at ${this.options.url}`, 0, "unreachable");
    }
    if (res.ok) return res;
    if (init.redirect && res.status >= 300 && res.status < 400) throw new TjorchError(`${this.options.url} sends this on to ${res.headers.get("location")}; if that is the right server, name its address yourself`, res.status, "error");
    const data = (await res.json().catch(() => ({}))) as { error?: string; code?: ErrorCode };
    throw new TjorchError(data.error ?? `request failed (${res.status})`, res.status, data.code ?? "error");
  }

  /** All items of a list, page by page. */
  async *all<T>(list: (query: PageQuery) => Promise<Page<T>>): AsyncGenerator<T> {
    for (let cursor: string | undefined; ; ) {
      const { items, next } = await list({ cursor, limit: 200 });
      yield* items;
      if (next === null) return;
      cursor = next;
    }
  }

  private async get<T>(path: string, query: object = {}): Promise<T> {
    const params = new URLSearchParams(Object.entries(query).flatMap(([k, v]) => (v === undefined || v === null ? [] : [[k, String(v)]])));
    return (await (await this.request("GET", path + (params.size ? `?${params}` : ""))).json()) as T;
  }

  private post<T>(path: string, body: unknown, o?: WriteOptions): Promise<T> {
    return this.write<T>("POST", path, body, o);
  }

  private async write<T>(method: string, path: string, body: unknown, o?: WriteOptions, headers?: Record<string, string>): Promise<T> {
    return (await (await this.request(method, path, { body: body ?? {}, headers: { ...headers, "idempotency-key": o?.requestKey ?? crypto.randomUUID() } })).json()) as T;
  }

  private send(path: string, { name, mediaType, data }: NewAttachment, o?: WriteOptions, headers?: Record<string, string>): Promise<AttachmentResponse> {
    return this.write("POST", `${path}?name=${encodeURIComponent(name)}`, data, o, { ...headers, "content-type": mediaType || "application/octet-stream" });
  }

  /** The messages of a stream, over as many connections as it takes. Only the first one has to succeed. */
  private async *follow<T>(path: string, after?: number, signal?: AbortSignal, alive?: (connected: boolean) => void): AsyncGenerator<T> {
    let cursor = after;
    let connected = false;
    for (let pause: number = PAUSE_MS[0]; ; pause = Math.min(pause * 2, PAUSE_MS[1])) {
      try {
        for await (const { id, data, end } of this.stream(path + (cursor === undefined ? "" : `?after=${cursor}`), signal)) {
          alive?.(true);
          if (end) return;
          connected = true;
          pause = PAUSE_MS[0];
          if (id !== undefined) cursor = id;
          if (data) yield JSON.parse(data) as T;
        }
      } catch (err) {
        if (!connected || signal?.aborted || (err instanceof TjorchError && err.status >= 400 && err.status < 500)) throw err;
      }
      alive?.(false);
      await sleep(pause, signal);
    }
  }

  /** The server-sent events of one connection: first an empty one, once it is there. */
  private async *stream(path: string, signal?: AbortSignal): AsyncGenerator<{ id?: number; data?: string; end?: boolean }> {
    const silence = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const heard = () => {
      clearTimeout(timer);
      timer = setTimeout(() => silence.abort(new TjorchError("the server has not said anything for a minute", 0, "unreachable")), SILENCE_MS);
    };
    heard();
    try {
      const res = await this.request("GET", path, { headers: { accept: "text/event-stream" }, signal: signal ? AbortSignal.any([signal, silence.signal]) : silence.signal });
      yield {};
      const decoder = new TextDecoder();
      const reader = res.body!.getReader(); // not every browser can iterate over a body
      let buffer = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          heard();
          buffer += decoder.decode(value, { stream: true });
          for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
            const lines = buffer.slice(0, end).split("\n");
            buffer = buffer.slice(end + 2);
            const field = (name: string) => lines.filter((l) => l.startsWith(`${name}: `)).map((l) => l.slice(name.length + 2));
            const [id] = field("id");
            yield { id: id === undefined ? undefined : Number(id), data: field("data").join("\n"), end: field("event")[0] === "end" };
          }
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Waits, but not longer than until `signal`. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}
