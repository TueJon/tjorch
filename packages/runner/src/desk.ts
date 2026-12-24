import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isAbsolute } from "node:path";
import { alreadyEnded, checkEnding, CommandError, deadlineOf, PIECE, type Answered, type Call, type Calls, type Ending, type RunRecord, type TextLimits } from "@tjorch/core";
import type { Launcher } from "./runner.js";

/** So long a call waits for its answer, and so long the server may be away before calls fail at once. */
const PATIENCE_MS = 30_000;
const RESTARTS = 5;
const UNREACHABLE = "the server cannot be reached. Go on with what does not need it, or end the turn.";

type Name = keyof Calls;
type Kept = Pick<RunRecord, "notes" | "ending">;
type Command = Extract<Name, "tell" | "task" | "link">;

/** The run an agent works in, as the runner opens it here. */
export interface Work {
  run: string;
  turn: number;
  task: number;
  /** What is written down of the run. */
  kept(): Kept;
  /** Writes something down, or throws. What is certain, because the server knows it, is then written with whatever comes next; anything else is as it was. */
  keep(what: Partial<Kept>, certain: boolean): void;
}

/** An agent that has shown the token of its turn. */
export interface Caller extends Work {
  readonly token: string;
  /** Its agent has ended: nobody waits for an answer any more. */
  over: boolean;
  /** Endings and notes, one after the other: the first ending counts, and the last notes. */
  last: Promise<unknown>;
  /** Commands that got no answer, by what they say. The same said again is the same command: it may have arrived. */
  unanswered: Map<string, { id: string; body: unknown }>;
}

interface Waiting {
  call: Call;
  /** The connection it was sent over last. */
  sent: object | null;
  answer: Promise<unknown>;
  settle(answer: Pick<Answered<string>, "ok" | "error">): void;
  fail(): void;
}

/**
 * What agents want done while they work. It goes to the server, and over the next connection again as it was, until
 * there is an answer. How a turn ends, and the notes for whoever continues, are kept here if none comes.
 */
export class Desk {
  /** Comes with the welcome, and so before the first order. */
  texts!: TextLimits;
  private readonly callers = new Set<Caller>();
  private readonly waiting = new Map<string, Waiting>();
  /** Since when there is no connection; null while there is one. */
  private gone: number | null = Date.now();

  constructor(private readonly options: { look: Launcher["look"]; send: () => void; log: (message: string) => void }) {}

  /** Opens the desk to the agent of a run. Returns the token it has to show. It never leaves this machine. */
  open(work: Work): string {
    const token = randomBytes(32).toString("base64url");
    this.callers.add({ ...work, token, over: false, last: Promise.resolve(), unanswered: new Map() });
    return token;
  }

  /** The agent of a run has ended. Resolves when what it had said last is kept, if the server has not answered. */
  async close(run: string): Promise<void> {
    for (const caller of this.callers) {
      if (caller.run !== run) continue;
      caller.over = true;
      for (const { call, fail } of this.waiting.values()) if (call.run === run) fail();
      await caller.last;
      this.callers.delete(caller);
    }
  }

  caller(turn: number, token: string): Caller {
    const caller = [...this.callers].find((one) => one.turn === turn && same(one.token, token));
    if (!caller) throw new CommandError("unauthorized", "wrong turn token");
    if (caller.over) throw new CommandError("invalid_state", "this turn has already ended");
    return caller;
  }

  /* The connection */

  connected(is: boolean): void {
    this.gone = is ? null : (this.gone ?? Date.now());
  }

  /** Sends what has not been sent over this connection. `mayGo` says of a run whether the server has its records: older notes in one must not replace newer ones. */
  send(link: { send(call: Call): void }, mayGo: (run: string) => boolean): void {
    for (const waiting of this.waiting.values()) {
      if (waiting.sent === link || !mayGo(waiting.call.run)) continue;
      waiting.sent = link;
      link.send(waiting.call);
    }
  }

  /** One that comes too late finds nobody: what was called for has been kept, or will be called for again. */
  hear({ id, ...answer }: Answered<string>): void {
    this.waiting.get(id)?.settle(answer);
  }

  private call<N extends Name>(caller: Caller, id: string, name: N, body: Calls[N]["body"]): Promise<Calls[N]["answer"]> {
    const there = this.waiting.get(id);
    if (there) return there.answer as Promise<Calls[N]["answer"]>;
    if (caller.over || (this.gone !== null && Date.now() - this.gone >= PATIENCE_MS)) return Promise.reject(new CommandError("unreachable", UNREACHABLE));
    let settle!: Waiting["settle"];
    const answer = new Promise<unknown>((resolve, reject) => {
      settle = ({ ok, error }) => {
        clearTimeout(limit);
        this.waiting.delete(id);
        if (!error) return resolve(ok);
        reject(error.code ? new CommandError(error.code, error.message) : new Error(error.message));
      };
    });
    const fail = () => settle({ error: { code: "unreachable", message: UNREACHABLE } });
    const limit = setTimeout(fail, PATIENCE_MS);
    this.waiting.set(id, { call: { type: "call", id, run: caller.run, name, body } as Call, sent: null, answer, settle, fail });
    this.options.send();
    return answer as Promise<Calls[N]["answer"]>;
  }

  /* How a turn ends, and its notes */

  /** `kept`: the server has not answered, and gets it from the record of the run. */
  checkpoint(caller: Caller, key: string, notes: string): Promise<{ kept: boolean }> {
    if (!notes.trim()) throw new CommandError("invalid_input", "a checkpoint needs the notes to save");
    return this.inOrder(caller, () => this.saveNotes(caller, `${caller.run}/${key}`, notes));
  }

  end(caller: Caller, key: string, { notes, ...said }: Ending & { notes?: string }): Promise<{ kept: boolean }> {
    return this.inOrder(caller, async () => {
      const ending = checkEnding(said as Ending, caller.task, this.texts);
      const was = caller.kept().ending;
      if (was && JSON.stringify(was.body) !== JSON.stringify(ending)) throw new CommandError("invalid_state", alreadyEnded(was.body));
      const until = deadlineOf(ending);
      if (!was && until && Date.parse(until) <= Date.now()) throw new CommandError("invalid_input", `${until} is in the past; it is now ${new Date().toISOString()}`);
      if (ending.kind !== "done" && !notes?.trim() && !caller.kept().notes) throw new CommandError("invalid_state", 'save your notes first: whoever continues may start without your memory. Repeat the command with --notes "<what is done, what is left>"');
      const id = was?.call ?? `${caller.run}/${key}`;
      // Both at once: they arrive in this order, and without a connection the agent waits for one answer only.
      const [saved, ended] = await Promise.allSettled([notes?.trim() ? this.saveNotes(caller, `${caller.run}/${key}/notes`, notes) : { kept: false }, this.take(caller, id, "end", ending, { ending: { call: id, body: ending } })]);
      if (ended.status === "rejected") {
        // The server has said no to what was kept: the agent may choose again.
        if (caller.kept().ending?.call === id && !unreachable(ended.reason)) this.write(caller, { ending: null }, true);
        throw ended.reason;
      }
      if (saved.status === "rejected") throw saved.reason;
      return { kept: saved.value.kept || ended.value.kept };
    });
  }

  private saveNotes(caller: Caller, id: string, notes: string): Promise<{ kept: boolean }> {
    const text = notes.trim();
    return this.take(caller, id, "checkpoint", { notes: text }, { notes: { call: id, text } });
  }

  /**
   * It is in the record whether the server has answered or not: one that was brought back from a copy gets it again,
   * under the same id. Without an answer the record is all there is.
   */
  private async take<N extends "end" | "checkpoint">(caller: Caller, id: string, name: N, body: Calls[N]["body"], what: Partial<Kept>): Promise<{ kept: boolean }> {
    const kept = await this.call(caller, id, name, body).then(() => false, (err: unknown) => {
      if (!unreachable(err)) throw err;
      return true;
    });
    const problem = this.write(caller, what, !kept);
    if (kept && problem) throw new CommandError("unreachable", `the server cannot be reached, and this could not be recorded here: ${problem}. Try again.`);
    return { kept };
  }

  /** Returns why something could not be written down. */
  private write(caller: Caller, what: Partial<Kept>, certain: boolean): string | null {
    try {
      caller.keep(what, certain);
      return null;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.options.log(`what an agent has said is not written down: ${why}`);
      return why;
    }
  }

  private inOrder<T>(caller: Caller, run: () => Promise<T>): Promise<T> {
    const result = caller.last.then(run);
    caller.last = result.catch(() => {});
    return result;
  }

  /* Everything else fails without the server */

  tell(caller: Caller, key: string, body: Calls["tell"]["body"]): Promise<Calls["tell"]["answer"]> {
    return this.command(caller, key, "tell", body, body);
  }

  link(caller: Caller, key: string, body: Calls["link"]["body"]): Promise<Calls["link"]["answer"]> {
    return this.command(caller, key, "link", body, body);
  }

  async task(caller: Caller, key: string, task: Calls["task"]["body"]["task"]): Promise<Calls["task"]["answer"]> {
    const named = [...new Set((task.writes ?? []).map(({ directory }) => directory).filter(isAbsolute))];
    return this.command(caller, key, "task", task, { task, looked: await this.options.look(named) });
  }

  /** `said`: what makes two commands the same one. */
  private command<N extends Command>(caller: Caller, key: string, name: N, said: unknown, body: Calls[N]["body"]): Promise<Calls[N]["answer"]> {
    return this.once(caller, `${name} ${JSON.stringify(said)}`, { id: `${caller.run}/${key}`, body }, (it) => this.call(caller, it.id, name, it.body as Calls[N]["body"]));
  }

  attach(caller: Caller, key: string, { name, mediaType, content }: { name: string; mediaType: string; content: Buffer }): Promise<{ attachment: unknown }> {
    return this.once(caller, `attach ${JSON.stringify([name, mediaType, createHash("sha256").update(content).digest("hex")])}`, { id: `${caller.run}/${key}`, body: null }, async ({ id: file }) => {
      let from = 0;
      for (let restarts = 0; restarts <= RESTARTS; ) {
        const data = content.subarray(from, from + PIECE);
        const next = from + data.length;
        const answer = await this.call(caller, `${file}/${from}`, "attach", { file, name, mediaType, from, data: data.toString("base64"), last: next === content.length });
        if ("attachment" in answer) return answer;
        // What has arrived goes with the connection.
        if (answer.received !== next) restarts++;
        from = answer.received;
      }
      throw new CommandError("unreachable", UNREACHABLE);
    });
  }

  async fetch(caller: Caller, id: number): Promise<{ name: string; mediaType: string; content: Buffer }> {
    const pieces: Buffer[] = [];
    for (let from = 0; ; ) {
      const { name, mediaType, size, data } = await this.call(caller, `${caller.run}/${randomUUID()}`, "fetch", { id, from });
      const piece = Buffer.from(data, "base64");
      pieces.push(piece);
      from += piece.length;
      if (from >= size) return { name, mediaType, content: Buffer.concat(pieces) };
      if (piece.length === 0) throw new CommandError("not_found", `the file of attachment ${id} is not complete`);
    }
  }

  private async once<T>(caller: Caller, said: string, command: { id: string; body: unknown }, run: (command: { id: string; body: unknown }) => Promise<T>): Promise<T> {
    const it = caller.unanswered.get(said) ?? command;
    try {
      const answer = await run(it);
      caller.unanswered.delete(said);
      return answer;
    } catch (err) {
      if (unreachable(err)) caller.unanswered.set(said, it);
      else caller.unanswered.delete(said);
      throw err;
    }
  }
}

const unreachable = (err: unknown): boolean => err instanceof CommandError && err.code === "unreachable";

const hash = (text: string) => createHash("sha256").update(text).digest();
const same = (a: string, b: string) => timingSafeEqual(hash(a), hash(b));
