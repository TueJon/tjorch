// Five-field cron expressions (minute hour day-of-month month day-of-week) in the server's local
// time. Supports "*", numbers, lists "1,15", ranges "1-5" and steps "*/10". Sunday is 0 or 7.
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

export function cronMatches(expression: string, at: Date): boolean {
  const [minute, hour, day, month, weekday] = parseCron(expression);
  const dayOk = day!.has(at.getDate());
  const weekdayOk = weekday!.has(at.getDay());
  // As in cron: when both day fields are restricted, either one may match.
  const dayRestricted = day!.size < 31;
  const weekdayRestricted = weekday!.size < 7;
  const dateOk = dayRestricted && weekdayRestricted ? dayOk || weekdayOk : dayOk && weekdayOk;
  return minute!.has(at.getMinutes()) && hour!.has(at.getHours()) && month!.has(at.getMonth() + 1) && dateOk;
}
