-- A BEFORE DELETE row trigger that returns NEW (null on delete) silently skips the delete,
-- so drafts could never be deleted. Same guard, returning the row that applies to the operation.
create or replace function invoices_guard_frozen() returns trigger language plpgsql as $$
begin
  if old.status = 'issued' then
    raise exception 'invoice % is issued and frozen', old.id using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;
