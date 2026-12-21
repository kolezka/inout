-- Null means the default: invoices outside production carry the test-environment banner.
-- Read at issue and preview time only; documents already issued keep their stored HTML.
alter table app_settings add column invoice_test_marking boolean;
