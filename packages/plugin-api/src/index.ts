/**
 * The tjorch plugin contract, version 2.
 *
 * A plugin is a folder with a manifest, `tjorch-plugin.json`, and an ES module whose default export is a
 * `TjorchPlugin`. The operator adds it with `tjorch plugin add`. It runs inside the server process, so it is
 * trusted code: the manifest says what it is for and keeps mistakes small, it does not lock anything in.
 * Plugins import this package only — never tjorch's internals — which is what keeps the core free to
 * change; whatever else one needs lies in its folder.
 */
import type { AccountState, AgentDefinition, AnswerInput, AnswerResult, AutomationEvent, Decision, DecisionInput, Identity, Message, NewTask, Reference, ReferenceInput, Task, TaskEvent, TaskState, Wait } from "@tjorch/client";

export type * from "@tjorch/client";

export const PLUGIN_API_VERSION = 2;

export interface TjorchPlugin {
  /** Unique name, the `id` of the manifest; also the key of the plugin's event cursor and the prefix of its checks. */
  name: string;
  /** The contract version the plugin was written for. The server refuses a version it does not know. */
  apiVersion: 2;
  register(api: PluginApi): void | Promise<void>;
}

export interface PluginApi {
  /**
   * Receive every committed event, in order, starting after the last one this plugin finished.
   * Delivery is at-least-once: if the handler throws, or the server stops, the same event comes
   * again later. Use `event.id` to make side effects idempotent.
   */
  onEvent(handler: (event: TaskEvent) => void | Promise<void>): void;
  /** The same task commands the CLI and UI use. They act as the plugin, a service, which decides nothing. */
  tasks: TaskCommands;
  /**
   * The same commands on behalf of a person. Only for a plugin that has verified who they are, such as
   * a chat bot that knows whose chat a message came from: what is done here counts as done by them.
   */
  as(person: string): PersonCommands;
  identity: {
    /**
     * Finds out whom a request comes from, for example by the signed header of a login in front of the
     * server. Asked for every request that does not carry the operator token, if config.toml names this
     * plugin as the `login`.
     */
    register(authenticate: Authenticate): void;
  };
  login: {
    /** Logs people in somewhere else, for example at an OpenID Connect provider, if config.toml names this plugin as the `login`. */
    register(login: LoginProvider): void;
  };
  /**
   * Runs task commands once per key, all or nothing. A repeat with the same key changes nothing and
   * returns what the first run returned. Derive the key from the event (`created-for-${event.id}`),
   * so an event that is delivered twice has its effect once. `commands` waits for nothing: an async
   * function, or one that returns a promise, is refused and nothing of it has happened.
   */
  once<T>(key: string, commands: () => T): T;
  checks: {
    /** Provides the condition `<plugin>:<name>` that tasks can wait on. */
    register(name: string, check: CheckProvider): void;
    /**
     * Says that a condition may have changed (a webhook arrived): it is polled now instead of at its
     * next interval. `args` narrows this to waits whose arguments contain these. With a `result`
     * nothing is polled, because the plugin already knows.
     */
    signal(name: string, args?: Record<string, unknown>, result?: { done: boolean; evidence?: unknown }): void;
  };
  accounts: {
    /** Takes over the choice of the account a turn runs on. Only one plugin can do that. */
    register(choose: ChooseAccount): void;
  };
  automations: {
    /**
     * Something happened that automations may be waiting for: starts every one that listens to
     * `<plugin>:<name>`, each once per `key`. The payload goes into the brief of the tasks, as data.
     */
    event(name: string, event: AutomationEvent): void;
  };
  agents: {
    /**
     * Adds an agent, as config.toml does. If config.toml has one of that name, that one stays: the
     * operator decides which programs run.
     */
    register(name: string, agent: AgentDefinition): void;
  };
  /**
   * Called when the plugin is removed or switched off, or the server stops: end timers and connections.
   * After that nothing here answers any more.
   */
  onStop(handler: () => void | Promise<void>): void;
  /** This plugin's table from `config.toml` (`[plugin.<name>]`), or an empty object. */
  config: Record<string, unknown>;
  log(message: string): void;
}

/**
 * A login of its own. tjorch sends the browser away, takes it back at one address, and from then on keeps
 * the login itself: a cookie, how long it lasts, signing out. The plugin only says who came back.
 */
export interface LoginProvider {
  /** What the button says, e.g. "Log in with Example". */
  title?: string;
  /** Where to send the browser. `keep` is given to `finish` and never leaves the server: a nonce, a PKCE verifier. */
  start(request: { callback: string; state: string }): Promise<{ redirect: string; keep?: unknown }>;
  /**
   * The browser came back to `callback`; `url` has everything the login service added. tjorch has checked
   * that it is the browser that was sent away. Throw to refuse; the message is shown.
   */
  finish(request: { url: URL; callback: string; state: string; keep: unknown }): Promise<LoggedIn>;
  /** Somebody signs out. Returns where the browser has to go to be signed out there as well. */
  end?(request: { person: string; keep: unknown; returnTo: string }): Promise<{ redirect?: string }>;
  /**
   * The login service calls `POST /api/v1/login/notify` when somebody signed out there or was locked. Check
   * that it is the service; the logins of that session, or all of that person, end here.
   */
  notify?(request: { headers: Record<string, string | string[] | undefined>; body: string }): Promise<{ session: string } | { person: string }>;
}

export interface LoggedIn {
  /** Lasting and unique; what the person's tasks and decisions are stored under. */
  id: string;
  name?: string;
  /** May manage people and plugins. */
  operator?: boolean;
  /** When this login ends, however much it is used. */
  expiresAt?: Date;
  /** The login service's name for this login, which `notify` may give. */
  session?: string;
  /** Given to `end`. Stored in the database: no more than it needs. */
  keep?: unknown;
}

export interface TaskCommands {
  create(input: NewTask): Task;
  get(id: number): Task;
  list(filter?: { state?: TaskState; parentId?: number }): Task[];
  /** What a task hangs on right now. An event may be older than that; it carries what it was about. */
  wait(id: number): Wait | null;
  decision(id: number): Decision;
  /** What a person writes also ends what the task waits for, unless that is a question or `wake` is false. What a plugin writes itself is read with the next turn. */
  message(id: number, text: string, options?: { wake?: boolean }): Message;
  /** Changes an open decision, e.g. when what it was about has moved on. */
  reviseDecision(id: number, patch: Partial<DecisionInput> & { person?: string }): Decision;
  resume(id: number): Task;
  /** Gives the task to another agent or model, from its next turn on, which then starts with an empty context and the saved notes. */
  assign(id: number, to: { agent?: string; model?: string | null }): Task;
  /**
   * Lets the task begin anew with an empty context and the saved notes. A plugin may do so by itself for a task whose
   * last turn failed (event `turn.ended` with the exit `failed`), so that it can go on with another agent; for any
   * other that waits for a person only in the name of one.
   */
  restart(id: number): Task;
  stop(id: number): Task;
  reopen(id: number, instructions: string): Task;
  setUrgent(id: number, urgent: boolean): Task;
  /** Ends a task without a result. If tasks created from it are not finished, `children` has to say whether they are closed too or go on. */
  close(id: number, reason: string, children?: "close" | "keep"): Task;
  /** Says which thing outside of tjorch a task is about, and what is known about that. */
  link(id: number, reference: ReferenceInput): Reference;
  /** Says what has become of such a thing, for all tasks that are about it. Throws if there is none. */
  updateReference(reference: ReferenceInput): Reference;
}

/** What only a person can do: go on for a task that waits for one, and answer the questions addressed to them. */
export interface PersonCommands extends TaskCommands {
  /** Answers one or many decisions; each item gets its own result. */
  answer(items: AnswerInput[], options?: { holdSeconds?: number }): AnswerResult[];
  /** Lifts what holds an account (event `account.held`): it works again, or there is more quota. */
  releaseAccount(account: string): void;
}

/**
 * Says on which account a task's next turn runs. Asked before every turn; `null` leaves it to the
 * built-in choice between the accounts of the agent. A refusal keeps the task in the queue with the reason on it, and the plugin is not
 * asked again before `until`, or half a minute later. Other tasks go on.
 */
export type ChooseAccount = (request: {
  task: Task;
  adapter: string;
  /** The accounts the agent is configured with. */
  candidates: string[];
  /** The account the task's session belongs to. On any other the next turn starts with an empty context, unless the agent has `sharedSessions`. */
  session: string | null;
  accounts: AccountState[];
}) => Promise<AccountChoice | null> | AccountChoice | null;

export type AccountChoice = { account: string; env?: Record<string, string> } | { refuse: string; until?: string };

/** What an authentication hook gets to see of a request. */
export interface AuthRequest {
  headers: Record<string, string | string[] | undefined>;
  /** The address the connection comes from. */
  remoteAddress: string | null;
}

/** Says who makes a request, or null when it cannot tell. It must verify, never just read a name. */
export type Authenticate = (request: AuthRequest) => Promise<Identity | null> | Identity | null;

/**
 * A condition the server checks so that no agent has to: CI finished, a pull request merged, a
 * deploy went live. `poll` is called at an interval while at least one task waits on the check with
 * these arguments, and at once after `signal`.
 */
export interface CheckProvider {
  /** `done: true` wakes the waiting tasks. `evidence` is stored and goes into their brief. Throwing counts as "not yet". */
  poll(args: Record<string, unknown>): Promise<{ done: boolean; evidence?: unknown }>;
  /** Seconds between polls. Default 30. */
  intervalSeconds?: number;
}

export interface Argv {
  command: string;
  args: string[];
  cwd: string;
  /** Added to the environment of the process. */
  env: Record<string, string>;
}

