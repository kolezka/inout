-- Foreign and EU buyers, USD invoices, document language. Design: docs/design/foreign-invoices.md.
-- Existing rows become domestic Polish buyers, PLN, Polish documents; nothing issued changes.

alter table buyers add column kind text not null default 'domestic' check (kind in ('domestic', 'eu', 'foreign'));
alter table buyers add column tax_id text not null default '' check (length(tax_id) <= 50);
alter table buyers add column language text not null default 'pl' check (language in ('pl', 'en'));
update buyers set tax_id = nip;
alter table buyers alter column nip drop not null;
alter table buyers drop constraint buyers_nip_check;
alter table buyers drop constraint buyers_country_code_check;
alter table buyers add constraint buyers_country_code_format check (country_code ~ '^[A-Z]{2}$');
alter table buyers add constraint buyers_kind_ids check (
  case kind
    when 'domestic' then country_code = 'PL' and nip ~ '^\d{10}$' and tax_id = nip
    when 'eu' then country_code <> 'PL' and nip is null and tax_id ~ '^[0-9A-Z+*]{1,12}$'
    else country_code <> 'PL' and nip is null
  end);

alter table invoices drop constraint invoices_currency_check;
alter table invoices add constraint invoices_currency_check check (currency in ('PLN', 'USD'));
alter table invoices add column language text not null default 'pl' check (language in ('pl', 'en'));
-- Informational NBP mid rate (table A, last business day before the sale date), frozen at issue.
alter table invoices add column fx_rate numeric(12, 6) check (fx_rate > 0);
alter table invoices add column fx_table_no text;
alter table invoices add column fx_date date;
alter table invoices add constraint invoices_fx_only_foreign check (currency <> 'PLN' or fx_rate is null);

-- Amount of the invoice settled by this payment, in the invoice currency. Equal to amount_minor for PLN.
alter table invoice_payments add column settled_minor bigint check (settled_minor > 0);
update invoice_payments set settled_minor = amount_minor;
alter table invoice_payments alter column settled_minor set not null;

-- Defaults per language; none for a language means its built-in template.
alter table invoice_templates add column language text not null default 'pl' check (language in ('pl', 'en'));
drop index invoice_templates_one_default;
create unique index invoice_templates_one_default on invoice_templates (language) where is_default;
