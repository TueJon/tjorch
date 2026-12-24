import { TJORCH } from "./actors.js";
import type { Engine } from "./engine.js";
import { CommandError, type AccountTrouble, type Actor, type Failure, type Turn, type TurnExit } from "./types.js";

/** How long an account is held whose quota is used up, if nobody knows when it starts anew. */
const UNDATED_MINUTES = 30;
/** How often one turn tries whether an account works again. */
const TRIAL_MINUTES = 60;
/** After so many failures in a row, trouble at the provider is no passing trouble any more. */
const OUTAGE = 3;

interface Held {
  heldUntil: string | null;
  trouble: AccountTrouble | null;
  failures: number;
  failedAt: string | null;
}

/**
 * Accounts on which no turn starts for now, because of how a turn on them has ended: the quota is used up, the login
 * or the bill was refused, or the provider is down. What holds an account holds no task: they stay in the queue, and
 * a person hears of the account once instead of once per task.
 */
export class Holds {
  constructor(private readonly engine: Engine) {}

  of(runner: string, account: string): Held {
    const row = this.engine.one("select * from accounts where runner_id = ? and account = ?", runner, account);
    return { heldUntil: (row?.held_until as string | null) ?? null, trouble: row?.trouble ? (JSON.parse(row.trouble as string) as AccountTrouble) : null, failures: (row?.failures as number) ?? 0, failedAt: (row?.failed_at as string | null) ?? null };
  }

  /**
   * Learns from the end of a turn, in the same transaction, so that a restart forgets neither. Says whether the
   * account is held because of it; then its task goes on without a person, here later or on another account.
   */
  turnEnded(runner: string, turn: Turn, exit: TurnExit, failure: Failure | null, diagnostic: string | null): boolean {
    const { account } = turn;
    if (exit === "ok") {
      this.works(runner, turn);
      this.engine.run("update accounts set failures = 0 where runner_id = ? and account = ?", runner, account);
      return false;
    }
    if (failure?.kind === "quota") return this.hold(runner, account, this.quotaUntil(failure.resetAt), null), true;
    if (failure?.kind !== "account" && failure?.kind !== "transient") return false;
    const before = this.of(runner, account);
    // Turns that ran side by side have all met the same trouble, which counts once.
    const failures = before.failures + (before.failedAt !== null && turn.startedAt < before.failedAt ? 0 : 1);
    const at = this.engine.stamp();
    this.engine.run("insert into accounts (runner_id, account, failures, failed_at) values (?, ?, ?, ?) on conflict (runner_id, account) do update set failures = excluded.failures, failed_at = excluded.failed_at", runner, account, failures, at);
    if (failure.kind === "transient" && failures < OUTAGE && !before.trouble) return false;
    this.hold(runner, account, this.engine.hoursFromNow(TRIAL_MINUTES / 60), { text: diagnostic ?? "it does not work", since: at });
    return true;
  }

  /** The provider has answered in this turn. That ends the trouble with its account, unless it was found out after the turn had begun. */
  works(runner: string, { account, startedAt }: Turn): void {
    const { trouble, failedAt } = this.of(runner, account);
    if (!trouble || startedAt < failedAt!) return;
    this.engine.run("update accounts set trouble = null, failures = 0 where runner_id = ? and account = ?", runner, account);
    this.engine.emit(null, null, TJORCH, "account.released", { account });
  }

  /** "Try again": turns start on the account at once, because somebody has logged in, paid or bought more quota. */
  release(account: string, by: Actor, runner = this.engine.firstRunner()): void {
    if (by.kind !== "person") throw new CommandError("forbidden", "only a person can say that an account works again");
    this.engine.tx(() => {
      const { heldUntil, trouble } = this.of(runner, account);
      // What a turn was told about a used-up window is no longer true either. The next one is told anew.
      const { changes } = this.engine.run("delete from quotas where runner_id = ? and account = ? and used >= 1", runner, account);
      if (!changes && !trouble && !(heldUntil !== null && heldUntil > this.engine.stamp())) throw new CommandError("invalid_state", `nothing holds the account "${account}"`);
      this.engine.run("update accounts set held_until = null, trouble = null, failures = 0 where runner_id = ? and account = ?", runner, account);
      this.engine.emit(null, null, by, "account.released", { account });
    });
  }

  private quotaUntil(resetAt: string | null): string {
    const inMinutes = (n: number) => this.engine.hoursFromNow(n / 60);
    // A time that has passed says nothing, and the clocks of two machines differ.
    return resetAt === null || resetAt <= this.engine.stamp() ? inMinutes(UNDATED_MINUTES) : resetAt < inMinutes(1) ? inMinutes(1) : resetAt;
  }

  /** Every turn that finds the same is no news: there is one event when an account begins to be held, and one when trouble joins a spent quota. */
  private hold(runner: string, account: string, until: string, trouble: AccountTrouble | null): void {
    const before = this.of(runner, account);
    const known = trouble ? before.trouble !== null : before.heldUntil !== null && before.heldUntil > this.engine.stamp();
    this.engine.run(
      `insert into accounts (runner_id, account, held_until, trouble) values (?, ?, ?, ?)
       on conflict (runner_id, account) do update set held_until = max(coalesce(held_until, ''), excluded.held_until), trouble = coalesce(trouble, excluded.trouble)`,
      runner, account, until, trouble && JSON.stringify(trouble),
    );
    if (!known) this.engine.emit(null, null, TJORCH, "account.held", { account, until, trouble: trouble?.text ?? null });
  }
}
