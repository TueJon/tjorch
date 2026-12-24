import { createHmac } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { PushDevice, PushMessage, PushResponse, PushSettings, PushSubscription, Snooze } from "@tjorch/client";
import { CommandError, cut, person as asPerson, untilStored, type Engine, type TaskEvent } from "@tjorch/core";
import { encrypt, keyProblem, ServerKey } from "./crypto.js";
import { stillSo } from "../level.js";
import { addressProblem, post as postToTheInternet, type Answer, type Post } from "./post.js";

/** What is older is no news. A push service keeps a message for a sleeping device no longer either. */
const DAY = 86_400_000;
/** How long it is known what a device was told, so that it is told once. */
const KNOWN_DAYS = 60;
const DEVICES = 20;
/** Devices served at the same time. */
const LANES = 6;
/** Every message is filled up to this many bytes; with all around it stays below the 4096 a push service has to take. */
const SIZE = 2048;
/** What operators are told about the server itself and its machines. */
const WARNINGS = ["server.storage_high", "server.memory_high", "server.memory_exceeded", "runner.away"];
const DEFAULTS: PushSettings = { waiting: true, finished: true, content: true };
/** Browsers that take the permission away from a page whose message showed nothing. There a notification cannot be taken back from here. */
const SHOWS_EVERYTHING = /\.push\.apple\.com$/;

interface Note {
  id: number;
  device: number;
  kind: "question" | "stuck" | "done" | "warning";
  about: number;
  round: number;
  /** Null for a warning. */
  task_id: number | null;
  /** `queued`: to be sent. `sent`: a device shows it. `clearing`: it is to be taken back. `over`: nothing is left to do. */
  state: "queued" | "sent" | "clearing" | "over";
  tries: number;
  at: string;
}
interface Device {
  id: number;
  person: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string;
  created_at: string;
  sent_at: string | null;
  problem: string | null;
  failures: number;
}

export interface PushOptions {
  engine: Engine;
  /** Where the key of this installation is kept. */
  keyFile: string;
  /** The public https address of this server; null if there is none, and then nothing is sent. */
  address: string | null;
  log: (message: string) => void;
  post?: Post;
}

/**
 * Tells people on their devices that something waits for them or is done, by web push. It follows the events like a
 * plugin does: what is to be sent is stored together with how far it has read, so a restart loses nothing. Whether
 * somebody may know it, and whether it is still so, is looked up when it is sent. Sending waits for nobody and nobody for it.
 */
export class Push {
  private readonly engine: Engine;
  private readonly post: Post;
  private key: ServerKey | null = null;
  private following = false;
  /** After something went wrong here nothing is tried before this moment, or the same error would come with every tick. */
  private notBefore = 0;
  private readonly lanes = new Map<number, Promise<void>>();
  private readonly testing = new Set<string>();
  private readonly stop = new AbortController();

  constructor(private readonly options: PushOptions) {
    this.engine = options.engine;
    this.post = options.post ?? postToTheInternet;
    this.engine.onEvent(() => this.follow());
  }

  // ---------------------------------------------------------------- what a person sees and sets

  state(person: string): PushResponse {
    const { address } = this.options;
    return { address, key: address && this.serverKey().public, settings: this.settings(person), devices: this.devices(person).map(shown) };
  }

  set(person: string, change: Partial<PushSettings>): PushResponse {
    const { waiting, finished, content } = { ...this.settings(person), ...change };
    this.engine.run(
      "insert into push_settings (person, waiting, finished, content) values (?, ?, ?, ?) on conflict (person) do update set waiting = excluded.waiting, finished = excluded.finished, content = excluded.content",
      person, Number(waiting), Number(finished), Number(content),
    );
    return this.state(person);
  }

  /** Adds a browser, or says its new address. One browser belongs to one person: to whoever said so last. */
  subscribe(person: string, login: string | null, { endpoint, keys, label, replaces }: PushSubscription): { device: number } {
    const { engine } = this;
    if (!this.options.address) throw new CommandError("invalid_state", "push needs a public https address of this server in config.toml (publicUrls)");
    const problem = addressProblem(endpoint) ?? keyProblem(keys);
    if (problem) throw new CommandError("invalid_input", problem);
    this.serverKey(); // a new one would make the devices there are useless, so it is there first
    return engine.tx(() => {
      const before = this.devices(person);
      const same = before.find((d) => d.endpoint === replaces) ?? before.find((d) => d.endpoint === endpoint);
      if (replaces !== undefined && !same) throw new CommandError("not_found", "this device was removed");
      const called = label?.trim() ? cut(label.trim(), 100) : same?.label;
      if (!called) throw new CommandError("invalid_input", "label is missing: what the person knows this device by");
      if (!same && before.length >= DEVICES) throw new CommandError("invalid_state", `there are ${DEVICES} devices already; remove one first`);
      if (!engine.one("select 1 from push_devices limit 1")) this.readUpTo(engine.lastEventId()); // the first one hears what happens from now on
      engine.run("delete from push_devices where endpoint = ? and id <> ?", endpoint, same?.id ?? 0);
      const values = [endpoint, keys.p256dh, keys.auth, called, login];
      const { id } = same
        ? engine.one("update push_devices set endpoint = ?, p256dh = ?, auth = ?, label = ?, login = ? where id = ? returning id", ...values, same.id)!
        : engine.one("insert into push_devices (endpoint, p256dh, auth, label, login, person, created_at) values (?, ?, ?, ?, ?, ?, ?) returning id", ...values, person, engine.stamp())!;
      return { device: id as number };
    });
  }

  remove(person: string, device: number): PushResponse {
    this.engine.run("delete from push_devices where id = ? and person = ?", device, person);
    return this.state(person);
  }

  /** Sends one message at once, so that somebody sees whether it arrives. */
  async test(person: string, id: number): Promise<PushResponse> {
    const device = this.devices(person).find((d) => d.id === id);
    if (!device) throw new CommandError("not_found", "this device was removed");
    if (this.testing.has(person)) throw new CommandError("conflict", "a test is on its way already");
    this.testing.add(person);
    try {
      const answer = await this.hand(device, { kind: "test" }, "test").catch((err: Error) => err);
      if (this.stop.signal.aborted) throw new CommandError("busy", "the server is stopping");
      await this.note(device, answer);
      if (!succeeded(answer)) throw new CommandError("invalid_state", `the message did not get through: ${said(answer)}`);
    } finally {
      this.testing.delete(person);
    }
    return this.state(person);
  }

  // ---------------------------------------------------------------- what is to be sent

  /** Called now and then, for what could not be sent or stored before. */
  tick(): void {
    this.follow();
    this.work();
  }

  sweep(): void {
    this.engine.run("delete from push_notes where at < ?", this.engine.hoursFromNow(-24 * KNOWN_DAYS));
  }

  /** Reads what has happened, soon: whoever made it happen does not wait for this. */
  private follow(): void {
    if (this.following || !this.options.address || Date.now() < this.notBefore) return;
    this.following = true;
    setImmediate(() => {
      this.following = false;
      if (this.stop.signal.aborted) return;
      this.carefully("the events could not be read", () => {
        if (!this.engine.one("select 1 from push_devices limit 1")) return;
        const events = this.engine.events({ after: this.readSoFar(), limit: 100 });
        if (!events.length) return;
        this.engine.tx(() => {
          for (const event of events) this.hear(event);
          this.readUpTo(events.at(-1)!.id);
        });
        this.work();
        if (events.length === 100) this.follow();
      });
    });
  }

  private hear({ id, kind, taskId, payload, at, actor }: TaskEvent): void {
    const { engine } = this;
    // Whatever has happened to the task, or to the server: what no longer waits for the person goes from their devices.
    for (const note of engine.all("select n.*, d.person from push_notes n join push_devices d on d.id = n.device where n.task_id is ? and n.state in ('queued', 'sent') and n.kind <> 'done'", taskId) as unknown as Array<Note & { person: string }>) {
      if (this.messageOf(note, note.person)) continue;
      engine.run("update push_notes set state = ?, at = ? where id = ?", note.state === "queued" && !note.tries ? "over" : "clearing", at, note.id);
    }
    const tell = (to: string, note: Pick<Note, "kind" | "about" | "round">) => {
      const full = { ...note, task_id: taskId };
      if (!this.messageOf(full, to)) return;
      for (const device of this.devices(to)) engine.run("insert into push_notes (device, kind, about, round, task_id, state, at) values (?, ?, ?, ?, ?, 'queued', ?) on conflict do nothing", device.id, note.kind, note.about, note.round, taskId, at);
    };
    if (WARNINGS.includes(kind)) for (const { id: to } of engine.all("select id from people where operator = 1 union select ?", engine.operator)) tell(to as string, { kind: "warning", about: id, round: 0 });
    if (taskId === null) return;
    if (kind === "decision.asked" || kind === "decision.revised" || kind === "decision.changed") {
      const { id: about, person } = (payload as { decision: { id: number; person: string } }).decision;
      // One question is told once. Only when an answer came to nothing it waits anew, for somebody who thinks it is settled.
      tell(person, { kind: "question", about, round: kind === "decision.changed" ? id : 0 });
    } else if (kind === "decision.returned" && actor.kind === "tjorch") {
      // Whoever put it off wanted to be reminded. Somebody it was handed to meanwhile hears of it now, unless they have before.
      const { decisionId: about, snooze } = payload as { decisionId: number; snooze: Snooze };
      const { person } = engine.getDecision(about);
      tell(person, { kind: "question", about, round: snooze.by.kind === "person" && snooze.by.id === person ? id : 0 });
    } else if (kind === "task.waiting" && payload.kind === "person") tell(engine.getTask(taskId).person, { kind: "stuck", about: payload.waitId as number, round: 0 });
    else if (kind === "task.done") {
      const { createdBy } = engine.getTask(taskId);
      if (createdBy.kind === "person") tell(createdBy.id, { kind: "done", about: taskId, round: id });
    }
  }

  /** What to tell a person, as things are now; null if it is not true any more, not wanted, or not for them to know. */
  private messageOf({ kind, about, task_id }: Pick<Note, "kind" | "about" | "task_id">, person: string): PushMessage | null {
    const { engine } = this;
    const settings = this.settings(person);
    if (task_id === null) {
      const said = engine.one("select json_extract(payload, '$.text') text from events where id = ?", about);
      if (!settings.waiting || !said || !stillSo(engine, about) || !this.isOperator(person)) return null;
      return { kind: "warning", warning: about, ...(settings.content ? { title: cut(said.text as string, 500) } : {}) };
    }
    const task = engine.getTask(task_id);
    if (!(kind === "done" ? settings.finished : settings.waiting) || !engine.spaces.sees(asPerson(person), task.space)) return null;
    let title = task.title;
    if (kind === "question") {
      const decision = engine.getDecision(about);
      if (decision.state !== "open" || decision.person !== person) return null;
      title = decision.title;
    } else if (kind === "stuck") {
      // Whoever has stopped a task themself knows that it stands.
      if (task.person !== person || !engine.one("select 1 from waits where id = ? and closed_at is null and cause is not 'stopped'", about)) return null;
    } else if (task.state !== "done") return null;
    const message = { kind, ...named({ kind, about, task_id }) };
    return settings.content ? { ...message, title: cut(title, 200), space: cut(engine.spaces.get(task.space).title, 60) } : message;
  }

  // ---------------------------------------------------------------- sending

  /** Serves every device that something is to be sent to: several at a time, but each one in order. */
  private work(): void {
    if (!this.options.address || this.stop.signal.aborted || Date.now() < this.notBefore) return;
    this.carefully("what is to be sent could not be read", () => {
      for (const { device } of this.engine.all("select distinct n.device from push_notes n join push_devices d on d.id = n.device where n.state in ('queued', 'clearing') and (d.quiet_until is null or d.quiet_until <= ?)", this.engine.stamp())) {
        if (this.lanes.size >= LANES) return;
        if (this.lanes.has(device as number)) continue;
        const lane = this.serve(device as number).catch((err: unknown) => this.failed("a device could not be served", err));
        this.lanes.set(device as number, lane.then(() => (this.lanes.delete(device as number), this.work())));
      }
    });
  }

  private async serve(id: number): Promise<void> {
    const { engine } = this;
    while (!this.stop.signal.aborted) {
      const device = engine.one("select * from push_devices where id = ? and (quiet_until is null or quiet_until <= ?)", id, engine.stamp()) as unknown as Device | undefined;
      const note = device && (engine.one("select * from push_notes where device = ? and state in ('queued', 'clearing') order by id limit 1", id) as unknown as Note | undefined);
      if (!note) return;
      const message: PushMessage | null = note.state === "queued" ? this.messageOf(note, device.person) : SHOWS_EVERYTHING.test(new URL(device.endpoint).hostname) ? null : { kind: note.kind, ...named(note), gone: true };
      if (!message || Date.parse(note.at) < engine.now().getTime() - DAY) {
        const next = note.state === "queued" && note.tries && !message ? "clearing" : "over";
        engine.run("update push_notes set state = ? where id = ?", next, note.id);
        continue;
      }
      // Counted before: if the server is stopped now, nobody knows whether it has arrived. Sent again it takes the place of the first.
      engine.run("update push_notes set tries = tries + 1 where id = ?", note.id);
      const answer = await this.hand(device, message, `${note.kind} ${note.about}`).catch((err: Error) => err);
      if (this.stop.signal.aborted) return;
      await this.note(device, answer, note);
    }
  }

  /** Writes down what became of a message. */
  private note(device: Device, answer: Answer | Error, note?: Note): Promise<void> {
    const { engine } = this;
    const { log } = this.options;
    return untilStored("what became of a push message could not be stored", () => engine.tx(() => {
      if (!(answer instanceof Error) && (answer.status === 404 || answer.status === 410)) return void engine.run("delete from push_devices where id = ?", device.id); // the browser has given it up
      const well = succeeded(answer);
      // A question may have been answered while it was on its way; then it is `clearing` by now and stays so.
      const done = () => note && engine.run("update push_notes set state = ? where id = ? and state = ?", well && note.state === "queued" ? "sent" : "over", note.id, note.state);
      if (well) return done(), void engine.run("update push_devices set sent_at = ?, problem = null, failures = 0, quiet_until = null where id = ?", engine.stamp(), device.id);
      const passes = answer instanceof Error || answer.status === 429 || answer.status >= 500;
      const wait = Math.min(Math.max(30 * 2 ** Math.min(device.failures, 7), (passes && !(answer instanceof Error) && answer.retryAfter) || 0), DAY / 1000);
      if (!passes) done(); // it would be refused again
      if (device.problem !== said(answer)) log(`push: ${new URL(device.endpoint).hostname} did not take a message for "${device.label}" of ${device.person}: ${said(answer)}`);
      engine.run("update push_devices set problem = ?, failures = failures + 1, quiet_until = ? where id = ?", said(answer), passes ? engine.hoursFromNow(wait / 3600) : null, device.id);
    }), log);
  }

  /** `about` names what it is about: a newer message takes the place of one that has not arrived yet. */
  private async hand(device: Device, message: PushMessage, about: string): Promise<Answer> {
    const key = this.serverKey();
    const { address } = this.options;
    if (!address) throw new Error("this server has no public https address");
    return this.post(device.endpoint, {
      authorization: key.authorization(new URL(device.endpoint).origin, address, this.engine.now().getTime()),
      "content-type": "application/octet-stream",
      "content-encoding": "aes128gcm",
      ttl: String(DAY / 1000),
      urgency: message.gone || message.kind === "done" ? "normal" : "high",
      topic: createHmac("sha256", device.auth).update(about).digest("base64url").slice(0, 32), // the service learns no numbers
    }, encrypt(Buffer.from(JSON.stringify(message)), device, SIZE), this.stop.signal);
  }

  /** The key of this installation, made when it is first needed. Whoever subscribed with another one cannot be reached any more. */
  private serverKey(): ServerKey {
    if (this.key) return this.key;
    const { keyFile } = this.options;
    if (!existsSync(keyFile)) {
      this.engine.run("delete from push_devices");
      writeFileSync(keyFile, ServerKey.create(), { mode: 0o600, flag: "wx" });
    }
    chmodSync(keyFile, 0o600);
    try {
      return (this.key = new ServerKey(readFileSync(keyFile, "utf8")));
    } catch (err) {
      throw new Error(`${keyFile} cannot be read as a key: ${(err as Error).message}. Delete it, and a new one is made; every device then has to be added again`);
    }
  }

  // ---------------------------------------------------------------- what is stored

  private isOperator(person: string): boolean {
    return person === this.engine.operator || this.engine.one("select 1 from people where id = ? and operator = 1", person) !== undefined;
  }

  private settings(person: string): PushSettings {
    const row = this.engine.one("select waiting, finished, content from push_settings where person = ?", person);
    return row ? { waiting: row.waiting === 1, finished: row.finished === 1, content: row.content === 1 } : DEFAULTS;
  }

  private devices(person: string): Device[] {
    return this.engine.all("select * from push_devices where person = ? order by id", person) as unknown as Device[];
  }

  private readSoFar(): number {
    return Number(this.engine.one("select value from meta where key = 'push_cursor'")?.value ?? 0);
  }

  private readUpTo(event: number): void {
    this.engine.run("insert into meta (key, value) values ('push_cursor', ?) on conflict (key) do update set value = excluded.value", event);
  }

  private carefully(what: string, work: () => void): void {
    try {
      work();
    } catch (err) {
      this.failed(what, err);
    }
  }

  /** The tick tries again. */
  private failed(what: string, err: unknown): void {
    this.notBefore = Date.now() + 10_000;
    this.options.log(`push: ${what}: ${(err as Error).message}`);
    try {
      this.engine.mend(err); // a record that cannot be read is not in the way the next time
    } catch {
      // the database does not answer now
    }
  }

  /** What is on its way is cut off, and sent again after the next start. */
  async close(): Promise<void> {
    this.stop.abort();
    await Promise.all(this.lanes.values());
  }
}

/** What a message is about, by number. */
const named = ({ kind, about, task_id }: Pick<Note, "kind" | "about" | "task_id">): Pick<PushMessage, "task" | "decision" | "warning"> => (task_id === null ? { warning: about } : { task: task_id, ...(kind === "question" ? { decision: about } : {}) });
const shown = ({ id, label, created_at, sent_at, problem }: Device): PushDevice => ({ id, label, createdAt: created_at, sentAt: sent_at, problem });
const succeeded = (answer: Answer | Error): boolean => !(answer instanceof Error) && answer.status >= 200 && answer.status < 300;
const said = (answer: Answer | Error): string => (answer instanceof Error ? answer.message : `the push service answered ${answer.status}`);
