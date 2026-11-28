-- Single owner, sessions, devices, ledger.

create table owner (
  id smallint primary key default 1 check (id = 1),
  username text not null,
  password_hash text not null,
  created_at timestamptz not null default now(),
  password_changed_at timestamptz not null default now()
);

create table sessions (
  id uuid primary key default gen_random_uuid(),
  token_hash bytea not null unique,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  user_agent text
);

create table login_attempts (
  id bigserial primary key,
  client_key text not null,
  succeeded boolean not null,
  at timestamptz not null default now()
);
create index login_attempts_recent on login_attempts (client_key, at desc);

-- A logical device survives credential rotation; dedup keys are scoped to it.
create table devices (
  id uuid primary key default gen_random_uuid(),
  label text not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create table device_credentials (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references devices(id),
  token_hash bytea not null unique,
  token_hint text not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  last_used_at timestamptz
);

create table categories (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[a-z][a-z0-9_]{1,31}$'),
  name text not null,
  direction text not null check (direction in ('income', 'expense')),
  archived_at timestamptz,
  created_at timestamptz not null default now()
);

create table transactions (
  id uuid primary key default gen_random_uuid(),
  direction text not null check (direction in ('income', 'expense')),
  amount_minor bigint not null check (amount_minor > 0 and amount_minor <= 10000000000),
  currency text not null default 'PLN' check (currency = 'PLN'),
  occurred_at timestamptz not null,
  source text not null check (source in ('manual', 'shortcut', 'invoice_payment')),
  category_id uuid references categories(id),
  scope text not null default 'personal' check (scope in ('personal', 'business')),
  description text not null default '' check (length(description) <= 500),
  merchant text check (length(merchant) <= 200),
  card_alias text check (length(card_alias) <= 60),
  device_id uuid references devices(id),
  version integer not null default 1,
  voided_at timestamptz,
  void_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index transactions_occurred on transactions (occurred_at) where voided_at is null;

create table transaction_audit (
  id bigserial primary key,
  transaction_id uuid not null references transactions(id),
  action text not null check (action in ('created', 'updated', 'voided')),
  before jsonb,
  after jsonb,
  at timestamptz not null default now()
);
create index transaction_audit_tx on transaction_audit (transaction_id, id);

create table shortcut_events (
  device_id uuid not null references devices(id),
  event_id uuid not null,
  payload_hash text not null,
  transaction_id uuid not null references transactions(id) deferrable initially deferred,
  created_at timestamptz not null default now(),
  primary key (device_id, event_id)
);

insert into categories (code, name, direction) values
  ('food', 'Jedzenie', 'expense'),
  ('transport', 'Transport', 'expense'),
  ('housing', 'Mieszkanie', 'expense'),
  ('utilities', 'Rachunki', 'expense'),
  ('health', 'Zdrowie', 'expense'),
  ('shopping', 'Zakupy', 'expense'),
  ('entertainment', 'Rozrywka', 'expense'),
  ('business_costs', 'Koszty firmowe', 'expense'),
  ('other_expense', 'Inne wydatki', 'expense'),
  ('salary', 'Wynagrodzenie', 'income'),
  ('sales', 'Sprzedaż', 'income'),
  ('other_income', 'Inne przychody', 'income');
