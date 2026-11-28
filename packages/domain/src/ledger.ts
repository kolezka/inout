export const TIME_ZONE = "Europe/Warsaw";
export const DIRECTIONS = ["income", "expense"] as const;
export type Direction = (typeof DIRECTIONS)[number];
export const SCOPES = ["personal", "business"] as const;
export type Scope = (typeof SCOPES)[number];

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

export function isMonth(s: unknown): s is string {
  return typeof s === "string" && MONTH_RE.test(s);
}

/** Calendar month (YYYY-MM) of an instant in Europe/Warsaw. */
export function localMonthOf(instant: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit" }).formatToParts(instant);
  const y = parts.find((p) => p.type === "year")!.value;
  const m = parts.find((p) => p.type === "month")!.value;
  return `${y}-${m}`;
}

export function previousMonth(month: string): string {
  const m = MONTH_RE.exec(month);
  if (!m) throw new Error("invalid month");
  let y = Number(m[1]);
  let mo = Number(m[2]) - 1;
  if (mo === 0) {
    mo = 12;
    y -= 1;
  }
  return `${y}-${String(mo).padStart(2, "0")}`;
}

export interface SummaryInput {
  direction: Direction;
  amountMinor: number;
}

/** Net monthly cash flow = income − expense, in grosze. Not a bank balance. */
export function netCashFlow(rows: SummaryInput[]): number {
  let n = 0;
  for (const r of rows) n += r.direction === "income" ? r.amountMinor : -r.amountMinor;
  return n;
}
