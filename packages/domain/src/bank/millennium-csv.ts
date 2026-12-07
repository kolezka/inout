// Millenet (Bank Millennium) history CSV. Column names are from memory of the export and are not confirmed
// against a Millennium-owned specification or a real file.
import { amountAt, BankParseError, hasColumns, recordMap, type BankRow, type CsvTable } from "./common.ts";
import { dateAt } from "./dates.ts";

export const MILLENNIUM_COLUMNS = ["Numer rachunku/karty", "Data transakcji", "Data rozliczenia", "Odbiorca/Zleceniodawca", "Opis", "Obciążenia", "Uznania", "Waluta"] as const;

export const isMillenniumCsv = (t: CsvTable) => hasColumns(t.header, MILLENNIUM_COLUMNS);

export function parseMillenniumCsv(t: CsvTable): { iban: string | null; rows: BankRow[] } {
  const rows: BankRow[] = [];
  let iban: string | null = null;
  for (const r of t.records) {
    const raw = recordMap(t, r);
    const debit = raw["Obciążenia"]!;
    const credit = raw["Uznania"]!;
    if (debit && credit) throw new BankParseError("Both Obciążenia and Uznania are filled", r.line);
    // Debits may be printed with or without a minus; either way they leave the account.
    const amountMinor = credit ? Math.abs(amountAt(credit, r.line)) : -Math.abs(amountAt(debit || "0", r.line));
    if (amountMinor === 0) continue;
    iban ??= raw["Numer rachunku/karty"]!.replace(/\s/g, "") || null;
    rows.push({
      line: r.line,
      externalId: null,
      bookedOn: dateAt(raw["Data rozliczenia"] || raw["Data transakcji"]!, r.line, "Data rozliczenia"),
      amountMinor,
      currency: raw["Waluta"]!.toUpperCase(),
      counterparty: raw["Odbiorca/Zleceniodawca"]!,
      title: raw["Opis"]!,
      raw,
    });
  }
  return { iban, rows };
}
