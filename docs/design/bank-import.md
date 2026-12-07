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

Coverage (checked on the Enable Banking market pages): Bank Millennium (PL, redirect flow), Revolut (listed under LT;
credit cards only with consent given in the mobile app), Wise (listed under BE; full history only within 90 days of
a new consent, later only the last 3 months).

### What the API reference says

Source: https://enablebanking.com/docs/api/reference/ (read 2026-12-07). Anchors in brackets.

- Auth [#jwt-format-and-signature]: every call sends `Authorization: Bearer <JWT>`. Header `"typ": "JWT"`,
  `"alg": "RS256"` ("only RS256 is supported"), `"kid": "<application_id>"`. Body `"iss": "enablebanking.com"`,
  `"aud": "api.enablebanking.com"`, `"iat"`, `"exp"`. "Maximum allowed time-to-live for token is 86400 seconds".
  Base URL `https://api.enablebanking.com` (from the example requests).
- ASPSP list [#get-list-of-aspsps]: `GET /aspsps` with optional `country`, `psu_type`, `service`, `payment_type`.
  Each ASPSP has `name`, `country`, `psu_types`, `maximum_consent_validity` (seconds) and `beta`.
- Start [#start-user-authorization]: `POST /auth` with `access.valid_until` (date-time, required), `aspsp {name,
  country}`, `state` ("Same string will be returned in query parameter when redirecting"), `redirect_url`, optional
  `psu_type`. Answers `url`, `authorization_id`.
- Callback [#account-information-flow]: the browser comes back to `redirect_url` with `code`, `state`, or `error` and
  `error_description` (`access_denied` when the user cancels).
- Session [#authorize-user-session]: `POST /sessions {code}` answers `session_id`, `accounts` (AccountResource),
  `aspsp`, `psu_type`, `access` (with `valid_until`). "Some of the information returned in that call is shown only
  once."
- Account [#accountresource]: `uid` is used for balances and transactions and "is valid only until the session to
  which the account belongs is in the AUTHORIZED status". `identification_hash` "can be used for matching accounts
  between multiple sessions". Also `account_id.iban`, `name`, `currency`.
- Transactions [#get-account-transactions]: `GET /accounts/{account_id}/transactions` with `date_from`, `date_to`
  (inclusive, UTC), `continuation_key`, `transaction_status`, `strategy`. Answer `transactions` plus
  `continuation_key`, "Null if there are no more pages. Only valid in current session."
- Transaction [#transaction]: `entry_reference` (optional) is "unique and immutable for accounts with the same
  identification hashes" but "not globally unique". `transaction_amount {currency, amount}` with the amount as a
  decimal string with a dot. `credit_debit_indicator` CRDT or DBIT. `status` from TransactionStatus (BOOK, PDNG and
  others). `booking_date`, `value_date`, `transaction_date` are all optional. `creditor`, `debtor` (`name`),
  `creditor_account`, `debtor_account`, `remittance_information` (array of strings). `transaction_id` "can not be used
  to uniquely identify transactions".
- Errors [#errorresponse]: `{message, code, error, detail}`; ErrorCode includes `EXPIRED_SESSION`, `REVOKED_SESSION`,
  `CLOSED_SESSION`, `WRONG_CONTINUATION_KEY`.
- Restricted mode (https://enablebanking.com/docs/api/linked-accounts/): a production app becomes active once own
  accounts are linked in the Control Panel; it "can only fetch data from accounts linked to the application", and
  access still has to be authorized through the API.

Not confirmed by the docs, so handled defensively:
- Whether `transaction_amount.amount` is ever negative. The sign is taken from `credit_debit_indicator` and the
  absolute value of the amount.
- Whether `entry_reference` equals the id in a bank's CSV or MT940 export. The sync uses it as the row's id
  unchanged, so an equal id deduplicates against a file import; a different one does not.
- Which ErrorCode Enable Banking sends once consent has lapsed on the bank side. The three session codes above are
  treated as "reconnect needed"; any other error is shown as a provider error and the sync can be retried.

### Design

- Config only from env: `ENABLE_BANKING_APP_ID` plus `ENABLE_BANKING_PRIVATE_KEY` (PEM) or
  `ENABLE_BANKING_PRIVATE_KEY_PATH`. Half a config fails at start; none means the feature reports "not configured".
  The key and the JWTs are never logged or stored.
- Connect: Wpisy, Import z banku, "Połącz bank". The API stores a pending connection with the SHA-256 of a random
  `state`, valid 30 minutes, and returns the bank's URL. `redirect_url` is `INOUT_PUBLIC_ORIGIN/bank/callback`, which
  serves the web app. The session cookie is SameSite=Strict, so it is missing on the cross-site return; the web app
  posts `code` and `state` to the API with the cookie instead of the API taking a cookieless callback. Unknown,
  expired or reused state is rejected.
- Accounts are attached by `identification_hash`, then by IBAN and currency; otherwise a bank account is created.
- Sync reads booked rows (`transaction_status=BOOK`, and anything else is skipped) from the last synced day minus 5
  days, or 90 days back on the first run, follows `continuation_key`, and feeds the rows into the file import
  pipeline: dedup on `entry_reference`, else hash and ordinal, NBP conversion, proposals and the review queue.
- Lapsed consent (`valid_until` passed or a session error) sets the connection to "reconnect needed" and the sync
  answers 409, never an empty success.
- Trigger: the "Synchronizuj" button, and the existing worker loop syncs due connections every 6 hours.

## Anti-goals

- No automatic categorisation by AI in this work.
- No payments initiation (PIS).
- Nothing is created in the ledger without the owner confirming it, apart from bulk actions the owner starts.
