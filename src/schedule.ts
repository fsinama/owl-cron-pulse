const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Parses `90s`, `5m`, `2h`, `1d` or `1h30m` into milliseconds. */
export function parseDuration(input: string): number {
  const text = input.trim();
  if (!/^(\d+[smhd])+$/.test(text))
    throw new Error(`Invalid duration '${input}' (examples: 90s, 5m, 1h30m)`);
  let total = 0;
  for (const [, n, unit] of text.matchAll(/(\d+)([smhd])/g))
    total += Number(n) * (UNITS[unit as string] as number);
  if (total <= 0) throw new Error(`Duration '${input}' must be positive`);
  return total;
}

export function formatDuration(ms: number): string {
  let rest = Math.max(0, Math.round(ms / 1000));
  const parts: string[] = [];
  for (const [unit, size] of [
    ["d", 86400],
    ["h", 3600],
    ["m", 60],
    ["s", 1],
  ] as const) {
    const n = Math.floor(rest / size);
    if (n) parts.push(`${n}${unit}`);
    rest -= n * size;
  }
  return parts.slice(0, 2).join("") || "0s";
}

export interface CronExpression {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  /** Standard cron rule: when both day fields are restricted, either may match. */
  dayOr: boolean;
}

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
] as const;

function parseField(text: string, min: number, max: number, name: string): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new Error(`Invalid ${name} field '${text}'`);
    const step = match[2] === undefined ? 1 : Number(match[2]);
    if (step < 1) throw new Error(`Invalid step in ${name} field '${text}'`);
    let from = min;
    let to = max;
    if (match[1] !== "*") {
      const [a, b] = (match[1] as string).split("-").map(Number) as [number, number | undefined];
      from = a;
      to = b ?? (match[2] === undefined ? a : max);
    }
    if (from < min || to > max || from > to)
      throw new Error(`${name} field '${text}' is out of range ${min}-${max}`);
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

/** Parses a 5-field cron expression (minute hour day-of-month month day-of-week). */
export function parseCron(expression: string): CronExpression {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`Cron expression '${expression}' must have 5 fields`);
  const sets = FIELDS.map((f, i) => parseField(fields[i] as string, f.min, f.max, f.name));
  const dow = sets[4] as Set<number>;
  if (dow.delete(7)) dow.add(0);
  return {
    minutes: sets[0] as Set<number>,
    hours: sets[1] as Set<number>,
    daysOfMonth: sets[2] as Set<number>,
    months: sets[3] as Set<number>,
    daysOfWeek: dow,
    dayOr: fields[2] !== "*" && fields[4] !== "*",
  };
}

function dayMatches(cron: CronExpression, date: Date): boolean {
  const dom = cron.daysOfMonth.has(date.getUTCDate());
  const dow = cron.daysOfWeek.has(date.getUTCDay());
  return cron.dayOr ? dom || dow : dom && dow;
}

/** First run strictly after `after` (epoch ms), evaluated in UTC. */
export function nextRun(cron: CronExpression, after: number): number {
  const date = new Date(after);
  date.setUTCSeconds(0, 0);
  date.setUTCMinutes(date.getUTCMinutes() + 1);
  const limit = after + 5 * 366 * 86_400_000;
  while (date.getTime() <= limit) {
    if (!cron.months.has(date.getUTCMonth() + 1)) {
      date.setUTCMonth(date.getUTCMonth() + 1, 1);
      date.setUTCHours(0, 0, 0, 0);
    } else if (!dayMatches(cron, date)) {
      date.setUTCDate(date.getUTCDate() + 1);
      date.setUTCHours(0, 0, 0, 0);
    } else if (!cron.hours.has(date.getUTCHours())) {
      date.setUTCHours(date.getUTCHours() + 1, 0, 0, 0);
    } else if (!cron.minutes.has(date.getUTCMinutes())) {
      date.setUTCMinutes(date.getUTCMinutes() + 1);
    } else return date.getTime();
  }
  throw new Error("Cron expression never runs");
}
