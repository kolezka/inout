import { TIME_ZONE, isMonth, previousMonth } from "./ledger.ts";

/** Inclusive range of Warsaw calendar days, both ends as YYYY-MM-DD. */
export interface Period {
  from: string;
  to: string;
}

/** Longest range the API accepts, in days. Two years covers every year-over-year view. */
export const MAX_PERIOD_DAYS = 731;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

function toUtcMs(date: string): number {
  const m = DATE_RE.exec(date);
  if (!m) throw new Error("invalid date");
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function fromUtcMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function isDate(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  // Round trip rejects 2026-02-30 and similar.
  return y >= 1900 && y <= 9999 && fromUtcMs(Date.UTC(y, Number(m[2]) - 1, Number(m[3]))) === s;
}

/** Warsaw calendar day (YYYY-MM-DD) of an instant. */
export function localDateOf(instant: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
}

export function addDays(date: string, n: number): string {
  return fromUtcMs(toUtcMs(date) + n * DAY_MS);
}

/** Number of days in the period, counting both ends. */
export function periodDays(p: Period): number {
  return Math.round((toUtcMs(p.to) - toUtcMs(p.from)) / DAY_MS) + 1;
}

export function monthPeriod(month: string): Period {
  if (!isMonth(month)) throw new Error("invalid month");
  const [y, m] = month.split("-").map(Number) as [number, number];
  return { from: `${month}-01`, to: fromUtcMs(Date.UTC(y, m, 0)) };
}

/** The month (YYYY-MM) when the period is exactly one calendar month, else null. */
export function periodMonth(p: Period): string | null {
  const month = p.from.slice(0, 7);
  const full = monthPeriod(month);
  return full.from === p.from && full.to === p.to ? month : null;
}

/**
 * The period a range is compared with. A full calendar month compares with the
 * previous calendar month; any other range with the same number of days right before it.
 */
export function previousPeriod(p: Period): Period {
  const month = periodMonth(p);
  if (month) return monthPeriod(previousMonth(month));
  const to = addDays(p.from, -1);
  return { from: addDays(to, -(periodDays(p) - 1)), to };
}

export type PeriodError = "invalid_from" | "invalid_to" | "reversed" | "too_long";

export function checkPeriod(from: unknown, to: unknown): { period: Period } | { error: PeriodError } {
  if (!isDate(from)) return { error: "invalid_from" };
  if (!isDate(to)) return { error: "invalid_to" };
  if (to < from) return { error: "reversed" };
  if (periodDays({ from, to }) > MAX_PERIOD_DAYS) return { error: "too_long" };
  return { period: { from, to } };
}
