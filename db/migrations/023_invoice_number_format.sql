-- The template and reset that produced an invoice's number, frozen at issue. The issued edit checks a new
-- issue date against these, not against the series as the owner may have changed it since.
alter table invoices add column number_format text, add column number_reset text check (number_reset in ('yearly', 'monthly', 'never'));

-- Until 019 every number came from <prefix>/<n>/<year> or <prefix>/<n>/<month>/<year>; 019 and this
-- migration ship together, so the series prefix and reset still describe every issued app number.
alter table invoices disable trigger invoices_frozen;
update invoices i set
  number_format = case when s.reset = 'monthly' then s.prefix || '/{NR}/{MM}/{RRRR}' else s.prefix || '/{NR}/{RRRR}' end,
  number_reset = case when s.reset = 'monthly' then 'monthly' else 'yearly' end
from numbering_series s
where s.id = i.series_id and i.status = 'issued' and i.origin = 'app';
alter table invoices enable trigger invoices_frozen;

alter table invoices add constraint invoices_number_format_issued
  check (status = 'draft' or origin = 'imported' or (number_format is not null and number_reset is not null));

create or replace function invoices_guard_frozen() returns trigger language plpgsql as $$
begin
  if old.status = 'issued' then
    if tg_op = 'UPDATE' and coalesce(current_setting('inout.invoice_reedit', true), '') = old.id::text and old.origin <> 'imported'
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
