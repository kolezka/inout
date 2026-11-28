-- Sales invoices are receivables. They never create cash movements by themselves;
-- cash enters the ledger only through income transactions linked via invoice_payments.

create table seller_profile (
  id smallint primary key default 1 check (id = 1),
  name text not null,
  nip text not null check (nip ~ '^\d{10}$'),
  address_line1 text not null,
  address_line2 text not null default '',
  country_code text not null default 'PL' check (country_code = 'PL'),
  bank_account text not null default '',
  email text not null default '',
  -- 'vat' = active VAT payer; 'exempt' = podmiotowo zwolniony (art. 113), needs exemption_basis
  vat_status text not null check (vat_status in ('vat', 'exempt')),
  exemption_basis text not null default '',
  -- Real issuance stays off until the owner confirms the profile.
  confirmed_at timestamptz,
  updated_at timestamptz not null default now()
);

create table buyers (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 256),
  nip text not null check (nip ~ '^\d{10}$'),
  address_line1 text not null,
  address_line2 text not null default '',
  country_code text not null default 'PL' check (country_code = 'PL'),
  email text not null default '',
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table numbering_series (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  prefix text not null check (prefix ~ '^[A-Za-z0-9/_-]{1,16}$'),
  reset text not null check (reset in ('yearly', 'monthly')),
  kind text not null check (kind in ('vat', 'correction')),
  environment text not null check (environment in ('test', 'demo', 'prod'))
);

create table numbering_counters (
  series_id uuid not null references numbering_series(id),
  period text not null,
  last_value integer not null,
  primary key (series_id, period)
);

create table invoices (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('vat', 'correction')),
  status text not null default 'draft' check (status in ('draft', 'issued')),
  environment text not null check (environment in ('test', 'demo', 'prod')),
  series_id uuid not null references numbering_series(id),
  number text,
  buyer_id uuid not null references buyers(id),
  corrected_invoice_id uuid references invoices(id),
  correction_reason text,
  issue_date date not null,
  sale_date date not null,
  due_date date not null,
  place_of_issue text not null default '',
  currency text not null default 'PLN' check (currency = 'PLN'),
  payment_method text not null default 'transfer' check (payment_method in ('transfer', 'cash', 'card')),
  notes text not null default '' check (length(notes) <= 1000),
  -- Frozen at issue. Draft rows keep these null.
  seller_snapshot jsonb,
  buyer_snapshot jsonb,
  totals_snapshot jsonb,
  amount_due_minor bigint,
  document_html text,
  document_sha256 text,
  issued_at timestamptz,
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (due_date >= issue_date),
  check ((kind = 'correction') = (corrected_invoice_id is not null)),
  check (status = 'draft' or (number is not null and seller_snapshot is not null and buyer_snapshot is not null
                              and totals_snapshot is not null and amount_due_minor is not null and document_sha256 is not null))
);
create unique index invoices_number_unique on invoices (environment, number) where number is not null;

create table invoice_lines (
  invoice_id uuid not null references invoices(id) on delete cascade,
  position integer not null,
  name text not null,
  unit text not null,
  quantity numeric(20, 6) not null check (quantity > 0),
  unit_net_price numeric(24, 8) not null check (unit_net_price >= 0),
  vat_rate text not null,
  net_minor bigint not null,
  primary key (invoice_id, position)
);

create table invoice_payments (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references invoices(id),
  transaction_id uuid not null references transactions(id),
  amount_minor bigint not null check (amount_minor > 0),
  created_at timestamptz not null default now(),
  unique (invoice_id, transaction_id)
);
create index invoice_payments_tx on invoice_payments (transaction_id);

-- Freeze issued invoices at the database level, not only in application code.
create function invoices_guard_frozen() returns trigger language plpgsql as $$
begin
  if old.status = 'issued' then
    raise exception 'invoice % is issued and frozen', old.id using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger invoices_frozen before update or delete on invoices
  for each row execute function invoices_guard_frozen();

create function invoice_lines_guard_frozen() returns trigger language plpgsql as $$
declare s text;
begin
  select status into s from invoices where id = coalesce(new.invoice_id, old.invoice_id);
  if s = 'issued' then
    raise exception 'lines of an issued invoice are frozen' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;
create trigger invoice_lines_frozen before insert or update or delete on invoice_lines
  for each row execute function invoice_lines_guard_frozen();

insert into numbering_series (code, prefix, reset, kind, environment) values
  ('FV-TEST', 'TEST-FV', 'yearly', 'vat', 'test'),
  ('KOR-TEST', 'TEST-KOR', 'yearly', 'correction', 'test'),
  ('FV', 'FV', 'yearly', 'vat', 'prod'),
  ('KOR', 'KOR', 'yearly', 'correction', 'prod');
