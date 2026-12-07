-- Seller bank details and signatory printed on invoices, plus split payment and sale kind per invoice.
alter table seller_profile add column bank_name text not null default '';
alter table seller_profile add column swift text not null default '';
alter table seller_profile add column signatory_name text not null default '';
alter table invoices add column split_payment boolean not null default false;
alter table invoices add column sale_kind text not null default 'service' check (sale_kind in ('service', 'goods'));
