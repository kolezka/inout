-- Keep confirmed_at production-only, also when rolling back to the previous API.
alter table seller_profile
  add column revision uuid not null default gen_random_uuid(),
  add column test_confirmed_at timestamptz,
  add column demo_confirmed_at timestamptz;

-- No prior UI recorded which version the owner saw. Never inherit a manual stamp.
update seller_profile set confirmed_at = null where confirmed_at is not null;
alter table jobs add column seller_blocked_at timestamptz;

-- A save (including from an older app instance) invalidates all reviews. The three
-- confirmation timestamps themselves are not changes to the data under review.
create function invalidate_seller_review() returns trigger language plpgsql as $$
declare
  stamps text[] := array['confirmed_at', 'test_confirmed_at', 'demo_confirmed_at'];
begin
  if to_jsonb(new) - stamps is distinct from to_jsonb(old) - stamps then
    new.revision := gen_random_uuid();
    new.confirmed_at := null;
    new.test_confirmed_at := null;
    new.demo_confirmed_at := null;
  end if;
  return new;
end $$;
create trigger seller_review_changed before update on seller_profile
  for each row execute function invalidate_seller_review();

-- The original seeds cover TEST and PROD only. Never borrow another environment's series.
insert into numbering_series (code, prefix, reset, kind, environment, format)
select code, prefix, 'yearly', kind, 'demo', prefix || '/{NR}/{RRRR}'
from (values ('FV-DEMO', 'DEMO-FV', 'vat'), ('KOR-DEMO', 'DEMO-KOR', 'correction')) as seed(code, prefix, kind)
where not exists (select 1 from numbering_series s where s.environment = 'demo' and s.kind = seed.kind);
