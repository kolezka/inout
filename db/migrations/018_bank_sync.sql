-- Enable Banking sync (docs/design/bank-import.md, Phase B). Only a hash of the OAuth state is stored, and no keys.

create table bank_connections (
  id uuid primary key default gen_random_uuid(),
  aspsp_name text not null check (length(aspsp_name) between 1 and 200),
  aspsp_country text not null check (aspsp_country ~ '^[A-Z]{2}$'),
  psu_type text not null default 'personal' check (psu_type in ('personal', 'business')),
  status text not null default 'pending' check (status in ('pending', 'active', 'reconnect_needed', 'failed')),
  state_hash text unique check (state_hash ~ '^[0-9a-f]{64}$'),
  state_expires_at timestamptz,
  session_id text unique,
  valid_until timestamptz,
  last_sync_at timestamptz,
  last_sync_error text check (length(last_sync_error) <= 500),
  created_at timestamptz not null default now(),
  check ((status = 'pending') = (state_hash is not null)),
  check (status not in ('active', 'reconnect_needed') or (session_id is not null and valid_until is not null))
);

alter table bank_accounts
  add column connection_id uuid references bank_connections(id),
  add column provider_account_uid text,
  add column identification_hash text,
  -- Last day fetched in full; the next sync starts a few days earlier to catch late bookings.
  add column synced_through date;
create unique index bank_accounts_identification on bank_accounts (identification_hash) where identification_hash is not null;
