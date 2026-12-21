-- Deleting an issued invoice hides it instead of removing it: the number stays taken, the KSeF evidence and the
-- retention copy stay, and the owner can restore it. Drafts are still deleted for real.
alter table invoices add column deleted_at timestamptz;
alter table invoices add constraint invoices_deleted_issued check (deleted_at is null or status = 'issued');

-- A queued submission of a deleted invoice that the worker has not claimed. The claim checks this column on the
-- submission row itself, so a claim blocked on the delete's row lock sees it when it re-reads the row.
alter table ksef_submissions add column cancelled_at timestamptz;

-- Second exception to the freeze: an update whose only change is deleted_at (delete or restore). The re-edit
-- bypass stays as in 023, and it can neither touch deleted_at nor open a deleted invoice.
create or replace function invoices_guard_frozen() returns trigger language plpgsql as $$
begin
  if old.status = 'issued' then
    if tg_op = 'UPDATE' and new.deleted_at is distinct from old.deleted_at
       and (to_jsonb(new) - 'deleted_at') = (to_jsonb(old) - 'deleted_at') then
      return new;
    end if;
    if tg_op = 'UPDATE' and coalesce(current_setting('inout.invoice_reedit', true), '') = old.id::text and old.origin <> 'imported'
       and old.deleted_at is null and new.deleted_at is null
       and new.id = old.id and new.status = 'issued' and new.number = old.number and new.kind = old.kind
       and new.series_id = old.series_id and new.environment = old.environment and new.origin = old.origin
       and new.corrected_invoice_id is not distinct from old.corrected_invoice_id
       and new.seller_snapshot = old.seller_snapshot and new.issued_at = old.issued_at
       and new.number_format = old.number_format and new.number_reset = old.number_reset then
      return new;
    end if;
    raise exception 'invoice % is issued and frozen', old.id using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;

alter table invoice_events drop constraint invoice_events_kind_check;
alter table invoice_events add constraint invoice_events_kind_check check (kind in (
  'created', 'issued', 'edited', 'duplicated', 'ksef_sent', 'ksef_accepted', 'ksef_rejected', 'pdf_downloaded', 'html_downloaded',
  'payment_added', 'payment_removed', 'share_enabled', 'share_disabled', 'attachment_added', 'attachment_removed', 'deleted', 'restored'));
