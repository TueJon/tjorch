import { randomBytes } from "node:crypto";
import { actorOf, actorText } from "./actors.js";
import type { Engine } from "./engine.js";
import { hashedCode, newCode } from "./keys.js";
import type { Row } from "./rows.js";
import { isBehind, type Runners } from "./runners.js";
import { CommandError, type Actor, type KnownRunner, type NewRunner, type RunnerInvitation, type Task } from "./types.js";

const INVITED_MS = 10 * 60_000;

/**
 * Which machines may be runners of this server. A person vouches for one with a code; from then on it is known by its key.
 */
export class Pairing {
  /** `builtIn`: whether the server has a runner of its own. */
  constructor(private readonly engine: Engine, private readonly runners: Runners, private readonly builtIn: boolean) {}

  /** Which runner the one within this server is. What it may have been before, a runner by itself or one that was revoked, it is no more. */
  buildIn(): string {
    const { engine } = this;
    return engine.tx(() => {
      const own = engine.ownRunner();
      if (own !== null) {
        engine.run("update runners set revoked_at = null where id = ? and revoked_at is not null", own);
        return own;
      }
      const id = randomBytes(16).toString("hex");
      const taken = this.list().some(({ name, revokedAt }) => name === "here" && revokedAt === null);
      engine.run("insert into runners (id, name) values (?, ?)", id, taken ? `here ${id.slice(0, 4)}` : "here");
      engine.run("insert into meta (key, value) values ('runner', ?)", id);
      return id;
    });
  }

  /** The one within this server first, then in the order they came. Of a server that has none, its place is not listed as long as it is empty. */
  list(): KnownRunner[] {
    const own = this.engine.ownRunner();
    const first = this.engine.firstRunner();
    return this.engine.all("select * from runners order by rowid").flatMap((row) => {
      const id = row.id as string;
      const builtIn = this.builtIn && id === own;
      if (!builtIn && row.key === null && row.rev === 0) return [];
      return [{ id, name: row.name as string, builtIn, default: id === first, ...this.runners.connection(id), seenAt: row.seen_at as string | null, pairedAt: row.paired_at as string | null, revokedAt: row.revoked_at as string | null }];
    });
  }

  /** A code with which one machine can be paired, once. `replaces` names a runner whose machine is gone. */
  invite({ name, replaces }: { name?: string; replaces?: string }, by: Actor): { code: string; until: string } {
    const { engine } = this;
    engine.requirePerson(by, "invite a runner");
    const code = newCode(20);
    const until = new Date(engine.now().getTime() + INVITED_MS).toISOString();
    engine.tx(() => {
      const old = replaces === undefined ? null : this.named(replaces);
      if (old?.builtIn) throw new CommandError("invalid_state", `"${old.name}" is part of this server and cannot be replaced by another machine`);
      if (name !== undefined) this.checkName(name, old?.id ?? null);
      engine.run("delete from runner_invites where until <= ?", engine.stamp());
      engine.run("insert into runner_invites (code, name, replaces, by, until) values (?, ?, ?, ?, ?)", hashedCode(code), name ?? null, old?.id ?? null, actorText(by), until);
      engine.emit(null, null, by, "runner.invited", { name: name ?? null, replaces: old?.id ?? null });
    });
    return { code: code.match(/.{4}/g)!.join("-"), until };
  }

  /** What a code is good for. */
  invited(code: string): RunnerInvitation {
    const row = this.invitation(code);
    if (row.key !== null) throw used();
    const replaced = row.replaces === null ? undefined : this.engine.one("select id, name from runners where id = ?", row.replaces as string);
    return { name: row.name as string | null, replaces: replaced ? { id: replaced.id as string, name: replaced.name as string } : null, until: row.until as string };
  }

  /**
   * Makes a machine a runner. With the same code and key again it says the same again: the answer may have been lost. A
   * machine that lacks records which are known of its runner here begins anew, and only if the invitation names that runner:
   * this is the one place where a person vouches that there are not two of it.
   */
  pair(code: string, machine: NewRunner): { id: string; name: string } {
    const { engine } = this;
    return engine.tx(() => {
      const invitation = this.invitation(code);
      if (invitation.key !== null) {
        const paired = invitation.key === machine.key ? engine.one("select id, name from runners where key = ?", machine.key) : undefined;
        if (!paired) throw used();
        return { id: paired.id as string, name: paired.name as string };
      }
      const by = actorOf(invitation.by as string);
      const own = engine.ownRunner();
      const replaces = invitation.replaces as string | null;
      // By its key as well: it may not have heard which id it has got.
      const known = engine.one("select id, name, key, rev, boot from runners where id = ? or key = ? order by id = ? desc", machine.id, machine.key, machine.id);
      if (known && this.builtIn && known.id === own) throw new CommandError("conflict", "the records of this machine are a copy of those of the server itself; start with an empty data directory");
      if (known && replaces !== null && replaces !== known.id) throw new CommandError("conflict", `this machine is the runner "${known.name}" already; invite it without --replaces, or start with an empty data directory`);
      // Its id is no secret. Which start wrote its last record is: only this server and that machine know.
      const proven = known && (known.key === machine.key || (known.rev === 0 ? known.key === null : !isBehind(machine, known.rev as number, known.boot as string | null)));
      if (known && replaces === null && !proven) throw new CommandError("conflict", `this machine says that it is the runner "${known.name}", but does not have all records this server has of that; if it is to take its place, invite it with \`tjorch runner invite --replaces ${known.name}\``);
      if (!known && machine.rev > 0) throw new CommandError("conflict", "this machine has worked as the runner of another server; start with an empty data directory");
      const before = replaces === null ? known : engine.one("select id, name, rev, boot from runners where id = ?", replaces)!;
      // On a server without a runner of its own the first machine takes the place of it: what is there already belongs to that.
      const empty = !before && !this.builtIn && own !== null ? engine.one("select id from runners where id = ? and rev = 0", own) : undefined;
      const id = (before?.id ?? empty?.id ?? machine.id) as string;
      if (this.runners.connection(id).connected) throw new CommandError("invalid_state", `the runner "${before!.name}" is connected; end it first, or wait a minute if its machine is gone`);
      const name = machine.name ?? (invitation.name as string | null) ?? (before?.name as string | undefined) ?? machine.host;
      this.checkName(name, id);
      if (!before && !empty) engine.run("insert into runners (id, name) values (?, ?)", id, name);
      const anew = before !== undefined && isBehind(machine, before.rev as number, before.boot as string | null);
      if (anew) this.beginAnew(id, by);
      engine.run("update runners set name = ?, key = ?, paired_at = ?, revoked_at = null where id = ?", name, machine.key, engine.stamp(), id);
      if (id === own) engine.run("delete from meta where key = 'runner'");
      engine.run("update runner_invites set key = ? where code = ?", machine.key, hashedCode(code));
      engine.emit(null, null, by, "runner.paired", { runner: id, name, anew });
      return { id, name };
    });
  }

  /** Where new spaces begin that name no machine. */
  makeDefault(which: string, by: Actor): void {
    const { engine } = this;
    engine.requirePerson(by, "choose where new spaces begin");
    const { id, name, default: already } = this.named(which);
    if (already) return;
    engine.machines.known(id);
    engine.tx(() => {
      engine.run("insert into meta (key, value) values ('default_runner', ?) on conflict (key) do update set value = excluded.value", id);
      engine.spaces.follow();
      engine.emit(null, null, by, "runner.default", { runner: id, name });
    });
  }

  /** Gives up what runs on a runner that does not come back. Returns the tasks whose turns have ended by it. */
  declareLost(which: string, by: Actor): Task[] {
    return this.runners.declareLost(this.named(which).id, by);
  }

  /** From now on a runner is not let in any more. Its open turns are given up like those of a lost one, but it is told, and ends them. */
  revoke(which: string, by: Actor): void {
    const { engine } = this;
    const { id, name, builtIn, revokedAt } = this.named(which);
    if (builtIn) throw new CommandError("invalid_state", `"${name}" is part of this server; \`runner = false\` in config.toml ends that`);
    if (revokedAt !== null) return;
    engine.tx(() => {
      this.runners.giveUp(id, by, "revoked the runner");
      this.forget(id);
      engine.run("update runners set revoked_at = ? where id = ?", engine.stamp(), id);
      engine.spaces.follow();
      engine.emit(null, null, by, "runner.revoked", { runner: id, name });
    });
    this.runners.turnAway(id);
  }

  /** The machine has lost what it knew, or is another one: nothing goes on there, no session can be resumed, and its records count from one again. */
  private beginAnew(id: string, by: Actor): void {
    const { engine } = this;
    this.runners.giveUp(id, by, "replaced the machine");
    this.forget(id);
    engine.run("update sessions set native_id = null, resume_next = 0 where runner_id = ?", id);
    engine.run("delete from worktrees where runner_id = ?", id);
    engine.run("update runners set rev = 0, boot = null, replaced_at = ? where id = ?", engine.stamp(), id);
  }

  /** What a machine has said of itself does not hold any more. */
  private forget(id: string): void {
    this.engine.run("update runners set machine = null where id = ?", id);
    for (const table of ["quotas", "accounts"]) this.engine.run(`delete from ${table} where runner_id = ?`, id);
  }

  /** By its id or its name. */
  named(which: string): KnownRunner {
    const all = this.list();
    const runner = all.find(({ id }) => id === which) ?? all.find(({ name, revokedAt }) => name === which && revokedAt === null) ?? all.findLast(({ name }) => name === which);
    if (!runner) throw new CommandError("not_found", `there is no runner "${which}"; there ${all.length === 1 ? "is" : "are"}: ${all.map(({ name }) => name).join(", ") || "none"}`);
    return runner;
  }

  /** People name a runner by it. One that was revoked needs its name no more. */
  private checkName(name: string, own: string | null): void {
    const other = this.list().find((runner) => runner.id !== own && runner.revokedAt === null && runner.name === name);
    if (other) throw new CommandError("conflict", `there is a runner "${name}" already; choose another name with --name, or invite with --replaces "${name}" if its machine is gone`);
  }

  private invitation(code: string): Row {
    const row = this.engine.one("select * from runner_invites where code = ? and until > ?", hashedCode(code), this.engine.stamp());
    if (!row) throw used();
    return row;
  }
}

const used = () => new CommandError("not_found", "this code is wrong, has been used, or is older than ten minutes; ask for another with `tjorch runner invite`");
