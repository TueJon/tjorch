/**
 * The tjorch plugin contract, version 1.
 *
 * A plugin is an ES module whose default export is a `TjorchPlugin`. It is listed in `config.toml`
 * under `plugins` and runs inside the server process, so it is trusted code. Plugins import this
 * package only — never tjorch's internals — which is what keeps the core free to change.
 */
export const PLUGIN_API_VERSION = 1;

export interface TjorchPlugin {
  /** Unique name; also the key of the plugin's event cursor. */
  name: string;
  /** The contract version the plugin was written for. The server refuses a version it does not know. */
  apiVersion: 1;
  register(api: PluginApi): void | Promise<void>;
}

export interface PluginApi {
  /**
   * Receive every committed task event, in order, starting after the last one this plugin finished.
   * Delivery is at-least-once: if the handler throws, or the server stops, the same event comes
   * again later. Use `event.id` to make side effects idempotent.
   */
  onEvent(handler: (event: PluginEvent) => void | Promise<void>): void;
  /** The same task commands the CLI and UI use. They act as the plugin (`plugin:<name>`). */
  tasks: TaskCommands;
  /** This plugin's table from `config.toml` (`[plugin.<name>]`), or an empty object. */
  config: Record<string, unknown>;
  log(message: string): void;
}

export interface TaskCommands {
  create(input: { goal: string; workspace: string; agent: string; title?: string; parentId?: number; requestId?: string }): PluginTask;
  get(id: number): PluginTask;
  list(filter?: { state?: PluginTask["state"]; parentId?: number }): PluginTask[];
  /** The open wait of a task: why it is waiting, and the question if it needs a decision. */
  wait(id: number): PluginWait | null;
  message(id: number, text: string): PluginTask;
  answer(id: number, waitId: number, answer: string): PluginTask;
  resume(id: number): PluginTask;
  stop(id: number): PluginTask;
  reopen(id: number, instructions: string): PluginTask;
}

export interface PluginTask {
  id: number;
  title: string;
  goal: string;
  workspace: string;
  agent: string;
  parentId: number | null;
  state: "queued" | "running" | "waiting" | "done";
  handover: string | null;
  result: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface PluginWait {
  id: number;
  kind: "decision" | "time" | "task" | "children" | "check" | "human" | "takeover";
  reason: string;
  question: string | null;
  options: string[] | null;
}

/**
 * Event kinds in version 1: task.created, task.waiting, task.woken, task.done, task.reopened,
 * turn.started, turn.disposition, turn.stop_requested, turn.ended, message, decision.answered.
 * New kinds may be added in a minor release; ignore the ones you do not know.
 */
export interface PluginEvent {
  id: number;
  taskId: number | null;
  turnId: number | null;
  actor: string;
  kind: string;
  payload: Record<string, unknown>;
  at: string;
}
