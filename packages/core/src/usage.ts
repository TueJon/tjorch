import type { Engine } from "./engine.js";
import { inSpaces, pageLimit } from "./lists.js";
import { CommandError, type UsageBy, type UsageReport, type UsageRow, type UsageSum } from "./types.js";

const DAY = 86_400_000;
/** What a report covers when nobody says: today and the 29 days before. */
const USUAL_DAYS = 30;

/** What turns are told apart by: a column of the turn or of its task, and where its title is. */
const DIMENSIONS: Record<Exclude<UsageBy, "day">, { of: "turns" | "tasks"; column: string; title?: string }> = {
  project: { of: "tasks", column: "t.project" },
  space: { of: "tasks", column: "t.space_id", title: "spaces" },
  task: { of: "tasks", column: "t.id", title: "tasks" },
  automation: { of: "tasks", column: "t.automation_id", title: "automations" },
  agent: { of: "turns", column: "agent" },
  model: { of: "turns", column: "model" },
};

export interface UsageQuery {
  /** Days as `2026-01-31`, both included. */
  from?: string;
  to?: string;
  /** What the turns are grouped by: `day`, one other thing, or both. Default `day`. */
  by?: string[];
  /** Only tasks in these spaces; undefined is all. */
  spaces?: string[];
  limit?: number;
}

/**
 * What the turns that began on some days have used. Days are those of UTC, and a turn counts for the day it began on.
 * The turns are added up per task before their tasks are looked at: there are a hundred times as many.
 */
export function usageReport(engine: Engine, { from, to, by = ["day"], spaces, limit: wanted }: UsageQuery): UsageReport {
  const last = to === undefined ? engine.stamp().slice(0, 10) : day(to);
  const first = from === undefined ? before(last, USUAL_DAYS - 1) : day(from);
  if (first > last) throw new CommandError("invalid_input", `${first} is after ${last}`);
  const limit = pageLimit(wanted, 200, 1000);
  const daily = by.includes("day");
  const [other, ...more] = by.filter((name) => name !== "day");
  if (!by.length || more.length || (other !== undefined && !Object.hasOwn(DIMENSIONS, other))) throw new CommandError("invalid_input", `by must be day, one of ${Object.keys(DIMENSIONS).join(", ")}, or day and one of these, as in by=day,project`);
  const dimension = other === undefined ? null : DIMENSIONS[other as keyof typeof DIMENSIONS];
  const mine = inSpaces("t.space_id", spaces);
  const own = dimension?.of === "turns" ? dimension.column : "null";
  const rows = engine.all(
    `with parts as (
       select task_id, ${daily ? "substr(started_at, 1, 10)" : "null"} day, ${own} own, count(*) turns, count(*) - count(input_tokens) unknown,
         sum(input_tokens) input, sum(cached_tokens) cached, sum(output_tokens) output
       from turns where started_at >= ? and started_at < ? group by 1, 2, 3
     ), rows as (
       select day, ${dimension?.of === "tasks" ? dimension.column : "own"} key, sum(turns) turns, sum(unknown) unknown,
         coalesce(sum(input), 0) input, coalesce(sum(cached), 0) cached, coalesce(sum(output), 0) output
       from parts join tasks t on t.id = parts.task_id ${mine ? `where ${mine[0]}` : ""} group by 1, 2
     )
     select rows.*, ${dimension?.title ? `(select title from ${dimension.title} x where x.id = rows.key)` : "null"} title, count(*) over () all_rows, sum(turns) over () all_turns,
       sum(unknown) over () all_unknown, sum(input) over () all_input, sum(cached) over () all_cached, sum(output) over () all_output
     from rows order by day desc, input + output desc, turns desc, key limit ?`,
    first, before(last, -1), ...(mine ? [mine[1]] : []), limit,
  );
  const sum = (r: Record<string, unknown> | undefined, prefix = ""): UsageSum => {
    const [turns, unknownTurns, inputTokens, cachedTokens, outputTokens] = ["turns", "unknown", "input", "cached", "output"].map((name) => Number(r?.[prefix + name] ?? 0)) as [number, number, number, number, number];
    return { turns, unknownTurns, inputTokens, cachedTokens, outputTokens, totalTokens: inputTokens + outputTokens };
  };
  return {
    from: first,
    to: last,
    by: [...(daily ? ["day"] : []), ...(other === undefined ? [] : [other])] as UsageBy[],
    rows: rows.map((r): UsageRow => ({ ...(daily ? { day: r.day as string } : {}), ...(dimension ? { key: r.key as string | number | null, title: r.title as string | null } : {}), ...sum(r) })),
    total: sum(rows[0], "all_"),
    rowsLeftOut: Number(rows[0]?.all_rows ?? 0) - rows.length,
  };
}

/** A day somebody named, which has to exist. */
function day(text: string): string {
  const time = /^\d{4}-\d\d-\d\d$/.test(text) ? Date.parse(text) : NaN;
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== text) throw new CommandError("invalid_input", `"${text}" is not a day; write it as 2026-01-31`);
  return text;
}

const before = (day: string, days: number): string => new Date(Date.parse(day) - days * DAY).toISOString().slice(0, 10);
