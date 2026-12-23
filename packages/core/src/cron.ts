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

/** The calendar fields of a moment in a time zone, or in the server's local time. */
export function fieldsOf(at: Date, timeZone?: string | null): { minute: number; hour: number; day: number; month: number; weekday: number } {
  if (!timeZone) return { minute: at.getMinutes(), hour: at.getHours(), day: at.getDate(), month: at.getMonth() + 1, weekday: at.getDay() };
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", minute: "numeric", hour: "numeric", day: "numeric", month: "numeric", weekday: "short" }).formatToParts(at).map((p) => [p.type, p.value]));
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
