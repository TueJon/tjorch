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

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Making one takes much longer than using it. */
const formats = new Map<string, Intl.DateTimeFormat>();

/** The calendar fields of a moment in a time zone, or in the server's local time. */
export function fieldsOf(at: Date, timeZone?: string | null): { minute: number; hour: number; day: number; month: number; weekday: number } {
  if (!timeZone) return { minute: at.getMinutes(), hour: at.getHours(), day: at.getDate(), month: at.getMonth() + 1, weekday: at.getDay() };
  let format = formats.get(timeZone);
  if (!format) formats.set(timeZone, (format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", minute: "numeric", hour: "numeric", day: "numeric", month: "numeric", weekday: "short" })));
  const parts = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));
  return { minute: Number(parts.minute), hour: Number(parts.hour), day: Number(parts.day), month: Number(parts.month), weekday: WEEKDAYS.indexOf(parts.weekday!) };
}

/** Whether a parsed expression matches the given calendar fields. */
export function cronMatches([minute, hour, day, month, weekday]: ReturnType<typeof parseCron>, now: ReturnType<typeof fieldsOf>): boolean {
  const dayOk = day!.has(now.day);
  const weekdayOk = weekday!.has(now.weekday);
  // As in cron: when both day fields are restricted, either one may match.
  const dayRestricted = day!.size < 31;
  const weekdayRestricted = weekday!.size < 7;
  const dateOk = dayRestricted && weekdayRestricted ? dayOk || weekdayOk : dayOk && weekdayOk;
  return minute!.has(now.minute) && hour!.has(now.hour) && month!.has(now.month) && dateOk;
}

const YEAR_MINUTES = 366 * 1440;
/** The first minute after `from` at which a schedule is due, within a year. */
export function nextDue(schedule: ReturnType<typeof parseCron>, from: Date, timeZone?: string | null): Date | null {
  const first = Math.floor(from.getTime() / 60_000) + 1;
  for (let minute = first; minute < first + YEAR_MINUTES; ) {
    const at = new Date(minute * 60_000);
    if (isDue(schedule, at, timeZone)) return at;
    const now = fieldsOf(at, timeZone);
    // In an hour in which it is not due at all, only the half hours matter, at which clocks are changed.
    minute += cronMatches([new Set([now.minute]), ...schedule.slice(1)] as typeof schedule, now) ? 1 : 30 - (now.minute % 30);
  }
  return null;
}

/** The time of day on the clocks of a time zone, in minutes. */
const timeOfDay = ({ hour, minute }: ReturnType<typeof fieldsOf>): number => hour * 60 + minute;

/**
 * Whether a schedule is due in a minute. When clocks are set forward, the times they leave out are
 * due in the minute they go on with. When they are set back, a time of day that comes twice is due
 * the first time only; a schedule for every hour goes on every hour.
 */
export function isDue(schedule: ReturnType<typeof parseCron>, at: Date, timeZone?: string | null): boolean {
  const now = fieldsOf(at, timeZone);
  const everyHour = schedule[1]!.size === 24;
  if (cronMatches(schedule, now)) return everyHour || timeOfDay(fieldsOf(new Date(at.getTime() - 3_600_000), timeZone)) !== timeOfDay(now);
  if (everyHour || now.minute % 30 !== 0) return false; // clocks go on with a full hour, on one island with a half
  const before = fieldsOf(new Date(at.getTime() - 60_000), timeZone);
  for (let minute = timeOfDay(before) + 1; minute < timeOfDay(now); minute++) if (cronMatches(schedule, { ...now, hour: Math.floor(minute / 60), minute: minute % 60 })) return true;
  return false;
}
