-- A documented owner decision is not a rejection reported by KSeF. No backfill.
alter table ksef_submissions drop constraint ksef_submissions_state_check,
  add constraint ksef_submissions_state_check check (state in
    ('queued', 'submitted', 'accepted', 'rejected', 'needs_reconciliation', 'closed_unaccepted')),
  add constraint ksef_closed_unaccepted check (state <> 'closed_unaccepted' or (
    session_reference is not null and invoice_reference is null and cancelled_at is null
    and status_code is null and ksef_number is null and accepted_at is null and upo_xml is null and upo_sha256 is null
  ));

-- Keep a stale worker or a previous API binary from undoing recovery. In particular older
-- restore handlers clear cancelled_at unconditionally. Only the explicit send route opts in.
create function guard_recovered_delivery() returns trigger language plpgsql as $$
begin
  if old.state = 'closed_unaccepted' then
    raise exception 'A delivery closed without acceptance cannot be resumed';
  end if;
  if old.cancelled_at is not null and new.cancelled_at is null and new.state = 'queued'
     and current_setting('inout.explicit_resume', true) is distinct from old.id::text
     and exists (select 1 from correction_fx_repairs where submission_id = old.id) then
    raise exception 'A repaired correction requires an explicit send';
  end if;
  return new;
end $$;
create trigger guard_recovered_delivery before update on ksef_submissions
  for each row when (old.state = 'closed_unaccepted' or old.cancelled_at is not null)
  execute function guard_recovered_delivery();
