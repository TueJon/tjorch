/** Where a task is in its life. `waiting` always has exactly one active Wait explaining why. */
export type TaskState = "queued" | "running" | "waiting" | "done";

/** Why a task is waiting and what wakes it. */
export type WaitKind = "decision" | "time" | "task" | "children" | "human";

/** How the agent process of a turn ended. Independent of what the agent decided. */
export type TurnExit = "ok" | "failed" | "stopped" | "interrupted";

/** The explicit next action an agent chooses to end its turn. */
export type Disposition =
  | { kind: "next"; handover: string }
  | { kind: "ask"; question: string; options?: string[] }
  | { kind: "wait"; reason: string; until?: string; forTask?: number; forChildren?: boolean }
  | { kind: "handback"; reason: string }
  | { kind: "done"; result: string };

export interface Task {
  id: number;
  title: string;
  goal: string;
  workspace: string;
  agent: string;
  agentOptions: Record<string, unknown>;
  parentId: number | null;
  state: TaskState;
  handover: string | null;
  result: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface Turn {
  id: number;
  taskId: number;
  seq: number;
  agent: string;
  sessionRef: string | null;
  startedAt: string;
  endedAt: string | null;
  exit: TurnExit | null;
  disposition: Disposition | null;
  diagnostic: string | null;
  /** True when this turn exists only because the previous one ended without a disposition. */
  reminder: boolean;
  stopRequested: boolean;
}

export interface Wait {
  id: number;
  taskId: number;
  kind: WaitKind;
  reason: string;
  wakeAt: string | null;
  forTask: number | null;
  question: string | null;
  options: string[] | null;
  answer: string | null;
  createdAt: string;
  closedAt: string | null;
}

export interface TaskEvent {
  id: number;
  taskId: number;
  turnId: number | null;
  actor: string;
  kind: string;
  payload: Record<string, unknown>;
  at: string;
}

export interface NewTask {
  goal: string;
  workspace: string;
  agent: string;
  title?: string;
  agentOptions?: Record<string, unknown>;
  parentId?: number;
  createdBy?: string;
  /** Same key + same actor returns the task created the first time. */
  requestId?: string;
}

/** A schedule that creates ordinary tasks. Nothing about how they run is special. */
export interface Automation {
  id: number;
  title: string;
  /** Five-field cron expression in the server's local time. */
  schedule: string;
  goal: string;
  agent: string;
  workspace: string;
  enabled: boolean;
  /** The minute (ISO) this automation last created a task for. */
  lastSlot: string | null;
  createdAt: string;
}

export type NewAutomation = Pick<Automation, "schedule" | "goal" | "agent" | "workspace"> & { title?: string };

/** Thrown for a command that is not valid in the task's current state. */
export class CommandError extends Error {
  constructor(public readonly code: "not_found" | "invalid_state" | "invalid_input" | "forbidden", message: string) {
    super(message);
    this.name = "CommandError";
  }
}
