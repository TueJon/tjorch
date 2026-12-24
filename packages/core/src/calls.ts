import { createReadStream } from "node:fs";
import { PassThrough } from "node:stream";
import { agentOf } from "./actors.js";
import type { Incoming } from "./attachments.js";
import type { Engine } from "./engine.js";
import { untilStored } from "./patience.js";
import { PIECE, type Answered, type Call, type Calls, type RunRecord } from "./protocol.js";
import { References } from "./references.js";
import { CommandError, type Actor, type Attachment, type TaskResponse } from "./types.js";

export interface CallOptions {
  /** Refuses an agent that is not configured, and a model for one that cannot be told which to use. */
  checkAgent(agent: string, model: string | null): void;
  /** The OS user an agent runs as, if that is not the runner's. */
  userOf(agent: string): string | null;
  /** Why no new files are taken, or null. */
  full(): string | null;
  log(message: string): void;
}

/** A file on its way here, in pieces. */
interface Upload {
  stream: PassThrough;
  received: number;
  stored: Promise<Incoming>;
}

type Answer = Answered<string>;

/**
 * What running agents want done. Their runner has checked who calls, and passes it on over its connection. A call is
 * done once for its id, however often it arrives, and in order with the records of that runner.
 */
export class AgentCalls {
  private readonly references: References;
  private readonly uploads = new Map<string, Upload>();

  constructor(private readonly engine: Engine, private readonly options: CallOptions) {
    this.references = new References(engine);
  }

  /** Throws only what passes with the database: whoever carries it out tries again then. */
  take(runner: string, call: Call, answer: (answer: Answer) => void): void {
    const done = (ok: unknown) => answer({ type: "answer", id: call.id, ok });
    const refused = (err: unknown) => {
      const known = err instanceof CommandError;
      if (!known) this.options.log(`a call of an agent (${call.name}) has failed: ${inWords(err)}`);
      answer({ type: "answer", id: call.id, error: { code: known ? err.code : null, message: inWords(err) } });
    };
    const turn = this.engine.one("select id, task_id from turns where run = ? and runner_id = ?", call.run, runner);
    if (!turn) return refused(new CommandError("invalid_state", "the server knows no turn of this agent"));
    const id = turn.id as number;
    const taskId = turn.task_id as number;
    if (call.name === "fetch") return void this.fetch(id, taskId, call.body).then(done, refused);
    if (call.name === "attach") return void this.attach(`${runner}/${id}`, id, taskId, call.body).then(done, refused);
    // Answered once it is stored.
    let then = () => {};
    this.engine.apart(() => {
      const ok = this.once(id, call.id, call.name, call.body, () => this.carryOut(runner, id, taskId, call));
      then = () => done(ok);
    }, (err) => (then = () => refused(err)));
    then();
  }

  /**
   * What the record of a run says of its notes and its ending. Mostly they are known: the agent's call was here before.
   * They are not if it had no answer, or if this server was brought back from a copy.
   */
  settle(turnId: number, { notes, ending }: Pick<RunRecord, "notes" | "ending">): void {
    const { engine } = this;
    if (notes) engine.apart(() => this.once(turnId, notes.call, "checkpoint", { notes: notes.text }, () => (engine.checkpoint(turnId, notes.text), null)), (err) => this.options.log(`the notes of turn ${turnId} were not taken: ${inWords(err)}`));
    if (ending) engine.apart(() => this.once(turnId, ending.call, "end", ending.body, () => (engine.endWith(turnId, ending.body), null)), (err) => engine.refuseEnding(turnId, ending.body, inWords(err)));
  }

  /** The connection to a runner is gone: over the next one it sends its files from the start. */
  dropped(runner: string): void {
    for (const [key, { stream }] of this.uploads) {
      if (!key.startsWith(`${runner}/`)) continue;
      this.uploads.delete(key);
      stream.destroy();
    }
  }

  private once<T>(turnId: number, id: string, name: string, body: unknown, command: () => T): T {
    return this.engine.once(caller(turnId), id, request(name, body), command);
  }

  private carryOut(runner: string, turnId: number, taskId: number, call: Exclude<Call, { name: "attach" | "fetch" }>): Calls[typeof call.name]["answer"] {
    const { engine } = this;
    if (call.name === "end") return engine.endWith(turnId, call.body), null;
    if (call.name === "checkpoint") return engine.checkpoint(turnId, call.body.notes), null;
    if (call.name === "tell") {
      const message = engine.tell(turnId, call.body.task, call.body.text);
      return { message, effect: engine.whenRead(message) };
    }
    engine.openTurn(turnId);
    if (call.name === "link") return { reference: this.references.link(taskId, call.body, agentOf(taskId)) };
    return this.create(runner, turnId, taskId, call.body);
  }

  private create(runner: string, turnId: number, parentId: number, { task: input, looked }: Calls["task"]["body"]): TaskResponse {
    const { engine, options } = this;
    const parent = engine.getTask(parentId);
    const agent = input.agent ?? parent.agent;
    if (input.agent || input.model) options.checkAgent(agent, input.model ?? null);
    // Or an agent that is kept from the files of the runner would ask one that is not to read them.
    const user = options.userOf(parent.agent);
    if (user && options.userOf(agent) !== user) throw new CommandError("forbidden", `this agent runs as the user "${user}"; its child tasks need an agent that does so too`);
    // The parent may have been taken to a space of another machine meanwhile.
    const there = engine.directoriesOf({ space: parent.space, writes: [] }, agentOf(parentId)).runner;
    const { id } = engine.createChildTask(turnId, input, there === runner ? new Map(looked) : undefined);
    return { task: engine.getTask(id), wait: engine.activeWait(id), decision: engine.activeDecision(id) };
  }

  private async fetch(turnId: number, taskId: number, { id, from }: Calls["fetch"]["body"]): Promise<Calls["fetch"]["answer"]> {
    const { attachments } = this.engine;
    this.engine.openTurn(turnId);
    const attachment = attachments.get(id);
    if (attachment.taskId !== taskId) throw new CommandError("forbidden", `attachment ${id} belongs to another task`);
    if (!attachments.exists(attachment)) throw new CommandError("not_found", `the file of attachment ${id} is gone`);
    const pieces: Buffer[] = [];
    for await (const piece of createReadStream(attachments.path(attachment), { start: from, end: from + PIECE - 1 })) pieces.push(piece as Buffer);
    return { name: attachment.name, mediaType: attachment.mediaType, size: attachment.size, data: Buffer.concat(pieces).toString("base64") };
  }

  private async attach(from: string, turnId: number, taskId: number, { file, last, ...body }: Calls["attach"]["body"]): Promise<Calls["attach"]["answer"]> {
    const { engine, options, uploads } = this;
    const { name, mediaType } = body;
    const seen = engine.receipt<{ attachment: Attachment }>(caller(turnId), file, request("attach", { name, mediaType }));
    if (seen) return seen.result;
    engine.openTurn(turnId);
    const key = `${from}/${file}`;
    let upload = uploads.get(key);
    // What was there is gone with the connection, or this piece is there already.
    if (body.from !== (upload?.received ?? 0)) return { received: upload?.received ?? 0 };
    if (!upload) {
      const full = options.full();
      if (full) throw new CommandError("storage_full", full);
      const stream = new PassThrough();
      stream.on("error", () => {}); // what is wrong with it, `stored` says
      const stored = engine.attachments.receive(stream);
      const begun = (upload = { stream, received: 0, stored });
      uploads.set(key, begun);
      stored.catch(() => {}).finally(() => uploads.get(key) === begun && uploads.delete(key));
    }
    const data = Buffer.from(body.data, "base64");
    upload.received += data.length;
    const { stream, received, stored } = upload;
    if (!last) {
      await new Promise<void>((resolve, reject) => stream.write(data, (err) => (err ? reject(err) : resolve())));
      return { received };
    }
    stream.end(data);
    const content = await stored;
    try {
      const add = () => (engine.openTurn(turnId), { attachment: engine.attachments.add(taskId, { name, mediaType, content }, agentOf(taskId)) });
      return await untilStored("a file of an agent cannot be stored", () => this.once(turnId, file, "attach", { name, mediaType }, add), options.log);
    } finally {
      await engine.attachments.discard(content);
    }
  }
}

const caller = (turnId: number): Actor => ({ kind: "agent", id: `turn ${turnId}` });

const request = (name: string, body: unknown): string => `${name} ${JSON.stringify(body)}`;

const inWords = (err: unknown): string => (err instanceof Error ? err.message : String(err));
