import type { AccountQuotas, AccountState, ChooseAccount, Quota, QuotaWindow } from "@tjorch/plugin-api";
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

  /** Returns the function that takes it away again. */
  register(choose: ChooseAccount): () => void {
    if (this.choose) throw new Error("another plugin already chooses the accounts");
    this.choose = choose;
    return () => void (this.choose = null);
  }

  /** Whether a plugin has to be asked before it is known on which account a task runs. */
  get chosenByPlugin(): boolean {
    return this.choose !== null;
  }

  env(account: string): Record<string, string> {
    return this.config[account]?.env ?? {};
  }

  /** What a turn has seen. Of two turns the one that saw it last is right, whichever reports first. */
  noteQuotas(account: string, quotas: Quota[]): void {
    for (const q of quotas) {
      this.engine.run(
        `insert into quotas (account, window, used, reset_at, seen_at) values (?, ?, ?, ?, ?)
         on conflict (account, window) do update set used = excluded.used, reset_at = excluded.reset_at, seen_at = excluded.seen_at where excluded.seen_at >= quotas.seen_at`,
        account, q.window, q.used, q.resetAt, q.seenAt,
      );
    }
  }

  /** What was last said about each window of an account's quota, the one that starts anew last first. What was said holds `until` then. */
  private windows(account: string): Array<Quota & { until: string; current: boolean }> {
    const now = this.engine.stamp();
    return this.engine
      .all("select * from quotas where account = ?", account)
      .map((r) => {
        const [resetAt, seenAt] = [r.reset_at as string | null, r.seen_at as string];
        const until = resetAt ?? new Date(Date.parse(seenAt) + UNDATED_MINUTES * 60_000).toISOString();
        return { window: r.window as string, used: r.used as number, resetAt, seenAt, until, current: until > now };
      })
      .sort((x, y) => (x.until < y.until ? 1 : -1));
  }

  /** The accounts that are configured, that agents use, or on which a turn has run. */
  private names(used: string[]): string[] {
    return [...new Set([...used, ...Object.keys(this.config), ...this.engine.all("select distinct account from quotas").map((r) => r.account as string)])].sort();
  }

  /** Everything known, for the plugin that chooses and for people. `running` counts the turns per account. */
  list(running: (account: string) => number, used: string[] = []): AccountState[] {
    return this.names(used).map((name) => {
      const { parallel = null, reserve = 0 } = this.config[name] ?? {};
      const quotas = this.windows(name).filter((q) => q.current).map(({ window, used, resetAt, seenAt }) => ({ window, used, resetAt, seenAt }));
      return { name, running: running(name), parallel, reserve, quotas };
    });
  }

  /** What is known about every quota, with what is over. `agents` are the configured ones with their accounts. */
  quotas(agents: Array<{ name: string; account: string }>): AccountQuotas[] {
    return this.names(agents.map((a) => a.account)).map((account) => {
      const windows = this.windows(account).map(({ window, used, resetAt, seenAt, current }): QuotaWindow => ({ window, state: current ? "current" : "expired", used: current ? used : null, resetAt, measuredAt: seenAt }));
      return {
        account,
        agents: agents.filter((a) => a.account === account).map((a) => a.name),
        reserve: this.config[account]?.reserve ?? 0,
        state: windows.some((w) => w.state === "current") ? "current" : windows.length ? "expired" : "unknown",
        windows,
      };
    });
  }

  /** What keeps an account from starting another turn, or null if nothing does. Every window of its quota has to allow it. */
  refusal(account: string, running: number): Refusal | null {
    const { parallel, reserve = 0 } = this.config[account] ?? {};
    const full = this.windows(account).find((q) => q.current && q.used >= 1 - reserve);
    if (full) {
      const used = Math.round(full.used * 100);
      return { reason: used >= 100 ? `the quota of the account "${account}" (${full.window}) is used up` : `${used} % of the quota of the account "${account}" (${full.window}) is used; the rest is kept for you`, until: full.until };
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
