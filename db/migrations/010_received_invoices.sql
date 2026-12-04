-- Received (cost) invoices: the uploaded file, what was read from it and the owner's reviewed values.
-- They are costs to pay, not ledger entries: the payment itself usually arrives as a card or transfer entry.

create table received_invoices (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'processing' check (status in ('processing', 'review', 'accepted')),
  file_name text not null check (length(file_name) between 1 and 200),
  file_mime text not null check (file_mime in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')),
  file_size integer not null check (file_size > 0 and file_size <= 20971520),
  file_sha256 text not null unique,
  file_data bytea not null,
  -- What extraction returned after server-side checks: per-field value, confidence and reason.
  extraction jsonb,
  extraction_error text check (extraction_error in ('ai_disabled', 'ai_limit', 'ai_unavailable', 'no_text', 'interrupted')),
  extracted_at timestamptz,
  supplier_name text check (length(supplier_name) <= 256),
  supplier_tax_id text check (length(supplier_tax_id) <= 60),
  supplier_country text check (supplier_country ~ '^[A-Z]{2}$'),
  number text check (length(number) <= 100),
  issue_date date,
  due_date date,
  currency text not null default 'PLN' check (currency in ('PLN', 'EUR', 'USD')),
  net_minor bigint check (net_minor >= 0),
  vat_minor bigint check (vat_minor >= 0),
  gross_minor bigint check (gross_minor >= 0),
  lines jsonb not null default '[]'::jsonb check (jsonb_typeof(lines) = 'array'),
  bank_account text check (length(bank_account) <= 40),
  category_id uuid references categories(id),
  scope text not null default 'business' check (scope in ('personal', 'business')),
  paid_on date,
  accepted_at timestamptz,
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint received_accepted_complete check (
    status <> 'accepted' or (supplier_name is not null and number is not null and issue_date is not null and gross_minor > 0)
  )
);

create index received_invoices_created on received_invoices (created_at desc);
create index received_invoices_supplier on received_invoices (supplier_tax_id) where status = 'accepted';

alter table ai_requests drop constraint ai_requests_kind_check;
alter table ai_requests add constraint ai_requests_kind_check check (kind in ('explain', 'chat', 'extract'));
