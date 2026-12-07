// Wise balance statement CSV. Column names as documented by third-party converters; not confirmed against a
// Wise-owned specification or a real file.
import { amountAt, hasColumns, recordMap, joinText, type BankRow, type CsvTable } from "./common.ts";
import { dateAt } from "./dates.ts";

export const WISE_COLUMNS = ["TransferWise ID", "Date", "Amount", "Currency", "Description", "Payment Reference", "Payer Name", "Payee Name", "Merchant"] as const;

export const isWise = (t: CsvTable) => hasColumns(t.header, WISE_COLUMNS);

export function parseWise(t: CsvTable): BankRow[] {
  const rows: BankRow[] = [];
  for (const r of t.records) {
    const raw = recordMap(t, r);
    const amountMinor = amountAt(raw.Amount!, r.line);
    if (amountMinor === 0) continue;
    const ref = raw["Payment Reference"]!;
    const desc = raw.Description!;
    rows.push({
      line: r.line,
      externalId: raw["TransferWise ID"] || null,
      bookedOn: dateAt(raw.Date!, r.line, "Date"),
      amountMinor,
      currency: raw.Currency!.toUpperCase(),
      counterparty: amountMinor > 0 ? raw["Payer Name"]! : raw["Payee Name"] || raw.Merchant!,
      title: ref && !desc.includes(ref) ? joinText(desc, ref) : desc,
      raw,
    });
  }
  return rows;
}
