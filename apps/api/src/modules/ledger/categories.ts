import type { Db } from "../../db.ts";
import { fail } from "../../../../../packages/contracts/src/index.ts";
import { BUILTIN_CATEGORY_CODES, categoryCodeBase } from "../../../../../packages/domain/src/categories.ts";

type Tx = any;

export interface ApiCategory {
  id: string;
  code: string;
  name: string;
  direction: "income" | "expense";
  builtin: boolean;
  archivedAt: string | null;
  usageCount: number;
}

const toApi = (r: any): ApiCategory => ({
  id: r.id,
  code: r.code,
  name: r.name,
  direction: r.direction,
  builtin: BUILTIN_CATEGORY_CODES.has(r.code),
  archivedAt: r.archived_at ? new Date(r.archived_at).toISOString() : null,
  usageCount: Number(r.usage_count ?? 0),
});

const isUnique = (e: any) => e?.errno === "23505" || /unique/i.test(String(e?.message));
const nameTaken = () => fail("conflict", "An active category with this name already exists", 409, { field: "name" });

async function usage(tx: Tx, id: string): Promise<number> {
  const [u] = await tx`select count(*)::int as n from transactions where category_id = ${id} and voided_at is null`;
  return u.n;
}

async function one(tx: Tx, id: string) {
  const [r] = await tx`
    select c.*, (select count(*) from transactions t where t.category_id = c.id and t.voided_at is null)::int as usage_count
    from categories c where c.id = ${id}`;
  if (!r) throw fail("not_found", "Category not found", 404);
  return r;
}

export async function listCategories(db: Db, includeArchived: boolean): Promise<ApiCategory[]> {
  const rows = await db`
    select c.*, coalesce(u.n, 0)::int as usage_count
    from categories c
    left join (select category_id, count(*) as n from transactions where voided_at is null group by category_id) u on u.category_id = c.id
    where ${includeArchived} or c.archived_at is null
    order by c.archived_at nulls first, c.direction, c.name`;
  return rows.map(toApi);
}

async function freeCode(tx: Tx, name: string): Promise<string> {
  const base = categoryCodeBase(name);
  const taken = new Set((await tx`select code from categories where code = ${base} or code like ${`${base}\\_%`}`).map((r: any) => r.code));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i++) if (!taken.has(`${base}_${i}`)) return `${base}_${i}`;
  throw fail("conflict", "Too many categories with a similar name", 409, { field: "name" });
}

export async function createCategory(db: Db, input: { name: string; direction: "income" | "expense"; code?: string }): Promise<ApiCategory> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.begin(async (tx: Tx) => {
        // Name first, so a taken name is reported as such even when the code is also taken.
        const [dup] = await tx`select 1 from categories where direction = ${input.direction} and lower(name) = lower(${input.name}) and archived_at is null`;
        if (dup) throw nameTaken();
        const code = input.code ?? (await freeCode(tx, input.name));
        const [row] = await tx`insert into categories (code, name, direction) values (${code}, ${input.name}, ${input.direction}) returning *`;
        return toApi(row);
      });
    } catch (e: any) {
      if (!isUnique(e)) throw e;
      if (e.constraint !== "categories_code_key") throw nameTaken();
      if (input.code) throw fail("conflict", "Category code already exists", 409, { field: "code" });
      // Another request took the generated code between freeCode and insert: pick again.
      if (attempt >= 3) throw nameTaken();
    }
  }
}

export async function updateCategory(db: Db, id: string, input: { name: string; direction?: "income" | "expense" }): Promise<ApiCategory> {
  try {
    return await db.begin(async (tx: Tx) => {
      const [cur] = await tx`select * from categories where id = ${id} for update`;
      if (!cur) throw fail("not_found", "Category not found", 404);
      const direction = input.direction ?? cur.direction;
      if (direction !== cur.direction) {
        // Transactions keep their own direction, and checkCategory requires the two to match.
        if (BUILTIN_CATEGORY_CODES.has(cur.code)) throw fail("conflict", "Built-in categories keep their direction", 409, { field: "direction" });
        const n = await usage(tx, id);
        if (n > 0) throw fail("conflict", "Direction cannot change while transactions use this category", 409, { field: "direction", usageCount: n });
      }
      await tx`update categories set name = ${input.name}, direction = ${direction} where id = ${id}`;
      return toApi(await one(tx, id));
    });
  } catch (e) {
    if (isUnique(e)) throw nameTaken();
    throw e;
  }
}

export async function setArchived(db: Db, id: string, archived: boolean): Promise<ApiCategory> {
  try {
    return await db.begin(async (tx: Tx) => {
      const rows = archived
        ? await tx`update categories set archived_at = coalesce(archived_at, now()) where id = ${id} returning id`
        : await tx`update categories set archived_at = null where id = ${id} returning id`;
      if (!rows.length) throw fail("not_found", "Category not found", 404);
      return toApi(await one(tx, id));
    });
  } catch (e) {
    if (isUnique(e)) throw nameTaken();
    throw e;
  }
}
