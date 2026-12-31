-- A manual receipt is terminal evidence, not a send request. Existing worker submissions stay automatic.
alter table ksef_submissions
  add column delivery_method text not null default 'automatic' check (delivery_method in ('automatic', 'manual')),
  add column manual_submitted_at timestamptz,
  add constraint ksef_manual_receipt check (delivery_method <> 'manual' or (
    state = 'accepted' and ksef_number is not null and session_reference is not null and cancelled_at is null
    and upo_xml is not null and upo_sha256 is not null and accepted_at is not null and manual_submitted_at is not null
  ));

-- Enforce this across invoices and both delivery paths, including concurrent confirmations.
create unique index ksef_accepted_number on ksef_submissions (environment, replace(ksef_number, '-', '')) where state = 'accepted';
