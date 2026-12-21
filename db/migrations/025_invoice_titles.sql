-- Owner-chosen titles printed on one invoice. Null keeps the default: "Faktura VAT" / "Faktura korygująca"
-- (or the document language's) and the invoice number as the transfer title. Display only; FA(3) ignores them.
-- Existing rows stay null, so no stored document changes.
alter table invoices
  add column document_title text check (document_title is null or length(document_title) between 1 and 120),
  add column transfer_title text check (transfer_title is null or length(transfer_title) between 1 and 120);
