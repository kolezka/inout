-- No default or backfill: the old automatic annotation was not an owner's decision.
-- The invoice freeze protects this value along with the document and totals.
alter table invoices add column buyer_accounts_for_tax boolean;
-- A separate, audited confirmation can release a frozen XML without editing the invoice.
alter table ksef_submissions add column reviewed_buyer_tax boolean;
alter table jobs add column buyer_tax_blocked_at timestamptz;
