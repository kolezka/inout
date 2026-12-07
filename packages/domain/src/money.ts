// Money is integer minor units (grosze). Decimal values are handled as scaled BigInt, never floats.

// Ledger amounts are PLN only (transactions.currency). Invoices also allow INVOICE_CURRENCIES.
export const SUPPORTED_CURRENCIES = ["PLN"] as const;
export const INVOICE_CURRENCIES = ["PLN", "USD"] as const;
export type InvoiceCurrency = (typeof INVOICE_CURRENCIES)[number];
export const isInvoiceCurrency = (c: unknown): c is InvoiceCurrency => typeof c === "string" && (INVOICE_CURRENCIES as readonly string[]).includes(c);
export type Currency = (typeof SUPPORTED_CURRENCIES)[number];
export const MAX_AMOUNT_MINOR = 100_000_000_00; // PLN 100 million, a sanity bound for one entry

export class MoneyError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export function assertCurrency(c: unknown): Currency {
  if (typeof c === "string" && (SUPPORTED_CURRENCIES as readonly string[]).includes(c)) return c as Currency;
  throw new MoneyError("unsupported_currency", `Unsupported currency: ${String(c)}`);
}

export function assertAmountMinor(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0 || v > MAX_AMOUNT_MINOR) {
    throw new MoneyError("invalid_amount", "Amount must be a positive integer number of grosze within bounds");
  }
  return v;
}

/**
 * Parse user input like "12,34", "12.34", "1 234,5", "1,234.56" into grosze.
 * Rejects more than two fractional digits instead of rounding.
 */
export function parseAmountToMinor(input: string): number {
  let s = input.trim().replace(/[\s\u00a0\u202f]/g, "").replace(/(zł|PLN)$/i, "");
  if (!s) throw new MoneyError("invalid_amount", "Empty amount");
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    // The later separator is decimal, the other one groups thousands.
    const dec = lastComma > lastDot ? "," : ".";
    const grp = dec === "," ? "." : ",";
    s = s.split(grp).join("");
    if (dec === ",") s = s.replace(",", ".");
  } else if (lastComma >= 0) {
    s = s.replace(",", ".");
  }
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new MoneyError("invalid_amount", `Invalid amount: ${input}`);
  const [whole, frac = ""] = s.split(".");
  const minor = BigInt(whole!) * 100n + BigInt((frac + "00").slice(0, 2));
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new MoneyError("invalid_amount", "Amount too large");
  return assertAmountMinor(Number(minor));
}

export function formatMinor(minor: number | bigint, currency: Currency = "PLN"): string {
  const m = BigInt(minor);
  const neg = m < 0n;
  const abs = neg ? -m : m;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0");
  const frac = (abs % 100n).toString().padStart(2, "0");
  return `${neg ? "-" : ""}${whole},${frac}\u00a0${currency === "PLN" ? "zł" : currency}`;
}

/** Invoice amount in the document language: "1 234,56 zł" / "1 234,56 USD" (pl), "PLN 1,234.56" / "USD 1,234.56" (en). */
export function formatMoney(minor: number | bigint, currency: string, lang: "pl" | "en"): string {
  if (lang === "pl") return currency === "PLN" ? formatMinor(minor) : formatMinor(minor).replace(/\u00a0zł$/, `\u00a0${currency}`);
  const m = BigInt(minor);
  const abs = m < 0n ? -m : m;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${m < 0n ? "-" : ""}${currency}\u00a0${whole}.${(abs % 100n).toString().padStart(2, "0")}`;
}

/** Plain "123.45" representation used in XML and APIs. */
export function minorToDecimalString(minor: number | bigint): string {
  const m = BigInt(minor);
  const neg = m < 0n;
  const abs = neg ? -m : m;
  return `${neg ? "-" : ""}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}`;
}

// ---- Exact decimals for invoice quantities and unit prices ----

/** A decimal as scaled integer: value = units / 10^scale. */
export interface Dec {
  units: bigint;
  scale: number;
}

export function parseDec(s: string, maxScale: number): Dec {
  const t = s.trim().replace(",", ".");
  if (!/^-?\d+(\.\d+)?$/.test(t)) throw new MoneyError("invalid_decimal", `Invalid decimal: ${s}`);
  const neg = t.startsWith("-");
  const [w, f = ""] = t.replace("-", "").split(".");
  const frac = f.replace(/0+$/, "");
  if (frac.length > maxScale) throw new MoneyError("invalid_decimal", `Too many decimal places in ${s} (max ${maxScale})`);
  const units = BigInt(w! + frac) * (neg ? -1n : 1n);
  return { units, scale: frac.length };
}

export function decToString(d: Dec): string {
  const neg = d.units < 0n;
  const a = (neg ? -d.units : d.units).toString().padStart(d.scale + 1, "0");
  const w = a.slice(0, a.length - d.scale);
  const f = a.slice(a.length - d.scale);
  return `${neg ? "-" : ""}${w}${d.scale ? "." + f : ""}`;
}

/** Round a non-negative-or-negative rational num/den to an integer, half away from zero. */
export function roundHalfAwayFromZero(num: bigint, den: bigint): bigint {
  if (den <= 0n) throw new Error("denominator must be positive");
  const neg = num < 0n;
  const a = neg ? -num : num;
  const q = a / den;
  const r = a % den;
  const rounded = r * 2n >= den ? q + 1n : q;
  return neg ? -rounded : rounded;
}

/** quantity × unit price (both decimals) rounded to grosze. */
export function mulToMinor(qty: Dec, price: Dec): bigint {
  const num = qty.units * price.units * 100n;
  const den = 10n ** BigInt(qty.scale + price.scale);
  return roundHalfAwayFromZero(num, den);
}

/** Minor units in a foreign currency times an NBP rate ("4.0176"), rounded half up to grosze. */
export function toPlnMinor(minor: number, rate: string): number {
  if (!Number.isSafeInteger(minor)) throw new MoneyError("invalid_amount", "Amount must be an integer number of minor units");
  if (!/^\d{1,6}(\.\d{1,6})?$/.test(rate)) throw new MoneyError("invalid_decimal", `Invalid exchange rate: ${rate}`);
  const r = parseDec(rate, 6);
  return Number(roundHalfAwayFromZero(BigInt(minor) * r.units, 10n ** BigInt(r.scale)));
}
