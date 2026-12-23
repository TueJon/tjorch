/**
 * The tjorch HTTP API, version 1: every route with what it takes and returns.
 *
 * - Every request carries `Authorization: Bearer <operator token>`, except the `/turn/*` routes,
 *   which a running agent calls with its turn token in the body.
 * - Every write (POST, DELETE) carries an `Idempotency-Key` header. Sending the same key again
 *   returns the first response and changes nothing; the same key with another request is a 409.
 * - `X-Tjorch-Actor` names who acts (default `local`).
 * - Errors are `{ error, code }` with status 400 (invalid_input), 401, 403 (forbidden),
 *   404 (not_found) or 409 (invalid_state, conflict).
 */
import type {
  AnswerInput,
  AnswerResult,
  Automation,
  AutomationRun,
  DecisionInput,
  Disposition,
  Entry,
  Message,
  NewAutomation,
  NewTask,
  Session,
  Task,
  TaskEvent,
  TaskState,
  Turn,
  Wait,
  WaitGroup,
  WorkspaceInfo,
} from "./types.js";

export const API_VERSION = 1;
export const API_PREFIX = "/api/v1";

/** GET /status */
export interface StatusResponse {
  version: string;
  apiVersion: 1;
  startedAt: string;
  /** Turns running right now. */
  activeTurns: number;
  agents: Array<{ name: string; adapter: string; account: string; takeOver: boolean }>;
  defaultAgent: string | null;
  providers: string[];
  /** Conditions a task can wait on, as `<plugin>:<name>`. */
  checks: string[];
  plugins: string[];
}

export type TaskSummary = Task & { wait: Wait | null };

/** GET /tasks?state=&parent=&automation= */
export interface TaskListResponse {
  tasks: TaskSummary[];
}

/** POST /tasks */
export type CreateTaskRequest = Omit<NewTask, "createdBy">;

/** GET /tasks/:id, and the answer to every task command */
export interface TaskDetail {
  task: Task;
  wait: Wait | null;
  turns: Turn[];
  children: Task[];
  messages: Message[];
  /** The session the next turn would continue, and a person could take over. */
  session: Session | null;
  /** Who asked to take the session over when the running turn ends; null if nobody did. */
  takeOverRequestedBy: string | null;
  /** Turns and tokens of this task and the tasks created from it. */
  usage: { turns: number; tokens: number };
}

/** POST /tasks/:id/resume | stop | reopen | urgent */
export type TaskCommand = { command: "resume" } | { command: "stop" } | { command: "reopen"; instructions: string } | { command: "urgent"; urgent: boolean };

/** POST /tasks/:id/messages → { message }; DELETE /messages/:id → { message } */
export interface MessageResponse {
  message: Message;
}

/** GET /decisions: every open decision with its task, oldest first */
export interface DecisionListResponse {
  decisions: Array<{ wait: Wait; task: Task }>;
}

/** POST /decisions/answers: one or many; each item gets its own result */
export interface AnswersRequest {
  answers: AnswerInput[];
}
export interface AnswersResponse {
  results: AnswerResult[];
}

/** POST /decisions/:id/revise → { wait } */
export type ReviseDecisionRequest = Partial<DecisionInput>;

/** GET /waits: what tasks hang on, one entry per condition */
export interface WaitsResponse {
  waits: WaitGroup[];
}

/** GET /sessions/:id */
export interface SessionResponse {
  session: Session;
  task: Task;
}

/** POST /sessions/:id/takeover → TaskDetail. `after_turn` (default) lets a running turn end first. */
export interface TakeOverRequest {
  when?: "now" | "after_turn";
}

/** POST /sessions/:id/handback → TaskDetail. Ends the terminal; the note goes into the agent's next brief. */
export interface HandBackRequest {
  note: string;
}

/** GET /workspaces */
export interface WorkspacesResponse {
  workspaces: WorkspaceInfo[];
  /** Providers that could not be asked, with the reason. */
  errors: Array<{ provider: string; error: string }>;
}

/** GET /automations */
export interface AutomationListResponse {
  automations: Automation[];
}

/** GET /automations/:id; POST /automations; POST /automations/:id/enable | disable | update */
export interface AutomationDetail {
  automation: Automation;
  /** Newest first. */
  runs: AutomationRun[];
  /** Questions asked this month by the automation's tasks. */
  questionsThisMonth: number;
}

/** POST /automations/:id/update: `revision` is the one the edit was based on. */
export type UpdateAutomationRequest = Partial<NewAutomation> & { revision: number };

/** POST /automations/:id/run → { run } */
export interface AutomationRunResponse {
  run: AutomationRun;
}

/**
 * GET /events?after=&task=&limit= → the event log after the cursor.
 * With `Accept: text/event-stream` the response stays open: each event is one SSE message whose
 * `id` is the cursor, so `Last-Event-ID` resumes where the connection broke.
 */
export interface EventsResponse {
  events: TaskEvent[];
  /** Pass as `after` to get what comes next. */
  cursor: number;
}

/**
 * GET /turns/:id/output?after= → the turn's entries after `after`.
 * With `Accept: text/event-stream`: the stored entries, then live ones, then `event: end`.
 */
export interface OutputResponse {
  entries: Entry[];
  running: boolean;
}

/** POST /turn/disposition | checkpoint | tasks: the three things a running agent may do. */
export interface TurnAuth {
  turn: number;
  token: string;
}
export type TurnDispositionRequest = TurnAuth & { disposition: Disposition };
export type TurnCheckpointRequest = TurnAuth & { handover: string };
export type TurnTaskRequest = TurnAuth & { task: Partial<Pick<NewTask, "goal" | "title" | "agent" | "workspace" | "provider" | "workspaceOptions" | "urgent">> };

/**
 * GET /sessions/:id/terminal (WebSocket, subprotocols `tjorch-terminal` and `token.<operator token>`).
 * The terminal lives on the server: it starts with the first connection after a take-over and stays
 * until the hand-back, whatever happens to connections.
 */
export type TerminalClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  /** Ask to become the one client whose input and size count. */
  | { type: "control" };

export type TerminalServerMessage =
  /** First message: the screen so far, and whether this client controls the terminal. */
  | { type: "hello"; replay: string; controller: boolean; cols: number; rows: number; running: boolean }
  | { type: "output"; data: string }
  | { type: "control"; controller: boolean }
  /** The CLI ended. The session stays taken over until it is handed back. */
  | { type: "exit"; code: number | null };
