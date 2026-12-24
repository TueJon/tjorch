import { BODIES, type Entry, type OfferedAgent } from "@tjorch/client";
import { both, flag, kinds, list, maybe, name, nullable, number, object, oneOf, record, whole, type Infer, type Schema } from "@tjorch/client/schema";
import type { Ask, Calls, Challenge, FromRunner, Hello, Questions, RunnerRecord, StartOrder, ToRunner } from "./protocol.js";

/**
 * What the frames between a runner and the server have to look like. Whoever gets one reads it here first: the other side
 * may be broken, or somebody else's. The frame itself has to be right, or nothing after it can be trusted, and the connection
 * ends (`readFrame`). What it carries is looked at by whoever takes it (`fits`), so that one bad record, order or answer
 * concerns only what it is about.
 */

type Fields = Record<string, Schema>;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
/** Only these fields are looked at. The greeting has to be understood between any two versions, and whatever else a frame says does no harm. */
const having = <F extends Fields>(fields: F): Schema<Infer<ReturnType<typeof object<F>>>> => {
  const { says, check } = object(fields);
  const known = Object.keys(fields);
  return { says, check: (value, at) => check(isObject(value) ? Object.fromEntries(known.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]])) : value, at) };
};
/** What programs print and people type: it may hold any character. */
const words: Schema<string> = { says: "text", check: (value, at) => (typeof value === "string" ? null : `${at} must be a text`) };
/** It becomes an argument of the agent's program, and would be one of its options if it began with a dash. */
const argument: Schema<string> = { says: "text", check: (value, at) => name.check(value, at) ?? ((value as string).startsWith("-") ? `${at} must not begin with "-"` : null) };
/** An object that is only handed on. */
const passedOn = <T>() => record as unknown as Schema<T>;
const anything: Schema<unknown> = { says: "anything", check: () => null };
const nothing: Schema<null> = { says: "null", check: (value, at) => (value === null ? null : `${at} must be null`) };

/** The processes of a run are marked with its name, and with the user they run as behind an "@": a name with one in it would choose the user. */
const run: Schema<string> = { says: "text", check: (value, at) => (typeof value === "string" && /^[\w.-]{1,100}$/.test(value) ? null : `${at} must be up to 100 letters, digits, ".", "_" and "-"`) };
const task = having({ id: whole, key: name });
const place = having({ path: words, git: flag });
const looked = list(both(words, place));
const failure = kinds({ quota: { resetAt: nullable(name) }, account: {}, transient: {}, restart: { planned: flag }, lost: {}, killed: { signal: name }, timeout: {}, silence: {}, budget: {}, error: {} }, {});
const exit = oneOf("ok", "failed", "stopped", "interrupted");
const stop = { exit, why: words, raw: maybe(words), failure: maybe(failure) };
const size = having({ cols: whole, rows: whole });

const { ending } = BODIES["POST /turn/end"].fields;
const usage = having({ inputTokens: number, cachedTokens: number, outputTokens: number, contextTokens: nullable(number) });
const outcome = having({ exit, diagnostic: maybe(words), raw: maybe(words), failure: maybe(failure), unstarted: maybe(flag), refused: maybe(having({ lasting: flag })), findings: maybe(words) });
const said = {
  quotas: list(having({ window: name, used: number, resetAt: nullable(name), seenAgoMs: number })),
  credits: nullable(having({ balance: nullable(number), unlimited: flag, seenAgoMs: number })),
};
const agentThere = having({
  name,
  adapter: nullable(name),
  named: maybe(name),
  accounts: list(name),
  sharedSessions: flag,
  model: nullable(name),
  models: flag,
  quotas: flag,
  user: nullable(name),
  opensTerminal: flag,
});

/** The records of a runner. */
export const RECORDS: { [Kind in RunnerRecord["kind"]]: Schema<Extract<RunnerRecord, { kind: Kind }>> } = {
  run: having({
    kind: oneOf("run"),
    run,
    task: nullable(task),
    phase: oneOf("accepted", "begun", "ended", "unknown", "forgotten"),
    nativeId: nullable(words),
    usage: nullable(usage),
    contextTokens: nullable(number),
    silentForMs: nullable(number),
    left: nullable(words),
    notes: nullable(having({ call: name, text: words })),
    ending: nullable(having({ call: name, body: ending })),
    outcome: nullable(outcome),
  }),
  tree: having({
    kind: oneOf("tree"),
    task,
    checkout: words,
    path: words,
    branch: words,
    base: nullable(words),
    outdated: nullable(words),
    state: oneOf("making", "there", "gone", "merged"),
    over: flag,
    uncommitted: whole,
    why: nullable(words),
  }),
  account: having({ kind: oneOf("account"), account: name, ...said }),
  machine: having({
    kind: oneOf("machine"),
    places: nullable(whole),
    worktrees: words,
    agents: list(agentThere),
    agent: nullable(name),
    accounts: list(having({ name, parallel: nullable(whole), reserve: number, credits: nullable(number) })),
    docks: list(having({ id: words, title: words, directory: words, attachable: flag })),
    dock: words,
    probes: flag,
    battery: flag,
    short: nullable(oneOf("battery", "disk")),
  }),
};

/** What agents want done. */
export const CALLS: { [Name in keyof Calls]: Schema<Calls[Name]["body"]> } = {
  end: ending,
  checkpoint: BODIES["POST /turn/checkpoint"],
  tell: BODIES["POST /turn/tell"],
  task: having({ task: BODIES["POST /turn/tasks"].fields.task, looked }),
  link: BODIES["POST /turn/references"].fields.reference,
  attach: having({ file: name, name, mediaType: name, from: whole, data: words, last: flag }),
  fetch: having({ id: whole, from: whole }),
};

const prepare = {
  task,
  parent: nullable(task),
  writes: list(having({ directory: words, worktree: flag, base: nullable(words), git: nullable(flag) })),
  agent: name,
  dock: words,
  docks: list(words),
};
const checkout = having({ checkout: words, path: nullable(words), branch: nullable(words), base: nullable(words), outdated: nullable(words) });
const agentFound = having({
  name,
  title: nullable(words),
  adapter: name,
  command: words,
  model: nullable(name),
  user: nullable(name),
  takeOver: flag,
  listsModels: flag,
  path: nullable(words),
  accounts: list(having({ name, loggedIn: nullable(flag), login: nullable(words), problem: nullable(words) })),
  problem: nullable(words),
});

/** What the server asks, and what it is answered. */
export const QUESTIONS: { [Name in keyof Questions]: { body: Schema<Questions[Name]["body"]>; answer: Schema<Questions[Name]["answer"]> } } = {
  look: { body: list(words), answer: looked },
  prepare: { body: having(prepare), answer: having({ cwd: words, checkouts: list(checkout) }) },
  commit: { body: having({ directory: words, ref: words }), answer: words },
  unpushed: {
    body: having({ agent: name, directories: list(words) }),
    answer: list(having({ directory: words, branch: nullable(words), uncommitted: nullable(whole), unpushed: nullable(whole) })),
  },
  machine: { body: nothing, answer: nothing },
  programs: { body: having({ fresh: flag }), answer: having({ agents: list(agentFound), offered: list(passedOn<OfferedAgent>()) }) },
  models: { body: having({ agent: name }), answer: list(words) },
  quotas: { body: having({ agent: name, account: name }), answer: having(said) },
  output: {
    body: having({ turn: whole, after: whole, at: whole, wait: flag }),
    answer: having({ entries: list(passedOn<Entry>()), at: whole, over: flag }),
  },
  screen: { body: having({ run }), answer: size },
  storage: {
    body: nothing,
    answer: having({ output: having({ bytes: whole, largest: list(both(whole, whole)) }), worktrees: nullable(having({ bytes: whole, largest: list(both(words, whole)) })) }),
  },
};

const start = { type: oneOf("start"), run };
/** What a runner is to start. */
export const ORDERS: { [Purpose in StartOrder["purpose"]]: Schema<Extract<StartOrder, { purpose: Purpose }>> } = {
  turn: having({
    ...start,
    purpose: oneOf("turn"),
    task,
    cwd: words,
    agent: name,
    account: name,
    model: nullable(argument),
    resume: nullable(argument),
    brief: words,
    tokensLeft: nullable(whole),
    locks: list(place),
    turn: having({ id: whole, number: whole }),
    session: whole,
    dock: words,
    docks: list(words),
  }),
  probe: having({ ...start, purpose: oneOf("probe"), agent: name, command: list(words, 1), dock: words, event: nullable(words) }),
  terminal: having({ ...start, ...prepare, purpose: oneOf("terminal"), account: name, model: nullable(argument), resume: argument, session: whole }),
};

const error = maybe(having({ code: nullable(name as Schema<never>), message: words }));
const stopOrder = having({ type: oneOf("stop"), run, ...stop });

/** The first of them say who is there, and never change: any two versions can tell each other why they do not get on. */
const CHALLENGE: Schema<Challenge> = having({ type: oneOf("challenge"), protocol: whole, build: words, nonce: words });
const WHO = having({ type: oneOf("hello"), protocol: whole, build: words, runner: name, signature: nullable(words) });
const HELLO: Schema<Omit<Hello, keyof Infer<typeof WHO>>> = having({ boot: name, now: number, rev: whole, boots: list(both(name, whole)), tasks: list(task) });

type Frames<T extends { type: string }> = { [Type in T["type"]]: Schema };

const FROM_RUNNER: Frames<FromRunner> = {
  hello: WHO,
  record: having({ rev: whole, ageMs: number, record: having({ kind: oneOf(...(Object.keys(RECORDS) as Array<keyof typeof RECORDS>)) }) }),
  current: having({}),
  answer: having({ id: whole, ok: maybe(anything), error }),
  call: having({ id: name, run, name: oneOf(...(Object.keys(CALLS) as Array<keyof Calls>)), body: anything }),
  chunk: having({ id: whole, data: words }),
};

const TO_RUNNER: Frames<ToRunner> = {
  challenge: CHALLENGE,
  refused: having({ why: name, text: words }),
  welcome: having({ have: whole, open: list(run), stop: list(stopOrder), texts: having({ questionTitle: whole, background: whole, effect: whole, taskTitle: whole, resultLine: whole, instructions: whole }) }),
  ack: having({ rev: whole }),
  start: having({ run, agent: name, purpose: oneOf(...(Object.keys(ORDERS) as Array<StartOrder["purpose"]>)) }),
  stop: stopOrder,
  release: having({ task }),
  ask: having({ id: whole, name: oneOf(...(Object.keys(QUESTIONS) as Array<Ask["name"]>)), body: anything }),
  answer: having({ id: name, ok: maybe(anything), error }),
  input: having({ run, data: words }),
  resize: having({ run, size }),
  more: having({ id: whole, length: whole }),
  close: having({ id: whole }),
};

/** Throws the reason if a value is not what it has to be. `what` it is called in the reason. */
export function fits<T>(schema: Schema<T>, value: unknown, what: string): asserts value is T {
  const wrong = schema.check(value, what);
  if (wrong) throw new Error(wrong);
}

const readFrame =
  <T extends { type: string }>(frames: Frames<T>) =>
  (text: string): T => {
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      throw new Error("a frame is not JSON");
    }
    const type = isObject(frame) && typeof frame.type === "string" && Object.hasOwn(frames, frame.type) ? (frame.type as T["type"]) : null;
    if (!type) throw new Error("a frame is of no known type");
    fits(frames[type], frame, type);
    return frame as unknown as T;
  };

export const fromRunner = readFrame<FromRunner>(FROM_RUNNER);
export const toRunner = readFrame<ToRunner>(TO_RUNNER);

/** The rest of a greeting, once it is known that both speak the same version. */
export const checkHello = (hello: Hello): void => fits(HELLO, hello, "hello");
