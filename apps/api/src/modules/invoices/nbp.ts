// NBP table A mid rate for a foreign-currency invoice: the last table published before the given date
// (art. 31a ustawy o VAT). Informational on the document only; the app does not book exchange differences.
import { fail } from "../../../../../packages/contracts/src/index.ts";
import type { FxInfo } from "./document.ts";

export type FxLookup = (currency: string, beforeDate: string) => Promise<FxInfo>;

const NBP_API = "https://api.nbp.pl/api/exchangerates/rates/A";

function shift(date: string, days: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Rate text as NBP prints it: at least 4 decimals, no padding from numeric(12,6). */
export function normaliseRate(r: string): string {
  const [i, f = ""] = r.split(".");
  return `${i}.${f.replace(/0+$/, "").padEnd(4, "0")}`;
}

/** Picks the newest table strictly before `beforeDate` from an NBP rates response. */
export function pickRate(body: any, beforeDate: string): FxInfo | null {
  const rates = Array.isArray(body?.rates) ? body.rates : [];
  const ok = rates.filter((r: any) => typeof r?.effectiveDate === "string" && r.effectiveDate < beforeDate && typeof r.mid === "number" && r.mid > 0 && typeof r.no === "string");
  ok.sort((a: any, b: any) => (a.effectiveDate < b.effectiveDate ? -1 : 1));
  const r = ok.at(-1);
  return r ? { rate: r.mid.toFixed(4), tableNo: r.no, date: r.effectiveDate } : null;
}

export function nbpLookup(opts: { fetch?: typeof fetch; timeoutMs?: number } = {}): FxLookup {
  const f = opts.fetch ?? fetch;
  return async (currency, beforeDate) => {
    // Ten days back covers long weekends and holidays.
    const url = `${NBP_API}/${currency}/${shift(beforeDate, -10)}/${shift(beforeDate, -1)}/?format=json`;
    let body;
    try {
      const res = await f(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 5000), headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`NBP answered ${res.status}`);
      body = await res.json();
    } catch (e) {
      throw fail("fx_unavailable", `Could not get the NBP exchange rate for ${currency}; try again or enter the rate by hand`, 503, { reason: String((e as Error)?.message ?? e) });
    }
    const r = pickRate(body, beforeDate);
    if (!r) throw fail("fx_unavailable", `NBP has no ${currency} rate before ${beforeDate}; enter the rate by hand`, 503);
    return r;
  };
}

/** Owner-typed rate, used when NBP is unreachable. */
export function manualFx(o: any): FxInfo {
  const rate = typeof o?.rate === "string" ? o.rate.trim().replace(",", ".") : "";
  if (!/^\d{1,6}(\.\d{1,6})?$/.test(rate) || Number(rate) <= 0) throw fail("validation_failed", "fx.rate must be a positive decimal, e.g. 3.9876", 400, { field: "fx.rate" });
  const tableNo = typeof o?.tableNo === "string" ? o.tableNo.trim().slice(0, 40) : "";
  if (!tableNo) throw fail("validation_failed", "fx.tableNo is required, e.g. 231/A/NBP/2026", 400, { field: "fx.tableNo" });
  const date = typeof o?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.date) ? o.date : null;
  if (!date) throw fail("validation_failed", "fx.date must be YYYY-MM-DD", 400, { field: "fx.date" });
  return { rate: normaliseRate(rate), tableNo, date };
}
