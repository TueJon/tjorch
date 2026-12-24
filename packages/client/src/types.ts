/**
 * The records of tjorch, as the API returns them. The core, the server, the CLI and every client
 * share these definitions; nothing here has behaviour.
 */

import type { Ending, ReferenceDetails } from "./requests.js";

/**
 * Who did something. A `person` has been verified by the server's authentication; a `service` is a
 * plugin or a program with a login of its own; an `agent` is named by its task;
 * `tjorch` is the server itself. Only a person may be shown as one.
 */
export interface Actor {
  kind: "person" | "service" | "agent" | "tjorch";
  id: string;
}

/** Whom a request comes from, as the server's authentication found out. */
export interface Identity {
  kind: "person" | "service";
  id: string;
  /** For display; `id` is what is stored. */
  name?: string;
  /** May manage people and plugins. Everybody else is a member. */
  operator?: boolean;
}

/** The parts of the plugin contract a plugin can use, as its manifest names them. */
export type PluginPart = "events" | "checks" | "automations" | "accounts" | "login" | "http";

/** `tjorch-plugin.json` in the folder of a plugin. */
export interface PluginManifest {
  /** Small letters, digits and hyphens. Also its `name`, its table `[plugin.<id>]` and the prefix of its checks. */
  id: string;
  version: string;
  title?: string;
  /** The version of the plugin contract. */
  apiVersion: number;
  /** The module, relative to the folder. */
  main: string;
  /** What it adds to tjorch. It gets no more than that. */
  provides: PluginPart[];
  /** What has to be there before it can run. */
  needs?: {
    /** Programs on the PATH of the server. */
    programs?: string[];
    /** Settings in `[plugin.<id>]`. */
    settings?: string[];
  };
}

export interface PluginState {
  id: string;
  title: string | null;
  /** Null for a module that config.toml names and that has no manifest. */
  version: string | null;
  /** Null: not known, so everything. */
  provides: PluginPart[] | null;
  /** Where it came from. */
  source: string;
  /** `config`: named in config.toml, runs from where it lies. `added`: allowed in one version, runs from the server's own copy. */
  origin: "config" | "added";
  running: boolean;
  /** There is something to see at `/plugins/<id>/`. */
  page: boolean;
  /** Why it is switched off. */
  problem: string | null;
  /** Something about it that keeps nothing from working. */
  note: string | null;
}

/** What is in the folder of a plugin. */
export interface FoundPlugin {
  source: string;
  /** Null if the manifest cannot be read. */
  manifest: PluginManifest | null;
  /** What keeps it from running, apart from nobody having added it. */
  problem: string | null;
  /** The version that was added, if there is another one in the folder now, or other files. */
  added: string | null;
}

/** Somebody who may log in. */
export interface Person {
  id: string;
  name: string | null;
  operator: boolean;
  /** False while an invitation has not been accepted. */
  joined: boolean;
  /** How many browsers and command lines they are logged in with. */
  logins: number;
  invitedUntil: string | null;
}

/** Where somebody is logged in. */
export interface OwnLogin {
  id: string;
  /** What the machine of a command line is called. Null for a browser. */
  device: string | null;
  /** When it was used last, to the hour. */
  seenAt: string;
  /** When it ends in any case. Null for one from before there was such an end. */
  endsAt: string | null;
  /** Whether it is the one that asks. */
  current: boolean;
}

/** What starts the agents of a machine. */
export interface KnownRunner {
  id: string;
  name: string;
  /** It is part of the server. */
  builtIn: boolean;
  /** Whether it is the one that new spaces begin on. */
  default: boolean;
  connected: boolean;
  /** How far its clock is ahead of the server's, as of the start of the connection. Null while there is none. */
  clockMs: number | null;
  /** When it was heard of last, to the minute while it is connected. Null as long as it has never been. */
  seenAt: string | null;
  pairedAt: string | null;
  revokedAt: string | null;
  /** Why it was turned away when it tried last, if it has not been let in since. Another machine with a copy of its data may be the one that was. */
  refused: TurnedAway | null;
}

/** A machine as everybody sees it whose spaces are on it. */
export interface StatusRunner extends Pick<KnownRunner, "id" | "name" | "connected" | "seenAt" | "revokedAt"> {
  spaces: string[];
}

export type RunnerRefusal = "protocol" | "unknown" | "revoked" | "behind" | "taken";

export interface TurnedAway {
  why: RunnerRefusal;
  text: string;
  /** The version of its tjorch. */
  build: string;
  at: string;
}

/** What a code for a runner is good for. */
export interface RunnerInvitation {
  /** What it is to be called. */
  name: string | null;
  /** The runner in whose place the machine comes. */
  replaces: { id: string; name: string } | null;
  until: string;
}

/** How people log in to this server. Exactly one way is active. */
export interface LoginInfo {
  /** `password`, or the id of the plugin that does it. */
  login: string;
  /**
   * `password`: send name and password to `POST /login`. `redirect`: send the browser to `GET /login/start`.
   * `request`: something in front of the server signs every request; there is nothing to do here.
   */
  kind: "password" | "redirect" | "request";
  title: string | null;
  /** Why nobody can log in this way now. The operator token always works. */
  problem: string | null;
  /** Why the login service has just not let this browser in. Known for a minute, or until it is in. */
  refused: string | null;
  you: Identity | null;
}

/** Something about the server that gets tight, or a machine that people miss. It is there as long as that lasts. */
export interface Warning {
  /** `storage`: what the server may store (`maxStorageGb`). `disk`: the disk of its data directory. `memory`: that of its container or service. `ended`: it was ended for lack of memory within the last day. `runner`: a machine is away on which work waits; `since` is when it was heard of last. */
  kind: "storage" | "disk" | "memory" | "ended" | "runner";
  text: string;
  since: string;
}

/** Megabytes, 1024 of them in a gigabyte as in `TJORCH_MEMORY=1g`: what the server and all it has started use, without the kernel's cache of files, and the limit of the container or service it runs in, null if there is none. */
export interface MemoryUse {
  usedMb: number;
  limitMb: number | null;
}

/** What the server stores, in bytes. */
export interface StorageUse {
  /** The size of its file, and how much of that is room of deleted rows, which is used again. */
  database: { bytes: number; free: number };
  /** Equal files count once. */
  attachments: number;
  copies: number;
  /** What counts for the limit: all three without what is free in the database. */
  total: number;
  /** `maxStorageGb`; null if there is none. */
  limit: number | null;
  /** The disk of the data directory, with whatever else is on it. */
  disk: { bytes: number; free: number };
}

/** What belongs to a task or space, in bytes: of the database about, and an attachment that several tasks have counts for each. */
export interface StoredFor {
  database: number;
  attachments: number;
  /** On the machine its agents run on. */
  output: number;
  worktrees: number;
}

/** What somebody wants to be told on their devices. Everything is on until they say otherwise. */
export interface PushSettings {
  /** A question for them, or a task of theirs that does not go on without a person. */
  waiting: boolean;
  /** A task they have created is done. */
  finished: boolean;
  /** Whether a message has the title of the question or task and the name of its space; otherwise only that there is something. */
  content: boolean;
}

/** A browser of yours that is told. */
export interface PushDevice {
  id: number;
  label: string;
  createdAt: string;
  /** When a push service last took a message for it. */
  sentAt: string | null;
  /** Why the last message did not get through. */
  problem: string | null;
}

/** What the service worker of a web UI gets, encrypted for that browser alone. The words are up to the web UI. */
export interface PushMessage {
  /** `question` and `stuck`: a task waits for the person, with a question or because it cannot go on. `done`: a task of theirs is. `warning`: something about the server gets tight, for operators; `title` says what. */
  kind: "question" | "stuck" | "done" | "warning" | "test";
  task?: number;
  /** With a question. */
  decision?: number;
  /** Which one, with a warning. */
  warning?: number;
  /** Of the question or the task. Left out with the name of the space if the person wants no content. */
  title?: string;
  space?: string;
  /** It does not wait any more: what was shown can go. */
  gone?: true;
}

/**
 * Where a task is in its life. `waiting` always has exactly one open Wait explaining why. `done` has
 * a result; `closed` ended without one, because a person closed the task or rejected what it asked.
 */
export type TaskState = "queued" | "running" | "waiting" | "done" | "closed";

/**
 * Why a task is waiting and what ends the wait.
 * - `decision`: a person answers the question.
 * - `time`, `task`, `children`, `check`: a condition the server checks by itself.
 * - `person`: a person owns the next move (the agent is stuck, a failure, a used-up budget).
 * - `takeover`: a person holds the agent's session in a terminal until they hand it back.
 */
export type WaitKind = "decision" | "time" | "task" | "children" | "check" | "person" | "takeover";

/**
 * Why a task waits for a person, so that a client can say it in its own words; `reason` has the particulars.
 * - `stuck`: the agent cannot continue and said why.
 * - `stopped`: a person stopped it.
 * - `failed`: its turn broke off, or could not start.
 * - `no_ending`: the agent ended twice without saying how to go on.
 * - `circle`: it chose to wait for a task that waits for it.
 * - `budget`: its turns or tokens are used up.
 * - `handed_over`: the person it worked for was removed.
 */
export type PersonCause = "stuck" | "stopped" | "failed" | "no_ending" | "circle" | "budget" | "handed_over";

/** How the agent process of a turn ended. Independent of what the agent decided. */
export type TurnExit = "ok" | "failed" | "stopped" | "interrupted";

/**
 * Why a turn did not end cleanly, when the cause is known. The first four are not the task's fault,
 * so it continues by itself, a limited number of times. Everything else goes to a person.
 */
export type Failure =
  /** The account's quota is used up. The account is held until `resetAt`, or for half an hour if that is unknown, and the task goes on with another one, or on this one then. */
  | { kind: "quota"; resetAt: string | null }
  /** The provider refused the login or the bill. The account is held, and the task goes on with another one, or on this one once it works again. */
  | { kind: "account" }
  /** The provider was overloaded or the connection broke. After the third time in a row on an account that is held as well. */
  | { kind: "transient" }
  /** TJorch stopped on the agent's machine during the turn: `planned` when it was asked to, otherwise it crashed. */
  | { kind: "restart"; planned: boolean }
  /** Nobody knows: a person has declared the agent's machine lost. */
  | { kind: "lost" }
  | { kind: "killed"; signal: string }
  | { kind: "timeout" }
  /** The agent printed nothing for too long. */
  | { kind: "silence" }
  /** The token budget was used up in the middle of the turn. */
  | { kind: "budget" }
  | { kind: "error" };

/** How long, in characters, the texts may be that people read about a task. Set in the configuration. */
export interface TextLimits {
  questionTitle: number;
  background: number;
  /** What an option of a question brings about. */
  effect: number;
  taskTitle: number;
  /** The first line of a result. */
  resultLine: number;
  /** The instructions of the installation and of a space, each. */
  instructions: number;
}

export interface DecisionOption {
  id: string;
  label: string;
  /** What happens when it is chosen. */
  effect: string;
  recommended: boolean;
}

/**
 * A question to a person who knows nothing about the task: title, background and effects have to be
 * enough to answer it. They are short, in the language of the space, and hold no hashes, paths, long
 * ids or commands; `TextLimits` says how short.
 */
export interface Decision {
  id: number;
  taskId: number;
  /** The person it is addressed to. */
  person: string;
  /**
   * `open`: to be answered. `snoozed`: put off by the person. `held`: answered, but the answer can
   * still be taken back. `answered`: the answer has taken effect. `withdrawn`: ended without one.
   */
  state: "open" | "snoozed" | "held" | "answered" | "withdrawn";
  /** The question itself, ending with a question mark. */
  title: string;
  /** What this is about and why it comes now. */
  background: string;
  /** Everything else, for who wants to know more. Shown only on request. */
  details: string | null;
  /** Empty for a free-text question; otherwise exactly one option is recommended. */
  options: DecisionOption[];
  /** What the question is based on, to look at before answering. */
  evidence: Evidence | null;
  /**
   * What must still be true when the answer takes effect, for example that a branch is at the commit
   * the question is about. If it is not, nothing is sent and the question comes back.
   */
  premise: CheckRef | null;
  /** Until when an answer is of use; then the agent goes on without one. */
  until: string;
  /** Grows whenever the question changes and whenever an answer comes to nothing; an answer names the revision it was given to. */
  revision: number;
  /** Why the question came back although it had been answered. */
  changed: { at: string; evidence: unknown; answer: Answer } | null;
  /** The latest answer to the same question, asked before by this task or another one of its automation. */
  earlier: { decision: number; at: string; by: Actor; answer: string } | null;
  snooze: Snooze | null;
  answer: Answer | null;
  askedAt: string;
  closedAt: string | null;
}

/** What was changed, checked and compared, as data, so that every client can show it its own way. */
export interface Evidence {
  reasoning: string | null;
  checks: Array<{ name: string; state: "ok" | "failed" | "running" | "unknown"; note: string | null }>;
  comparison: { title: string; columns: string[]; rows: string[][] } | null;
  /** `diff` in the unified format of git, without the header of the file. */
  files: Array<{ path: string; added: number; removed: number; diff: string | null }>;
  /** Ids of attachments of the task. */
  attachments: number[];
}

/** A decision as lists show it. `GET /decisions/:id` has the evidence. */
export type DecisionSummary = Omit<Decision, "evidence"> & { hasEvidence: boolean; task: Pick<Task, "id" | "title" | "project" | "state"> };

export interface Answer {
  /** Id of the chosen option, or null. */
  option: string | null;
  text: string | null;
  /** The person does not want this done: the task is closed, and whoever waits for it learns that. */
  reject: boolean;
  /** With a rejection: what becomes of unfinished tasks created from the task. */
  children?: "close" | "keep";
  by: Actor;
  at: string;
  /** From then on it cannot be taken back. */
  effectiveAt: string;
}

/** `changed`: the decision was changed or withdrawn after it was shown; nothing was applied. */
export interface AnswerResult {
  decision: number;
  result: "answered" | "already_answered" | "changed";
  /** The decision as it is now, so a client can show it again. */
  current: Decision;
}

/** `too_late`: the answer has taken effect. `changed`: the question has another answer by now, which stays. */
export interface TakeBackResult {
  decision: number;
  result: "taken_back" | "not_answered" | "too_late" | "changed";
  current: Decision;
}

/** A person's own wait: the question comes back at a time, or earlier when something has happened. */
export interface Snooze {
  until: string;
  /** Comes back when this task is finished or needs a person. */
  forTask: number | null;
  /** Comes back when this check is true. */
  check: CheckRef | null;
  reason: string;
  by: Actor;
  at: string;
}

/** A condition the server can look up, e.g. `github:ci`, provided by a plugin or built in. */
export interface CheckRef {
  name: string;
  args: Record<string, unknown>;
}

/**
 * Where tasks live. Its members see its tasks, questions and automations, and nobody else
 * does. It says in which dock every task starts, which other docks tasks may reach, and what holds
 * for all of them. Everybody has a space of their own from the first login.
 */
export interface Space {
  /** A short name, such as `shop`. */
  id: string;
  /** The runner its tasks run at, by its id. */
  runner: string;
  title: string;
  /** The person whose own space it is; null for one that was made to be shared. */
  owner: string | null;
  members: string[];
  /** The dock every task starts in. */
  dock: string;
  /** The other docks its tasks may reach. */
  docks: SpaceDock[];
  /** What tasks run with that name no agent. */
  agent: string | null;
  model: string | null;
  /** The language its people read, as a tag such as `de`; null when nothing is said about it. */
  language: string | null;
  /** Its tasks change git repositories in a worktree of their own, unless they say otherwise. */
  worktree: boolean;
  revision: number;
  createdAt: string;
}

/** `always`: every task has it. `on_request`: only a task that names it. */
export interface SpaceDock {
  id: string;
  attach: "always" | "on_request";
}

/** A text every agent is told: of the installation, or of a space. Each save is a revision of its own; 0 is a text nobody has written yet. */
export interface InstructionsText {
  text: string;
  revision: number;
  by: Actor | null;
  at: string | null;
}

/** A dock of this machine: a workspace with the instructions, skills and tools of an agent. */
export interface DockInfo {
  id: string;
  title: string;
  directory: string;
  /** Whether other docks can attach it. That is said in agentdock, not in tjorch. */
  attachable: boolean;
}

/** A checkout a task changes. Without a worktree it is locked for the task from its first turn until the task is finished. */
export interface Write {
  /** The root of the git checkout, or the directory itself outside of git. In a request: any directory in it; `.` is that of the entry dock. */
  directory: string;
  /** Work in a git worktree on a branch of its own instead, so that others can work on the repository as well. */
  worktree: boolean;
  /** What the worktree's branch starts from. Default: the parent task's branch, else the default branch. */
  base: string | null;
  /** Whether it is a git checkout. Null while nobody has looked at the directory on the machine it is on; that happens before the task starts. */
  git: boolean | null;
}

/** A checkout a task keeps for itself until it is finished. */
export interface Lock {
  path: string;
  task: { id: number; title: string; state: TaskState };
  since: string;
  /** The queued tasks that want to change something there. */
  waiting: number[];
}

/** A worktree that outlived its task, because there is something in it that is nowhere else. */
export interface LeftWorktree {
  task: { id: number; title: string };
  path: string;
  branch: string;
  /** How many files are not committed, as of the last look. */
  uncommitted: number;
  /** What would be lost with it, in words, as of the last look, once an hour. Null before the first one. */
  why: string | null;
}

/** Where a task really writes. */
export interface Checkout {
  checkout: string;
  /** The checkout itself, or the task's worktree of it; null until that is made. */
  path: string | null;
  /** The worktree's branch, the agent's own if it has made one; null when there is no worktree. */
  branch: string | null;
  /** The commit the worktree began from; before it is made, what the task names. */
  base: string | null;
  /** Why the repository could not be brought up to date when the worktree was made; it may start from an old state. */
  outdated: string | null;
}

/** A checkout on a machine its task has gone away from. It stays there, and with it what is nowhere else. */
export interface LeftBehind {
  directory: string;
  /** Null if none is checked out, or nobody knows. */
  branch: string | null;
  /** How many files are not committed; null if nobody could look. */
  uncommitted: number | null;
  /** How many commits are at no remote; null if nobody could look. */
  unpushed: number | null;
}

/** What it would mean if a space went to another machine now. Nothing has changed yet. */
export interface SpaceMove {
  /** The machine it would come to, and what that is called. */
  runner: string;
  name: string;
  /** Why it cannot go as things are, each a sentence. Empty: it can. */
  refused: string[];
  /** Why what lies on the machine it is on cannot be known; null if that was asked. */
  away: string | null;
  /** Where its tasks and automations write now, and where they would. */
  places: Array<{ from: string; to: string }>;
  /** Per task what would stay behind and is nowhere else, or may be. */
  left: Array<{ task: number; title: string; checkouts: LeftBehind[] }>;
  /** What its tasks and automations need and would not find there, each a sentence. They go nevertheless, and a person hears of it when they start. */
  missing: string[];
}

export interface Task {
  id: number;
  title: string;
  goal: string;
  /** The space it lives in. */
  space: string;
  /** The dock it starts in: the entry dock of its space when the task was created. */
  dock: string;
  /** The docks it has besides. */
  docks: string[];
  /** The checkouts the task changes. Empty for a task that only reads: it locks nothing. */
  writes: Write[];
  agent: string;
  /** The model the agent uses; null for the one it is configured with. */
  model: string | null;
  parentId: number | null;
  automationId: number | null;
  state: TaskState;
  /** Urgent tasks start before all others. */
  urgent: boolean;
  /** Why a queued task does not start although it could be its turn; null when nothing but a free slot is missing. */
  blocked: string | null;
  /** The agent's own notes for whoever continues, saved by a checkpoint or with the end of a turn. */
  notes: string | null;
  result: string | null;
  /** Limits for this task and every task created from it; null means no limit. */
  budget: { turns: number | null; tokens: number | null };
  /** A free label tasks can be listed by. Tasks created from a task have the same. */
  project: string | null;
  /** The person the task works for: its questions go to them. */
  person: string;
  createdBy: Actor;
  /** How and why a `closed` task ended. */
  closed: { cause: "closed" | "rejected"; by: Actor; reason: string | null } | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

/** A task as lists show it: without its long texts, with what it hangs on. */
export type TaskSummary = Omit<Task, "goal" | "notes"> & {
  wait: Wait | null;
  /** The turn that is running. */
  turn: Pick<Turn, "id" | "seq" | "startedAt" | "silentSince"> | null;
  references: Reference[];
};

/** One page of a list. Pass `next` as `cursor` for the one after it; null at the end. */
export interface Page<T> {
  items: T[];
  next: string | null;
}

/** Something outside of tjorch that tasks are about: a pull request, a ticket, a file. tjorch gives it no meaning. */
export interface Reference {
  kind: string;
  id: string;
  url: string | null;
  title: string | null;
  /** In the words of where it comes from: `open`, `merged`. */
  state: string | null;
  /** What stands between it and its end; null if nobody has said. */
  details: ReferenceDetails | null;
  updatedAt: string;
}

export interface ReferenceGroup {
  /** What is known about it is known in this space. */
  space: string;
  reference: Reference;
  tasks: Array<Pick<Task, "id" | "title" | "state">>;
}

/** A file somebody added to a task. */
export interface Attachment {
  id: number;
  /** Null while it waits for the task it was sent for. */
  taskId: number | null;
  /** The message it was sent with. */
  messageId: number | null;
  name: string;
  mediaType: string;
  size: number;
  by: Actor;
  createdAt: string;
}

export interface SearchHit {
  kind: "task" | "decision" | "automation";
  id: number;
  title: string;
  /** The place in the text that matches. */
  excerpt: string;
  state: string | null;
}

/** Tokens of one turn: the sum over its requests, never a running total. */
export interface Usage {
  /** All input tokens, cached ones included. */
  inputTokens: number;
  /** The part of `inputTokens` served from the provider's cache. */
  cachedTokens: number;
  outputTokens: number;
  /** Size of the session's context after the turn, or null when the agent does not report it. */
  contextTokens: number | null;
}

/** What some turns have used together. */
export interface UsageSum {
  turns: number;
  /** Turns whose agent reported no tokens. They are in none of the numbers below. */
  unknownTurns: number;
  /** Input and output. */
  totalTokens: number;
  /** All input tokens, cached ones included. */
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

/** What turns can be grouped by. A task counts by itself, without the tasks created from it. */
export type UsageBy = "day" | "project" | "space" | "task" | "automation" | "agent" | "model";

export interface UsageRow extends UsageSum {
  /** With `day`: the day, in UTC, on which the turns began. */
  day?: string;
  /**
   * With anything but `day`: the name or id of what is counted. Null for turns that have none: a task without a project
   * or not of an automation, a turn with the model its agent takes when nobody names one.
   */
  key?: string | number | null;
  /** What people call it, for a space, a task or an automation. */
  title?: string | null;
}

export interface UsageReport {
  /** Days, both included. */
  from: string;
  to: string;
  by: UsageBy[];
  /** The latest day first, then what has used the most. */
  rows: UsageRow[];
  /** Of all rows, also those that were left out. */
  total: UsageSum;
  rowsLeftOut: number;
}

export interface Turn {
  id: number;
  taskId: number;
  seq: number;
  agent: string;
  model: string | null;
  account: string;
  sessionId: number | null;
  /** Whether the agent started with an empty context or continued its session. */
  mode: "fresh" | "resume";
  startedAt: string;
  endedAt: string | null;
  exit: TurnExit | null;
  failure: Failure | null;
  ending: Ending | null;
  /** Why it did not end well, in one sentence. */
  diagnostic: string | null;
  /** What the agent itself printed about that, if it is not the sentence: JSON, or many lines. */
  raw: string | null;
  /** True when this turn exists only because the previous one ended without an ending. */
  reminder: boolean;
  stopRequested: boolean;
  /** True when this failed turn was resumed without a person. */
  autoResumed: boolean;
  /** Set while the agent has printed nothing for an unusually long time. */
  silentSince: string | null;
  /** Null when the agent reported none: unknown, which is not the same as nothing. Budgets can only count what is known. */
  usage: Usage | null;
}

export interface Wait {
  id: number;
  taskId: number;
  kind: WaitKind;
  reason: string;
  /** Set with the kind `person` only, and null on waits from before this was recorded. */
  cause: PersonCause | null;
  /**
   * For `time` the moment it ends. For everything else the deadline: the agent wakes and decides
   * anew, or, where only a person can go on, the person is reminded and the deadline moves on.
   */
  until: string;
  forTask: number | null;
  check: CheckRef | null;
  /** What the server last learned about the condition. */
  evidence: CheckEvidence | null;
  decisionId: number | null;
  createdAt: string;
  closedAt: string | null;
  /** How the wait ended. */
  closedCause: WakeCause | null;
  /** The note a person left when handing a session back; for `stuck` what became of the tasks waited for. */
  note: string | null;
  /** One sentence: what the task hangs on. */
  sentence: string;
}

/** `stuck`: a task it waited for needs a person or was closed without a result. */
export type WakeCause = "answered" | "due" | "stuck" | "deadline" | "check" | "resumed" | "message" | "takeover" | "handback" | "restart" | "budget" | "stopped" | "closed";

export interface CheckEvidence {
  at: string;
  polls: number;
  done: boolean;
  /** What the check reported; shape is the plugin's. */
  evidence: unknown;
  error: string | null;
}

/** What one or more tasks hang on. */
export interface WaitGroup {
  key: string;
  sentence: string;
  since: string;
  tasks: number[];
}

export type MessageState = "queued" | "delivered" | "cancelled";

export interface Message {
  id: number;
  taskId: number;
  from: Actor;
  text: string;
  state: MessageState;
  /** False for a note: it is read with the next turn, but starts none. */
  wake: boolean;
  /** Until then it is held back, so that it can be taken back before it has any effect. */
  effectiveAt: string;
  /** The turn whose brief carried the message. */
  turnId: number | null;
  createdAt: string;
  deliveredAt: string | null;
}

/** An agent's own conversation, which a turn can continue and a person can take over. */
export interface Session {
  id: number;
  taskId: number;
  adapter: string;
  account: string;
  model: string | null;
  /** The id the agent CLI gave the conversation; null until it reports one. */
  nativeId: string | null;
  /** Where the agent was started; null for the entry dock of the task. */
  cwd: string | null;
  /** The person who has taken the session over; null while it is the agent's. */
  heldBy: string | null;
  lastUsedAt: string;
  contextTokens: number | null;
  createdAt: string;
  /** True while a terminal process runs on this session. */
  terminal: boolean;
}

export interface TaskEvent {
  id: number;
  /** Null for events that belong to no task (automations). */
  taskId: number | null;
  turnId: number | null;
  actor: Actor;
  kind: string;
  payload: Record<string, unknown>;
  at: string;
}

/** One entry of a turn's output, parsed from what the agent CLI printed. */
export type Entry = { seq: number; at: string } & (
  | { type: "text"; text: string; stream?: "stderr" }
  /** Some agents tell of a call when it begins and of its result in a later entry; both then carry the same `call`. */
  | { type: "tool"; name: string; call?: string; input?: unknown; output?: string; ok?: boolean }
  /** `path` is relative to the directory the agent works in, if it is inside it. `diff` are the changed lines as git writes them, without line numbers, where the agent tells of them. */
  | { type: "patch"; files: Array<{ path: string; change: string; diff?: string }> }
  | { type: "error"; text: string }
  | { type: "usage"; usage: Usage }
);

/**
 * How one run of an automation went (or `due`, `running`): nothing needs a task (`quiet`), tasks were
 * created for findings (`finding`) or without a probe (`task`), the probe or the creation of a task
 * failed (`error`), the run was left out because an earlier one is still at work (`skipped`), or the
 * server was not running at the time (`missed`).
 */
export type AutomationOutcome = "due" | "running" | "quiet" | "finding" | "task" | "error" | "skipped" | "missed";

/** Something a probe reports, known by its key. */
export interface Finding {
  id: number;
  automationId: number;
  key: string;
  title: string;
  body: string;
  /**
   * `new`: no task yet. `open`: its task is at work. `handled`: its task is finished, and the probe
   * still reports it. `gone`: the probe has stopped reporting it; the next report is a new finding.
   */
  state: "new" | "open" | "handled" | "gone";
  /** Since when it has been reported without a break. */
  since: string;
  reportedAt: string;
  taskId: number | null;
  /** When it gets a task, or another one, if it is still reported then. */
  startsAt: string | null;
}

/** A schedule that creates ordinary tasks, optionally only when a probe command finds something. */
export interface Automation {
  id: number;
  title: string;
  /** What starts it. Every automation can be started by hand as well. */
  trigger: AutomationTrigger;
  /** With the trigger `schedule`: a five-field cron expression, read in `timezone` or the server's local time. */
  schedule: string | null;
  /** With the trigger `event`: the event of a plugin it listens to, `<plugin>:<name>`; null if it has a webhook of its own. */
  event: string | null;
  /** Where that webhook takes events, below the address of the server. */
  webhook: string | null;
  /** An IANA time zone such as `Europe/Vienna`. */
  timezone: string | null;
  goal: string;
  agent: string;
  /** The space its tasks live in. */
  space: string;
  /** Docks its tasks get besides those every task of the space has. */
  docks: string[];
  writes: Write[];
  /** Program and arguments run first. Prints a JSON line `{key, title, body}` per finding; any exit code but 0 is an error. */
  probe: string[] | null;
  /** Why the automation exists. */
  purpose: string | null;
  /** What its tasks may do without asking. Goes into their brief. */
  scope: string | null;

  /** How long a finding whose task is finished stays quiet while the probe goes on reporting it. */
  remindAfterHours: number;
  /** A run the server slept through is made up for this long; later it is recorded as missed. */
  catchUpMinutes: number;
  project: string | null;
  /** Whom its tasks work for. */
  person: string;
  enabled: boolean;
  /** Set after two failed runs in a row; cleared by the next good one. */
  error: { since: string; text: string } | null;
  /** When it was deleted. It is in no list any more and starts nothing, but its runs and tasks can still be read. */
  removedAt: string | null;
  revision: number;
  createdAt: string;
}

/** By hand only; at the times of a schedule; or by an event from a plugin or a webhook. */
export type AutomationTrigger = "manual" | "schedule" | "event";

/** Something that happened elsewhere and starts an automation. */
export interface AutomationEvent {
  /** Names the event: one that comes twice under the same key starts nothing the second time. */
  key: string;
  /** What the agent is told about it: a JSON object, at most 16 kB. */
  payload?: Record<string, unknown>;
}

/** An automation as lists show it. */
export type AutomationSummary = Automation & {
  lastRun: AutomationRun | null;
  /** How the latest runs that are over went, at most 14, the latest first. */
  recent: AutomationOutcome[];
  questionsThisMonth: number;
  /** When its schedule is due next; null without one, while it is switched off, and if that is more than a year away. */
  next: string | null;
};

export interface AutomationRun {
  id: number;
  automationId: number;
  /** The scheduled minute, `manual:<time>` or `event:<key>`. */
  slot: string;
  /** What started it, if that was an event. */
  event: AutomationEvent | null;
  at: string;
  outcome: AutomationOutcome;
  /** Runs before this one that did not happen because the server was not running. */
  missedBefore: number;
  /** How many findings the probe reported, known ones included; null without a probe. */
  reported: number | null;
  /** What went wrong, or was left out. */
  output: string | null;
  /** The tasks the run created. */
  tasks: Array<Pick<Task, "id" | "title" | "state" | "result">>;
  /** Turns and tokens of those tasks and the tasks created from them. */
  cost: { turns: number; tokens: number };
}

/** What can be written about an agent in the configuration; `AgentConfig` of the core has all of it. */
export interface AgentDefinition {
  /** `claude`, `codex`, `opencode`, `acp` or `generic`. */
  adapter?: string;
  command: string;
  args?: string[];
  terminalArgs?: string[];
  permissions?: "allow" | "reject";
  model?: string;
  /** Names of `[accounts.<name>]`. Without any it is one account with the name of the agent. */
  accounts?: string[];
  sharedSessions?: boolean;
  env?: Record<string, string>;
  login?: string;
  loginCheck?: string[];
  listModels?: string[];
}

/** An agent tjorch knows how to run. */
export interface KnownAgent {
  name: string;
  title: string;
  /** What to write into config.toml. */
  config: AgentDefinition & { adapter: string };
  /** What a person types to log in, at the provider and with the provider's own program. */
  login: string;
  /** Arguments with which the program exits with 0, and names something, if somebody is logged in. Absent if it cannot be asked. */
  loginCheck?: string[];
  listModels?: string[];
  /** The oldest version tjorch can run: its help, printed for `args`, names `option`, and that of an older one does not. */
  needs?: { version: string; args: string[]; option: string };
  /** The environment variable that selects another login; set it in `[accounts.<name>] env`. */
  homeVariable?: string;
  docs: string;
}
/** `problem`: why the installed program cannot be used as it is. */
export type OfferedAgent = KnownAgent & { installed: boolean; problem: string | null };

/** A configured agent and whether it can work now. */
export interface AgentState {
  name: string;
  /** Null for one the catalogue does not know. */
  title: string | null;
  adapter: string;
  command: string;
  model: string | null;
  /** The OS user it runs as, if not the server's. */
  user: string | null;
  /** Whether a person can open its sessions in a terminal. */
  takeOver: boolean;
  /** Whether `GET /agents/models` can be asked. */
  listsModels: boolean;
  /** Where the program is; null if it is not installed. */
  path: string | null;
  /** The accounts it can run on. */
  accounts: Array<{
    name: string;
    /** Null if the program cannot be asked. */
    loggedIn: boolean | null;
    /** The command a person logs in with. */
    login: string | null;
    /** Why no turn can start on it now. */
    problem: string | null;
  }>;
  /** Whether one of them can start a turn. */
  usable: boolean;
  /** Why it is not usable. */
  problem: string | null;
}

/** An account at a provider that agents run on. */
export interface AccountState {
  name: string;
  /** Turns running on it now, and how many may. */
  running: number;
  parallel: number | null;
  /** The share of its quota that is kept for the person. */
  reserve: number;
  /** What the provider last said about each window of the quota that is not over. */
  quotas: Quota[];
  credits: Credits | null;
  /** No turn starts on it before: its quota is used up, or it does not work. */
  heldUntil: string | null;
  trouble: AccountTrouble | null;
}

/** An account that does not work: its login or a bill was refused, or its provider is down. One turn an hour tries it, and a person can say that it works again. */
export interface AccountTrouble {
  text: string;
  since: string;
}

/** What somebody has paid for beyond the quota of a plan, as the provider last said it. */
export interface Credits {
  /** Null if the provider does not say how many are left. */
  balance: number | null;
  /** Nothing was paid in advance: whatever goes beyond the quota is billed. */
  unlimited: boolean;
  seenAt: string;
}

/** What is known about the quota of an account: what its last turns were told, or what its program says without a turn. */
export interface AccountQuotas {
  account: string;
  /** The share that is kept for people. */
  reserve: number;
  /** `unknown`: nothing has been said yet. `expired`: what is known is over in every window. */
  state: "current" | "expired" | "unknown";
  /** The share of the fullest window; it is what accounts are compared by. Null if nothing is known now. */
  used: number | null;
  windows: QuotaWindow[];
  credits: Credits | null;
  /** Turns may go beyond the quota while more credits than this are left. Null: never. */
  creditsDownTo: number | null;
  heldUntil: string | null;
  trouble: AccountTrouble | null;
  /** Why no turn can start on it now. */
  problem: string | null;
}

export interface QuotaWindow {
  window: string;
  /** `expired`: the window has started anew since it was measured, or did not say when it does and was measured more than half an hour ago. */
  state: "current" | "expired";
  /** The share that was used, from 0 to 1; by now it can be more. Null once the number is over. */
  used: number | null;
  /** When the window starts anew, or did. */
  resetAt: string | null;
  measuredAt: string;
}

/** One window of an account's quota, such as five hours or a week: the share that is used, and when it starts anew. */
export interface Quota {
  window: string;
  used: number;
  resetAt: string | null;
  /** When it was so. */
  seenAt: string;
}

/** While tjorch is paused no turn starts. Running turns, checks and terminals go on. */
export interface Pause {
  reason: string;
  by: Actor;
  at: string;
}

export type ErrorCode = "unauthorized" | "not_found" | "invalid_state" | "invalid_input" | "forbidden" | "conflict" | "cursor_ahead" | "unfinished_children" | "storage_full" | "busy" | "away" | "unreachable";
