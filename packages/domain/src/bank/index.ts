import { createHash } from "node:crypto";
import { BankParseError, decodeBankText, parseCsv, type BankRow, type ParsedBankFile } from "./common.ts";
import { isMillenniumCsv, parseMillenniumCsv } from "./millennium-csv.ts";
import { parseMt940 } from "./mt940.ts";
import { isRevolutBusiness, isRevolutPersonal, parseRevolutBusiness, parseRevolutPersonal } from "./revolut.ts";
import { isWise, parseWise } from "./wise.ts";

export { BankParseError, decodeBankText, parseSignedMinor, type BankFormat, type BankRow, type ParsedBankFile } from "./common.ts";

/** Detects the layout from the content, never from the file name. An unknown header is an error, not a guess. */
export function parseBankFile(bytes: Uint8Array): ParsedBankFile {
  const { text, encoding } = decodeBankText(bytes);
  if (/^\s*(\{[^\n]*\n)?:20:/.test(text) || /\n:61:/.test(text)) return { format: "mt940", encoding, ...parseMt940(text) };
  const t = parseCsv(text);
  if (isRevolutBusiness(t)) return { format: "revolut_business", encoding, iban: null, rows: parseRevolutBusiness(t) };
  if (isRevolutPersonal(t)) return { format: "revolut_personal", encoding, iban: null, rows: parseRevolutPersonal(t) };
  if (isWise(t)) return { format: "wise", encoding, iban: null, rows: parseWise(t) };
  if (isMillenniumCsv(t)) return { format: "millennium_csv", encoding, ...parseMillenniumCsv(t) };
  throw new BankParseError("Unknown file layout; expected a Revolut, Wise or Millennium CSV or an MT940 statement", 1);
}

/**
 * Rows without a bank id get a hash of (account, date, amount, counterparty, title, ordinal). The ordinal counts
 * identical rows on the same day within the file, so two equal coffees stay two rows and a re-import of an
 * overlapping file maps onto the same ids.
 */
export function withExternalIds(accountId: string, rows: BankRow[]): BankRow[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    if (r.externalId) return r;
    const key = JSON.stringify([accountId, r.bookedOn, r.amountMinor, r.currency, r.counterparty, r.title]);
    const ordinal = seen.get(key) ?? 0;
    seen.set(key, ordinal + 1);
    return { ...r, externalId: "h:" + createHash("sha256").update(JSON.stringify([key, ordinal])).digest("hex") };
  });
}
