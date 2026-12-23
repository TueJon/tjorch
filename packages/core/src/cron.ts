// Five-field cron expressions (minute hour day-of-month month day-of-week). Supports "*", numbers,
// lists "1,15", ranges "1-5" and steps "*/10". Sunday is 0 or 7.
const FIELDS: Array<[name: string, min: number, max: number]> = [
  ["minute", 0, 59],
  ["hour", 0, 23],
  ["day of month", 1, 31],
  ["month", 1, 12],
  ["day of week", 0, 7],
];

export function parseCron(expression: string): Array<Set<number>> {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`a schedule needs 5 fields (minute hour day month weekday), got "${expression}"`);
  return parts.map((part, i) => {
    const [name, min, max] = FIELDS[i]!;
    const values = new Set<number>();
    for (const item of part.split(",")) {
      const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(item);
      if (!m) throw new Error(`cannot read "${item}" in the ${name} field`);
      const [from, to] = m[1] === "*" ? [min, max] : m[1]!.includes("-") ? m[1]!.split("-").map(Number) : [Number(m[1]), m[2] ? max : Number(m[1])];
      const step = m[2] ? Number(m[2]) : 1;
      if (from! < min || to! > max || from! > to! || step < 1) throw new Error(`"${item}" is out of range for the ${name} field (${min}-${max})`);
      for (let v = from!; v <= to!; v += step) values.add(i === 4 && v === 7 ? 0 : v);
    }
    return values;
  });
}

/**
 * Checks that `timeZone` is an IANA zone this runtime knows. Without the check a misspelt zone
 * would silently be read as some other time.
 */
export function assertTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new Error(`"${timeZone}" is not a time zone; use an IANA name such as Europe/Vienna`);
  }
}

type Schedule = ReturnType<typeof parseCron>;
interface Fields {
  minute: number;
  hour: number;
  day: number;
  month: number;
  weekday: number;
}

const DAY = 1440;

/** How many minutes the clocks of a time zone, or of the server, are ahead of UTC in a minute. Asking for it takes long, so it is asked twice a day. */
const zones = new Map<string, { format: Intl.DateTimeFormat | null; days: Map<number, { from: number; to: number; changes: number }> }>();
function offsetOf(minute: number, timeZone?: string | null): number {
  const name = timeZone || "";
  let zone = zones.get(name);
  if (!zone) zones.set(name, (zone = { format: name ? new Intl.DateTimeFormat("en-US", { timeZone: name, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }) : null, days: new Map() }));
  const { format, days } = zone;
  const ask = (m: number): number => {
    const at = new Date(m * 60_000);
    if (!format) return -at.getTimezoneOffset();
    const p = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day, p.hour, p.minute) / 60_000 - m;
  };
  const number = Math.floor(minute / DAY);
  let day = days.get(number);
  if (!day) {
    let [before, changes] = [number * DAY, (number + 1) * DAY];
    const [from, to] = [ask(before), ask(changes)];
    // Clocks change once in a day at most; this finds the first minute of the new time.
    while (from !== to && changes - before > 1) {
      const middle = Math.floor((before + changes) / 2);
      if (ask(middle) === from) before = middle;
      else changes = middle;
    }
    days.set(number, (day = { from, to, changes }));
  }
  return minute < day.changes ? day.from : day.to;
}

/** The calendar fields of what clocks show, in minutes since 1970 on these clocks. */
function fieldsAt(shown: number): Fields {
  const at = new Date(shown * 60_000);
  return { minute: at.getUTCMinutes(), hour: at.getUTCHours(), day: at.getUTCDate(), month: at.getUTCMonth() + 1, weekday: at.getUTCDay() };
}

const minuteOf = (at: Date): number => Math.floor(at.getTime() / 60_000);

/** The calendar fields of a moment in a time zone, or in the server's local time. */
export const fieldsOf = (at: Date, timeZone?: string | null): Fields => fieldsAt(minuteOf(at) + offsetOf(minuteOf(at), timeZone));

function dateMatches([, , day, month, weekday]: Schedule, now: Fields): boolean {
  const dayOk = day!.has(now.day);
  const weekdayOk = weekday!.has(now.weekday);
  // As in cron: when both day fields are restricted, either one may match.
  return month!.has(now.month) && (day!.size < 31 && weekday!.size < 7 ? dayOk || weekdayOk : dayOk && weekdayOk);
}

/** Whether a parsed expression matches the given calendar fields. */
export const cronMatches = (schedule: Schedule, now: Fields): boolean => schedule[0]!.has(now.minute) && schedule[1]!.has(now.hour) && dateMatches(schedule, now);

const everyHour = (schedule: Schedule): boolean => schedule[1]!.size === 24;

/**
 * Whether a schedule is due in a minute. When clocks are set forward, the times they leave out are
 * due in the minute they go on with. When they are set back, a time of day that comes twice is due
 * the first time only; a schedule for every hour goes on every hour.
 */
export function isDue(schedule: Schedule, at: Date, timeZone?: string | null): boolean {
  const minute = minuteOf(at);
  const shown = minute + offsetOf(minute, timeZone);
  if (cronMatches(schedule, fieldsAt(shown))) {
    const yesterday = offsetOf(minute - DAY, timeZone);
    // When clocks showed this time before, if they have been set back since.
    const earlier = shown - yesterday;
    return everyHour(schedule) || earlier >= minute || offsetOf(earlier, timeZone) !== yesterday;
  }
  if (everyHour(schedule)) return false;
  for (let left = minute + offsetOf(minute - 1, timeZone); left < shown; left++) if (cronMatches(schedule, fieldsAt(left))) return true;
  return false;
}

/** The last minute in which a schedule was due between two, both included, and how often it was; null if it was not. */
export function lastDue(schedule: Schedule, from: number, to: number, timeZone?: string | null): { minute: number; count: number } | null {
  let last: number | null = null;
  let count = 0;
  for (let minute = to; minute >= from; minute--) {
    const offset = offsetOf(minute, timeZone);
    const shown = minute + offset;
    const now = fieldsAt(shown);
    // Days and hours that do not match are left out as a whole, unless clocks change in them.
    const span = !dateMatches(schedule, now) ? DAY : !schedule[1]!.has(now.hour) ? 60 : 1;
    const begin = minute - (shown % span);
    if (span > 1 && offsetOf(begin - 1, timeZone) === offset) minute = begin;
    else if (isDue(schedule, new Date(minute * 60_000), timeZone)) (last ??= minute), count++;
  }
  return last === null ? null : { minute: last, count };
}

/** The first minute after `from` in which a schedule is due, within a year. */
export function nextDue(schedule: Schedule, from: Date, timeZone?: string | null): Date | null {
  const first = minuteOf(from) + 1;
  for (let minute = first; minute < first + 366 * DAY; ) {
    const offset = offsetOf(minute, timeZone);
    const shown = minute + offset;
    const now = fieldsAt(shown);
    // As in lastDue: days and hours that do not match are left out as a whole, unless clocks change in them.
    const span = !dateMatches(schedule, now) ? DAY : !schedule[1]!.has(now.hour) ? 60 : 1;
    const end = minute + span - (shown % span);
    if (span > 1 && offsetOf(minute - 1, timeZone) === offset && offsetOf(end, timeZone) === offset) minute = end;
    else if (isDue(schedule, new Date(minute * 60_000), timeZone)) return new Date(minute * 60_000);
    else minute++;
  }
  return null;
}
