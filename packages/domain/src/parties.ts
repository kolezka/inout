// Buyer identification: Polish NIP, EU VAT number or a foreign tax id, recognised from what the owner types.
import { isValidNip } from "./invoices.ts";

export type BuyerKind = "domestic" | "eu" | "foreign";
export type DocLanguage = "pl" | "en";
export const DOC_LANGUAGES = ["pl", "en"] as const;

/** EU VAT prefixes (TKodyKrajowUE). Greece is EL in VAT numbers, GR as a country; XI is Northern Ireland. */
export const EU_VAT_PREFIXES = ["AT", "BE", "BG", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "EL", "HR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PT", "RO", "SK", "SI", "ES", "SE", "XI"] as const;
/** EU member country codes (ISO 3166-1), Poland included. */
export const EU_COUNTRIES = ["AT", "BE", "BG", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE"] as const;

export const vatPrefixToCountry = (p: string) => (p === "EL" ? "GR" : p === "XI" ? "GB" : p);
/** For EU VAT buyers only: the sole EU VAT prefix with a GB address is XI. */
export const countryToVatPrefix = (c: string) => (c === "GR" ? "EL" : c === "GB" ? "XI" : c);
export const isEuCountry = (c: string) => (EU_COUNTRIES as readonly string[]).includes(c);

export interface TaxId {
  kind: BuyerKind;
  /** ISO country code of the party. */
  countryCode: string;
  /** NIP (10 digits), EU VAT number without prefix, or the foreign id as typed (may be empty). */
  taxId: string;
  /** The EU VAT prefix, for kind "eu". */
  vatPrefix?: string;
}

export class TaxIdError extends Error {
  constructor(message: string) {
    super(message);
  }
}

/**
 * Recognise a tax id. `PL7422265291`, `PL 742-226-52-91` and `7422265291` are the same Polish NIP.
 * `DE123456789` is a German VAT number. Anything else is a foreign id for `country` (required then).
 * A `country` other than PL turns a bare 10-digit number into a foreign id, not a NIP.
 */
export function parseTaxId(input: string, country?: string): TaxId {
  const raw = (input ?? "").trim();
  const compact = raw.replace(/[\s.\-\u00a0]/g, "").toUpperCase();
  const c = (country ?? "").trim().toUpperCase();
  if (c && !/^[A-Z]{2}$/.test(c)) throw new TaxIdError("Country must be a two-letter ISO code");
  const asNip = /^(PL)?\d{10}$/.test(compact) ? compact.replace(/^PL/, "") : null;
  if (asNip && (compact.startsWith("PL") || !c || c === "PL")) {
    if (!isValidNip(asNip)) throw new TaxIdError("Invalid NIP checksum");
    return { kind: "domestic", countryCode: "PL", taxId: asNip };
  }
  const prefix = compact.slice(0, 2);
  if ((EU_VAT_PREFIXES as readonly string[]).includes(prefix) && (!c || vatPrefixToCountry(prefix) === c)) {
    const rest = compact.slice(2);
    if (!/^[0-9A-Z+*]{2,12}$/.test(rest)) throw new TaxIdError(`Invalid ${prefix} VAT number`);
    return { kind: "eu", countryCode: vatPrefixToCountry(prefix), taxId: rest, vatPrefix: prefix };
  }
  if (c === "PL") throw new TaxIdError("A Polish buyer needs a valid NIP");
  if (!c) throw new TaxIdError("Choose the buyer's country");
  if (isEuCountry(c)) {
    // An EU buyer typed without the prefix: accept it as that country's VAT number.
    const p = countryToVatPrefix(c);
    const rest = compact.startsWith(p) ? compact.slice(2) : compact;
    if (!/^[0-9A-Z+*]{2,12}$/.test(rest)) throw new TaxIdError(`Invalid ${p} VAT number`);
    return { kind: "eu", countryCode: c, taxId: rest, vatPrefix: p };
  }
  if (raw.length > 50) throw new TaxIdError("Tax id too long (max 50)");
  return { kind: "foreign", countryCode: c, taxId: raw.replace(/\s+/g, " ") };
}

/** The id as printed on a document: NIP plain for Polish buyers, with prefix for EU VAT numbers. */
export function displayTaxId(t: { kind?: BuyerKind; taxId?: string; nip?: string | null; countryCode?: string }): string {
  const kind = t.kind ?? "domestic";
  if (kind === "domestic") return t.nip ?? t.taxId ?? "";
  if (kind === "eu") return `${countryToVatPrefix(t.countryCode ?? "")}${t.taxId ?? ""}`;
  return t.taxId ?? "";
}
