import { SQL } from "bun";

export type Db = InstanceType<typeof SQL>;

export function createDb(url: string, opts: { max?: number } = {}): Db {
  return new SQL({
    url,
    max: opts.max ?? 10,
    idleTimeout: 30,
    connectionTimeout: 5,
  });
}

export async function dbReady(db: Db, timeoutMs = 2000): Promise<boolean> {
  try {
    const r = await Promise.race([
      db`select 1 as ok`,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs)),
    ]);
    return Array.isArray(r) && r.length === 1;
  } catch {
    return false;
  }
}

/** Ready means reachable AND every bundled migration applied, so traffic never hits a half-built schema. */
export async function schemaReady(db: Db, expected: string[], timeoutMs = 2000): Promise<{ db: boolean; schema: boolean }> {
  if (!(await dbReady(db, timeoutMs))) return { db: false, schema: false };
  try {
    const rows: any[] = await db`select version from schema_migrations`;
    const have = new Set(rows.map((r) => r.version));
    return { db: true, schema: expected.every((v) => have.has(v)) };
  } catch {
    return { db: true, schema: false };
  }
}
