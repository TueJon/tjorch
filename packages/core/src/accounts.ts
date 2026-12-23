import type { AccountState, ChooseAccount } from "@tjorch/plugin-api";
import type { Quota } from "./adapters/types.js";
import type { Engine } from "./engine.js";
import { within } from "./patience.js";

export interface AccountConfig {
  /** Turns that may run at the same time. Default: no limit of its own. */
  parallel?: number;
  /**
   * The share of the provider's quota agents leave for the person, from 0 to 1. With 0.2 no turn
   * starts once 80 % are used, until the quota starts anew.
   */
  reserve?: number;
  /** Environment that makes the agent CLI use this account, e.g. `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. */
  env?: Record<string, string>;
}

/** Why no turn may start on an account now, and when it is worth asking again. */
export interface Refusal {
  reason: string;
  until: string | null;
}

/** What an adapter reported about a quota without naming its reset counts for this long. */
const UNDATED_MINUTES = 30;

/**
 * The accounts agents run on: how many turns at once, how much of the quota they may use, and which
 * account a turn gets. A plugin can choose, or refuse; without one it is the account of the agent.
 */
export class Accounts {
  private choose: ChooseAccount | null = null;

  constructor(private readonly engine: Engine, private readonly config: Record<string, AccountConfig> = {}) {}

  register(choose: ChooseAccount): void {
    if (this.choose) throw new Error("another plugin already chooses the accounts");
    this.choose = choose;
  }

  /** Whether a plugin has to be asked before it is known on which account a task runs. */
  get chosenByPlugin(): boolean {
    return this.choose !== null;
  }

  env(account: string): Record<string, string> {
    return this.config[account]?.env ?? {};
  }

  noteQuota(account: string, quota: Quota): void {
    this.engine.run(
      "insert into accounts (name, used, reset_at, seen_at) values (?, ?, ?, ?) on conflict (name) do update set used = excluded.used, reset_at = excluded.reset_at, seen_at = excluded.seen_at",
      account, quota.used, quota.resetAt, this.engine.stamp(),
    );
  }

  /** Everything known, for the plugin that chooses and for people. `running` counts the turns per account. */
  list(running: (account: string) => number, names: string[] = []): AccountState[] {
    const rows = new Map(this.engine.all("select * from accounts").map((r) => [r.name as string, r]));
    return [...new Set([...names, ...Object.keys(this.config), ...rows.keys()])].sort().map((name) => {
      const row = rows.get(name);
      const { parallel = null, reserve = 0 } = this.config[name] ?? {};
      return { name, running: running(name), parallel, reserve, quota: row ? { used: row.used as number, resetAt: row.reset_at as string | null, seenAt: row.seen_at as string } : null };
    });
  }

  /** What keeps an account from starting another turn, or null if nothing does. */
  refusal(account: string, running: number): Refusal | null {
    const { parallel, reserve = 0 } = this.config[account] ?? {};
    const row = this.engine.one("select * from accounts where name = ?", account);
    if (row && (row.used as number) >= 1 - reserve) {
      const until = (row.reset_at as string | null) ?? new Date(Date.parse(row.seen_at as string) + UNDATED_MINUTES * 60_000).toISOString();
      const used = Math.round((row.used as number) * 100);
      if (until > this.engine.stamp()) return { reason: used >= 100 ? `the quota of the account "${account}" is used up` : `${used} % of the quota of the account "${account}" is used; the rest is kept for you`, until };
    }
    if (parallel !== undefined && running >= parallel) return { reason: `the account "${account}" already runs ${running} turns`, until: null };
    return null;
  }

  /** The account for a task: what the plugin says, or the one the agent is configured with. */
  async pick(request: Omit<Parameters<ChooseAccount>[0], "accounts">, running: (account: string) => number): Promise<{ account: string; env: Record<string, string> } | Refusal> {
    const choice = this.choose ? await within(this.choose({ ...request, accounts: this.list(running, [request.account]) }), 10_000, "the plugin that chooses accounts") : null;
    if (choice && "refuse" in choice) return { reason: choice.refuse, until: choice.until ?? null };
    const account = choice?.account ?? request.account;
    return { account, env: { ...this.env(account), ...choice?.env } };
  }
}
