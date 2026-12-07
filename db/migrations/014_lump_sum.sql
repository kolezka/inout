-- Income tax form of the seller and the ryczałt rate per invoice line (not sent to KSeF, not printed by built-in templates).
alter table seller_profile add column income_tax_form text not null default 'none' check (income_tax_form in ('none', 'lump_sum', 'scale', 'linear'));
alter table seller_profile add column lump_sum_rate text check (lump_sum_rate in ('17', '15', '14', '12.5', '12', '10', '8.5', '5.5', '3', '2'));
alter table invoice_lines add column lump_sum_rate text check (lump_sum_rate in ('17', '15', '14', '12.5', '12', '10', '8.5', '5.5', '3', '2'));
