// Revolut CSV exports. Column names follow Revolut's personal statement and Business transactions exports as
// documented by third-party converters; not confirmed against a Revolut-owned specification or a real file.
import { amountAt, hasColumns, joinText, recordMap, type BankRow, type CsvTable } from "./common.ts";
import { dateAt } from "./dates.ts";

export const REVOLUT_PERSONAL_COLUMNS = ["Type", "Product", "Started Date", "Completed Date", "Description", "Amount", "Fee", "Currency", "State"] as const;
export const REVOLUT_BUSINESS_COLUMNS = ["Date completed (UTC)", "ID", "Type", "State", "Description", "Reference", "Payer", "Payment currency", "Total amount"] as const;

export const isRevolutPersonal = (t: CsvTable) => hasColumns(t.header, REVOLUT_PERSONAL_COLUMNS);
export const isRevolutBusiness = (t: CsvTable) => hasColumns(t.header, REVOLUT_BUSINESS_COLUMNS);

// Pending, reverted and declined rows never moved money, so they are not imported.
const booked = (state: string) => state.toUpperCase() === "COMPLETED";

export function parseRevolutPersonal(t: CsvTable): BankRow[] {
  const rows: BankRow[] = [];
  for (const r of t.records) {
    const raw = recordMap(t, r);
    if (!booked(raw.State!)) continue;
    // Amount excludes the fee; the balance moves by both.
    const amountMinor = amountAt(raw.Amount!, r.line) - amountAt(raw.Fee || "0", r.line);
    if (amountMinor === 0) continue;
    rows.push({ line: r.line, externalId: null, bookedOn: dateAt(raw["Completed Date"]!, r.line, "Completed Date"), amountMinor, currency: raw.Currency!.toUpperCase(), counterparty: "", title: raw.Description!, raw });
  }
  return rows;
}

export function parseRevolutBusiness(t: CsvTable): BankRow[] {
  const rows: BankRow[] = [];
  for (const r of t.records) {
    const raw = recordMap(t, r);
    if (!booked(raw.State!)) continue;
    const amountMinor = amountAt(raw["Total amount"]!, r.line);
    if (amountMinor === 0) continue;
    const ref = raw.Reference!;
    rows.push({
      line: r.line,
      externalId: raw.ID || null,
      bookedOn: dateAt(raw["Date completed (UTC)"]!, r.line, "Date completed (UTC)"),
      amountMinor,
      currency: raw["Payment currency"]!.toUpperCase(),
      counterparty: raw.Payer!,
      title: ref && !raw.Description!.includes(ref) ? joinText(raw.Description, ref) : raw.Description!,
      raw,
    });
  }
  return rows;
}
