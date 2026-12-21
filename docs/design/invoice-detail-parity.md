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

- The VAT rate (art. 31a ustawy o VAT) and the PIT rate (art. 11a ustawy o PIT) both are the NBP table A mid rate from
  the last business day before the sale date. The app already freezes that rate at issue (`fx_rate`, `fx_table_no`,
  `fx_date`). Both labels show the same frozen rate; no second lookup.
- `packages/domain`: `toPlnMinor(minor: number, rate: string): number` exact decimal (BigInt), round half up.
- `packages/domain`: `amountInWords(minor: number, currency: string, lang: "pl" | "en"): string`.
  PL: `dziewięć tysięcy sto sześćdziesiąt sześć USD 66/100`, correct Polish plural forms and zero
  (`zero PLN 00/100`). EN: `nine thousand one hundred sixty-six USD 66/100`.
- Invoice detail response gains `amountInWords` and, when `fx` is set, `pln: { netMinor, vatMinor, grossMinor }`.
- Document view gains `amountInWords` for custom templates. Built-in templates unchanged.
- `GET /invoicing/fx-preview?currency=USD&saleDate=YYYY-MM-DD&issueDate=YYYY-MM-DD`: same rule as issue
  (`fxReferenceDate`), returns `{ rate, tableNo, date }` or 503 `fx_unavailable`. Editor shows the rate under the
  currency select once dates are set; a failure is a quiet note, not a blocking error.
- Detail page: "Kurs walut" card (Kurs VAT waluty USD / Kurs PIT waluty USD, "Tabela kursów średnich NBP nr X z dnia
  DD.MM.YYYY"), and totals rows "VAT w PLN" and "PIT w PLN".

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
- Detail shows the Ryczałt column and "PIT w PLN" as revenue (net in PLN). Not sent in FA(3), not printed by the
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
