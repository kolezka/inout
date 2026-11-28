import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createDb, type Db } from "../apps/api/src/db.ts";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "db", "migrations");
const LOCK_KEY = 74_626_001; // arbitrary constant for pg_advisory_lock

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

export async function migrate(db: Db, dir = MIGRATIONS_DIR): Promise<MigrateResult> {
  const files = (await readdir(dir)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
  const applied: string[] = [];
  const skipped: string[] = [];
  await db.begin(async (tx) => {
    // Transaction-scoped lock: concurrent runners queue behind each other.
    await tx`select pg_advisory_xact_lock(${LOCK_KEY})`;
    await tx`create table if not exists schema_migrations (
      version text primary key,
      checksum text not null,
      applied_at timestamptz not null default now()
    )`;
    const rows = await tx`select version, checksum from schema_migrations`;
    const done = new Map<string, string>(rows.map((r: any) => [r.version, r.checksum]));
    for (const f of files) {
      const body = await Bun.file(join(dir, f)).text();
      const sum = createHash("sha256").update(body).digest("hex");
      const prev = done.get(f);
      if (prev) {
        if (prev !== sum) throw new Error(`Migration ${f} was modified after being applied`);
        skipped.push(f);
        continue;
      }
      await tx.unsafe(body);
      await tx`insert into schema_migrations (version, checksum) values (${f}, ${sum})`;
      applied.push(f);
    }
  });
  return { applied, skipped };
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set");
    process.exit(2);
  }
  const db = createDb(url, { max: 1 });
  try {
    const r = await migrate(db);
    console.log(JSON.stringify({ event: "migrate", applied: r.applied, skipped: r.skipped.length }));
  } finally {
    await db.close();
  }
}
