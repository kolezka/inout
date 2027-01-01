-- A one-time local repair does not count as a send attempt. Keep the superseded documents out
-- of the public attempts feed. The receipt also prevents future restores from resuming this job.
create table correction_fx_repairs (
  submission_id uuid primary key references ksef_submissions(id),
  at timestamptz not null default now(),
  source text not null,
  invoice_version integer not null,
  not_sent boolean not null check (not_sent),
  previous_rate numeric(12, 6) not null,
  previous_table_no text not null,
  previous_fx_date date not null,
  previous_buyer_accounts_for_tax boolean,
  previous_xml text not null,
  previous_xml_sha256_b64 text not null,
  previous_document_html text not null,
  previous_document_sha256 text not null,
  original_rate numeric(12, 6) not null,
  original_table_no text not null,
  original_fx_date date not null,
  buyer_accounts_for_tax boolean,
  xml_sha256_b64 text not null,
  document_sha256 text not null
);
