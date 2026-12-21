-- Phase 4 of docs/design/invoice-detail-parity.md: attachments, public link, activity.

create table invoice_attachments (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references invoices(id) on delete cascade,
  file_name text not null,
  file_mime text not null,
  file_size integer not null check (file_size > 0),
  file_data bytea not null,
  created_at timestamptz not null default now()
);
create index invoice_attachments_invoice on invoice_attachments (invoice_id, created_at);

-- A table, not a column on invoices: the freeze trigger rejects any update of an issued invoice,
-- and only issued invoices can be shared. Only the SHA-256 of the token is kept.
create table invoice_shares (
  invoice_id uuid primary key references invoices(id) on delete cascade,
  token_hash bytea not null unique,
  created_at timestamptz not null default now()
);

create table invoice_events (
  id bigint generated always as identity primary key,
  invoice_id uuid not null references invoices(id) on delete cascade,
  kind text not null check (kind in (
    'created', 'issued', 'duplicated', 'ksef_sent', 'ksef_accepted', 'ksef_rejected', 'pdf_downloaded', 'html_downloaded',
    'payment_added', 'payment_removed', 'share_enabled', 'share_disabled', 'attachment_added', 'attachment_removed')),
  source text not null check (source in ('web', 'api', 'worker')),
  at timestamptz not null default clock_timestamp()
);
create index invoice_events_invoice_at on invoice_events (invoice_id, at desc);
