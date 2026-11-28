// Starts one throwaway PostgreSQL per test process. Each test file gets its own fresh database.
import { afterAll } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { startDevPg, type DevPg } from "../scripts/dev-db.ts";
import { setQuiet } from "../apps/api/src/log.ts";

setQuiet(true);

declare global {
  var __inoutPg: Promise<DevPg> | undefined;
}

export const TEST_PG_PASSWORD = "test-only-password";

if (process.env.TEST_DATABASE_ADMIN_URL === undefined && !globalThis.__inoutPg) {
  const dir = join(tmpdir(), `inout-test-pg-${process.pid}`);
  const port = 56000 + (process.pid % 1000);
  globalThis.__inoutPg = startDevPg({ dir, port, password: TEST_PG_PASSWORD, persistent: false });
  afterAll(async () => {
    const pg = await globalThis.__inoutPg!;
    await pg.stop();
    await rm(dir, { recursive: true, force: true });
  });
}
