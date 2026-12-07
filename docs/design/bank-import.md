# Bank import

## Why

The owner keeps money in Revolut, Wise and Bank Millennium. Today every entry is typed by hand or comes from the iOS
shortcut, and invoice payments are linked by hand. Importing the bank history removes the typing, catches what the
shortcut missed, and lets incoming transfers settle invoices.

Two phases. Phase A (file import) is useful on its own and builds the pipeline that Phase B (PSD2 sync through Enable
Banking) feeds. Direct Revolut Business API is out of scope.

## Model

- `bank_accounts (id, name, provider, iban null, currency, scope, archived_at)`. provider in
  ('revolut', 'wise', 'millennium', 'other'). One row per bank account and currency (a Wise balance in EUR is its own
  account). scope (personal or business) is the default for imported entries.
- `bank_transactions (id, bank_account_id, external_id, booked_on date, amount_minor bigint signed, currency,
  counterparty, title, raw jsonb, status, transaction_id null, imported_at)`, unique (bank_account_id, external_id).
  status in ('new', 'matched', 'created', 'ignored', 'transfer'). The raw row is kept for audit and reparsing.
- external_id: the bank's own id when the file has one (Revolut, Wise, MT940 :20:/reference). Otherwise a stable
  hash of (account, booked date, signed amount, counterparty, title, ordinal of identical rows on that day), so
  re-importing an overlapping file adds nothing.
- `transactions.source` gains 'bank'. `transactions` stays PLN-only (check constraint in 001_core.sql). A foreign
  bank row becomes a PLN entry at the NBP average rate of the last business day before booked_on (same lookup as
  invoices), with the original amount and currency in bank_transactions. If the rate cannot be fetched the row stays
  'new' with a visible reason; it is never converted at a guessed rate.

## Phase A: file import

- Parsers in packages/domain (pure, unit tested on fixture files):
  - Revolut CSV (personal and business exports).
  - Wise CSV statement.
  - Millennium: MT940 and the Millenet CSV.
  Each returns rows with signed minor amounts, booked date, currency, counterparty, title and external id, or a parse
  error naming the line. Unknown header layout is an error, not a best guess.
- Upload: Wpisy gets "Import z banku". Pick the bank account (or create one), drop the file, see a preview: new,
  already imported (skipped), likely duplicates of existing entries. Confirm imports the rows as 'new'.
- Review queue on Pulpit ("Transakcje z banku do przejrzenia"), per row:
  - Match to an existing entry (manual or shortcut) with the same direction, PLN amount and a date within 3 days.
    Proposed automatically when exactly one candidate exists; the owner confirms.
  - Create an entry (category and scope editable, defaults from the account and from earlier choices for the same
    counterparty).
  - Mark as transfer between own accounts. Proposed when an opposite row with the same amount exists on another
    own account within 3 days. Transfers create no entry, so they do not count twice.
  - Ignore.
- Invoice settlement: an incoming row whose title contains an issued invoice number and whose amount is not more than
  the remaining amount is proposed as that invoice's payment (existing payment path, newTransaction off the bank row).
  Never automatic.
- Bulk actions: accept all proposed matches, create all with a chosen category.

## Phase B: Enable Banking sync

- Enable Banking restricted production mode: own accounts, non-commercial use, no contract
  (https://enablebanking.com/docs/api/linked-accounts/). The app id and private key come from env and are never stored
  in the database or logs.
- Settings, "Połącz bank": choose the bank, redirect to Enable Banking and the bank for consent, callback to
  `INOUT_PUBLIC_ORIGIN`, which is fine on the tailnet because the browser follows it.
- The worker fetches booked transactions for each linked account every few hours into the same bank_transactions
  table, with the provider's transaction id as external_id. Same review queue.
- Consent expiry is shown in Settings and on Pulpit before it lapses; an expired consent stops sync loudly.
- Which of the three banks Enable Banking covers must be checked against its ASPSP list before building Phase B.

## Anti-goals

- No automatic categorisation by AI in this work.
- No payments initiation (PIS).
- Nothing is created in the ledger without the owner confirming it, apart from bulk actions the owner starts.
