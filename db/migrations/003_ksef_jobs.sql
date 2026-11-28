-- KSeF delivery is a separate lifecycle from invoice issuance and settlement.

create table ksef_submissions (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null unique references invoices(id),
  environment text not null check (environment in ('test', 'demo', 'prod')),
  state text not null default 'queued'
    check (state in ('queued', 'submitted', 'accepted', 'rejected', 'needs_reconciliation')),
  schema_code text not null,
  xml text not null,
  xml_sha256_b64 text not null,
  session_reference text,
  invoice_reference text,
  ksef_number text,
  status_code integer,
  status_description text,
  upo_xml text,
  upo_sha256 text,
  accepted_at timestamptz,
  last_error text,
  operator_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table ksef_attempts (
  id bigserial primary key,
  submission_id uuid not null references ksef_submissions(id),
  kind text not null check (kind in ('send', 'status', 'upo', 'reconcile', 'operator')),
  outcome text not null,
  detail jsonb not null default '{}'::jsonb,
  at timestamptz not null default now()
);
create index ksef_attempts_sub on ksef_attempts (submission_id, id);

create table jobs (
  id bigserial primary key,
  queue text not null,
  payload jsonb not null,
  dedupe_key text unique,
  state text not null default 'pending' check (state in ('pending', 'running', 'done', 'failed', 'held')),
  attempts integer not null default 0,
  run_at timestamptz not null default now(),
  locked_at timestamptz,
  locked_by text,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index jobs_ready on jobs (queue, run_at) where state = 'pending';

create table ai_requests (
  id bigserial primary key,
  month text not null,
  provider text not null,
  outcome text not null,
  request_sha256 text not null,
  at timestamptz not null default now()
);

create table backup_runs (
  id bigserial primary key,
  file_name text not null,
  sha256 text not null,
  bytes bigint not null,
  verified boolean not null default false,
  at timestamptz not null default now()
);
