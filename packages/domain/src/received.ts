// Received invoices: turn what a model read from a document into checked values with a confidence each.
// The model's own confidence is only a starting point; deterministic checks (NIP checksum, IBAN, dates,
// net + VAT = gross) can lower it but never raise it.
import { isIsoDate } from "./invoices.ts";
import { parseTaxId, TaxIdError } from "./parties.ts";

export const RECEIVED_CURRENCIES = ["PLN", "EUR", "USD"] as const;
export type ReceivedCurrency = (typeof RECEIVED_CURRENCIES)[number];
export const RECEIVED_VAT_RATES = ["23", "8", "5", "0", "zw", "np"] as const;
/** Rates of an issued invoice line. A bare "np" read by the model may stay in review but blocks accept. */
export const ISSUED_VAT_RATES = ["23", "8", "5", "0", "zw", "np I", "np II", "np"] as const;

/** Fields shown on the review screen, in order. */
export const RECEIVED_FIELDS = ["supplierName", "supplierTaxId", "number", "issueDate", "dueDate", "currency", "netMinor", "vatMinor", "grossMinor", "bankAccount"] as const;
export type ReceivedField = (typeof RECEIVED_FIELDS)[number];
const REQUIRED: readonly ReceivedField[] = ["supplierName", "number", "issueDate", "grossMinor"];
/** Below this the model's own confidence marks a field for checking. */
export const CONFIDENCE_THRESHOLD = 0.8;

export interface FieldRead {
  value: string | number | null;
  confidence: "high" | "low";
  /** Why a field needs checking, in Polish, for the owner. */
  reason: string | null;
}

export interface LineRead {
  name: string;
  netMinor: number | null;
  vatRate: string | null;
  grossMinor: number | null;
}

export interface Extraction {
  fields: Record<ReceivedField, FieldRead>;
  lines: LineRead[];
  /** Country of the supplier from its tax id, when one was recognised. */
  supplierCountry: string | null;
  /** null when there is nothing to compare. */
  linesMatchTotal: boolean | null;
}

/** What a provider returns: every value as text, confidence 0..1, reason may be empty. */
export interface RawField {
  value: string;
  confidence: number;
  reason: string;
}
export interface RawExtraction {
  fields: Record<string, RawField>;
  lines: { name: string; net: string; vatRate: string; gross: string }[];
}
/** Provider field names: amounts are read as printed, not in minor units. */
export const RAW_FIELD_KEYS = ["supplierName", "supplierTaxId", "number", "issueDate", "dueDate", "currency", "net", "vat", "gross", "bankAccount"] as const;
const RAW_TO_FIELD: Record<(typeof RAW_FIELD_KEYS)[number], ReceivedField> = {
  supplierName: "supplierName",
  supplierTaxId: "supplierTaxId",
  number: "number",
  issueDate: "issueDate",
  dueDate: "dueDate",
  currency: "currency",
  net: "netMinor",
  vat: "vatMinor",
  gross: "grossMinor",
  bankAccount: "bankAccount",
};

const MAX_MINOR = 100_000_000_00;

/** "1 234,56", "1.234,56 zł", "1,234.56", "0,00" into minor units. null when it is not an amount. */
export function parseReadAmount(input: string): number | null {
  let s = String(input ?? "").trim().replace(/[\s  ]/g, "").replace(/(zł|zl|pln|eur|usd|€|\$)$/i, "").replace(/^(pln|eur|usd|€|\$)/i, "");
  if (!s) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    const dec = lastComma > lastDot ? "," : ".";
    s = s.split(dec === "," ? "." : ",").join("");
    if (dec === ",") s = s.replace(",", ".");
  } else if (lastComma >= 0) {
    s = s.replace(",", ".");
  }
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  const minor = Number(whole) * 100 + Number((frac + "00").slice(0, 2));
  return Number.isSafeInteger(minor) && minor <= MAX_MINOR ? minor : null;
}

/** ISO date or a Polish-style "DD.MM.YYYY" / "DD-MM-YYYY" / "DD/MM/YYYY". */
export function parseReadDate(input: string): string | null {
  const s = String(input ?? "").trim();
  if (isIsoDate(s)) return s;
  const m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(s);
  if (!m) return null;
  const iso = `${m[3]}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
  return isIsoDate(iso) ? iso : null;
}

export function parseReadCurrency(input: string): ReceivedCurrency | null {
  const s = String(input ?? "").trim().toUpperCase();
  if (s === "ZŁ" || s === "ZL" || s === "PLN") return "PLN";
  if (s === "€" || s === "EUR") return "EUR";
  if (s === "$" || s === "USD") return "USD";
  return null;
}

/** IBAN mod-97 check. A bare 26-digit Polish account is checked as PL + digits. */
export function normalizeBankAccount(input: string): { value: string; valid: boolean } | null {
  const s = String(input ?? "").replace(/[\s\- ]/g, "").toUpperCase();
  if (!s) return null;
  const iban = /^\d{26}$/.test(s) ? `PL${s}` : s;
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{8,30}$/.test(iban)) return { value: s, valid: false };
  const moved = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return { value: s, valid: rem === 1 };
}

/** The tax id as stored: NIP plain, EU VAT number with its prefix, other ids as typed (these need `country`). */
export function normalizeSupplierTaxId(input: string, country?: string): { value: string; countryCode: string } {
  const t = parseTaxId(input, country);
  return { value: t.kind === "eu" ? `${t.vatPrefix}${t.taxId}` : t.taxId, countryCode: t.countryCode };
}

const clip = (s: unknown, max: number) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

type FieldKind = "name" | "number" | "taxId" | "date" | "currency" | "amount" | "bank" | "address";

/** How one direction's raw provider keys map to checked fields. */
interface FieldSpec<F extends string> {
  rawToField: Record<string, F>;
  kinds: Record<F, FieldKind>;
  required: readonly F[];
}

const RECEIVED_SPEC: FieldSpec<ReceivedField> = {
  rawToField: RAW_TO_FIELD,
  kinds: {
    supplierName: "name",
    supplierTaxId: "taxId",
    number: "number",
    issueDate: "date",
    dueDate: "date",
    currency: "currency",
    netMinor: "amount",
    vatMinor: "amount",
    grossMinor: "amount",
    bankAccount: "bank",
  },
  required: REQUIRED,
};

/** Read every field of one spec. The tax id country comes back alongside, when one was recognised. */
function readFields<F extends string>(rf: Record<string, Partial<RawField>>, spec: FieldSpec<F>): { fields: Record<F, FieldRead>; country: string | null } {
  const fields = {} as Record<F, FieldRead>;
  let country: string | null = null;
  for (const [key, field] of Object.entries(spec.rawToField) as [string, F][]) {
    const f = rf[key] ?? {};
    const text = clip(f.value, 300);
    const conf = typeof f.confidence === "number" && Number.isFinite(f.confidence) ? f.confidence : 0;
    const modelReason = clip(f.reason, 200) || null;
    let value: string | number | null = null;
    let problem: string | null = null;

    if (!text) {
      fields[field] = spec.required.includes(field)
        ? { value: null, confidence: "low", reason: "Nie znaleziono w dokumencie." }
        : { value: null, confidence: "high", reason: null };
      continue;
    }
    switch (spec.kinds[field]) {
      case "name":
        value = clip(text, 256);
        break;
      case "number":
        value = clip(text, 100);
        break;
      case "address":
        value = clip(text, 300);
        break;
      case "taxId":
        try {
          const t = normalizeSupplierTaxId(text);
          value = t.value;
          country = t.countryCode;
        } catch (e) {
          if (!(e instanceof TaxIdError)) throw e;
          value = clip(text, 60);
          problem = "Nie rozpoznano numeru NIP / VAT ID.";
        }
        break;
      case "date":
        value = parseReadDate(text);
        if (!value) {
          value = null;
          problem = `Nieczytelna data: ${clip(text, 40)}`;
        }
        break;
      case "currency":
        value = parseReadCurrency(text);
        if (!value) {
          value = "PLN";
          problem = `Nieznana waluta: ${clip(text, 10)}`;
        }
        break;
      case "amount":
        value = parseReadAmount(text);
        if (value === null) problem = `Nieczytelna kwota: ${clip(text, 40)}`;
        break;
      case "bank": {
        const b = normalizeBankAccount(text);
        value = b?.value.slice(0, 40) ?? null;
        if (b && !b.valid) problem = "Numer rachunku nie przechodzi kontroli IBAN.";
        break;
      }
    }
    const low = !!problem || conf < CONFIDENCE_THRESHOLD;
    fields[field] = { value, confidence: low ? "low" : "high", reason: problem ?? (low ? modelReason ?? "Niska pewność odczytu." : null) };
  }
  return { fields, country };
}

type CommonField = "issueDate" | "dueDate" | "netMinor" | "vatMinor" | "grossMinor";

/** Checks shared by both directions: due date order and net + VAT = gross. */
function crossCheck(fields: Record<CommonField, FieldRead>) {
  const flag = (k: CommonField, reason: string) => {
    if (fields[k].confidence === "high") fields[k] = { ...fields[k], confidence: "low", reason };
  };
  const issue = fields.issueDate.value as string | null;
  const due = fields.dueDate.value as string | null;
  if (issue && due && due < issue) flag("dueDate", "Termin płatności jest przed datą wystawienia.");
  const net = fields.netMinor.value as number | null;
  const vat = fields.vatMinor.value as number | null;
  const gross = fields.grossMinor.value as number | null;
  if (net !== null && vat !== null && gross !== null && net + vat !== gross) flag("grossMinor", "Netto + VAT nie równa się brutto.");
}

function readLines(r: Partial<RawExtraction>, issued = false): LineRead[] {
  return (Array.isArray(r.lines) ? r.lines : []).slice(0, 100).map((l: any) => {
    const rate = clip(l?.vatRate, 10).replace(/%$/, "").trim().toLowerCase();
    const np = issued ? ({ "np i": "np I", "np ii": "np II" } as Record<string, string>)[rate.replace(/\s+/g, " ")] : undefined;
    return {
      name: clip(l?.name, 300),
      netMinor: parseReadAmount(clip(l?.net, 40)),
      vatRate: np ?? ((RECEIVED_VAT_RATES as readonly string[]).includes(rate) ? rate : rate.startsWith("np") ? "np" : null),
      grossMinor: parseReadAmount(clip(l?.gross, 40)),
    };
  }).filter((l) => l.name || l.grossMinor !== null);
}

const rawFieldsOf = (raw: unknown) => {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<RawExtraction>;
  const rf = (r.fields && typeof r.fields === "object" ? r.fields : {}) as Record<string, Partial<RawField>>;
  return { r, rf };
};

/**
 * Check a provider's raw answer. Unknown or missing keys become empty fields; nothing the model wrote
 * is trusted as more certain than the checks allow.
 */
export function normalizeExtraction(raw: unknown): Extraction {
  const { r, rf } = rawFieldsOf(raw);
  const { fields, country } = readFields(rf, RECEIVED_SPEC);
  crossCheck(fields);
  const lines = readLines(r);
  return { fields, lines, supplierCountry: country, linesMatchTotal: linesMatch(lines, fields.grossMinor.value as number | null) };
}

// Issued (sales) invoices the owner made outside the app: the counterparty is the buyer.
/** Fields shown on the review screen of an issued invoice, in order. */
export const ISSUED_FIELDS = ["buyerName", "buyerTaxId", "buyerAddress", "number", "issueDate", "saleDate", "dueDate", "currency", "netMinor", "vatMinor", "grossMinor"] as const;
export type IssuedField = (typeof ISSUED_FIELDS)[number];
const ISSUED_REQUIRED: readonly IssuedField[] = ["buyerName", "buyerTaxId", "number", "issueDate", "grossMinor"];
/** Provider field names for an issued invoice. sellerTaxId is only compared with the owner's NIP, never stored. */
export const ISSUED_RAW_FIELD_KEYS = ["buyerName", "buyerTaxId", "buyerAddress", "sellerTaxId", "number", "issueDate", "saleDate", "dueDate", "currency", "net", "vat", "gross"] as const;

const ISSUED_SPEC: FieldSpec<IssuedField> = {
  rawToField: {
    buyerName: "buyerName",
    buyerTaxId: "buyerTaxId",
    buyerAddress: "buyerAddress",
    number: "number",
    issueDate: "issueDate",
    saleDate: "saleDate",
    dueDate: "dueDate",
    currency: "currency",
    net: "netMinor",
    vat: "vatMinor",
    gross: "grossMinor",
  },
  kinds: {
    buyerName: "name",
    buyerTaxId: "taxId",
    buyerAddress: "address",
    number: "number",
    issueDate: "date",
    saleDate: "date",
    dueDate: "date",
    currency: "currency",
    netMinor: "amount",
    vatMinor: "amount",
    grossMinor: "amount",
  },
  required: ISSUED_REQUIRED,
};

export interface IssuedExtraction {
  fields: Record<IssuedField, FieldRead>;
  lines: LineRead[];
  /** Country of the buyer from its tax id, when one was recognised. */
  buyerCountry: string | null;
  linesMatchTotal: boolean | null;
  /** true when the seller NIP on the document is not the owner's: maybe a received invoice. null when there is nothing to compare. */
  sellerMismatch: boolean | null;
}

/** Same checks as a received invoice; the seller tax id read is compared with the owner's NIP. */
export function normalizeIssuedExtraction(raw: unknown, ownerNip: string | null): IssuedExtraction {
  const { r, rf } = rawFieldsOf(raw);
  const { fields, country } = readFields(rf, ISSUED_SPEC);
  crossCheck(fields);
  const lines = readLines(r, true);
  return {
    fields,
    lines,
    buyerCountry: country,
    linesMatchTotal: linesMatch(lines, fields.grossMinor.value as number | null),
    sellerMismatch: sellerMismatch(clip(rf.sellerTaxId?.value, 60), ownerNip),
  };
}

/** Compare a seller tax id read from a document with the owner's NIP. */
export function sellerMismatch(read: string, ownerNip: string | null): boolean | null {
  if (!read || !ownerNip) return null;
  try {
    return normalizeSupplierTaxId(read).value !== ownerNip;
  } catch (e) {
    if (!(e instanceof TaxIdError)) throw e;
    return read.replace(/\D/g, "") !== ownerNip;
  }
}

/** Do the line gross amounts add up to the document total? null when there is nothing to compare. */
export function linesMatch(lines: { grossMinor: number | null }[], grossMinor: number | null): boolean | null {
  if (grossMinor === null || !lines.length || lines.some((l) => l.grossMinor === null)) return null;
  return lines.reduce((a, l) => a + (l.grossMinor ?? 0), 0) === grossMinor;
}

export const lowFields = (e: Pick<Extraction, "fields"> | null | undefined): ReceivedField[] =>
  e ? RECEIVED_FIELDS.filter((k) => e.fields[k]?.confidence === "low") : [];

export const issuedLowFields = (e: Pick<IssuedExtraction, "fields"> | null | undefined): IssuedField[] =>
  e ? ISSUED_FIELDS.filter((k) => e.fields[k]?.confidence === "low") : [];
