import { ApiError, fail, obj, oneOf } from "../../../../../packages/contracts/src/index.ts";
import { addDays, isDate, localDateOf } from "../../../../../packages/domain/src/period.ts";
import { toPlnMinor } from "../../../../../packages/domain/src/money.ts";
import type { Db } from "../../db.ts";
import type { FxInfo } from "./document.ts";
import { normaliseRate, type FxLookup } from "./nbp.ts";

export interface ServicePeriod {
  from: string;
  to: string;
  incomeMethod: "accrual" | "cash" | "unknown";
  vatMethod: "nbp" | "income";
}

export function parsePeriod(input: unknown, saleDate: string): ServicePeriod {
  const o = obj(input);
  const { from, to } = o;
  if (!isDate(from) || !isDate(to) || from > to || to !== saleDate)
    throw fail("validation_failed", "The agreed period must end on the sale date", 400, { field: "servicePeriod" });
  // Match PostgreSQL's one-year interval: Feb 29 advances to Feb 28.
  const year = Number(from.slice(0, 4)) + 1;
  const anniversary = `${year}${from.endsWith("02-29") ? "-02-28" : from.slice(4)}`;
  if (year <= 9999 && to >= anniversary)
    throw fail("validation_failed", "Settle the service at least once a year", 400, { field: "servicePeriod" });
  const incomeMethod = oneOf(o, "incomeMethod", ["accrual", "cash", "unknown"]);
  const vatMethod = oneOf(o, "vatMethod", ["nbp", "income"]);
  if (vatMethod === "income" && incomeMethod !== "accrual")
    throw fail("validation_failed", "The income-based VAT method needs a known income date", 400, { field: "vatMethod" });
  return { from, to, incomeMethod, vatMethod };
}

export function checkPeriod(period: ServicePeriod | null, kind: string, currency: string, saleKind: string, saleDate: string) {
  if (period && (kind !== "vat" || currency !== "USD" || saleKind !== "service" || period.to !== saleDate))
    throw fail("validation_failed", "The service period requires an original USD service invoice with matching sale date", 400, { field: "servicePeriod" });
  return period;
}

// Gregorian Easter Sunday (Meeus/Jones/Butcher). The floating weekday holidays are +1 and +60 days.
function easter(year: number) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - Math.floor(b / 4) - g + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const day = h + l - 7 * m + 114;
  return new Date(Date.UTC(year, Math.floor(day / 31) - 1, (day % 31) + 1)).toISOString().slice(0, 10);
}

// A successful range response may still end one table too early, e.g. before today's publication.
export function tableDay(before: string): string {
  for (let day = addDays(before, -1); ; day = addDays(day, -1)) {
    const weekday = new Date(day).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const year = Number(day.slice(0, 4));
    const md = day.slice(5);
    if (["01-01", "05-01", "05-03", "08-15", "11-01", "11-11", "12-25", "12-26"].includes(md)) continue;
    if ((year >= 2011 && md === "01-06") || (year >= 2025 && md === "12-24")) continue;
    const sunday = easter(year);
    if (day !== addDays(sunday, 1) && day !== addDays(sunday, 60)) return day;
  }
}

/** VAT art. 31a(1-2), or an existing income-tax election under (2a). */
export const fxReferenceDate = (sale: string, issue: string, method?: ServicePeriod["vatMethod"]) =>
  method === "income" || sale < issue ? sale : issue;

export async function periodRate(before: string, lookup?: FxLookup, manual?: FxInfo): Promise<FxInfo> {
  if (!isDate(before)) throw fail("validation_failed", "Invalid NBP reference date", 400);
  const expected = tableDay(before);
  const unavailable = () => fail("fx_unavailable", `NBP USD table for ${expected} is not available`, 503, { expected });
  if (expected > localDateOf(new Date())) throw unavailable();
  let fx = manual;
  if (!fx && lookup) {
    try {
      fx = await lookup("USD", before);
    } catch (e) {
      if (e instanceof ApiError && e.code === "fx_unavailable") throw unavailable();
      throw e;
    }
  }
  if (!fx || fx.date !== expected || !/^\d{1,6}(\.\d{1,6})?$/.test(fx.rate) || Number(fx.rate) <= 0 || !fx.tableNo.trim() || fx.tableNo.length > 40) {
    if (manual) throw fail("validation_failed", `Enter the NBP table for ${expected}`, 400, { field: "fx.date", expected });
    throw unavailable();
  }
  return fx;
}

/** Only called with the invoice locked. Reads and re-issuing an issued invoice never fetch or fill a rate. */
export async function saveIncomeFx(tx: Db, id: string, date: string, lookup?: FxLookup, sameTable?: FxInfo) {
  const fx = sameTable ?? await periodRate(date, lookup);
  await tx`insert into invoice_income_fx (invoice_id, income_date, rate, table_no, table_date)
    values (${id}, ${date}, ${fx.rate}, ${fx.tableNo}, ${fx.date})`;
}

/** An unrelated edit must not lose a known table, even when NBP is offline. */
export async function prepareIncomeFx(tx: Db, id: string, period: ServicePeriod | null, documentFx: FxInfo | null, lookup?: FxLookup) {
  const date = period?.incomeMethod === "accrual" ? period.to : null;
  const [stored] = await tx`select income_date::text as day from invoice_income_fx where invoice_id = ${id}`;
  if (stored && stored.day === date) return;
  if (stored) await tx`delete from invoice_income_fx where invoice_id = ${id}`;
  if (!date) return;
  try {
    await saveIncomeFx(tx, id, date, lookup, documentFx?.date === tableDay(date) ? documentFx : undefined);
  } catch (e) {
    // Missing income FX is pending, not a reason to block a complete document. Never hide storage errors.
    if (!(e instanceof ApiError && e.code === "fx_unavailable")) throw e;
  }
}

export function incomeView(period: ServicePeriod | null, status: string, net: number, stored: FxInfo | null) {
  if (!period) return null;
  const date = period.incomeMethod === "accrual" ? period.to : null;
  const fx = stored && date && status === "issued" ? { ...stored, rate: normaliseRate(stored.rate) } : null;
  return { status: status === "draft" ? "draft" : !date ? "review" : fx ? "ready" : "pending", date, fx, netPlnMinor: fx ? toPlnMinor(net, fx.rate) : null };
}
