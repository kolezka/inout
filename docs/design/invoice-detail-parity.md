# Invoice detail parity

Status: approved scope 2026-12-07 (owner picked all four groups). Builder decisions below.

## Why

The owner compared the InOut invoice view with the invoicing service they used before (USD invoice to a US buyer,
`np` VAT, ryczałt 12%). Missing in InOut: exchange-rate section with PLN amounts, amount in words, a fuller layout with
payment details, split payment and sale kind, signature, "mark as paid", "issue similar", ryczałt per line, attachments,
a public link and an activity history.

## Anti-goals (from docs/design/foreign-invoices.md, still binding)

- Issued invoices: `document_html`, its SHA-256 and the snapshots stay byte-identical. New snapshot keys are written
  only when they have a value, so old rows and the golden fixtures in `tests/invoices/fixtures/` do not change.
- Built-in templates may gain conditional sections only (`{{#x}}...{{/x}}`) whose key is absent in every existing sample.
- No multi-currency ledger; no exchange-difference bookkeeping.

## Phase 1: exchange rate, PLN amounts, amount in words

- The single-rate assumption from the original design is superseded for [periodic USD services](#periodic-usd-services).
  `fx_rate`, `fx_table_no` and `fx_date` are document fields, not proof of an income exchange rate.
- `packages/domain`: `toPlnMinor(minor: number, rate: string): number` exact decimal (BigInt), round half up.
- `packages/domain`: `amountInWords(minor: number, currency: string, lang: "pl" | "en"): string`.
  PL: `dziewięć tysięcy sto sześćdziesiąt sześć USD 66/100`, correct Polish plural forms and zero
  (`zero PLN 00/100`). EN: `nine thousand one hundred sixty-six USD 66/100`.
- Invoice detail response gains `amountInWords` and, when `fx` is set, `pln: { netMinor, vatMinor, grossMinor }`.
- Document view gains `amountInWords` for custom templates. Built-in templates unchanged.
- `GET /invoicing/fx-preview?currency=USD&saleDate=YYYY-MM-DD&issueDate=YYYY-MM-DD`: same rule as issue
  (`fxReferenceDate`), returns `{ rate, tableNo, date }` or 503 `fx_unavailable`. Editor shows the rate under the
  currency select once dates are set; a failure is a quiet note, not a blocking error.
- Show document net in PLN, not a VAT amount. Show PIT revenue only with a known income rate.

### Periodic USD services

Scope: original USD service invoices with agreed successive settlements, no advances, ordinary service timing and
NBP table A. The owner records the agreement in `servicePeriod` and the methods already applicable to the transaction.
The period must be established by the parties (here in their agreement); InOut never infers it from a line or notes.
`from` is inclusive and `to` must be the sale date. The UI uses a single date for both. The period is at most one year.
This does not model ECB conversion, special VAT timing, foreign tax, advance invoices or cash-basis payment tranches.

Official texts checked 2026-12-31:

- [PIT, Dz.U. 2026 poz. 592](https://api.sejm.gov.pl/eli/acts/DU/2026/592/text/O/D20260592.pdf#page=19),
  art. 14(1c, 1e), p. 21, and 11a(1), p. 19: for agreed periods `accrual` recognizes income on the last day
  of the period, at least annually, not on earlier invoicing. Convert at the NBP mid rate on the last business day
  **before** recognition. For `cash` (art. 14c) or `unknown`, do not infer one date, rate, revenue or tax estimate.
- [Ryczałt, Dz.U. 2025 poz. 843](https://api.sejm.gov.pl/eli/acts/DU/2025/843/text/O/D20250843.pdf#page=5),
  art. 6(1, 1c, 1g): business receipts refer to PIT art. 14. Cash accounting is a separate choice. A line's
  percentage is not that choice. Payment exchange differences are separate from conversion at recognition.
- [VAT, Dz.U. 2026 poz. 1263](https://api.sejm.gov.pl/eli/acts/DU/2026/1263/text/O/D20261263.pdf#page=43),
  art. 19a(3, 8), 31a(1, 2, 2a-2d), 109(3a), pp. 29, 43-44, 142: successive service periods end at each settlement
  boundary. For art. 28b services abroad, art. 109(3a) refers to art. 19a for **timing**, not a separate FX rule.
  The amount is service value, not Polish VAT due. Under the general `nbp` rule use the table before that boundary
  or before issue if earlier. `income` reflects an existing election to use applicable income rules (minimum 12 months,
  also a minimum general-method period after withdrawal), not an election on this invoice. This option requires known
  accrual timing and a verified common table before issue. InOut does not file or track election history.
  Art. 106i(7-8), p. 129: the exception to the 60-day rule requires the period on the invoice. Templates show
  both bounds in the date of supply. FA(3) uses `OkresFa` (`P_6_Od`, `P_6_Do`) instead of `P_6` for these services.
- [NBP API](https://api.nbp.pl/) defines `EffectiveDate` as publication date and `Mid` as the average rate.
  The newest table in a range may be stale. Require the exact preceding business day, excluding weekends and
  [statutory holidays](https://api.sejm.gov.pl/eli/acts/DU/1951/28/text/U/D19510028Lj.pdf) including Christmas Eve
  since 2025. No provisional rate from a prior table.

For example, on a March 2025 service invoiced on March 14, the ordinary document rate is from March 13;
income on March 31 uses March 28. At synthetic rates 4.1000 and 3.9000, USD 1,000 means PLN 4,100 document net,
PLN 3,900 revenue and PLN 468 estimated at 12%. The server converts each line before estimating its tax.

- `fx` and `pln` stay document-only for detail, HTML/PDF and FA(3) `KursWaluty`. A correction retains the
  original document rate and has no separate income estimate. Original estimates are before corrections;
  the UI flags them for separate accounting. A duplicate starts without the old period.
- The agreement and method choices freeze with the document. Resolve unknown methods before KSeF delivery
  or handle them outside InOut. A missing table for an already known accrual date is different: it can be filled later.
- Missing separate income table: issue with `income.status=pending`, no PLN income or estimate. `GET` never fills it.
  `POST /invoicing/invoices/{id}/income-fx` with `{version}` locks the invoice and saves the published table once,
  separately in `invoice_income_fx`, also after KSeF acceptance. It cannot change the frozen invoice, XML or queue.
  A document edit is a different action; it keeps a valid income table for the same date and invalidates a changed basis.
- No migration backfill. Without an explicit period `income` is null, including historical invoices; the existing
  document-rate estimate is labelled unconfirmed for PIT. MCP uses the same detail. Cash reports count actual PLN
  ledger entries; open receivables and settlement stay in the invoice currency. Neither uses the income rate.
- If rolling the application back, keep migration 029. Do not rely on an older UI for income calculations.
  The database refuses old writers editing or issuing a periodic document. Resume with a period-aware version.
  PostgreSQL 18 [UPDATE OF](https://www.postgresql.org/docs/18/sql-createtrigger.html) tests targeted columns,
  and [set_config(..., true)](https://www.postgresql.org/docs/18/functions-admin.html) is transaction-local.

## Phase 2: layout and actions

- Migration: `seller_profile.bank_name text not null default ''`, `seller_profile.swift text not null default ''`,
  `seller_profile.signatory_name text not null default ''`; `invoices.split_payment boolean not null default false`,
  `invoices.sale_kind text not null default 'service' check (sale_kind in ('service','goods'))`.
- Seller snapshot gets `bankName`, `swift`, `signatoryName` only when non-empty.
- Split payment: editor checkbox; FA(3) `P_18A` = 1 when set; the document prints "mechanizm podzielonej płatności" /
  "split payment" in a conditional section.
- Detail page cards as in the reference: Klient, Terminy (with PO TERMINIE badge), lines table, Podsumowanie
  (Razem do zapłaty, Zapłacono, Słownie, Pozostało do zapłaty), Płatności (method, bank name, account, SWIFT,
  currency, payment list), KSeF, Kurs walut, Inne (MPP, moment obowiązku VAT: w dniu sprzedaży, kurs dla VAT zgodny z
  momentem obowiązku, rodzaj sprzedaży), Podpisy (Sprzedawca: signatory name).
- "Oznacz jako zapłaconą": PLN invoice posts a payment of the remaining amount dated now; foreign invoice opens the
  existing payment form prefilled with the remaining amount in the invoice currency.
- "Wystaw podobną": `POST /invoicing/invoices/:id/duplicate` creates a draft with the same buyer, lines, currency,
  language, payment method, notes, template, split payment and sale kind; issue and sale date today, due date keeps the
  original payment term in days. Not for corrections. Opens the editor.

## Phase 3: ryczałt per line

- Migration: `seller_profile.income_tax_form text check (income_tax_form in ('ryczalt','skala','liniowy'))` (null =
  not set), `seller_profile.lump_sum_rate text` default rate; line `lump_sum_rate text` in
  ('17','15','14','12.5','12','10','8.5','5.5','3','2'), null allowed.
- Editor shows the Ryczałt column only when the seller form is `ryczalt`, prefilled from the default.
- Detail shows the Ryczałt column and, when established, net revenue in PLN. Not sent in FA(3), not printed by the
  built-in templates.

## Phase 4: attachments, public link, activity

- Attachments: `invoice_attachments` (bytes in Postgres, like received uploads), same size and type limits as received
  uploads, list, upload (drop zone), download, delete.
- Public link: `invoices.share_token` unique, nullable. Enable creates a random 32-byte base64url token, disable clears
  it. Public, unauthenticated `GET /public/invoices/:token` (stored HTML) and `.../pdf` for issued invoices only;
  unknown or cleared token is 404. Toggle with copyable URL on the detail page.
- Activity: `invoice_events (invoice_id, kind, source, at)`; recorded for created, issued, KSeF sent/accepted/rejected,
  PDF or HTML downloaded, payment added/removed, share on/off, attachment added/removed, duplicated. Source is
  `web` for browser sessions and `api` for API tokens, `worker` for the KSeF worker. Shown newest first.
