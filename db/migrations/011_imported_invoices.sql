-- Sales invoices issued outside the app (other software, historical) are uploaded and reviewed like
-- received ones. Accepting one creates a frozen receivable in invoices with origin 'imported':
-- no numbering series, no document of our own, never sent to KSeF and never corrected from the app.

alter table received_invoices add column direction text not null default 'received' check (direction in ('received', 'issued'));
-- For direction 'issued' the supplier_* columns hold the buyer (nabywca) read from the document.
comment on column received_invoices.supplier_name is 'Supplier for received uploads; buyer for direction = issued.';
alter table received_invoices add column party_address text check (length(party_address) <= 512);
alter table received_invoices add column sale_date date;
-- Set when an issued upload is accepted: the receivable it became.
alter table received_invoices add column invoice_id uuid unique references invoices(id);
alter table received_invoices add constraint received_invoice_only_issued check (direction = 'issued' or invoice_id is null);
create index received_invoices_direction_created on received_invoices (direction, created_at desc);

alter table invoices add column origin text not null default 'app' check (origin in ('app', 'imported'));
alter table invoices alter column series_id drop not null;
alter table invoices add constraint invoices_origin_series check ((origin = 'app') = (series_id is not null));
alter table invoices add constraint invoices_imported_vat check (origin = 'app' or kind = 'vat');
-- EUR only reaches invoices through import; drafts made in the app stay PLN or USD (checked in code).
alter table invoices drop constraint invoices_currency_check;
alter table invoices add constraint invoices_currency_check check (currency in ('PLN', 'USD', 'EUR'));
