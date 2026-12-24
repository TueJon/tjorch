import { mayPay, quotaUntil, type AccountReading, type Credits, type Quota } from "@tjorch/core";
import type { AgentConfig } from "./adapters/index.js";

/** What only the machine has to know of an account. */
export interface Login {
  /** Environment that makes the agent CLI use this account, e.g. `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. */
  env?: Record<string, string>;
  /** Turns that may run at the same time. Default: no limit of its own. */
  parallel?: number;
  /**
   * The share of the provider's quota agents leave for the person, from 0 to 1. With 0.2 no turn
   * starts once 80 % are used, until the quota starts anew.
   */
  reserve?: number;
  /** Lets turns go beyond the quota while more prepaid credits than this are left. Default: credits are never spent. */
  credits?: number;
}

export const envOf = (logins: Record<string, Login>, account: string): Record<string, string> => (Object.hasOwn(logins, account) ? logins[account]!.env : undefined) ?? {};

/** What is wrong with the accounts an agent names, or null. */
export function accountsProblem(agent: Pick<AgentConfig, "accounts">, logins: Record<string, Login>): string | null {
  const names = agent.accounts as unknown;
  if (names === undefined) return null;
  if (!Array.isArray(names) || !names.length || names.some((name) => typeof name !== "string") || new Set(names).size !== names.length) return 'accounts must be a list of different names, as in accounts = ["work", "second"]';
  const unknown = names.find((name) => !Object.hasOwn(logins, name));
  if (unknown !== undefined) return `accounts names "${unknown}", but there is no [accounts.${unknown}]; there are: ${Object.keys(logins).join(", ") || "none"}`;
  const same = names.map((name) => JSON.stringify(Object.entries(envOf(logins, name)).sort()));
  const twin = same.findIndex((login, i) => same.indexOf(login) !== i);
  return twin < 0 ? null : `"${names[same.indexOf(same[twin]!)]}" and "${names[twin]}" are the same login: their env in [accounts] does not differ`;
}

/** What several turns have seen of one account: of each window, and of the credits, what was seen last. */
export function newest(readings: AccountReading[]): { quotas: Quota[]; credits: Credits | null } {
  const last = <T extends { seenAt: string }>(all: T[]) => all.reduce<T | null>((best, next) => (best && best.seenAt > next.seenAt ? best : next), null);
  const all = readings.flatMap((reading) => reading.quotas);
  const windows = [...new Set(all.map(({ window }) => window))];
  return { quotas: windows.map((window) => last(all.filter((quota) => quota.window === window))!), credits: last(readings.flatMap(({ credits }) => credits ?? [])) };
}

/** The quota of an account is used up, and what its turns go on with is money nobody allowed them to spend. Returns when the quota starts anew. */
export function overspends({ quotas, credits }: ReturnType<typeof newest>, kept: number | null): { until: string } | null {
  if (!credits || !(credits.unlimited || credits.balance === null || credits.balance > 0) || mayPay(credits, kept)) return null;
  const now = new Date().toISOString();
  const until = quotas.filter((quota) => quota.used >= 1).map(quotaUntil).sort().at(-1);
  return until !== undefined && until > now ? { until } : null;
}
