import type { TurnOutcome } from "./engine.js";
import type { Stop } from "./services.js";
import type { Credits, Quota, Usage } from "./types.js";
import type { Place } from "./writes.js";

/**
 * What a runner and the server say to each other, over the one connection the runner opens. The runner keeps
 * records and sends their latest state, the server gives orders. No message carries a point in time, only an age:
 * the clocks of two machines need not agree.
 */

/** A task as a run knows it. The number alone could mean another one in a server restored from a copy. */
export interface TaskRef {
  id: number;
  key: string;
}

export interface Hello {
  type: "hello";
  runner: string;
  boot: string;
  /** Of its latest record. */
  rev: number;
  /** Which start of the runner wrote from which number on: a clone counts on under the same numbers. */
  boots: Array<[boot: string, from: number]>;
}

export interface Welcome {
  type: "welcome";
  /** The number of the latest record the server has. */
  have: number;
  /** Runs that are open here; the runner says of each what became of it. */
  open: string[];
  stop: StopOrder[];
}

export interface Refused {
  type: "refused";
  why: "unknown" | "behind" | "taken";
  text: string;
}

/** How a run ended. What only its last words tell stands in the record itself. */
export type RunOutcome = Omit<TurnOutcome, "nativeId" | "usage" | "contextTokens"> & {
  /** The runner did not take the order. A lasting reason is the same at the next try. */
  refused?: { lasting: boolean };
};

export type RunPhase = "accepted" | "begun" | "ended" | "unknown" | "forgotten";

export interface RunRecord {
  kind: "run";
  run: string;
  /** Null for a name the runner had never heard of. */
  task: TaskRef | null;
  phase: RunPhase;
  nativeId: string | null;
  usage: Usage | null;
  contextTokens: number | null;
  /** How long its agent has given no sign of life, once that is worth telling. */
  silentForMs: number | null;
  /** Its agent has ended, but these processes it started have not. */
  left: string | null;
  outcome: RunOutcome | null;
}

type Aged<T> = Omit<T, "seenAt"> & { seenAgoMs: number };

export interface AccountRecord {
  kind: "account";
  account: string;
  quotas: Array<Aged<Quota>>;
  credits: Aged<Credits> | null;
}

/** Written anew when something that made the runner refuse has passed: the server then tries again. */
export interface MachineRecord {
  kind: "machine";
  places: number;
}

export type RunnerRecord = RunRecord | AccountRecord | MachineRecord;

export interface Recorded {
  type: "record";
  rev: number;
  /** Of what the record tells: for a run that ended, of its end. */
  ageMs: number;
  record: RunnerRecord;
}

export type FromRunner = Hello | Recorded | { type: "current" };

export interface StartOrder {
  type: "start";
  run: string;
  task: TaskRef;
  cwd: string;
  agent: string;
  account: string;
  model: string | null;
  /** The agent's own session to go on with. */
  resume: string | null;
  brief: string;
  /** The checkouts the turn works in: no two turns in one. */
  locks: Place[];
  /** Until the runner answers its agents itself, it needs to know what the server calls the turn. */
  turn: { id: number; number: number };
  session: number;
  token: string;
  dock: string;
  docks: string[];
  env: Record<string, string>;
}

export type StopOrder = { type: "stop"; run: string } & Stop;

export type ToRunner = Welcome | Refused | { type: "ack"; rev: number } | StartOrder | StopOrder;

/** One end of a connection. */
export interface End<Sent, Got> {
  send(message: Sent): void;
  close(): void;
  /** Must be called before the first message can arrive. `closed` comes once, whoever closed. */
  open(on: { message(message: Got): void; closed(): void }): void;
}

/**
 * A connection within one process. The messages cross as text and in turns with everything else the process does,
 * as they would over a network: nobody can hold on to an object of the other side.
 */
export function pair<A, B>(): [End<A, B>, End<B, A>] {
  type On = { message(message: unknown): void; closed(): void };
  const ends: Array<{ on: On | null; inbox: string[] }> = [
    { on: null, inbox: [] },
    { on: null, inbox: [] },
  ];
  let open = true;
  let due = false;
  const deliver = () => {
    due = false;
    if (!open) return;
    // All that is there, as from a socket: one message a round would keep an order waiting behind what everybody else says.
    for (const end of ends) for (let n = end.on ? end.inbox.length : 0; n > 0 && open; n--) end.on!.message(JSON.parse(end.inbox.shift()!));
    soon();
  };
  const soon = () => {
    if (due || !open || !ends.some((end) => end.on && end.inbox.length > 0)) return;
    due = true;
    setImmediate(deliver);
  };
  const end = (own: number): End<unknown, unknown> => ({
    send(message) {
      if (!open) return;
      ends[1 - own]!.inbox.push(JSON.stringify(message));
      soon();
    },
    close() {
      if (!open) return;
      open = false;
      setImmediate(() => {
        for (const each of ends) each.on?.closed();
      });
    },
    open(on) {
      ends[own]!.on = on as On;
      soon();
    },
  });
  return [end(0) as End<A, B>, end(1) as End<B, A>];
}
