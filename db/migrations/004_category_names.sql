-- Category names must be unique per direction among active categories, case-insensitive.
-- Archived categories keep their name so a restore can be refused instead of silently duplicated.

-- Existing duplicates (only possible through the API before this migration) get their code appended,
-- oldest first keeps the plain name, so the index below can be built on any existing database.
update categories c set name = left(c.name, 60 - length(c.code) - 3) || ' (' || c.code || ')'
from (
  select id, row_number() over (partition by direction, lower(name) order by created_at, id) as n
  from categories where archived_at is null
) d
where d.id = c.id and d.n > 1;

create unique index categories_active_name on categories (direction, lower(name)) where archived_at is null;
