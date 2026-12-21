-- The edit bypass names the one invoice it opens: inout.invoice_reedit must equal the row's invoice id.
create or replace function invoices_guard_frozen() returns trigger language plpgsql as $$
begin
  if old.status = 'issued' then
    if tg_op = 'UPDATE' and coalesce(current_setting('inout.invoice_reedit', true), '') = old.id::text and old.origin <> 'imported'
       and new.id = old.id and new.status = 'issued' and new.number = old.number and new.kind = old.kind
       and new.series_id = old.series_id and new.environment = old.environment and new.origin = old.origin
       and new.corrected_invoice_id is not distinct from old.corrected_invoice_id
       and new.seller_snapshot = old.seller_snapshot and new.issued_at = old.issued_at then
      return new;
    end if;
    raise exception 'invoice % is issued and frozen', old.id using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;

-- An unset setting reads as null; coalesce keeps "not (null and ...)" from letting the write through.
create or replace function invoice_lines_guard_frozen() returns trigger language plpgsql as $$
declare
  s text;
  o text;
begin
  if tg_op = 'UPDATE' and new.invoice_id <> old.invoice_id then
    raise exception 'lines cannot move between invoices' using errcode = 'P0001';
  end if;
  select status, origin into s, o from invoices where id = coalesce(new.invoice_id, old.invoice_id);
  if s = 'issued' and not (coalesce(current_setting('inout.invoice_reedit', true), '') = coalesce(new.invoice_id, old.invoice_id)::text and o <> 'imported') then
    raise exception 'lines of an issued invoice are frozen' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;
