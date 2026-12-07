// Enable Banking transactions into bank rows. Field meanings: https://enablebanking.com/docs/api/reference/#transaction
import { BankParseError, parseSignedMinor, type BankRow } from "./common.ts";

export interface EbParty {
  name?: string | null;
}

export interface EbTransaction {
  entry_reference?: string | null;
  transaction_amount: { currency: string; amount: string };
  credit_debit_indicator: "CRDT" | "DBIT";
  status: string;
  booking_date?: string | null;
  value_date?: string | null;
  transaction_date?: string | null;
  creditor?: EbParty | null;
  debtor?: EbParty | null;
  creditor_account?: { iban?: string | null } | null;
  debtor_account?: { iban?: string | null } | null;
  remittance_information?: string[] | null;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Booked rows only; pending and other statuses come back later as booked. The docs do not say whether amount can carry
 * a sign, so the sign comes from credit_debit_indicator alone. line is the 1-based position in the fetched list.
 */
export function mapEbTransactions(list: EbTransaction[]): BankRow[] {
  const rows: BankRow[] = [];
  list.forEach((t, i) => {
    if (t.status !== "BOOK") return;
    const line = i + 1;
    let minor: number;
    try {
      minor = Math.abs(parseSignedMinor(t.transaction_amount.amount));
    } catch (e) {
      throw new BankParseError((e as Error).message, line);
    }
    if (minor === 0) return;
    const credit = t.credit_debit_indicator === "CRDT";
    if (!credit && t.credit_debit_indicator !== "DBIT") throw new BankParseError(`Unknown credit_debit_indicator ${t.credit_debit_indicator}`, line);
    const bookedOn = t.booking_date ?? t.value_date ?? t.transaction_date ?? "";
    if (!DAY.test(bookedOn)) throw new BankParseError("Transaction has no booking date", line);
    const party = credit ? t.debtor : t.creditor;
    const partyAccount = credit ? t.debtor_account : t.creditor_account;
    const title = (t.remittance_information ?? []).map((s) => s.trim()).filter(Boolean).join(" ");
    const raw: Record<string, string> = {};
    const put = (k: string, v: string | null | undefined) => {
      if (v) raw[k] = v;
    };
    put("entry_reference", t.entry_reference);
    put("status", t.status);
    put("booking_date", t.booking_date);
    put("value_date", t.value_date);
    put("amount", t.transaction_amount.amount);
    put("currency", t.transaction_amount.currency);
    put("credit_debit_indicator", t.credit_debit_indicator);
    put("counterparty_iban", partyAccount?.iban);
    rows.push({
      line,
      externalId: t.entry_reference || null,
      bookedOn,
      amountMinor: credit ? minor : -minor,
      currency: t.transaction_amount.currency,
      counterparty: party?.name?.trim() ?? "",
      title,
      raw,
    });
  });
  return rows;
}
