/** What the writes of the API take: the schema of every body, and the types that follow from them. */
import { both, cell, flag, kinds, list, maybe, name, nullable, number, object, oneOf, partial, record, text, whole, type Infer, type Schema } from "./schema.js";

const children = oneOf("close", "keep");

const checkRef = object({ name, args: maybe(record) });

const writeInput = object({
  /** Any directory in a git checkout; `.` is that of the entry dock. */
  directory: text,
  /** Default: what the space says. */
  worktree: maybe(flag),
  base: maybe(nullable(name)),
});
export type WriteInput = Infer<typeof writeInput>;

/** A file to send, at most 25 MB. What a browser gets from a file input is one: `{ name: file.name, mediaType: file.type, data: file }`. */
export interface NewAttachment {
  name: string;
  mediaType?: string;
  data: Blob;
}
/** The body of a route that takes a file. The server writes it to its disk as it arrives. */
export const FILE: Schema<Record<string, never>> = { says: "the file itself, at most 25 MB; its name is in the address, `?name=plan.pdf`, and its type in `Content-Type`", check: () => null };

const newTask = object({
  goal: text,
  /** Default: that of the space, else of the server. */
  agent: maybe(name),
  /** Default: that of the parent task, else the own space of whoever creates it. */
  space: maybe(name),
  /** Docks of the space it needs besides those every task has. */
  docks: maybe(list(name)),
  /** Default: the checkout the entry dock lies in. */
  writes: maybe(list(writeInput)),
  /** The machine the directories in `writes` are on, by id or name. It is refused if the space works on another one. Default: that of the space. */
  runner: maybe(name),
  title: maybe(text),
  parentId: maybe(whole),
  urgent: maybe(flag),
  budget: maybe(object({ turns: maybe(nullable(whole)), tokens: maybe(nullable(whole)) })),
  model: maybe(nullable(name)),
  project: maybe(nullable(name)),
  /** The person it works for. Default: whoever creates it, or the person its parent works for. */
  person: maybe(name),
});
export type NewTask = Infer<typeof newTask>;

/** `attachments` are the numbers of files you have sent to /attachments. They are there before its first turn begins. */
const createTask = object({ ...newTask.fields, attachments: maybe(list(whole)) });
export type CreateTaskRequest = Infer<typeof createTask>;

const { goal, agent, model, space, docks, writes, title, urgent } = newTask.fields;
/** What an agent may say about a task it creates from its own. */
const childTask = object({ goal, title, agent, model, space, docks, writes, urgent });
export type ChildTask = Infer<typeof childTask>;

const referenceDetails = object({
  /** Those that run by themselves, all together. */
  checks: maybe(oneOf("ok", "failed", "running")),
  /** What the people who look at it have said, all together. */
  review: maybe(oneOf("waiting", "approved", "changes_requested")),
  /** Its author is not done. */
  draft: maybe(flag),
});
/** What stands between a thing outside and its end. What does not apply is left out. */
export type ReferenceDetails = Infer<typeof referenceDetails>;

/** What is not given stays as it was. */
const referenceInput = object({
  kind: name,
  id: name,
  url: maybe(nullable(text)),
  title: maybe(nullable(text)),
  /** In the words of where it comes from: `open`, `merged`. */
  state: maybe(nullable(name)),
  /** Replaces all of them. */
  details: maybe(nullable(referenceDetails)),
});
export type ReferenceInput = Infer<typeof referenceInput>;

const evidenceInput = object({
  reasoning: maybe(nullable(text)),
  checks: maybe(list(object({ name: text, state: oneOf("ok", "failed", "running", "unknown"), note: maybe(nullable(text)) }))),
  comparison: maybe(nullable(object({ title: text, columns: list(cell), rows: list(list(cell)) }))),
  /** `diff` in the unified format of git, without the header of the file. */
  files: maybe(list(object({ path: text, added: maybe(number), removed: maybe(number), diff: maybe(nullable(text)) }))),
  /** Ids of attachments of the task. */
  attachments: maybe(list(whole)),
});
export type EvidenceInput = Infer<typeof evidenceInput>;

const decisionInput = object({
  title: text,
  background: text,
  details: maybe(nullable(text)),
  options: maybe(list(object({ id: maybe(name), label: text, effect: text, recommended: maybe(flag) }))),
  evidence: maybe(nullable(evidenceInput)),
  premise: maybe(nullable(checkRef)),
  /** Without it the server's default for waits on a person applies. */
  until: maybe(name),
});
export type DecisionInput = Infer<typeof decisionInput>;

const reviseDecision = partial(object({ ...decisionInput.fields, person: name }));
/** `person` hands the question to somebody else. */
export type ReviseDecisionRequest = Infer<typeof reviseDecision>;

const answerRef = object({ decision: whole, revision: whole });
/** One answer: that to the question as it was at this revision. Taking it back begins a new revision, so there is never a second one. */
export type AnswerRef = Infer<typeof answerRef>;

const answerInput = object({
  ...answerRef.fields,
  /** The id of an option. */
  option: maybe(name),
  text: maybe(text),
  reject: maybe(flag),
  /** With a rejection, which closes the task: what becomes of unfinished tasks created from it; needed if there are any. */
  children: maybe(children),
});
/** One answer in a batch: an option, a text, both, or a rejection. `revision` is the one the person saw. */
export type AnswerInput = Infer<typeof answerInput>;

const answers = object({
  answers: list(answerInput, 1),
  /** How long the answers can be taken back. Default 8, at most 300 unless configured otherwise. */
  holdSeconds: maybe(number),
});
export type AnswersRequest = Infer<typeof answers>;

const snoozeInput = object({ until: maybe(name), forTask: maybe(whole), check: maybe(checkRef), reason: maybe(text) });
export type SnoozeInput = Infer<typeof snoozeInput>;

const decisions = list(whole, 1);

const ENDINGS = {
  fresh: {},
  ask: { decision: decisionInput },
  wait: { reason: text, until: maybe(name), forTask: maybe(whole), forChildren: maybe(flag), check: maybe(checkRef) },
  stuck: { reason: text },
  done: {
    /** The first line says what is different now; what follows is for who wants to know more. */
    result: text,
    /** Why child tasks that are not finished go on without it. Needed if there are any. */
    childrenGoOn: maybe(text),
  },
};
const ending = kinds(ENDINGS, {});
export type Ending = Infer<typeof ending>;
const endTurn = kinds(ENDINGS, { notes: maybe(text) });
/**
 * The explicit next action an agent chooses to end its turn. `notes` are for whoever continues: the
 * next turn often starts without this one's memory. Every ending but `done` needs them, either here
 * or from a checkpoint of the same turn.
 */
export type EndTurn = Infer<typeof endTurn>;

const newSpace = object({
  /** Default: made from the title. */
  id: maybe(name),
  title: name,
  /** The machine it is on, by the id or name of its runner. Default: the one new spaces begin on. */
  runner: maybe(name),
  /** Whoever creates it is one as well. */
  members: maybe(list(name)),
  dock: name,
  docks: maybe(list(object({ id: name, attach: maybe(oneOf("always", "on_request")) }))),
  agent: maybe(nullable(name)),
  model: maybe(nullable(name)),
  language: maybe(nullable(name)),
  worktree: maybe(flag),
});
export type NewSpace = Infer<typeof newSpace>;

const { id: _, ...changeable } = newSpace.fields;
const spacePatch = object({ ...partial(object(changeable)).fields, revision: whole });
/** `revision` is the one the edit was based on. With another `runner` the space goes to that machine at once; GET /spaces/:id/move says before what that means. */
export type SpacePatch = Infer<typeof spacePatch>;

const newAutomation = object({
  /** Default: what `schedule` or `event` says, else `manual`. The trigger `event` without an `event` gives it a webhook. */
  trigger: maybe(oneOf("manual", "schedule", "event")),
  schedule: maybe(nullable(name)),
  event: maybe(nullable(name)),
  goal: text,
  /** Default: that of the space, else of the server. */
  agent: maybe(name),
  /** Default: the own space of whoever creates it. */
  space: maybe(name),
  docks: maybe(list(name)),
  writes: maybe(list(writeInput)),
  /** As for a task. It is checked, not kept. */
  runner: maybe(name),
  timezone: maybe(nullable(name)),
  title: maybe(text),
  /** A program and its arguments. It runs as the user of the agent, else of the server, so only an operator can say which. */
  probe: maybe(nullable(list(text))),
  purpose: maybe(nullable(text)),
  scope: maybe(nullable(text)),
  /** Default 168, a week. */
  remindAfterHours: maybe(number),
  /** Default 60. */
  catchUpMinutes: maybe(number),
  project: maybe(nullable(name)),
  /** Default: whoever creates it. */
  person: maybe(name),
});
export type NewAutomation = Infer<typeof newAutomation>;

const updateAutomation = object({ ...partial(newAutomation).fields, revision: whole });
/** `revision` is the one the edit was based on. */
export type UpdateAutomationRequest = Infer<typeof updateAutomation>;

const nothing = object({});

const pushSubscription = object({
  /** Where to send: an address of the push service of the browser. */
  endpoint: text,
  /** What the person knows the device by. Only a device that is there already can do without; it keeps the one it has. */
  label: maybe(name),
  /** The address this browser had before. Then it stays the same device; 404 if that was removed. */
  replaces: maybe(text),
  keys: object({ p256dh: text, auth: text }),
});
export type PushSubscription = Infer<typeof pushSubscription>;

const newRunner = object({
  /** What it takes itself for: the id it has, or a new one. */
  id: name,
  /** The public half of its key. */
  key: name,
  /** What it is to be called, if that has been said there. Otherwise it is what the invitation says, or `host`. */
  name: nullable(name),
  host: name,
  /** What it has written down so far: the number of its latest record, and which of its starts wrote from which number on. */
  rev: whole,
  boots: list(both(name, whole)),
});
/** A machine that wants to be a runner. */
export type NewRunner = Infer<typeof newRunner>;

/** What the body of every write holds. The server has no other writes than these, and refuses what does not fit. */
export const BODIES = {
  "POST /accounts/release": object({ account: name, runner: maybe(name) }),
  "POST /login": object({ person: text, password: text }),
  "POST /login/invitation": object({ token: name, password: maybe(text), name: maybe(name) }),
  "POST /login/password": object({ old: maybe(text), new: text }),
  "POST /login/device": object({ name, token: name }),
  "POST /login/device/confirm": object({ code: name }),
  "POST /logins/end": object({ login: name }),
  "POST /logout": object({ everywhere: maybe(flag) }),
  "POST /people/invite": object({ id: name, name: maybe(name), operator: maybe(flag) }),
  "POST /people/name": object({ name: text }),
  "POST /people/remove": object({ id: name }),
  "POST /runners/invite": object({ name: maybe(name), replaces: maybe(name) }),
  "POST /runners/revoke": object({ runner: name }),
  "POST /runners/lost": object({ runner: name }),
  "POST /runners/default": object({ runner: name }),
  "POST /runner/pair": object({ code: text, machine: maybe(newRunner) }),
  "POST /push/settings": object({ waiting: maybe(flag), finished: maybe(flag), content: maybe(flag) }),
  "POST /push/subscribe": pushSubscription,
  "POST /push/remove": object({ device: whole }),
  "POST /push/test": object({ device: whole }),
  "POST /plugins/add": object({ source: text }),
  "POST /plugins/remove": object({
    id: name,
    /** Also what it has kept in its own directory. Works later, too. */
    data: maybe(flag),
  }),
  "POST /plugins/check": object({ id: maybe(name) }),
  "POST /plugins/inspect": object({ source: text }),
  "POST /pause": object({ reason: text }),
  "POST /unpause": object({ of: maybe(name) }),
  "POST /stop": object({ minutes: number }),

  "POST /spaces": newSpace,
  "POST /spaces/:name/update": spacePatch,
  "POST /instructions/:name": object({ space: maybe(name), text, revision: whole }),
  "POST /instructions/:name/restore": object({ space: maybe(name), version: whole, revision: whole }),

  "POST /tasks": createTask,
  "POST /tasks/:id/resume": nothing,
  "POST /tasks/:id/stop": nothing,
  "POST /tasks/:id/restart": nothing,
  "POST /tasks/:id/close": object({ reason: maybe(nullable(text)), children: maybe(children) }),
  "POST /tasks/:id/move": object({ space: name, docks: maybe(list(name)) }),
  "POST /tasks/:id/reopen": object({ instructions: text }),
  "POST /tasks/:id/urgent": object({ urgent: flag }),
  "POST /tasks/:id/assign": object({ agent: maybe(name), model: maybe(nullable(name)) }),
  "POST /tasks/:id/messages": object({ text, holdSeconds: maybe(number), attachments: maybe(list(whole)), wake: maybe(flag) }),
  "DELETE /messages/:id": nothing,
  /** For a task that you create within a day. */
  "POST /attachments": FILE,
  "POST /tasks/:id/attachments": FILE,
  "POST /tasks/:id/references": referenceInput,
  "DELETE /tasks/:id/references": object({ kind: name, id: name }),
  "POST /references": referenceInput,

  "POST /decisions/answers": answers,
  "POST /decisions/answers/take-back": object({ answers: list(answerRef, 1) }),
  "POST /decisions/snooze": object({ ...snoozeInput.fields, decisions }),
  "POST /decisions/unsnooze": object({ decisions }),
  "POST /decisions/:id/revise": reviseDecision,

  "POST /sessions/:id/takeover": object({
    /** `after_turn`, the default, lets a running turn end first. */
    when: maybe(oneOf("now", "after_turn")),
    /** Takes the session from the person who holds it, who has to be named. */
    from: maybe(name),
  }),
  /** The agent goes on, as long as its turn has not been stopped for the take-over. */
  "POST /sessions/:id/takeover/cancel": nothing,
  "POST /sessions/:id/handback": object({ note: text }),

  "POST /automations": newAutomation,
  "POST /automations/:id/update": updateAutomation,
  "POST /automations/:id/duplicate": nothing,
  "POST /automations/:id/secret": nothing,
  "POST /automations/:id/remove": nothing,
  "POST /automations/:id/enable": nothing,
  "POST /automations/:id/disable": nothing,
  "POST /automations/:id/run": nothing,

  "POST /turn/end": object({ ending: endTurn }),
  "POST /turn/checkpoint": object({ notes: text }),
  "POST /turn/tell": object({ task: whole, text }),
  "POST /turn/tasks": object({ task: childTask }),
  "POST /turn/references": object({ reference: referenceInput }),
  "POST /turn/attachments": FILE,
} satisfies Record<string, Schema>;

/** The body of a write; for everything else there is none. */
export type Body<Route extends string> = Route extends keyof typeof BODIES ? Infer<(typeof BODIES)[Route]> : Record<string, never>;

type TaskCommands = "resume" | "stop" | "restart" | "close" | "move" | "reopen" | "urgent" | "assign";
/** POST /tasks/:id/<command> with the rest as its body → TaskResponse */
export type TaskCommand = { [C in TaskCommands]: { command: C } & Body<`POST /tasks/:id/${C}`> }[TaskCommands];
