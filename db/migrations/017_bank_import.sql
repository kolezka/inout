-- Bank file import (docs/design/bank-import.md, Phase A). Bank rows live apart from the PLN-only ledger;
-- a confirmed row links to the entry it matched or created.

create table bank_accounts (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 80),
  provider text not null check (provider in ('revolut', 'wise', 'millennium', 'other')),
  iban text check (iban ~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}$'),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  scope text not null default 'personal' check (scope in ('personal', 'business')),
  archived_at timestamptz,
  created_at timestamptz not null default now()
);

create table bank_transactions (
  id uuid primary key default gen_random_uuid(),
  bank_account_id uuid not null references bank_accounts(id),
  external_id text not null check (length(external_id) between 1 and 200),
  booked_on date not null,
  amount_minor bigint not null check (amount_minor <> 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  counterparty text not null default '' check (length(counterparty) <= 200),
  title text not null default '' check (length(title) <= 500),
  raw jsonb not null,
  -- Signed PLN; null for a foreign row whose NBP rate could not be fetched (status_reason says why).
  pln_minor bigint check (pln_minor <> 0),
  fx_rate text,
  fx_table text,
  fx_date date,
  status text not null default 'new' check (status in ('new', 'matched', 'created', 'ignored', 'transfer')),
  status_reason text,
  transaction_id uuid references transactions(id),
  transfer_peer_id uuid references bank_transactions(id),
  version integer not null default 1,
  imported_at timestamptz not null default now(),
  unique (bank_account_id, external_id),
  check ((status in ('matched', 'created')) = (transaction_id is not null)),
  check (currency <> 'PLN' or pln_minor = amount_minor)
);
-- One bank row per ledger entry, so an entry cannot be matched twice.
create unique index bank_transactions_tx on bank_transactions (transaction_id) where transaction_id is not null;
create index bank_transactions_review on bank_transactions (booked_on) where status = 'new';

alter table transactions drop constraint transactions_source_check;
alter table transactions add constraint transactions_source_check check (source in ('manual', 'shortcut', 'invoice_payment', 'bank'));
