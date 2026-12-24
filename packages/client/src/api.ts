/**
 * The tjorch HTTP API, version 1: every route with what it takes and returns.
 *
 * - The server finds out who makes a request: by the operator token in `Authorization: Bearer …`, or
 *   by a login: the built-in one, or that of a plugin. Only the `/turn/*` routes are different: a running
 *   agent calls them with `Authorization: Turn <id>.<token>`, both from its environment.
 * - Every write (POST, DELETE) carries an `Idempotency-Key` header. Sending the same key again
 *   returns the first response and changes nothing; the same key with another request is a 409.
 * - What a write takes is described in `requests.ts`; the server checks every body with the same schemas and refuses
 *   a field it does not know. Values in the query are refused as well if they make no sense.
 * - Errors are `{ error, code }` with status 400 (invalid_input), 401 (unauthorized), 403 (forbidden),
 *   404 (not_found) or 409 (invalid_state, conflict, cursor_ahead, unfinished_children).
 * - A stream carries a comment every 25 seconds. It ends for whoever may not see it any more, and the server lets go
 *   of a client that takes nothing.
 */
import type {
  AccountQuotas,
  AccountState,
  Actor,
  AgentState,
  AnswerResult,
  Attachment,
  Automation,
  AutomationRun,
  Checkout,
  Decision,
  DockInfo,
  Entry,
  Finding,
  FoundPlugin,
  Identity,
  InstructionsText,
  KnownRunner,
  LeftWorktree,
  Lock,
  LoginInfo,
  MemoryUse,
  Message,
  OfferedAgent,
  Page,
  Pause,
  OwnLogin,
  Person,
  PluginState,
  PushDevice,
  PushSettings,
  Reference,
  RunnerInvitation,
  Session,
  Space,
  StatusRunner,
  StorageUse,
  StoredFor,
  TakeBackResult,
  Task,
  TaskEvent,
  TaskSummary,
  TextLimits,
  Turn,
  UsageReport,
  Wait,
  Warning,
} from "./types.js";

export const API_VERSION = 1;
export const API_PREFIX = "/api/v1";

/** GET /status */
export interface StatusResponse {
  /** Who the server says you are. */
  you: Actor;
  version: string;
  /** The version with the commit it was built from, `0.1.0+1a2b3c4`; `-dirty` at the end if there were changes beyond that. */
  build: string;
  apiVersion: 1;
  startedAt: string;
  /** Turns running right now. */
  activeTurns: number;
  /** The agents that are configured, with the runner each is on. */
  agents: Array<{ runner: string; name: string; adapter: string; model: string | null; accounts: string[]; takeOver: boolean }>;
  accounts: Array<{ runner: string } & AccountState>;
  /** Set while nothing is allowed to start. */
  pause: Pause | null;
  /** Why no turn starts although nobody has paused anything: the disk is nearly full, or the server is about to stop. */
  blocked: string | null;
  /** What about the server gets tight, which only operators are told, and the machines of your spaces that are missed. */
  warnings: Warning[];
  /** The machines of the spaces you see, services of all. Where there are several, a task is on that of its space. */
  runners: StatusRunner[];
  defaultAgent: string | null;
  /** When the server last made its daily copy of the database. */
  lastBackup: string | null;
  /** The version of agentdock that comes with this server. */
  agentdock: string;
  /** How long the texts may be that people read. */
  texts: TextLimits;
  /** Conditions a task can wait on, as `<plugin>:<name>`. */
  checks: string[];
  plugins: string[];
}

/**
 * GET /usage?from=&to=&by=&space=&limit=: tokens and turns, of the spaces you are a member of; services see all.
 * `from` and `to` are days like 2026-01-31, both included; without them it is the last 30. `by` is day (the default),
 * project, space, task, automation, agent or model, or day and one of the others: `by=day,project`. At most `limit` rows (200, at most 1000).
 */
export type UsageResponse = UsageReport;
/** GET /quotas */
export interface QuotasResponse {
  /** `next` is the account a new task would get now; null if none can start, or if a plugin chooses. */
  agents: Array<{ runner: string; name: string; accounts: string[]; next: string | null }>;
  accounts: Array<{ runner: string } & AccountQuotas>;
  /** A plugin chooses the accounts. What it leaves open is chosen by what is said here. */
  chosenByPlugin: boolean;
}

/**
 * POST /accounts/release { account, runner? }: lets turns start on it again, because somebody has logged in or paid, or because there
 * is more quota than the provider last said → { account }
 */
export interface AccountResponse {
  account: { runner: string } & AccountState;
}

/** GET /login, open to everybody */
export type LoginResponse = LoginInfo;
/** POST /login { person, password }. The answer sets the cookie of the login. POST /login/password { old, new } ends all other logins of whoever asks. */
export interface LoggedInResponse {
  you: Identity;
}
/** POST /login/invitation { token }: whom it is for. With `password` (and `name`) it accepts it, and the answer sets the cookie. */
export interface InvitationResponse {
  person: string;
  name: string | null;
  you: Identity | null;
}
/**
 * POST /login/device { name, token }: the command line of a machine called `name` wants to be let in. It has made its token itself, long and
 * random, and sends only the SHA-256 of it, in hex. A person who is logged in types the code on the page; from then on the
 * token counts, as `Authorization: Bearer <token>`, and GET /login says who that is.
 */
export interface DeviceLoginResponse {
  code: string;
  page: string;
  /** How long the code is good for. */
  minutes: number;
}
/** GET /logins: where you are logged in, the latest use first. POST /logins/end { login } ends one of them. */
export interface LoginsResponse {
  logins: OwnLogin[];
}
/** POST /login/device/confirm { code }, from a browser. The new login ends at the latest when the one of that browser would. */
export interface ConfirmedDeviceResponse extends LoginsResponse {
  /** What the machine says it is called. */
  device: string;
}
/** POST /logout { everywhere? } */
export interface LogoutResponse {
  /** Where the browser has to go to be logged out at the login service as well. */
  redirect: string | null;
}
/** GET /people, and POST /people/name { name }, which changes how you are called yourself */
export interface PeopleResponse {
  people: Person[];
}
/** POST /people/remove { id }. Whatever is open and theirs is the operator's from then on, and none of it goes on by itself. */
export interface RemovedPersonResponse extends PeopleResponse {
  /** Ids of the tasks and automations that would have gone on without anybody. */
  stopped: { tasks: number[]; automations: number[] };
}
/** POST /people/invite { id, name?, operator? }. For somebody who is there already it is the way to a new password. */
export interface InviteResponse {
  person: Person;
  /** Secret; it lets whoever has it set the password. Shown once. */
  link: string;
}

/**
 * GET /runners, and POST /runners/revoke { runner }, with its name or id: it is not let in any more, its open turns are given
 * up, and if it is connected it ends them. The latter only for operators.
 */
export interface RunnersResponse {
  runners: KnownRunner[];
}
/**
 * POST /runners/lost { runner }, for one that does not come back: its open turns end as lost, and their tasks go to whoever says
 * so. The agents may still be running there. Refused while the runner is connected. Only for operators.
 */
export interface DeclareLostResponse {
  /** Whose turns have ended by it. */
  tasks: number[];
}
/** POST /runners/invite { name?, replaces? }. `replaces` names a runner whose machine is gone or has lost its data. Only for operators. */
export interface InviteRunnerResponse {
  /** Secret, good for one machine and for ten minutes. */
  code: string;
  until: string;
  /** Under which this server is reached. */
  address: string;
}
/**
 * POST /runner/pair { code }: what the code is good for. With `machine` it is used, and that machine can connect with its key
 * from then on. With the same key it can be sent again.
 */
export interface PairResponse {
  /** Who runs this server. */
  operator: string;
  /** The version of this server, and of what it speaks with runners; a runner needs the same. */
  build: string;
  protocol: number;
  /** Null once the code has been used. */
  invitation: RunnerInvitation | null;
  /** What the machine is known as. Null as long as it was only asked. */
  runner: { id: string; name: string } | null;
}

/**
 * GET /push, POST /push/settings { waiting?, finished?, content? } and POST /push/remove { device }: always about yourself.
 * POST /push/test { device } sends one message at once and answers when the push service has taken it.
 */
export interface PushResponse {
  /** The public https address of the server. Null if config.toml names none, and then there is no push. */
  address: string | null;
  /** What a browser subscribes with (`applicationServerKey`). */
  key: string | null;
  settings: PushSettings;
  devices: PushDevice[];
}
/** POST /push/subscribe with what `PushManager.subscribe` gave the browser */
export interface PushSubscribedResponse {
  device: number;
}

/**
 * GET /plugins, POST /plugins/add { source }, POST /plugins/remove { id, data? } and POST /plugins/check { id? },
 * which tries again what is switched off. Only for operators. `source` is a folder on the server's machine
 * or a package installed in the data directory.
 */
export interface PluginsResponse {
  plugins: PluginState[];
}
/** POST /plugins/inspect { source }: what is in a folder, without running any of it. */
export type InspectPluginResponse = FoundPlugin;

/**
 * GET /agents?fresh=true&runner=<id>: the agents on the machine of a runner, without one of the first. `fresh` asks every
 * program anew instead of using what is known since a minute ago. Refused as `away` while the runner is not connected.
 */
export interface AgentsResponse {
  agents: AgentState[];
  /** Agents of the catalogue that are not configured. */
  offered: OfferedAgent[];
}
/** GET /agents/models?agent=<name>&runner=<id> */
export interface AgentModelsResponse {
  models: string[];
}

/** POST /pause { reason }; POST /unpause { of? }: `of` names whose pause it is, unless it is your own → { pause } */
export interface PauseResponse {
  pause: Pause | null;
}

/**
 * GET /health and GET /alive, without the prefix of the API and open to everybody, for whoever watches the server from
 * outside. The status of /health is 200 when `ready`, otherwise 503: while the server starts, when tasks have not been
 * looked through for a minute, and when the disk is too full for turns or takes nothing at all. /alive answers the same
 * with 200 in every case. When it does not answer, a restart helps; when only `ready` is false, somebody has to look.
 */
export interface HealthResponse {
  ready: boolean;
  /** Why it is not ready. */
  reason: string | null;
  build: string;
  /** Since when this server runs, by which it can be told from another one. */
  startedAt: string;
  /** Seconds since the tasks were last looked through without an error; null before the first time. */
  tickAgeSeconds: number | null;
  memory: MemoryUse;
}

/**
 * GET /storage, only for operators: what is stored, for whom, and what would make room. Nothing is deleted from here. The parts by
 * space and task are measured at most every ten minutes, which can take a while: the first answer waits for it.
 */
export interface StorageResponse extends StorageUse {
  /** Since the day `since`, 30 days ago at most; null in the first day. If it goes on like that, the limit is reached `limitOn`; null if it is not, or not within ten years. */
  growth: { since: string; bytes: number; limitOn: string | null } | null;
  /** What tasks have left on the machines their agents run on; `here` is the server's own. Both are null for a machine that was not connected, or did not answer, `worktrees` alone if measuring them took too long. What is null is missing in `spaces` and `tasks`. */
  runners: Array<{ name: string; output: number | null; worktrees: number | null }>;
  /** The largest first. */
  spaces: Array<StoredFor & { space: string }>;
  /** The twenty largest. `title` is null if you do not see its space. */
  tasks: Array<StoredFor & { id: number; space: string; title: string | null }>;
  /** What a setting in config.toml would free: `days` is a proposal, `stored` counts for the limit, `output` does not. For the output on other machines, each has the setting itself. */
  room: Array<{ setting: "keepFilesDays" | "keepEventsDays"; days: number; stored: number; output: number }>;
  measuredAt: string;
}

/** POST /stop { minutes }, only for operators: no turn starts any more, and the server stops when the running ones have ended, or after `minutes`. */
export interface StopResponse {
  activeTurns: number;
}

/**
 * Lists. Every one takes `cursor` and `limit` (default 50, at most 200) and returns a `Page`.
 *
 * | Route | Returns | Filters |
 * |---|---|---|
 * | GET /tasks | TaskSummary | state (comma-separated; default: unfinished ones), person, project, parent, automation, needs=person, kind and ref, ids |
 * | GET /tasks/:id/turns, /messages, /waits | Turn, Message, Wait | |
 * | GET /decisions | DecisionSummary | state: open (default), snoozed, answered, withdrawn; task, person, project, q |
 * | GET /automations, /automations/:id/runs | AutomationSummary, AutomationRun | person |
 * | GET /references | ReferenceGroup | kind, state, finished=true |
 * | GET /automations/:id/findings | Finding | |
 * | GET /waits | WaitGroup: what tasks hang on, one entry per condition | person |
 * | GET /instructions/:part/versions | InstructionsText: the present one first | space |
 * | GET /search | SearchHit: the best 200, without finished tasks and closed questions | q, kind, person, finished=true |
 *
 * `person=*` is everybody. Without `person`, people get what is theirs and services everything. All
 * but the lists of one record take `space`; people only ever get what is in spaces they are members
 * of, and a record of any other space does not exist for them (404).
 */
export interface TaskQuery extends PageQuery {
  state?: string;
  person?: string;
  space?: string;
  project?: string;
  parent?: number;
  automation?: number;
  needs?: "person";
  /** These tasks, separated by commas, in whatever state and whomever they work for: to look again at what is known. */
  ids?: string;
  /** Kind and id of a reference. */
  kind?: string;
  ref?: string;
}

export interface PageQuery {
  cursor?: string;
  limit?: number;
}

export interface DecisionQuery extends PageQuery {
  state?: "open" | "snoozed" | "answered" | "withdrawn";
  task?: number;
  person?: string;
  space?: string;
  project?: string;
  q?: string;
}

/** The answer to creating a task and to every command on one. */
export interface TaskResponse {
  task: Task;
  wait: Wait | null;
  /** The question the task waits for, also while its answer is held. */
  decision: Decision | null;
}

/** GET /tasks/:id */
export interface TaskDetail extends TaskResponse {
  /** Where the task writes, its worktrees included. */
  checkouts: Checkout[];
  /** The checkouts it keeps for itself now, and who waits for them. */
  locks: Lock[];
  references: Reference[];
  attachments: Attachment[];
  /** The latest, newest first; their own routes have the rest. */
  turns: Page<Turn>;
  messages: Page<Message>;
  children: Page<TaskSummary>;
  /** The session the next turn would continue, and a person could take over. */
  session: Session | null;
  /** Who asked to take the session over when the running turn ends; null if nobody did. */
  takeOverRequestedBy: string | null;
  /** Turns and tokens of this task and the tasks created from it. */
  usage: { turns: number; tokens: number };
}

/** GET /locks: the checkouts tasks of your spaces keep for themselves, the oldest first */
export interface LocksResponse {
  locks: Lock[];
}

/** GET /worktrees: those that outlived their tasks. They go by themselves once nothing in them would be lost */
export interface WorktreesResponse {
  worktrees: LeftWorktree[];
}

/** GET /spaces: those you are a member of, your own first */
export interface SpacesResponse {
  spaces: Space[];
}

/** GET /spaces/:id; POST /spaces (NewSpace); POST /spaces/:id/update (SpacePatch). GET /spaces/:id/move?runner=&dock=&docks=&agent=&model= answers with SpaceMove: what it would mean to update the space with these */
export interface SpaceResponse {
  space: Space;
}

/**
 * GET /instructions?space=&task=: what tjorch tells an agent, part by part, and the brief one gets that
 * starts now: on the task, or on a new one of the space (default: the caller's own). Sizes are in bytes.
 */
export interface InstructionsResponse {
  space: string;
  parts: {
    /** How a turn ends and how to write for people. Part of tjorch; nobody changes it. */
    protocol: { text: string; bytes: number };
    installation: InstructionsText & { bytes: number };
    space: InstructionsText & { bytes: number };
  };
  brief: { text: string; bytes: number };
}

/** The texts that can be changed: that of the installation by its operator, that of a space by its members. */
export type InstructionsPart = "installation" | "space";

/** POST /instructions/:part { space?, text, revision }; POST /instructions/:part/restore { space?, version, revision }. `revision` is the one the edit is based on. */
export interface InstructionsSaved {
  instructions: InstructionsText;
}

/** GET /docks: the docks your spaces reach, each with the runner it is on; for the operator all there are */
export interface DocksResponse {
  docks: Array<{ runner: string } & DockInfo>;
}

/** POST /tasks/:id/attachments, POST /attachments. GET /attachments/:id, and for a running agent GET /turn/attachments/:id, is the file itself. */
export interface AttachmentResponse {
  attachment: Attachment;
}

/**
 * POST /tasks/:id/references links a task and says what is known; POST /references only says it, and is a 404 if no task you
 * can see is about it. DELETE /tasks/:id/references { kind, id }. Each space has its own record of such a thing.
 */
export interface ReferenceResponse {
  reference: Reference;
}

/**
 * POST /tasks/:id/messages { text, holdSeconds?, attachments?, wake? } → { message, effect }; DELETE /messages/:id → { message }.
 * What a person writes also ends what the task waits for, unless that is a question or a take-over, or `wake` is false.
 */
export interface MessageResponse {
  message: Message;
}
export interface SentMessageResponse extends MessageResponse {
  /** One sentence for whoever wrote it: when the agent reads the message. */
  effect: string;
}

/** GET /decisions/:id, with its evidence */
export interface DecisionResponse {
  decision: Decision;
  task: Task;
}

/** POST /decisions/answers: one or many; each gets its own result, all take effect after the same hold */
export interface AnswersResponse {
  results: AnswerResult[];
}

/** POST /decisions/answers/take-back { answers: AnswerRef[] } */
export interface TakeBackResponse {
  results: TakeBackResult[];
}

/** GET /sessions/:id */
export interface SessionResponse {
  session: Session;
  task: Task;
}

/** GET /automations/:id; POST /automations; POST /automations/:id/enable | disable | update | duplicate | secret. Only operators set, change, copy or move a probe. */
export interface AutomationDetail {
  automation: Automation;
  /** The latest, newest first. */
  runs: Page<AutomationRun>;
  /** What the probe reports, latest first. */
  findings: Finding[];
  /** Questions asked this month by the automation's tasks. */
  questionsThisMonth: number;
  /** When its schedule is due next, as in `AutomationSummary`. */
  next: string | null;
  /**
   * The secret of its webhook, only when it was made just now: with `POST /automations`, `duplicate`,
   * `secret` (which replaces it), or the `update` that gave it a webhook.
   */
  secret?: string;
}

/**
 * POST /webhooks/:id, the address in `Automation.webhook`: an event from outside, as a JSON object of
 * at most 16 kB. It needs no login but the secret, as `Authorization: Bearer <secret>` or as the
 * HMAC of the body in `X-Hub-Signature-256`, and a key in `Idempotency-Key`, `Webhook-Id` or
 * `X-GitHub-Delivery`: the same event starts nothing twice.
 */
export interface WebhookResponse {
  run: number;
  outcome: AutomationRun["outcome"];
}

/** POST /automations/:id/run → { run } */
export interface AutomationRunResponse {
  run: AutomationRun;
}

/**
 * GET /events?after=&task=&limit= → the event log after the cursor.
 * With `Accept: text/event-stream` the response stays open: each event is one SSE message whose
 * `id` is the cursor, so `Last-Event-ID` resumes where the connection broke. A list ends early where it gets long (4 MB).
 * A cursor after the last event is a 409 (cursor_ahead): the server was restored from a copy, so load everything anew.
 */
export interface EventsResponse {
  events: TaskEvent[];
  /** Pass as `after` to get what comes next. */
  cursor: number;
}

/**
 * GET /turns/:id/output?after= → the turn's entries after `after`. A list ends early where it gets long (4 MB).
 * With `Accept: text/event-stream`: the stored entries, then live ones, then `event: end`.
 * The turn's runner keeps them: while it is not connected the answer is 409 `away`; a stream that has begun waits for it.
 */
export interface OutputResponse {
  entries: Entry[];
  /** The list ended early: ask again after its last entry. */
  more: boolean;
  running: boolean;
}

/**
 * What a running agent may do, on its own task unless it says otherwise: POST /turn/end { ending }, /turn/checkpoint { notes },
 * /turn/tell { task, text }, a message to another task of the same tree or space, answered like one of a person,
 * /turn/tasks { task }, /turn/references { reference }, /turn/attachments (NewAttachment) and GET /turn/attachments/:id.
 * The runner on the agent's machine answers, at `$TJORCH_RUNNER`; the server does not know these routes.
 */
export interface TurnAuth {
  turn: number;
  token: string;
}

/** POST /turn/end, /turn/checkpoint. `kept`: the server could not be reached. It gets this as soon as it can, and may still refuse an ending. */
export interface TurnSaid {
  ok: true;
  kept: boolean;
}

/**
 * GET /sessions/:id/terminal (WebSocket, subprotocol `tjorch-terminal`, and `token.<operator token>` for the operator).
 * Only the person who holds the session can control the terminal; others can watch.
 * The terminal lives where the agent runs: it starts with the first connection after a take-over and stays until the
 * hand-back, whatever happens to connections. The server closes one with 1000 when the session is handed back, 1001 when it
 * stops, 4401 when the person is signed out, 4409 when the session has no terminal to show, and 4503 when there is none now,
 * for example because the machine of the agent cannot be reached: then it is worth to connect again.
 */
export type TerminalClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  /** Ask to become the one client whose input and size count. */
  | { type: "control" };

export type TerminalServerMessage =
  /** First message: the screen so far, and whether this client controls the terminal. */
  | { type: "hello"; replay: string; controller: boolean; cols: number; rows: number }
  | { type: "output"; data: string }
  | { type: "control"; controller: boolean }
  /** The CLI ended by itself. The session stays taken over until it is handed back; who connects again starts it again. */
  | { type: "exit" };
