# Foreign buyers, USD and English invoices

Status: draft for owner approval, 2026-11-30.

## Why

The owner sells services to a company outside the EU, invoices it in USD and needs the document in English. Today the
app only allows Polish buyers with a 10-digit NIP, PLN and Polish document text, enforced in the database
(`db/migrations/002_invoices.sql`), the FA(3) builder (`integrations/ksef/fa3.ts`) and the document view
(`apps/api/src/modules/invoices/document.ts`).

## Goals

- Add buyers from any country, with a tax id in the form they use.
- Accept tax ids with a country prefix: `PL7422265291`, `PL 742-226-52-91` and `7422265291` all mean the same Polish NIP.
  `DE123456789` is an EU VAT number.
- Issue an invoice in USD for a service outside the scope of Polish VAT (FA(3) rate `np I`).
- Render the invoice in English or Polish.
- Send such invoices to KSeF like any other.

## Non-goals

- Multi-currency ledger. Transactions stay PLN only.
- Exchange-rate differences (różnice kursowe) bookkeeping.
- Sale of goods abroad (export, 0% with export documents), OSS, margin schemes.
- VIES validation of EU VAT numbers. Possible later.
- Bilingual PL/EN document. One language per document.
- Currencies other than PLN and USD. Adding EUR later means extending the DB check, `SUPPORTED_CURRENCIES` in
  `packages/domain/src/money.ts`, `Fa3Input.currency` and the KSeF mapper.

## Anti-goals

- An invoice whose amounts, rate or buyer id differ between the PDF and the KSeF XML.
- Breaking issued invoices: their snapshots, `document_html` and SHA-256 must stay byte-identical.
- Silently treating a foreign invoice as a Polish VAT invoice (e.g. `23%` on a USD service) without the owner choosing it.

## Approaches

1. **Extend the current invoice model** (chosen). Buyer kind, currency, `np` rates and a label dictionary flow through
   the existing draft, issue, document and KSeF paths. One code path, one numbering series, everything stays in KSeF.
2. A separate "foreign invoice" type outside KSeF. Rejected: KSeF covers invoices for foreign buyers too; a second
   path doubles the code and the compliance surface.
3. English template only. Rejected: titles, payment method, table headers and the amount-due label are hard-coded in
   Polish in `document.ts`, and the template cannot add a foreign buyer or USD.

## Design

### Buyer

New migration `006_foreign_buyers.sql`:

- `buyers.kind text not null default 'domestic'` in (`domestic`, `eu`, `foreign`).
- `buyers.tax_id text not null default ''`. For `domestic` it is the NIP (10 digits, checksum valid). For `eu` it is the
  VAT number without the prefix. For `foreign` it is free text, may be empty (FA(3) `BrakID`).
- `buyers.country_code` any ISO 3166-1 alpha-2 code. `domestic` requires `PL`, `eu` requires an EU member code
  (Greece is `EL` in VAT numbers, `GR` as country), `foreign` requires a non-EU code.
- `buyers.language text not null default 'pl'` in (`pl`, `en`): the default document language for this buyer.
- The old `nip` column: keep it for `domestic` rows (filled from `tax_id`), make it nullable, replace the `^\d{10}$`
  check with one that applies only to `domestic`. Existing rows become `domestic` unchanged.

Parsing a tax id (`packages/domain`, new `parseTaxId(input, countryHint)`):

- Strip spaces, dashes, dots; uppercase.
- `PL` + 10 digits or 10 digits alone: domestic NIP, checksum checked with `isValidNip`.
- Two letters of an EU member + rest: EU VAT number, country from the prefix. Format checked loosely (length 2 to 12,
  alphanumeric), not per country.
- Otherwise: foreign id, kept as typed (trimmed), country from the form.
- The web form shows what was recognised ("Polish NIP", "EU VAT DE") before saving.

Buyer snapshot gains `kind`, `taxId`, `countryCode`, `language`. Old snapshots without `kind` read as `domestic`.

### Seller

- On a document for an `eu` or `foreign` buyer the seller NIP is shown with the `PL` prefix.
- `seller_profile.vat_status = 'exempt'` (art. 113) currently forces every line to `zw` (`service.ts:172-173`). Relax:
  an exempt seller may also use `np I` / `np II`, because supplies outside Poland do not count toward the limit and are
  not exempt, they are out of scope.

### Currency

- `invoices.currency` check becomes `in ('PLN', 'USD')`. Domain code keeps amounts in minor units; formatting uses the
  currency code (`1 234,56 USD` in PL, `USD 1,234.56` in EN).
- Rule (builder's call): a non-PLN invoice may only use `np I` and `np II`. Every other rate on USD is refused with
  `invoice_type_unsupported`: 23/8/5 would need VAT converted to PLN (P_14_xW), `0` maps to FA(3) `0 KR` (domestic 0%),
  and `zw` on a foreign service is the wrong qualification. All out of scope.
- Exchange rate, informational: at issue the app fetches the NBP table A mid rate for USD from the last business day
  before the sale date (or issue date when earlier) and freezes it on the invoice (`fx_rate`, `fx_table_no`,
  `fx_date`). It is printed on the document and included in each FA(3) `FaWiersz/KursWaluty` for compatibility
  with the Taxpayer Application. `KursWalutyZ` is for advances and is not used. If NBP is unreachable, issuing fails with a clear error
  and a retry; the owner can also type the document rate by hand under the general method. For periodic services see
  [the separate income rate and VAT election](invoice-detail-parity.md#periodic-usd-services).
- Payments: linking a PLN ledger income to a USD invoice asks for two numbers, the PLN amount taken from the
  transaction and the USD amount it settles. `invoice_payments` gains `settled_minor` (in invoice currency).
  Settlement status uses `settled_minor`. For PLN invoices both are equal, so nothing changes for them.
- Open receivables (`openReceivables` in `apps/api/src/modules/ledger/service.ts:193`, builder's call): computed per
  currency from `settled_minor`, returned as a list `[{ currency, count, remainingMinor }]`. The dashboard shows one line
  per currency ("12 400,00 PLN", "3 000,00 USD"). No conversion, so the PLN figure stays exactly what it is today.

### VAT rates

- `SUPPORTED_VAT_RATES` adds `np I` and `np II`. `np I`: services outside Poland not covered by `np II` (the owner's
  case, buyer outside the EU). `np II`: B2B services to an EU taxable person (art. 100 ust. 1 pkt 4).
- Allowed combinations, enforced on save: `np II` only for `eu` buyers; `np I` for `foreign` buyers (and `eu` if the
  owner picks it). `domestic` buyers cannot use `np`.
- For `np I`, ask whether the buyer must account for VAT or a similar tax on the supply. Neither a
  country, a VAT ID, a currency nor `np I` itself answers that question. See [art. 106e ust. 1 pkt 18,
  VAT Act (Dz.U. 2026 poz. 1263, p. 124)](https://api.sejm.gov.pl/eli/acts/DU/2026/1263/text/O/D20261263.pdf#page=124)
  and the [MF FA(3) 1-0E schema, `P_18` and `P_12`](https://crd.gov.pl/wzor/2025/06/25/13775/schemat.xsd).
  The XSD permits both values; it cannot decide the tax treatment of a transaction.
- `buyerAccountsForTax: true` prints “Odwrotne obciążenie” / “Reverse charge” and sets `P_18=1`.
  `false` omits the annotation and sets `P_18=2`. A document containing `np II` still requires the
  annotation and `1` independently, including mixed invoices. Polish VAT rates alone still give `2`.
  This decision changes neither the lines and totals nor `P_18A` (split payment).
- A new draft, copy or correction starts undecided unless explicitly answered. `null` clears the
  decision. Omitting it on edit keeps it for the same buyer; changing buyer without a new answer or
  removing the last applicable line clears it. For corrections, consider both the current base and
  the replacement lines, then freeze the correction's own answer. Do not edit the original.
  A correction changing only the declaration may have zero monetary delta if the previous `P_18`
  is known and different. Compare the last frozen XML or prior explicit decision, never infer a
  new decision from either. Without evidence of a change, the existing no-op rejection stands.
- An undecided `np I` may be saved and previewed as a draft. It cannot be issued or saved as an
  issued edit. Templates must use the conditional `{{reverseCharge}}` value, not permanent wording.
  See [historical documents and rollout](../ksef/README.md#np-i-decisions-and-upgrades).

### KSeF FA(3)

`integrations/ksef/fa3.ts`:

- `Fa3Party` for the buyer becomes a union: `{ nip }` | `{ euCode, euVatNumber }` | `{ countryCode, id }` |
  `{ countryCode, noId: true }`, emitted as `NIP`, `KodUE`+`NrVatUE`, `KodKraju`+`NrID`, `BrakID` in
  `Podmiot2/DaneIdentyfikacyjne`. `Adres/KodKraju` takes any code.
- `currency: "PLN" | "USD"` in `KodWaluty`.
- `fa3.ts` already maps `np I` / `np II` to `P_13_8` / `P_13_9`. The mapper in `apps/api/src/modules/ksef/service.ts`
  does not: it needs `np` entries in `RATE_MAP`, must send no `vat` for `np` totals, and must stop hard-coding the buyer
  `nip`, both `countryCode: "PL"` and `currency: "PLN"`. Seller stays `PL` with plain NIP in the XML.
- `P_18` from the reverse-charge flag instead of the fixed `2`.
- Every new branch is checked against the FA(3) XSD in the existing round-trip test, and one USD `np I` invoice to a
  US buyer is sent to the KSeF test environment.

### Document language

- A label dictionary `labels.ts` with `pl` and `en` keys for every fixed text in `document.ts`: title, banner, dates,
  payment methods, party headings, id labels ("NIP" / "Tax ID" / "EU VAT No."), table headers, "Razem"/"Total",
  amount-due labels, exemption and reverse-charge notes, exchange-rate line.
- `invoices.language` (`pl`/`en`), defaulting from the buyer on draft creation, editable on the draft, frozen at issue.
- The view exposes `labels.*` to templates, plus `buyer.taxIdLabel`, `buyer.taxId`, `buyer.country`, `currency`,
  `fxRate`. Tables rendered by the app use the language.
- Built-in templates: the current Polish one stays version 1, byte-identical for PLN domestic invoices (golden fixtures
  in `tests/invoices/fixtures/` must not change). A built-in English template is added.
- Template choice (builder's call): `invoice_templates` gains `language` (`pl`/`en`, existing rows `pl`), and the
  default becomes per language. An English invoice uses the English default, else the built-in English template; a
  custom Polish template is never used for an English invoice. The required-field check runs on samples in the
  template's language with and without the annotation, for VAT and corrections. Check the actual branch
  of saved templates when previewing or issuing `np I`; a missing, hidden or unconditional annotation
  can block use until updated. The buyer id counts as present if `buyer.taxId` is printed (a domestic
  sample still requires the NIP).
- Dates in EN as `2026-11-30` (ISO, unambiguous for a US reader), amounts with `.` decimal separator.

### Corrections

Builder's call: a correction inherits currency, language, buyer kind and `fx_rate` from the original and cannot change
them (refused like a buyer change today). Lines and rates may change within the rate rules above, e.g. `np I` to
`np II` is refused for a non-EU buyer and allowed for an EU one. The FA(3) KOR branch gets the same buyer-id and
currency handling as a normal invoice. The correction document uses the original's language.

### Web

- Buyer form: country select, tax id field with live recognition, language select.
- Invoice editor: currency select (PLN/USD), language select, `np I`/`np II` in the rate list when allowed, exchange
  rate preview once the sale date is set.
- Payment linking: second amount field when the invoice is not in PLN.

## Tests

- `parseTaxId`: the three spellings of `PL7422265291`, an invalid NIP checksum, `DE123456789`, `EL...`, a US EIN,
  an empty foreign id.
- Domain rules: USD with 23%, 0% or zw refused, `np II` to a non-EU buyer refused, exempt seller with `np I` accepted.
- Golden documents: existing ones unchanged; new golden English USD `np I` invoice.
- FA(3): XSD validation for each buyer id variant and for USD; KSeF test send of the USD invoice.
- Migration: existing buyers and issued invoices read back unchanged.
- Receivables: PLN total unchanged with a USD invoice present; USD listed separately.
- Correction of a USD invoice keeps USD and the frozen rate; XSD-valid KOR.

## Left to the builder

- Exact label wording beyond the terms named above.
- Whether the NBP client lives in `integrations/nbp/` or inside the invoices module.
- UI layout details within the current Ant style.
