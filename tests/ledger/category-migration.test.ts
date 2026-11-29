import { expect, test } from "bun:test";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../helpers.ts";
import { migrate } from "../../scripts/migrate.ts";

const MIGRATIONS = join(import.meta.dir, "../../db/migrations");

type Row = [string, string];

async function before004(seed: (db: any) => Promise<unknown>): Promise<Row[]> {
  const dir = join(tmpdir(), `inout-mig-${process.pid}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  for (const f of await readdir(MIGRATIONS)) if (f < "004") await copyFile(join(MIGRATIONS, f), join(dir, f));
  const { db, drop } = await freshDb();
  try {
    await migrate(db, dir);
    await seed(db);
    await migrate(db, MIGRATIONS);
    return (await db`select code, name from categories where archived_at is null order by code`).map((r: any): Row => [r.code, r.name]);
  } finally {
    await drop();
    await rm(dir, { recursive: true, force: true });
  }
}

const uniqueNames = (rows: Row[]) => new Set(rows.map(([, n]) => n.toLowerCase())).size === rows.length;

// Before 004 the API allowed two active categories with the same name; the unique index must still build.
test("004 applies on a database that already has duplicate category names", async () => {
  const rows = await before004((db) => db`insert into categories (code, name, direction) values ('food_2', 'JEDZENIE', 'expense')`);
  expect(rows.filter(([c]: Row) => c.startsWith("food"))).toEqual([["food", "Jedzenie"], ["food_2", "JEDZENIE (food_2)"]]);
});

test("004 applies when the renamed value collides with another name", async () => {
  const rows = await before004(async (db) => {
    await db`insert into categories (code, name, direction) values ('kino', 'Kino', 'expense'), ('kino_2', 'kino', 'expense'), ('kino_x', 'Kino (kino_2)', 'expense')`;
  });
  const kino = rows.filter(([c]: Row) => c.startsWith("kino"));
  expect(kino.length).toBe(3);
  expect(uniqueNames(kino)).toBe(true);
  expect(kino.find(([c]: Row) => c === "kino")![1]).toBe("Kino");
});

test("004 keeps renamed names within 60 characters", async () => {
  const long = "x".repeat(60);
  const rows = await before004((db) => db`insert into categories (code, name, direction) values ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1', ${long}, 'expense'), ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2', ${long}, 'expense')`);
  const mine = rows.filter(([c]: Row) => c.startsWith("aaaa"));
  for (const [, n] of mine) expect(n.length).toBeLessThanOrEqual(60);
  expect(uniqueNames(mine)).toBe(true);
});
