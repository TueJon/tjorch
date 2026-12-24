import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { Identity, OwnLogin, Person } from "@tjorch/client";
import { CommandError, passes, person as asPerson, type Actor, type Engine } from "@tjorch/core";
import type { LoggedIn } from "@tjorch/plugin-api";
import { sameSecret } from "./identity.js";

/** A login that is not used for so long ends. */
const LOGIN_DAYS = 30;
/** And every login ends after so long, or a stolen one could be kept alive for ever. */
const LONGEST_LOGIN_DAYS = 90;
const INVITATION_DAYS = 7;
const SHORTEST_PASSWORD = 12;
/** What is tried first. Without it, enough of a password has to be left. */
const OBVIOUS = /passwor[dt]|tjorch|qwert\w*|abcdef\w*|0?1234\d*/g;
const DAY = 86_400_000;
const WRONG = "the name or the password is wrong";

/** Tokens are long and random, so a plain hash is enough to make a stolen database useless for logging in. */
const hashed = (token: string) => createHash("sha256").update(token).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");

// scrypt with 32 MB and three rounds, as OWASP recommends it. The parameters are stored with the hash, so they can change.
const COST = { N: 2 ** 15, r: 8, p: 3 };
const derive = (password: string, salt: Buffer, { N, r, p }: typeof COST) =>
  new Promise<Buffer>((resolve, reject) => scrypt(password.normalize("NFKC"), salt, 32, { N, r, p, maxmem: 256 * N * r }, (err, key) => (err ? reject(err) : resolve(key))));

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return ["scrypt", COST.N, COST.r, COST.p, salt.toString("base64"), (await derive(password, salt, COST)).toString("base64")].join(":");
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [, N, r, p, salt, key] = stored.split(":");
  return timingSafeEqual(await derive(password, Buffer.from(salt!, "base64"), { N: Number(N), r: Number(r), p: Number(p) }), Buffer.from(key!, "base64"));
}

export interface Login {
  /** The hash of the token; names the login on the server. */
  id: string;
  identity: Identity;
}

/**
 * Who may log in, and who is. `active` is the one way to log in that config.toml names; a login that was
 * made in another way does not count.
 */
export class People {
  /** Hashed for somebody who does not exist, so that the time an answer takes does not tell. */
  private readonly nobody = hashPassword(newToken());
  /** Wrong passwords. All strangers together have one count per person; a browser that person has used has its own. */
  private readonly failures = new Map<string, { count: number; until: number }>();
  /** Who waits for a password to be hashed. A crowd of strangers fills its own lane, not that of the people here. */
  private readonly lanes = { strangers: { last: Promise.resolve() as Promise<unknown>, length: 0 }, known: { last: Promise.resolve() as Promise<unknown>, length: 0 } };
  /** What is open for a login and has to end with it: streams, terminals. */
  private readonly open = new Map<string, Set<() => void>>();

  constructor(private readonly engine: Engine, private readonly active: string, private readonly log: (message: string) => void) {}

  list(): Person[] {
    const now = this.engine.stamp();
    return this.engine
      .all("select p.*, i.expires_at, (select count(*) from logins l where l.person = p.id and l.source = ?) as logins from people p left join invitations i on i.person = p.id and i.expires_at > ? order by p.id", this.active, now)
      .map((r) => ({ id: r.id as string, name: r.name as string | null, operator: r.operator === 1, joined: r.password !== null || (r.logins as number) > 0, logins: r.logins as number, invitedUntil: r.expires_at as string | null }));
  }

  /** Lets somebody set a password: a new person, or one who has forgotten it. Returns the secret of the link. */
  invite(input: { id?: unknown; name?: unknown; operator?: unknown }, by: Actor): { person: Person; token: string } {
    if (this.active !== "password") throw new CommandError("invalid_state", `people log in through "${this.active}" here, so they are invited there`);
    const id = String(input.id ?? "").trim();
    // The id is stored with everything they do, and `*` means everybody.
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._@+-]{0,99}$/u.test(id)) throw new CommandError("invalid_input", "a person needs an id of letters, digits and . _ @ + -, for example a first name or a mail address");
    const like = this.list().find((p) => p.id !== id && p.id.toLowerCase() === id.toLowerCase());
    if (like) throw new CommandError("conflict", `there is a person "${like.id}" already`);
    const token = newToken();
    const operator = id === this.engine.operator || input.operator === true;
    this.engine.tx(() => {
      this.engine.run(
        "insert into people (id, name, operator, created_at) values (?, ?, ?, ?) on conflict (id) do update set name = coalesce(excluded.name, name), operator = max(operator, excluded.operator)",
        id, typeof input.name === "string" && input.name.trim() ? input.name.trim() : null, operator ? 1 : 0, this.engine.stamp(),
      );
      this.engine.run("insert into invitations (person, token, expires_at) values (?, ?, ?) on conflict (person) do update set token = excluded.token, expires_at = excluded.expires_at", id, hashed(token), this.after(INVITATION_DAYS));
      this.engine.emit(null, null, by, "person.invited", { person: id });
    });
    return { person: this.list().find((p) => p.id === id)!, token };
  }

  /** Whom an invitation is for. */
  invited(token: string): { id: string; name: string | null } {
    const row = this.engine.one("select p.id, p.name from invitations i join people p on p.id = i.person where i.token = ? and i.expires_at > ?", hashed(token), this.engine.stamp());
    if (!row || this.active !== "password") throw new CommandError("not_found", "this invitation has been used, has been replaced by a newer one, or is older than a week; ask for another");
    return row as { id: string; name: string | null };
  }

  async accept(token: string, password: unknown, name: unknown): Promise<string> {
    const person = this.invited(token);
    const stored = await this.turn("known", () => hashPassword(this.goodPassword(password, person.id)));
    return this.engine.tx(() => {
      const { id } = this.invited(token); // still, after the time that took
      this.engine.run("delete from invitations where person = ?", id);
      this.engine.run("update people set password = ?, name = coalesce(?, name) where id = ?", stored, typeof name === "string" && name.trim() ? name.trim() : null, id);
      // Whoever knew the old password is out.
      this.endAll(id);
      this.engine.emit(null, null, asPerson(id), "person.joined", { person: id });
      return id;
    });
  }

  /**
   * What a browser keeps once somebody has logged in with it. It lets nobody in. It says that this is no
   * stranger, so that strangers who guess do not make that person wait there. A new password ends it.
   */
  mark(id: string): string {
    const mark = randomBytes(16).toString("base64url");
    return `${mark}.${this.seal(mark, id, this.passwordOf(id)!)}`;
  }

  /** The mark a browser presents, if it was made for this person. */
  marked(id: string, given = ""): string | null {
    const [mark = "", seal = ""] = given.split(".");
    const stored = this.passwordOf(id);
    return stored && sameSecret(seal, this.seal(mark, id, stored)) ? mark : null;
  }

  private seal(mark: string, id: string, stored: string): string {
    return createHmac("sha256", stored).update(`${mark} ${id}`).digest("base64url");
  }

  private passwordOf(id: string): string | null {
    return (this.engine.one("select password from people where id = ?", id)?.password as string | null | undefined) ?? null;
  }

  /** Checks a password. Wrong ones make the next try wait, longer each time. `known` names a browser, or a login, that is no stranger. Returns what is stored. */
  async verify(id: string, password: string, known: string | null = null): Promise<string> {
    if (this.active !== "password") throw new CommandError("invalid_state", `people log in through "${this.active}" here`);
    const now = this.engine.now().getTime();
    if (id.length > 100) throw new CommandError("unauthorized", WRONG); // nobody has such an id, and what was tried is remembered
    const who = known ? `${known} ${id}` : id;
    const failed = this.failures.get(who);
    if (failed && failed.until > now) throw new CommandError("forbidden", `too many wrong passwords; try again in ${Math.ceil((failed.until - now) / 1000)} seconds`);
    const stored = this.passwordOf(id);
    const right = this.turn(known ? "known" : "strangers", async () => checkPassword(password.slice(0, 1000), stored ?? (await this.nobody)));
    // Counted before it is known to be wrong, or a hundred tries at the same time would count as one. Not counted if
    // the lane was full: a try that costs nothing could push the counts of others out of the list.
    const count = (failed?.count ?? 0) + 1;
    this.failures.delete(who);
    this.failures.set(who, { count, until: count < 5 ? 0 : now + Math.min(2 ** (count - 5), 60) * 1000 });
    if (this.failures.size > 10_000) this.failures.delete(this.failures.keys().next().value!);
    // Waiting takes a while. If the password was changed or the person removed by now, the old one opens nothing any more.
    if (!(await right) || !stored || this.passwordOf(id) !== stored) {
      // Only what has cost a hash is written down, so a flood of tries does not fill the disk. A name nobody has may be a password in the wrong field.
      this.log(`login failed: a wrong password for ${stored ? `"${id}"` : `"${[...id].slice(0, 3).join("").replace(/\p{C}/gu, "?")}…", who does not exist here or has no password`}, ${count} in a row${known ? " from a browser that has been used before" : ""}`);
      throw new CommandError("unauthorized", WRONG);
    }
    this.failures.delete(who);
    return stored;
  }

  async changePassword(id: string, old: string, password: unknown, login: string): Promise<void> {
    if (!this.passwordOf(id)) throw new CommandError("invalid_state", `"${id}" has no password yet; an invitation lets them set one`);
    const before = await this.verify(id, old, login).catch((err: CommandError) => {
      throw err.code === "unauthorized" ? new CommandError("forbidden", "the old password is wrong") : err; // they are logged in, and stay so
    });
    const stored = await this.turn("known", () => hashPassword(this.goodPassword(password, id)));
    this.engine.tx(() => {
      if (!this.engine.one("update people set password = ? where id = ? and password = ? returning id", stored, id, before)) throw new CommandError("conflict", "the password was changed meanwhile");
      this.endAll(id, login);
    });
  }

  /** Changes how somebody is called. What they did stays stored under their id. */
  rename(id: string, name: string): Person[] {
    if (this.active !== "password") throw new CommandError("invalid_state", `people log in through "${this.active}" here, and are called what it says`);
    const wanted = name.trim();
    if (!wanted || wanted.length > 100 || /\p{Cc}/u.test(wanted)) throw new CommandError("invalid_input", "a name is one line of at most 100 characters");
    return this.engine.tx(() => {
      this.know(id, wanted);
      this.engine.emit(null, null, asPerson(id), "person.renamed", { person: id });
      return this.list();
    });
  }

  /** The operator may never have been invited: the token is enough for them. */
  private know(id: string, name: string | null): void {
    this.engine.run("insert into people (id, name, operator, created_at) values (?, ?, ?, ?) on conflict (id) do update set name = coalesce(excluded.name, name)", id, name, id === this.engine.operator ? 1 : 0, this.engine.stamp());
  }

  nameOf(id: string): string | null {
    return (this.engine.one("select name from people where id = ?", id)?.name as string | null | undefined) ?? null;
  }

  /** Signs somebody out for good. What they leave behind stops and is the operator's; see `Engine.handOver`. */
  remove(id: string, by: Actor): { tasks: number[]; automations: number[] } {
    if (id === this.engine.operator) throw new CommandError("invalid_state", `"${id}" holds the operator token of this server and stays`);
    return this.engine.tx(() => {
      this.endAll(id);
      this.engine.run("delete from push_devices where person = ?", id);
      this.engine.run("delete from push_settings where person = ?", id);
      const known = this.engine.one("delete from people where id = ? returning id", id);
      // A login in front of the server leaves no person here, only a space.
      if (!known && !this.engine.spaces.list(asPerson(id)).length) throw new CommandError("not_found", `there is no person "${id}"`);
      this.engine.emit(null, null, by, "person.removed", { person: id });
      return this.engine.handOver(id, by);
    });
  }

  /** Somebody came back from the login of a plugin: from now on they are a person of this server. */
  welcome({ id, name, operator, expiresAt, session, keep }: LoggedIn): string {
    if (typeof id !== "string" || !id || id === "*" || id.length > 255 || /\p{Cc}/u.test(id)) throw new Error("the login did not say who this is");
    return this.engine.tx(() => {
      if (!this.engine.one("select id from people where id = ?", id)) this.engine.emit(null, null, asPerson(id), "person.joined", { person: id });
      this.engine.run(
        "insert into people (id, name, operator, created_at) values (?, ?, ?, ?) on conflict (id) do update set name = excluded.name, operator = excluded.operator",
        id, name ?? null, operator === true ? 1 : 0, this.engine.stamp(),
      );
      return this.begin(id, { endsAt: expiresAt?.toISOString(), session, keep });
    });
  }

  /** A new login of a browser. Returns the token for the cookie; only its hash is stored. */
  begin(id: string, more: { endsAt?: string | null; session?: string | null; keep?: unknown } = {}): string {
    const token = newToken();
    this.store(hashed(token), id, more);
    return token;
  }

  private store(token: string, id: string, { endsAt = null, session = null, keep, device = null }: { endsAt?: string | null; session?: string | null; keep?: unknown; device?: string | null }): void {
    this.engine.run(
      "insert into logins (token, person, source, session, keep, device, seen_at, ends_at) values (?, ?, ?, ?, ?, ?, ?, ?)",
      token, id, this.active, session, keep === undefined ? null : JSON.stringify(keep), device, this.engine.stamp(), endsAt ?? this.after(LONGEST_LOGIN_DAYS),
    );
  }

  /**
   * Lets the command line in that uses this token; `token` is its hash. `login` is the one of the browser it is confirmed in,
   * null for the operator token. The new one ends when that one would at the latest, and with the same session at a login
   * service. Otherwise a stolen login could go on for ever by letting in others.
   */
  admit(id: string, login: string | null, { token, device }: { token: string; device: string }): void {
    this.engine.tx(() => {
      const from = login === null ? null : this.engine.one("select device, session, ends_at from logins where token = ?", login);
      if (from === undefined) throw new CommandError("unauthorized", "you are signed out");
      if (typeof from?.device === "string") throw new CommandError("forbidden", "a command line cannot let in another one; do it in a browser");
      if (this.has(token)) throw new CommandError("conflict", "this command line is logged in already");
      this.know(id, null);
      this.store(token, id, { device, session: (from?.session as string | null | undefined) ?? null, endsAt: (from?.ends_at as string | null | undefined) ?? null });
      this.engine.emit(null, null, asPerson(id), "person.device_admitted", { person: id, device });
    });
  }

  /** Where somebody is logged in. */
  logins(id: string, current: string | null): OwnLogin[] {
    return this.engine
      .all("select token, device, seen_at, ends_at from logins where person = ? and source = ? and seen_at > ? and (ends_at is null or ends_at > ?) order by seen_at desc, token", id, this.active, this.after(-LOGIN_DAYS), this.engine.stamp())
      .map((r) => ({ id: r.token as string, device: r.device as string | null, seenAt: r.seen_at as string, endsAt: r.ends_at as string | null, current: r.token === current }));
  }

  /** What the machine of a command line is called. Null for the login of a browser. */
  deviceOf(login: string): string | null {
    return (this.engine.one("select device from logins where token = ?", login)?.device as string | null | undefined) ?? null;
  }

  /** Ends a login of somebody's own. */
  endOne(id: string, login: string): void {
    this.engine.tx(() => {
      if (!this.engine.one("select 1 from logins where token = ? and person = ?", login, id)) throw new CommandError("not_found", "you have no such login any more");
      this.end(login);
    });
  }

  find(token: string): Login | null {
    const now = this.engine.stamp();
    const row = this.engine.one("select l.token, l.seen_at, p.id, p.name, p.operator from logins l join people p on p.id = l.person where l.token = ? and l.source = ? and l.seen_at > ? and (l.ends_at is null or l.ends_at > ?)", hashed(token), this.active, this.after(-LOGIN_DAYS), now);
    if (!row) return null;
    // To the hour is enough, and spares a write with every request.
    if ((row.seen_at as string) < this.after(-1 / 24)) {
      try {
        this.engine.run("update logins set seen_at = ? where token = ?", now, row.token as string);
      } catch (err) {
        if (!passes(err)) throw err; // whoever only wants to read is not refused for that; the next request says it again
      }
    }
    return { id: row.token as string, identity: { kind: "person", id: row.id as string, ...(row.name ? { name: row.name as string } : {}), ...(row.operator === 1 ? { operator: true } : {}) } };
  }

  /** Whether a login that was found a moment ago is still there. */
  has(login: string): boolean {
    return !!this.engine.one("select 1 from logins where token = ?", login);
  }

  /** Ends a login and everything that is open for it. Returns what the plugin wanted to keep. */
  end(login: string): unknown {
    const row = this.engine.one("delete from logins where token = ? returning keep", login);
    this.open.get(login)?.forEach((close) => close());
    this.open.delete(login);
    return row?.keep ? JSON.parse(row.keep as string) : undefined;
  }

  /** Ends the login somebody signs out of, and with `everywhere` all they have. Returns what the plugin wanted to keep of the first. */
  signOut(id: string, login: string | null, everywhere: boolean): unknown {
    return this.engine.tx(() => {
      const keep = login === null ? undefined : this.end(login);
      if (everywhere) this.endAll(id), this.engine.run("delete from push_devices where person = ?", id); // also those that came without a login
      return keep;
    });
  }

  endAll(id: string, except: string | null = null): void {
    for (const { token } of this.engine.all("select token from logins where person = ? and token is not ?", id, except)) this.end(token as string);
  }

  endSession(session: string): void {
    for (const { token } of this.engine.all("select token from logins where session = ? and source = ?", session, this.active)) this.end(token as string);
  }

  /** Ends what is over. A stream is open for longer than the moment its login was looked at. */
  sweep(): void {
    for (const { token } of this.engine.all("select token from logins where seen_at <= ? or ends_at <= ? or source <> ?", this.after(-LOGIN_DAYS), this.engine.stamp(), this.active)) this.end(token as string);
    this.engine.run("delete from invitations where expires_at <= ?", this.engine.stamp());
  }

  /** `close` is called when the login ends. Returns the function that forgets it. */
  hold(login: string, close: () => void): () => void {
    const held = this.open.get(login) ?? new Set();
    this.open.set(login, held.add(close));
    return () => void (held.delete(close) && !held.size && this.open.delete(login));
  }

  private after(days: number): string {
    return new Date(this.engine.now().getTime() + days * DAY).toISOString();
  }

  private goodPassword(password: unknown, id: string): string {
    if (typeof password !== "string" || password.length < SHORTEST_PASSWORD || password.length > 1000) throw new CommandError("invalid_input", `a password needs at least ${SHORTEST_PASSWORD} characters`);
    if (new Set(password.toLowerCase().replaceAll(id.toLowerCase(), "").replace(OBVIOUS, "")).size < 5) throw new CommandError("invalid_input", "this password is among the first anybody would try; take a few words that have nothing to do with each other");
    return password;
  }

  /** One password at a time in each lane: each costs memory and a tenth of a second, and anybody can ask. */
  private turn<T>(name: keyof typeof this.lanes, work: () => Promise<T>): Promise<T> {
    const lane = this.lanes[name];
    if (lane.length >= 20) throw new CommandError("conflict", "too many people are logging in; try again in a moment");
    lane.length++;
    const result = lane.last.then(work);
    lane.last = result.catch(() => {}).finally(() => lane.length--);
    return result;
  }
}
