-- No backfill: neither a description nor a seller's current settings establish a past agreement.
-- For this service type the agreed period ends on sale_date. These inputs freeze with the document.
alter table invoices
  add column service_from date,
  add column income_method text,
  add column vat_fx_method text,
  add constraint invoice_service_period check (
    (service_from is null and income_method is null and vat_fx_method is null) or
    (service_from is not null and income_method is not null and vat_fx_method is not null
      and kind = 'vat' and origin = 'app' and sale_kind = 'service' and currency = 'USD'
      and service_from <= sale_date and sale_date < service_from + interval '1 year'
      and income_method in ('accrual', 'cash', 'unknown')
      and (vat_fx_method = 'nbp' or (vat_fx_method = 'income' and income_method = 'accrual')))
  );

-- Filling in a missing NBP table is not an edit of an issued invoice or of its submission.
create table invoice_income_fx (
  invoice_id uuid primary key references invoices(id) on delete cascade,
  income_date date not null,
  rate numeric(12, 6) not null check (rate > 0),
  table_no text not null check (length(table_no) between 1 and 40),
  table_date date not null check (table_date < income_date),
  recorded_at timestamptz not null default now()
);

-- A rolled-back writer ignores both methods. Refuse its draft/issued edits and issue, not delete/restore.
create function guard_periodic_writer() returns trigger language plpgsql as $$
begin
  if current_setting('inout.periodic_invoice', true) is distinct from old.id::text then
    raise exception 'Invoice % requires a period-aware writer', old.id;
  end if;
  return new;
end $$;
create trigger guard_periodic_writer before update of issue_date, sale_date, status, fx_rate on invoices
  for each row when (old.service_from is not null and new.service_from is not null)
  execute function guard_periodic_writer();
