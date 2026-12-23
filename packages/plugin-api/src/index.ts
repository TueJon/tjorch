/**
 * The tjorch plugin contract, version 2.
 *
 * A plugin is a folder with a manifest, `tjorch-plugin.json`, and an ES module whose default export is a
 * `TjorchPlugin`. The operator adds it with `tjorch plugin add`. It runs inside the server process, so it is
 * trusted code: the manifest says what it is for and keeps mistakes small, it does not lock anything in.
 * Plugins import this package only — never tjorch's internals — which is what keeps the core free to
 * change; whatever else one needs lies in its folder.
 */
import type { AccountState, AgentDefinition, AnswerInput, AnswerResult, ContextInfo, ContextRef, Decision, DecisionInput, Identity, Message, NewTask, Reference, ReferenceInput, Task, TaskEvent, TaskState, Wait } from "@tjorch/client";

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
   * so an event that is delivered twice has its effect once.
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
  contexts: {
    /** Adds a kind of context tasks can have, next to the built-in `directory`. */
    register(provider: ContextProvider): void;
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
  message(id: number, text: string): Message;
  /** Changes an open decision, e.g. when what it was about has moved on. */
  reviseDecision(id: number, patch: Partial<DecisionInput> & { person?: string }): Decision;
  resume(id: number): Task;
  stop(id: number): Task;
  reopen(id: number, instructions: string): Task;
  setUrgent(id: number, urgent: boolean): Task;
  /** Ends a task without a result. */
  close(id: number, reason: string): Task;
  /** Says which thing outside of tjorch a task is about, and what is known about that. */
  link(id: number, reference: ReferenceInput): Reference;
  /** Says what has become of such a thing, for all tasks that are about it. */
  updateReference(reference: ReferenceInput): Reference;
}

/** What only a person can do: go on for a task that waits for one, and answer the questions addressed to them. */
export interface PersonCommands extends TaskCommands {
  /** Answers one or many decisions; each item gets its own result. */
  answer(items: AnswerInput[], options?: { holdSeconds?: number }): AnswerResult[];
}

/**
 * Says on which account a task's next turn runs. Asked before every turn; `null` leaves it to the
 * configuration. A refusal keeps the task in the queue with the reason on it, and the plugin is not
 * asked again before `until`, or half a minute later. Other tasks go on.
 */
export type ChooseAccount = (request: {
  task: Task;
  adapter: string;
  /** The account the agent is configured with. */
  account: string;
  /** The account the task's session belongs to. On any other the next turn starts with an empty context. */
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

/** What a provider is asked to start: the agent and its arguments, not a finished command line. */
export interface CommandRequest {
  /** Id of the agent's adapter: `claude`, `codex`, `generic`. */
  agent: string;
  /** The agent's program as configured. */
  command: string;
  args: string[];
  /** A headless turn, or a terminal a person sits at. */
  mode: "headless" | "terminal";
  context: ContextRef;
  taskId: number;
  sessionId: number;
}

export interface Argv {
  command: string;
  args: string[];
  cwd: string;
  /** Added to the environment of the process. */
  env: Record<string, string>;
}

/**
 * Where agents get their instructions, skills and tools from. tjorch asks a provider which contexts
 * there are (`list`), where one lies (`open`), and for the command line that starts an agent with it
 * (`command`). What a task writes, with its locks and worktrees, is not the provider's business.
 */
export interface ContextProvider {
  id: string;
  /** The contexts a person can choose from. */
  list(person: string): Promise<ContextInfo[]>;
  /** Refuses a context that does not exist. `directory` is where it lies, or null if only the provider knows. Called before every turn. */
  open(context: ContextRef): Promise<{ directory: string | null }>;
  /**
   * The command line for a headless turn or a terminal; both go through here, so both get the same
   * rules and environment. `cwd` is where the agent should start: the context's directory, or the
   * task's worktree of it.
   */
  command(cwd: string | null, request: CommandRequest): Promise<Argv>;
}
