-- Category names must be unique per direction among active categories, case-insensitive.
-- Archived categories keep their name so a restore can be refused instead of silently duplicated.

-- Existing duplicates (possible through the API before this migration) are renamed so the index
-- can be built on any live database. The oldest keeps its name; the others get " (code)", and if
-- that still collides, " (#first 8 of id)". Both suffixes keep the name within 60 characters.
do $$
declare
  r record;
  candidate text;
begin
  for r in
    select c.id, c.code, c.name, c.direction from categories c
    join (
      select id, row_number() over (partition by direction, lower(name) order by created_at, code) as n
      from categories where archived_at is null
    ) d on d.id = c.id
    where d.n > 1
    order by c.created_at, c.code
  loop
    candidate := left(r.name, 60 - length(r.code) - 3) || ' (' || r.code || ')';
    if exists (select 1 from categories where archived_at is null and direction = r.direction and lower(name) = lower(candidate) and id <> r.id) then
      candidate := left(r.name, 60 - 11) || ' (#' || left(r.id::text, 8) || ')';
    end if;
    update categories set name = candidate where id = r.id;
  end loop;
end $$;

create unique index categories_active_name on categories (direction, lower(name)) where archived_at is null;
