import { expect, test } from "bun:test";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../helpers.ts";
import { migrate } from "../../scripts/migrate.ts";

const MIGRATIONS = join(import.meta.dir, "../../db/migrations");

// Before 004 the API allowed two active categories with the same name; the unique index must still build.
test("004 applies on a database that already has duplicate category names", async () => {
  const dir = join(tmpdir(), `inout-mig-${process.pid}`);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  for (const f of await readdir(MIGRATIONS)) if (f < "004") await copyFile(join(MIGRATIONS, f), join(dir, f));
  const { db, drop } = await freshDb();
  try {
    await migrate(db, dir);
    await db`insert into categories (code, name, direction) values ('food_2', 'JEDZENIE', 'expense')`;
    await migrate(db, MIGRATIONS);
    const rows = await db`select code, name from categories where code like 'food%' order by code`;
    expect(rows.map((r: any) => [r.code, r.name])).toEqual([["food", "Jedzenie"], ["food_2", "JEDZENIE (food_2)"]]);
  } finally {
    await drop();
    await rm(dir, { recursive: true, force: true });
  }
});
