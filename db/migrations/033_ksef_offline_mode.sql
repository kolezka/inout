-- A declaration on the send request, not the mode ultimately assigned by KSeF.
-- Older automatic submissions always sent false, including work still in flight.
alter table ksef_submissions add column offline_mode boolean not null default false;
