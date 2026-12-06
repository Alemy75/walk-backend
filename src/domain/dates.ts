/** Pure helpers over calendar dates in `YYYY-MM-DD` form. No timezones involved. */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function toUtc(s: string): Date {
  return new Date(`${s}T00:00:00Z`);
}

function fmt(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(s: string, n: number): string {
  const d = toUtc(s);
  d.setUTCDate(d.getUTCDate() + n);
  return fmt(d);
}

/** b - a in days. */
export function diffDays(a: string, b: string): number {
  return Math.round((toUtc(b).getTime() - toUtc(a).getTime()) / 86_400_000);
}

/** ISO week (Monday..Sunday) containing `s`. */
export function isoWeek(s: string): { from: string; to: string } {
  const dow = (toUtc(s).getUTCDay() + 6) % 7; // Monday = 0
  const from = addDays(s, -dow);
  return { from, to: addDays(from, 6) };
}

export function monthRange(s: string): { from: string; to: string } {
  const d = toUtc(s);
  const from = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const to = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
  return { from: fmt(from), to: fmt(to) };
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Local calendar date in `tz` at instant `now`. */
export function localDate(tz: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: isValidTimeZone(tz) ? tz : "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return parts; // en-CA formats as YYYY-MM-DD
}

/**
 * A client-supplied "today" is accepted only if it is a real local date somewhere on Earth
 * right now (UTC-12..UTC+14 → within one day of the UTC date).
 */
export function isPlausibleToday(s: string, now: Date = new Date()): boolean {
  if (!isValidDate(s)) return false;
  return Math.abs(diffDays(fmt(now), s)) <= 1;
}
