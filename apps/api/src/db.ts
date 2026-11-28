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
