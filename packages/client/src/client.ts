import {
  API_PREFIX,
  type AccountResponse,
  type AgentModelsResponse,
  type AgentsResponse,
  type AnswersResponse,
  type AttachmentResponse,
  type AutomationDetail,
  type AutomationRunResponse,
  type DocksResponse,
  type SpaceResponse,
  type SpacesResponse,
  type CreateTaskRequest,
  type DecisionQuery,
  type DecisionResponse,
  type EventsResponse,
  type InspectPluginResponse,
  type InstructionsPart,
  type InstructionsResponse,
  type InstructionsSaved,
  type InvitationResponse,
  type InviteResponse,
  type LoggedInResponse,
  type LoginResponse,
  type LogoutResponse,
  type LocksResponse,
  type WorktreesResponse,
  type MessageResponse,
  type NewAttachment,
  type OutputResponse,
  type PageQuery,
  type PauseResponse,
  type StopResponse,
  type PeopleResponse,
  type PluginsResponse,
  type QuotasResponse,
  type ReferenceResponse,
  type RemovedPersonResponse,
  type ReviseDecisionRequest,
  type SentMessageResponse,
  type SessionResponse,
  type StatusResponse,
  type TakeBackResponse,
  type TaskCommand,
  type TaskDetail,
  type TaskQuery,
  type TaskResponse,
  type TurnAuth,
  type UpdateAutomationRequest,
  type UsageResponse,
} from "./api.js";
import type {
  AnswerInput,
  AnswerRef,
  AutomationRun,
  AutomationSummary,
  Decision,
  DecisionSummary,
  EndTurn,
  Entry,
  ErrorCode,
  Finding,
  InstructionsText,
  Message,
  NewAutomation,
  NewSpace,
  Page,
  ReferenceGroup,
  ReferenceInput,
  SearchHit,
  SnoozeInput,
  SpacePatch,
  TaskEvent,
  TaskSummary,
  Turn,
  UsageBy,
  Wait,
  WaitGroup,
} from "./types.js";

/** A request the server refused, with its explanation. */
export class TjorchError extends Error {
  constructor(message: string, readonly status: number, readonly code: ErrorCode | "unreachable" | "error") {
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

/**
 * A small client for the tjorch API v1, for Node and browsers. Every write sends a request key, so a
 * call that is repeated after a lost connection has its effect once.
 */
export class TjorchClient {
  constructor(private readonly options: ClientOptions) {}

  status = () => this.get<StatusResponse>("/status");
  /** The configured agents, whether each can work now, and those that could be added. */
  agents = (fresh = false) => this.get<AgentsResponse>("/agents", { fresh });
  agentModels = (agent: string) => this.get<AgentModelsResponse>("/agents/models", { agent });
  pause = (reason: string, o?: WriteOptions) => this.post<PauseResponse>("/pause", { reason }, o);
  /** Lets no turn start any more and stops the server when the running ones have ended, after `minutes` at the latest. */
  stop = (minutes: number) => this.post<StopResponse>("/stop", { minutes });
  unpause = (of?: string, o?: WriteOptions) => this.post<PauseResponse>("/unpause", { of }, o);

  /** Tokens and turns by day, by something else, or both. Days are `2026-01-31`. */
  usage = (query: { from?: string; to?: string; by?: UsageBy[]; space?: string; limit?: number } = {}) => this.get<UsageResponse>("/usage", { ...query, by: query.by?.join(",") });
  /** What is known about the quota of every account. */
  quotas = () => this.get<QuotasResponse>("/quotas");

  /** Lifts what holds an account: it works again, or there is more quota. */
  releaseAccount = (account: string, o?: WriteOptions) => this.post<AccountResponse>("/accounts/release", { account }, o);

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
  people = () => this.get<PeopleResponse>("/people");
  /** Changes how you are called. */
  rename = (name: string) => this.post<PeopleResponse>("/people/name", { name });
  invite = (id: string, options: { name?: string; operator?: boolean } = {}) => this.post<InviteResponse>("/people/invite", { id, ...options });
  removePerson = (id: string) => this.post<RemovedPersonResponse>("/people/remove", { id });

  plugins = () => this.get<PluginsResponse>("/plugins");
  addPlugin = (source: string) => this.post<PluginsResponse>("/plugins/add", { source });
  removePlugin = (id: string) => this.post<PluginsResponse>("/plugins/remove", { id });
  checkPlugins = (id?: string) => this.post<PluginsResponse>("/plugins/check", { id });
  inspectPlugin = (source: string) => this.post<InspectPluginResponse>("/plugins/inspect", { source });

  search = (q: string, filter: PageQuery & { kind?: SearchHit["kind"]; person?: string; space?: string; finished?: boolean } = {}) => this.get<Page<SearchHit>>("/search", { ...filter, q });

  spaces = () => this.get<SpacesResponse>("/spaces");
  space = (id: string) => this.get<SpaceResponse>(`/spaces/${id}`);
  createSpace = (space: NewSpace, o?: WriteOptions) => this.post<SpaceResponse>("/spaces", space, o);
  updateSpace = (id: string, patch: SpacePatch, o?: WriteOptions) => this.post<SpaceResponse>(`/spaces/${id}/update`, patch, o);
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
  taskCommand = (id: number, command: TaskCommand, o?: WriteOptions) => this.post<TaskResponse>(`/tasks/${id}/${command.command}`, command, o);
  message = (taskId: number, text: string, o?: WriteOptions & HoldOptions & { attachments?: number[]; wake?: boolean }) => this.post<SentMessageResponse>(`/tasks/${taskId}/messages`, { text, holdSeconds: o?.holdSeconds, attachments: o?.attachments, wake: o?.wake }, o);
  cancelMessage = (id: number, o?: WriteOptions) => this.write<MessageResponse>("DELETE", `/messages/${id}`, undefined, o);

  attach = (taskId: number, file: NewAttachment, o?: WriteOptions) => this.post<AttachmentResponse>(`/tasks/${taskId}/attachments`, file, o);
  attachment = async (id: number): Promise<Blob> => (await this.request("GET", `/attachments/${id}`)).blob();
  references = (query: PageQuery & { space?: string; kind?: string; state?: string; finished?: boolean } = {}) => this.get<Page<ReferenceGroup>>("/references", query);
  updateReference = (reference: ReferenceInput, o?: WriteOptions) => this.post<ReferenceResponse>("/references", reference, o);
  link = (taskId: number, reference: ReferenceInput, o?: WriteOptions) => this.post<ReferenceResponse>(`/tasks/${taskId}/references`, reference, o);
  unlink = (taskId: number, reference: Pick<ReferenceInput, "kind" | "id">, o?: WriteOptions) => this.write<TaskResponse>("DELETE", `/tasks/${taskId}/references`, reference, o);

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
    return { url: `${this.options.url.replace(/^http/, "ws")}${API_PREFIX}/sessions/${sessionId}/terminal`, protocols: this.options.token ? ["tjorch-terminal", `token.${this.options.token}`] : ["tjorch-terminal"] };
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
   * The event log as a stream, after `after` or from now on. Ends when the connection does; call again with the last id.
   * `alive` is called whenever something arrives, when the connection is there and every 25 seconds at the latest: a
   * connection that breaks without a word is one that stays silent for longer.
   */
  followEvents = (after?: number, signal?: AbortSignal, alive?: () => void) => this.stream<TaskEvent>(`/events${after === undefined ? "" : `?after=${after}`}`, signal, alive);
  output = (turnId: number, after = 0) => this.get<OutputResponse>(`/turns/${turnId}/output`, { after });
  /** A turn's output as a stream: what is stored, then live entries until the turn ends. */
  followOutput = (turnId: number, after = 0, signal?: AbortSignal) => this.stream<Entry>(`/turns/${turnId}/output?after=${after}`, signal);

  /** What a running agent may do. `turn` and `token` are in its environment. */
  turn({ turn, token }: TurnAuth) {
    const post = <T>(path: string, body: unknown, o?: WriteOptions) => this.write<T>("POST", `/turn/${path}`, body, o, { authorization: `Turn ${turn}.${token}` });
    return {
      end: (ending: EndTurn, o?: WriteOptions) => post<{ ok: true }>("end", { ending }, o),
      checkpoint: (notes: string, o?: WriteOptions) => post<{ ok: true }>("checkpoint", { notes }, o),
      tell: (task: number, text: string, o?: WriteOptions) => post<SentMessageResponse>("tell", { task, text }, o),
      createTask: (task: Partial<CreateTaskRequest>, o?: WriteOptions) => post<TaskResponse>("tasks", { task }, o),
      link: (reference: ReferenceInput, o?: WriteOptions) => post<ReferenceResponse>("references", { reference }, o),
      fetch: (id: number) => post<AttachmentResponse & { data: string }>("attachments/fetch", { id }),
      attach: (file: NewAttachment, o?: WriteOptions) => post<AttachmentResponse>("attachments", file, o),
    };
  }

  private headers(): Record<string, string> {
    return this.options.token ? { authorization: `Bearer ${this.options.token}` } : {};
  }

  private async request(method: string, path: string, init: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<Response> {
    let res: Response;
    try {
      res = await (this.options.fetch ?? fetch)(this.options.url + API_PREFIX + path, {
        method,
        headers: { ...this.headers(), ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: init.signal,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err;
      throw new TjorchError(`cannot reach tjorch at ${this.options.url}`, 0, "unreachable");
    }
    if (res.ok) return res;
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

  /** Reads a server-sent event stream as parsed `data` payloads. */
  private async *stream<T>(path: string, signal?: AbortSignal, alive?: () => void): AsyncGenerator<T> {
    const res = await this.request("GET", path, { headers: { accept: "text/event-stream" }, signal });
    const decoder = new TextDecoder();
    let buffer = "";
    // Not `for await` over the body, which Safari cannot do.
    const reader = res.body!.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        alive?.();
        buffer += decoder.decode(value, { stream: true });
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const message = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (/^event: end$/m.test(message)) return;
          const data = message.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
          if (data) yield JSON.parse(data) as T;
        }
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
  }
}
