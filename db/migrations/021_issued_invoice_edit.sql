-- The one exception to the freeze: editing an issued invoice not yet sent to KSeF. Only that edit sets
-- inout.invoice_reedit, transaction-local. Even then deletes stay forbidden and the identity of the
-- invoice (status, number, kind, series, environment, origin, corrected invoice, seller) cannot change.
create or replace function invoices_guard_frozen() returns trigger language plpgsql as $$
begin
  if old.status = 'issued' then
    if tg_op = 'UPDATE' and coalesce(current_setting('inout.invoice_reedit', true), '') = 'on' and old.origin <> 'imported'
       and new.status = 'issued' and new.number = old.number and new.kind = old.kind
       and new.series_id = old.series_id and new.environment = old.environment and new.origin = old.origin
       and new.corrected_invoice_id is not distinct from old.corrected_invoice_id
       and new.seller_snapshot = old.seller_snapshot and new.issued_at = old.issued_at then
      return new;
    end if;
    raise exception 'invoice % is issued and frozen', old.id using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;

-- coalesce: an unset setting reads as null, and "not (null and ...)" would let the write through.
create or replace function invoice_lines_guard_frozen() returns trigger language plpgsql as $$
declare
  s text;
  o text;
begin
  select status, origin into s, o from invoices where id = coalesce(new.invoice_id, old.invoice_id);
  if s = 'issued' and not (coalesce(current_setting('inout.invoice_reedit', true), '') = 'on' and o <> 'imported') then
    raise exception 'lines of an issued invoice are frozen' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;

alter table invoice_events drop constraint invoice_events_kind_check;
alter table invoice_events add constraint invoice_events_kind_check check (kind in (
  'created', 'issued', 'edited', 'duplicated', 'ksef_sent', 'ksef_accepted', 'ksef_rejected', 'pdf_downloaded', 'html_downloaded',
  'payment_added', 'payment_removed', 'share_enabled', 'share_disabled', 'attachment_added', 'attachment_removed'));
