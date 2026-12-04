import { addDays, localDateOf, monthPeriod, periodDays, periodMonth, type Period } from "../../../../packages/domain/src/period.ts";
import { currentMonth, shiftMonth, monthLabel } from "./api.ts";

export type { Period };
export { addDays, periodDays, periodMonth, monthPeriod };

const SHORT = ["sty", "lut", "mar", "kwi", "maj", "cze", "lip", "sie", "wrz", "paź", "lis", "gru"];
const GENITIVE = ["stycznia", "lutego", "marca", "kwietnia", "maja", "czerwca", "lipca", "sierpnia", "września", "października", "listopada", "grudnia"];

export const today = (d = new Date()) => localDateOf(d);
export const thisMonth = (d = new Date()): Period => monthPeriod(currentMonth(d));

const parts = (date: string) => date.split("-").map(Number) as [number, number, number];

/** "1–30 lis 2026", "28 lis – 3 gru 2026", "15 gru 2025 – 10 sty 2026", "4 gru 2026". */
export function rangeLabel(p: Period): string {
  const [fy, fm, fd] = parts(p.from);
  const [ty, tm, td] = parts(p.to);
  if (p.from === p.to) return `${fd} ${SHORT[fm - 1]} ${fy}`;
  if (fy === ty && fm === tm) return `${fd}–${td} ${SHORT[tm - 1]} ${ty}`;
  if (fy === ty) return `${fd} ${SHORT[fm - 1]} – ${td} ${SHORT[tm - 1]} ${ty}`;
  return `${fd} ${SHORT[fm - 1]} ${fy} – ${td} ${SHORT[tm - 1]} ${ty}`;
}

/** "1 dzień", "30 dni". */
export function daysLabel(p: Period): string {
  const n = periodDays(p);
  return n === 1 ? "1 dzień" : `${n} dni`;
}

/** "listopad 2026" for a calendar month, otherwise the range label. Used as "vs …". */
export function periodName(p: Period): string {
  const m = periodMonth(p);
  return m ? monthLabel(m).toLocaleLowerCase("pl") : rangeLabel(p);
}

/** "listopada 2026" for a calendar month, "okresu 1–14 lis 2026" otherwise. Used as "Bilans …". */
export function periodGenitive(p: Period): string {
  const m = periodMonth(p);
  if (!m) return `okresu ${rangeLabel(p)}`;
  const [y, mo] = m.split("-").map(Number) as [number, number];
  return `${GENITIVE[mo - 1]} ${y}`;
}

/** Steps a calendar month by months, any other range by its own length. */
export function shiftPeriod(p: Period, dir: 1 | -1): Period {
  const m = periodMonth(p);
  if (m) return monthPeriod(shiftMonth(m, dir));
  const n = periodDays(p);
  return { from: addDays(p.from, dir * n), to: addDays(p.to, dir * n) };
}

export interface Preset {
  id: string;
  label: string;
  period: (now: string) => Period;
}

export const PRESETS: Preset[] = [
  { id: "today", label: "Dziś", period: (t) => ({ from: t, to: t }) },
  { id: "yesterday", label: "Wczoraj", period: (t) => ({ from: addDays(t, -1), to: addDays(t, -1) }) },
  { id: "7d", label: "Ostatnie 7 dni", period: (t) => ({ from: addDays(t, -6), to: t }) },
  { id: "14d", label: "Ostatnie 14 dni", period: (t) => ({ from: addDays(t, -13), to: t }) },
  { id: "30d", label: "Ostatnie 30 dni", period: (t) => ({ from: addDays(t, -29), to: t }) },
  { id: "month", label: "Ten miesiąc", period: (t) => monthPeriod(t.slice(0, 7)) },
  { id: "prev-month", label: "Poprzedni miesiąc", period: (t) => monthPeriod(shiftMonth(t.slice(0, 7), -1)) },
  { id: "90d", label: "Ostatnie 90 dni", period: (t) => ({ from: addDays(t, -89), to: t }) },
  { id: "year", label: "Ten rok", period: (t) => ({ from: `${t.slice(0, 4)}-01-01`, to: `${t.slice(0, 4)}-12-31` }) },
];

export const periodQuery = (p: Period) => `from=${p.from}&to=${p.to}`;
