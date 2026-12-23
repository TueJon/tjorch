import type { UsageBy, UsageSum } from "@tjorch/client";
import { client, needCount, out, readOptions } from "./context.js";

/** Rows under each other; numbers to the right. */
function table(head: string[], rows: string[][], words: number): void {
  const widths = head.map((title, i) => Math.max(title.length, ...rows.map((row) => row[i]!.length)));
  for (const row of [head, ...rows]) out(row.map((cell, i) => (i < words ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join("  ").trimEnd());
}

const number = (n: number) => n.toLocaleString("en");
const numbers = (s: UsageSum) => [s.turns, s.totalTokens, s.inputTokens, s.cachedTokens, s.outputTokens].map(number);

/** `tjorch usage`: what turns have used. */
export async function usageCommand(args: string[]): Promise<number> {
  const { values } = readOptions("tjorch", "usage", args, { by: { type: "string" }, from: { type: "string" }, to: { type: "string" }, space: { type: "string" }, limit: { type: "string" } }, { usage: [0, "by", "from", "to", "space", "limit"] });
  const { from, to, by, rows, total, rowsLeftOut } = await client().usage({ ...values, by: values.by?.split(",") as UsageBy[] | undefined, limit: needCount(values.limit, "limit") });
  const others = by.filter((name) => name !== "day");
  const words = by.length;
  out(`from ${from} to ${to}, days in UTC`);
  if (!total.turns) return out("no turns"), 0;
  const label = ({ key, title }: (typeof rows)[number]) => (title && title !== String(key) ? `${key} ${title}` : String(key ?? "(none)"));
  table(
    [...(by.includes("day") ? ["day"] : []), ...others, "turns", "tokens", "input", "cached", "output"],
    [...rows.map((r) => [...(r.day === undefined ? [] : [r.day]), ...(r.key === undefined ? [] : [label(r)]), ...numbers(r)]), ["total", ...Array<string>(words - 1).fill(""), ...numbers(total)]],
    words,
  );
  if (rowsLeftOut) out(`${rowsLeftOut} more rows are only in the total; --limit shows more, at most 1000`);
  if (total.unknownTurns) out(`${number(total.unknownTurns)} of the turns reported no tokens; they are not in the numbers`);
  return 0;
}

/** `tjorch quotas`: what the providers last said about each account. */
export async function quotasCommand(args: string[]): Promise<number> {
  readOptions("tjorch", "quotas", args, {}, { quotas: [0] });
  const { accounts } = await client().quotas();
  if (!accounts.length) return out("no accounts"), 0;
  const minute = (time: string | null) => (time === null ? "unknown" : `${time.slice(0, 16).replace("T", " ")}`);
  table(
    ["account", "window", "used", "starts anew", "measured"],
    accounts.flatMap(({ account, windows }) => (windows.length ? windows.map((w) => [account, w.window, w.used === null ? "expired" : `${Math.round(w.used * 100)} %`, minute(w.resetAt), minute(w.measuredAt)]) : [[account, "", "unknown", "", ""]])),
    5,
  );
  out("times in UTC; a number is from the last turn on the account that reported one");
  return 0;
}
