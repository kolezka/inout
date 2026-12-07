// Invoice arithmetic. Rounding rule (reviewed, documented in docs/invoices.md):
// 1. line net = round_half_away_from_zero(quantity × unit net price) to grosze;
// 2. per VAT rate: net = Σ line nets, VAT = round_half_away_from_zero(net × rate) to grosze;
// 3. gross = net + VAT per rate; invoice totals are sums over rates.
import { mulToMinor, parseDec, roundHalfAwayFromZero, MoneyError, decToString, toPlnMinor } from "./money.ts";

/**
 * Supported rates. "np I": service outside Poland (e.g. to a non-EU business), "np II": B2B service to an EU
 * taxable person (art. 100 ust. 1 pkt 4). Others are blocked with a message. New rates go last so the
 * per-rate order of existing invoices does not change.
 */
export const SUPPORTED_VAT_RATES = ["23", "8", "5", "0", "zw", "np I", "np II"] as const;
export type VatRate = (typeof SUPPORTED_VAT_RATES)[number];
const RATE_PERCENT: Record<VatRate, bigint> = { "23": 23n, "8": 8n, "5": 5n, "0": 0n, zw: 0n, "np I": 0n, "np II": 0n };
export const OUT_OF_SCOPE_RATES: readonly VatRate[] = ["np I", "np II"];
export const isOutOfScopeRate = (r: string) => (OUT_OF_SCOPE_RATES as readonly string[]).includes(r);

export interface RateContext {
  currency: string;
  buyerKind: "domestic" | "eu" | "foreign";
  sellerVatStatus: "vat" | "exempt";
}

/**
 * Which rates an invoice may use (docs/design/foreign-invoices.md). Throws invoice_type_unsupported.
 * Non-PLN invoices carry no VAT, because converting VAT to PLN (P_14_xW) is not implemented.
 */
export function checkRates(rates: Iterable<string>, ctx: RateContext): void {
  const set = new Set(rates);
  const np = [...set].filter(isOutOfScopeRate);
  if (ctx.currency !== "PLN" && [...set].some((r) => !isOutOfScopeRate(r)))
    throw new InvoiceRuleError("invoice_type_unsupported", `An invoice in ${ctx.currency} may only use rates "np I" or "np II"`, "lines");
  if (np.length && ctx.buyerKind === "domestic")
    throw new InvoiceRuleError("invoice_type_unsupported", `Rate "np" is for services to buyers abroad, not to a Polish buyer`, "lines");
  if (set.has("np II") && ctx.buyerKind !== "eu")
    throw new InvoiceRuleError("invoice_type_unsupported", `Rate "np II" is only for EU business buyers`, "lines");
  if (ctx.sellerVatStatus === "exempt") {
    if ([...set].some((r) => r !== "zw" && !isOutOfScopeRate(r)))
      throw new InvoiceRuleError("invoice_type_unsupported", "Seller is VAT-exempt: lines must use rate 'zw' (or 'np' for services abroad)", "lines");
  } else if (set.has("zw")) {
    throw new InvoiceRuleError("invoice_type_unsupported", "Exempt lines on a VAT payer's invoice need a per-line legal basis, which is not implemented yet", "lines");
  }
}

export const QTY_SCALE = 6;
export const PRICE_SCALE = 8;

export interface LineInput {
  name: string;
  unit: string;
  quantity: string;
  unitNetPrice: string;
  vatRate: string;
  lumpSumRate?: string | null;
}

export interface ComputedLine extends LineInput {
  vatRate: VatRate;
  quantity: string;
  unitNetPrice: string;
  netMinor: number;
}

export interface RateTotal {
  vatRate: VatRate;
  netMinor: number;
  vatMinor: number;
  grossMinor: number;
}

export interface InvoiceTotals {
  lines: ComputedLine[];
  byRate: RateTotal[];
  netMinor: number;
  vatMinor: number;
  grossMinor: number;
}

export class InvoiceRuleError extends Error {
  constructor(
    public code: "validation_failed" | "invoice_type_unsupported",
    message: string,
    public field?: string,
  ) {
    super(message);
  }
}

export function assertVatRate(r: string, field = "vatRate"): VatRate {
  if ((SUPPORTED_VAT_RATES as readonly string[]).includes(r)) return r as VatRate;
  throw new InvoiceRuleError(
    "invoice_type_unsupported",
    `VAT rate "${r}" is not supported in this version (supported: ${SUPPORTED_VAT_RATES.join(", ")}). OSS, export of goods and margin schemes are not implemented.`,
    field,
  );
}

export function computeLines(input: LineInput[]): InvoiceTotals {
  if (!input.length) throw new InvoiceRuleError("validation_failed", "An invoice needs at least one line", "lines");
  if (input.length > 200) throw new InvoiceRuleError("validation_failed", "Too many lines", "lines");
  const lines: ComputedLine[] = input.map((l, i) => {
    const name = l.name?.trim();
    if (!name || name.length > 256) throw new InvoiceRuleError("validation_failed", `Line ${i + 1}: name is required (max 256)`, `lines.${i}.name`);
    const unit = (l.unit ?? "").trim() || "szt.";
    if (unit.length > 20) throw new InvoiceRuleError("validation_failed", `Line ${i + 1}: unit too long`, `lines.${i}.unit`);
    let q, p;
    try {
      q = parseDec(String(l.quantity), QTY_SCALE);
      p = parseDec(String(l.unitNetPrice), PRICE_SCALE);
    } catch (e) {
      if (e instanceof MoneyError) throw new InvoiceRuleError("validation_failed", `Line ${i + 1}: ${e.message}`, `lines.${i}`);
      throw e;
    }
    if (q.units <= 0n) throw new InvoiceRuleError("validation_failed", `Line ${i + 1}: quantity must be positive`, `lines.${i}.quantity`);
    if (p.units < 0n) throw new InvoiceRuleError("validation_failed", `Line ${i + 1}: unit price cannot be negative`, `lines.${i}.unitNetPrice`);
    const net = mulToMinor(q, p);
    if (net > 10_000_000_000n) throw new InvoiceRuleError("validation_failed", `Line ${i + 1}: amount too large`, `lines.${i}`);
    const vatRate = assertVatRate(String(l.vatRate), `lines.${i}.vatRate`);
    if (l.lumpSumRate != null && !isLumpSumRate(l.lumpSumRate))
      throw new InvoiceRuleError("validation_failed", `Line ${i + 1}: unsupported lump sum rate`, `lines.${i}.lumpSumRate`);
    // The key is left out when unset so stored totals snapshots keep their earlier shape.
    return { name, unit, quantity: decToString(q), unitNetPrice: decToString(p), vatRate, netMinor: Number(net), ...(l.lumpSumRate ? { lumpSumRate: l.lumpSumRate } : {}) };
  });
  return totalsFromLines(lines);
}

export function totalsFromLines(lines: ComputedLine[]): InvoiceTotals {
  const byRateNet = new Map<VatRate, bigint>();
  for (const l of lines) byRateNet.set(l.vatRate, (byRateNet.get(l.vatRate) ?? 0n) + BigInt(l.netMinor));
  const byRate: RateTotal[] = [];
  for (const rate of SUPPORTED_VAT_RATES) {
    const net = byRateNet.get(rate);
    if (net === undefined) continue;
    const vat = roundHalfAwayFromZero(net * RATE_PERCENT[rate], 100n);
    byRate.push({ vatRate: rate, netMinor: Number(net), vatMinor: Number(vat), grossMinor: Number(net + vat) });
  }
  const sum = (k: "netMinor" | "vatMinor" | "grossMinor") => byRate.reduce((a, r) => a + r[k], 0);
  return { lines, byRate, netMinor: sum("netMinor"), vatMinor: sum("vatMinor"), grossMinor: sum("grossMinor") };
}

/** Correction totals are after − before per rate; can be negative. */
export function correctionDelta(before: InvoiceTotals, after: InvoiceTotals) {
  const rates = new Set<VatRate>([...before.byRate.map((r) => r.vatRate), ...after.byRate.map((r) => r.vatRate)]);
  const byRate: RateTotal[] = [];
  for (const rate of SUPPORTED_VAT_RATES) {
    if (!rates.has(rate)) continue;
    const b = before.byRate.find((r) => r.vatRate === rate) ?? { netMinor: 0, vatMinor: 0, grossMinor: 0 };
    const a = after.byRate.find((r) => r.vatRate === rate) ?? { netMinor: 0, vatMinor: 0, grossMinor: 0 };
    byRate.push({ vatRate: rate, netMinor: a.netMinor - b.netMinor, vatMinor: a.vatMinor - b.vatMinor, grossMinor: a.grossMinor - b.grossMinor });
  }
  const sum = (k: "netMinor" | "vatMinor" | "grossMinor") => byRate.reduce((x, r) => x + r[k], 0);
  return { byRate, netMinor: sum("netMinor"), vatMinor: sum("vatMinor"), grossMinor: sum("grossMinor") };
}

export type SettlementStatus = "unpaid" | "partially_paid" | "paid" | "nothing_due";

export function settlement(amountDueMinor: number, paidMinor: number): { status: SettlementStatus; remainingMinor: number } {
  const remaining = amountDueMinor - paidMinor;
  if (amountDueMinor <= 0) return { status: "nothing_due", remainingMinor: remaining };
  if (paidMinor <= 0) return { status: "unpaid", remainingMinor: remaining };
  if (remaining > 0) return { status: "partially_paid", remainingMinor: remaining };
  return { status: "paid", remainingMinor: remaining };
}

// ---- Polish identifiers ----

export function isValidNip(nip: string): boolean {
  const d = nip.replace(/[\s-]/g, "");
  if (!/^\d{10}$/.test(d)) return false;
  const w = [6, 5, 7, 2, 3, 4, 5, 6, 7];
  const sum = w.reduce((a, x, i) => a + x * Number(d[i]), 0);
  const check = sum % 11;
  return check !== 10 && check === Number(d[9]);
}

export function normalizeNip(nip: string): string {
  return nip.replace(/[\s-]/g, "");
}

// ---- Numbering ----

export interface SeriesFormat {
  prefix: string;
  reset: "yearly" | "monthly";
}

/** Counter period key for an issue date (YYYY-MM-DD). */
export function numberingPeriod(s: SeriesFormat, issueDate: string): string {
  return s.reset === "monthly" ? issueDate.slice(0, 7) : issueDate.slice(0, 4);
}

/** e.g. FV/7/2026 (yearly) or FV/7/03/2026 (monthly). */
export function formatInvoiceNumber(s: SeriesFormat, issueDate: string, seq: number): string {
  const y = issueDate.slice(0, 4);
  const m = issueDate.slice(5, 7);
  return s.reset === "monthly" ? `${s.prefix}/${seq}/${m}/${y}` : `${s.prefix}/${seq}/${y}`;
}

export function isIsoDate(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Ryczałt od przychodów ewidencjonowanych rates, in percent. */
export const LUMP_SUM_RATES = ["17", "15", "14", "12.5", "12", "10", "8.5", "5.5", "3", "2"] as const;
export type LumpSumRate = (typeof LUMP_SUM_RATES)[number];

export function isLumpSumRate(v: unknown): v is LumpSumRate {
  return typeof v === "string" && (LUMP_SUM_RATES as readonly string[]).includes(v);
}

/**
 * Estimated ryczałt in PLN grosze: each line's net (converted at fxRate for a foreign invoice) times its rate,
 * rounded half away from zero per line. Null when no line has a rate.
 */
export function lumpSumTaxMinor(lines: { netMinor: number; lumpSumRate?: string | null }[], fxRate?: string | null): number | null {
  let sum = 0n;
  let any = false;
  for (const l of lines) {
    if (!l.lumpSumRate) continue;
    any = true;
    const net = BigInt(fxRate ? toPlnMinor(l.netMinor, fxRate) : l.netMinor);
    const r = parseDec(l.lumpSumRate, 1);
    sum += roundHalfAwayFromZero(net * r.units, 100n * 10n ** BigInt(r.scale));
  }
  return any ? Number(sum) : null;
}
