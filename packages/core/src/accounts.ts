import type { AccountQuotas, AccountState, AccountTrouble, ChooseAccount, Credits, Quota, QuotaWindow } from "@tjorch/plugin-api";
import type { Engine } from "./engine.js";
import { within } from "./patience.js";
import type { AccountReading } from "./services.js";

export interface AccountConfig {
  /** Turns that may run at the same time. Default: no limit of its own. */
  parallel?: number;
  /**
   * The share of the provider's quota agents leave for the person, from 0 to 1. With 0.2 no turn
   * starts once 80 % are used, until the quota starts anew.
   */
  reserve?: number;
  /** Lets turns go beyond the quota while more prepaid credits than this are left. Default: credits are never spent. */
  credits?: number;
  /** Environment that makes the agent CLI use this account, e.g. `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. */
  env?: Record<string, string>;
}

/** Why no turn may start on an account now, and when it is worth asking again. */
export interface Refusal {
  reason: string;
  until: string | null;
}

export interface ChosenAccount {
  account: string;
  env: Record<string, string>;
}

/** For whom an account is chosen. */
export interface AccountRequest {
  agent: string;
  candidates: string[];
  /** The account of the task's session. */
  session: string | null;
  /** The next turn has to go on in that session, and only that account can. */
  bound: boolean;
}

/** What was last said about an account. */
interface Known {
  /** The window that starts anew last comes first. What was said about it holds `until` then. */
  windows: Array<Quota & { until: string; current: boolean }>;
  credits: Credits | null;
  heldUntil: string | null;
  trouble: AccountTrouble | null;
}
/** What is known, looked up once for all tasks of a tick. */
export type KnownAccounts = Map<string, Known>;

/** What an adapter reported about a quota without naming its reset counts for this long. */
const UNDATED_MINUTES = 30;

/** The accounts an agent is configured with, if it names some. */
type Uses = { accounts?: string[] };

/** The accounts an agent can run on. */
export const accountsOf = (name: string, agent: Uses): string[] => agent.accounts ?? [name];

/** What is wrong with the accounts an agent names, or null. */
export function accountsProblem(agent: Uses, config: Record<string, AccountConfig>): string | null {
  const names = agent.accounts as unknown;
  if (names === undefined) return null;
  if (!Array.isArray(names) || !names.length || names.some((name) => typeof name !== "string") || new Set(names).size !== names.length) return 'accounts must be a list of different names, as in accounts = ["work", "second"]';
  const unknown = names.find((name) => !Object.hasOwn(config, name));
  if (unknown !== undefined) return `accounts names "${unknown}", but there is no [accounts.${unknown}]; there are: ${Object.keys(config).join(", ") || "none"}`;
  const logins = names.map((name) => JSON.stringify(Object.entries(config[name]?.env ?? {}).sort()));
  const twin = logins.findIndex((login, i) => logins.indexOf(login) !== i);
  return twin < 0 ? null : `"${names[logins.indexOf(logins[twin]!)]}" and "${names[twin]}" are the same login: their env in [accounts] does not differ`;
}

export const isRefusal = (choice: ChosenAccount | Refusal): choice is Refusal => "reason" in choice;
export const describeRefusal = ({ reason, until }: Refusal): string => (until ? `${reason}, until ${until}` : reason);

/**
 * The accounts agents run on: how many turns at once, how much of the quota they may use, and which
 * account a turn gets. A plugin can choose, or refuse; what it leaves open is chosen here.
 */
export class Accounts {
  /** In which order turns were last started on the accounts. */
  private readonly began = new Map<string, number>();
  private turns = 0;

  /** Of the first runner, if none is named. All runners share the configuration and the plugin. */
  constructor(private readonly engine: Engine, private readonly config: Record<string, AccountConfig> = {}, private readonly runner = engine.firstRunner(), private readonly shared = { plugin: null as ChooseAccount | null, all: new Map<string, Accounts>() }) {
    shared.all.set(runner, this);
  }

  /** The accounts of another runner: an account of the same name there is another login. */
  on(runner: string): Accounts {
    return this.shared.all.get(runner) ?? new Accounts(this.engine, this.config, runner, this.shared);
  }

  /** Returns the function that takes it away again. */
  register(choose: ChooseAccount): () => void {
    if (this.shared.plugin) throw new Error("another plugin already chooses the accounts");
    this.shared.plugin = choose;
    return () => void (this.shared.plugin = null);
  }

  /** Whether a plugin has to be asked before it is known on which account a task runs. */
  get chosenByPlugin(): boolean {
    return this.shared.plugin !== null;
  }

  env(account: string): Record<string, string> {
    return this.config[account]?.env ?? {};
  }

  /** What is wrong with the accounts an agent names, or null. */
  problem(agent: Uses): string | null {
    return accountsProblem(agent, this.config);
  }

  /** A turn has got this account. */
  begins(account: string): void {
    this.began.set(account, ++this.turns);
  }

  /** What a turn has seen. Of two turns the one that saw it last is right, whichever reports first. */
  note(account: string, { quotas, credits }: AccountReading): void {
    for (const q of quotas) {
      this.engine.run(
        `insert into quotas (runner_id, account, window, used, reset_at, seen_at) values (?, ?, ?, ?, ?, ?)
         on conflict (runner_id, account, window) do update set used = excluded.used, reset_at = excluded.reset_at, seen_at = excluded.seen_at where excluded.seen_at >= quotas.seen_at`,
        this.runner, account, q.window, q.used, q.resetAt, q.seenAt,
      );
    }
    if (credits) this.engine.run("insert into accounts (runner_id, account, credits) values (?, ?, ?) on conflict (runner_id, account) do update set credits = excluded.credits where credits is null or excluded.credits ->> '$.seenAt' >= credits ->> '$.seenAt'", this.runner, account, JSON.stringify(credits));
  }

  /** What the program said when it was asked. That is all there is: a window it does not name any more, and that is over, is gone. */
  noteAll(account: string, reading: AccountReading): void {
    this.engine.tx(() => {
      this.note(account, reading);
      for (const { window, current } of this.known(account).windows) if (!current && !reading.quotas.some((q) => q.window === window)) this.engine.run("delete from quotas where runner_id = ? and account = ? and window = ?", this.runner, account, window);
    });
  }

  /** Whether nothing is known about some window of an account, or nothing at all. */
  isUnknown(account: string): boolean {
    const { windows } = this.known(account);
    return !windows.length || windows.some((w) => !w.current);
  }

  private known(account: string, seen?: KnownAccounts): Known {
    const before = seen?.get(account);
    if (before) return before;
    const now = this.engine.stamp();
    const windows = this.engine
      .all("select * from quotas where runner_id = ? and account = ?", this.runner, account)
      .map((r) => {
        const [resetAt, seenAt] = [r.reset_at as string | null, r.seen_at as string];
        const until = resetAt ?? new Date(Date.parse(seenAt) + UNDATED_MINUTES * 60_000).toISOString();
        return { window: r.window as string, used: r.used as number, resetAt, seenAt, until, current: until > now };
      })
      .sort((x, y) => (x.until < y.until ? 1 : -1));
    const credits = this.engine.one("select credits from accounts where runner_id = ? and account = ?", this.runner, account)?.credits;
    const { heldUntil, trouble } = this.engine.holds.of(this.runner, account);
    const known = { windows, credits: credits ? (JSON.parse(credits as string) as Credits) : null, heldUntil: heldUntil !== null && heldUntil > now ? heldUntil : null, trouble };
    seen?.set(account, known);
    return known;
  }

  /** The accounts that are configured, that agents use, or of which something is known. */
  private names(used: string[]): string[] {
    const known = this.engine.all("select account from quotas where runner_id = ? union select account from accounts where runner_id = ?", this.runner, this.runner).map((r) => r.account as string);
    return [...new Set([...used, ...Object.keys(this.config), ...known])].sort();
  }

  /** Everything known, for the plugin that chooses and for people. `running` counts the turns per account. */
  list(running: (account: string) => number, used: string[] = []): AccountState[] {
    return this.names(used).map((name) => {
      const { parallel = null, reserve = 0 } = this.config[name] ?? {};
      const { windows, credits, heldUntil, trouble } = this.known(name);
      const quotas = windows.filter((q) => q.current).map(({ window, used, resetAt, seenAt }) => ({ window, used, resetAt, seenAt }));
      return { name, running: running(name), parallel, reserve, quotas, credits, heldUntil, trouble };
    });
  }

  /** What is known about every quota, with what is over, and which account a new task of an agent would get. */
  quotas(agents: Array<{ name: string; accounts: string[] }>, running: (account: string) => number): { agents: Array<{ name: string; accounts: string[]; next: string | null }>; accounts: AccountQuotas[]; chosenByPlugin: boolean } {
    const next = (agent: string, candidates: string[]) => {
      const choice = this.choose({ agent, candidates, session: null, bound: false }, running);
      return this.chosenByPlugin || isRefusal(choice) ? null : choice.account;
    };
    return {
      agents: agents.map(({ name, accounts }) => ({ name, accounts, next: next(name, accounts) })),
      accounts: this.names(agents.flatMap((a) => a.accounts)).map((account) => {
        const known = this.known(account);
        const windows = known.windows.map(({ window, used, resetAt, seenAt, current }): QuotaWindow => ({ window, state: current ? "current" : "expired", used: current ? used : null, resetAt, measuredAt: seenAt }));
        const { reserve = 0, credits: creditsDownTo = null } = this.config[account] ?? {};
        const refusal = this.refusal(account, running(account), known);
        return { account, reserve, state: windows.some((w) => w.state === "current") ? "current" : windows.length ? "expired" : "unknown", used: usedOf(known), windows, credits: known.credits, creditsDownTo, heldUntil: known.heldUntil, trouble: known.trouble, problem: refusal && describeRefusal(refusal) };
      }),
      chosenByPlugin: this.chosenByPlugin,
    };
  }

  /** What keeps an account from starting another turn, or null if nothing does. Every window of its quota has to allow it. */
  refusal(account: string, running: number, known = this.known(account)): Refusal | null {
    const { parallel, reserve = 0 } = this.config[account] ?? {};
    const { heldUntil, trouble } = known;
    if (trouble && heldUntil !== null) return { reason: `the account "${account}" is held, because ${trouble.text}`, until: heldUntil };
    if (trouble && running > 0) return { reason: `one turn tries whether the account "${account}" works again`, until: null };
    const full = known.windows.find((q) => q.current && q.used >= 1 - reserve && !(q.used >= 1 && this.mayPay(account, known)));
    if (full) {
      const used = Math.round(full.used * 100);
      const until = heldUntil !== null && heldUntil > full.until ? heldUntil : full.until;
      return { reason: used >= 100 ? `the quota of the account "${account}" (${full.window}) is used up` : `${used} % of the quota of the account "${account}" (${full.window}) is used; the rest is kept for you`, until };
    }
    if (heldUntil !== null) return { reason: `the quota of the account "${account}" is used up`, until: heldUntil };
    if (parallel !== undefined && running >= parallel) return { reason: `the account "${account}" already runs ${running} turns`, until: null };
    return null;
  }

  /** Whether turns may use credits: only prepaid ones, and only down to what the configuration keeps. */
  private mayPay(account: string, { credits }: Known): boolean {
    const downTo = this.config[account]?.credits;
    return downTo !== undefined && credits !== null && !credits.unlimited && credits.balance !== null && credits.balance > downTo;
  }

  /** The quota of an account is used up, and what its turns go on with is money nobody allowed them to spend. Returns when the quota starts anew. */
  overspends(account: string): { until: string } | null {
    const known = this.known(account);
    const full = known.windows.find((q) => q.current && q.used >= 1);
    const pays = known.credits !== null && (known.credits.unlimited || known.credits.balance === null || known.credits.balance > 0);
    return full && pays && !this.mayPay(account, known) ? { until: full.until } : null;
  }

  /**
   * The account for a task's next turn. It stays on the one of its session while that may start turns: to go on in a
   * warm session is worth more than an even use. Otherwise it is the one with the least used quota, by the fullest of its
   * windows; then the one with fewer running turns, then the one whose last turn began longest ago. An account nobody
   * knows anything about counts as the least used one that is known: it takes turns with that, and neither gets all nor none.
   */
  choose({ agent, candidates, session, bound }: AccountRequest, running: (account: string) => number, seen: KnownAccounts = new Map()): ChosenAccount | Refusal {
    const states = candidates.map((account, position) => {
      const known = this.known(account, seen);
      // Without a quota every turn is billed. That is what somebody wants who names no other account, and nothing to fall back on.
      const billed = candidates.length > 1 && known.credits?.unlimited === true && !known.windows.length;
      const refusal = this.refusal(account, running(account), known) ?? (billed ? { reason: `every turn on the account "${account}" is billed`, until: null } : null);
      return { account, position, refusal, used: usedOf(known), running: running(account), began: this.began.get(account) ?? 0 };
    });
    const got = (account: string): ChosenAccount => ({ account, env: this.env(account) });
    const free = states.filter((s) => !s.refusal);
    const own = states.find((s) => s.account === session);
    if (own && !own.refusal) return got(own.account);
    // It is only a turn that is in the way, and starting anew would repeat work nobody knows about.
    if (bound && own?.refusal && own.running > 0 && own.refusal.until === null) return own.refusal;
    if (!free.length) {
      if (states.length === 1) return states[0]!.refusal!;
      const refusals = states.map((s) => s.refusal!);
      const untils = refusals.flatMap((r) => r.until ?? []).sort();
      return { reason: `no account of the agent "${agent}" can start a turn: ${refusals.map((r) => r.reason).join("; ")}`, until: untils.length === refusals.length ? untils[0]! : null };
    }
    const least = Math.min(...free.map((s) => s.used ?? 1));
    const used = (s: (typeof free)[number]) => Math.round((s.used ?? least) * 100);
    return got(free.sort((x, y) => used(x) - used(y) || x.running - y.running || x.began - y.began || x.position - y.position)[0]!.account);
  }

  /** What the plugin says, or leaves to `choose`. */
  async ask(request: Parameters<ChooseAccount>[0], own: AccountRequest, running: (account: string) => number): Promise<ChosenAccount | Refusal> {
    const choice = this.shared.plugin ? await within(this.shared.plugin(request), 10_000, "the plugin that chooses accounts") : null;
    if (!choice) return this.choose(own, running);
    if ("refuse" in choice) return { reason: choice.refuse, until: choice.until ?? null };
    return { account: choice.account, env: { ...this.env(choice.account), ...choice.env } };
  }
}

/** The used share of the fullest window, or null if nothing is known now. */
function usedOf({ windows }: Known): number | null {
  const used = windows.filter((w) => w.current).map((w) => w.used);
  return used.length ? Math.max(...used) : null;
}
