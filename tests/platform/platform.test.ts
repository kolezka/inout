// Milestone 0 gates: health endpoints and migration idempotency.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, cpSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../apps/api/src/app.ts";
import { createDb } from "../../apps/api/src/db.ts";
import { migrate } from "../../scripts/migrate.ts";
import { freshDb } from "../helpers.ts";

const config = { publicOrigin: "http://inout.test", sessionTtlHours: 24, trustProxy: false, ksefEnvironment: "test" as const, ai: null };
const cleanup: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const f of cleanup) await f();
});

describe("health", () => {
  test("/health/live answers while the database is unreachable; /health/ready says 503", async () => {
    const dead = createDb("postgres://nobody:x@127.0.0.1:1/none", { max: 1 });
    const app = createApp({ db: dead, config });
    const live = await app.fetch(new Request("http://inout.test/health/live"));
    expect(live.status).toBe(200);
    const ready = await app.fetch(new Request("http://inout.test/health/ready"));
    expect(ready.status).toBe(503);
    await dead.close();
  });

  test("/health/ready turns 200 once the database is migrated", async () => {
    const f = await freshDb();
    cleanup.push(f.drop);
    const app = createApp({ db: f.db, config });
    // Reachable but not migrated yet: still not ready.
    expect((await app.fetch(new Request("http://inout.test/health/ready"))).status).toBe(503);
    await migrate(f.db);
    expect((await app.fetch(new Request("http://inout.test/health/ready"))).status).toBe(200);
  });
});

describe("migrations", () => {
  test("second run is a no-op; concurrent runners do not collide", async () => {
    const f = await freshDb();
    cleanup.push(f.drop);
    const [a, b] = await Promise.all([migrate(f.db), migrate(f.db)]);
    expect(a.applied.length + b.applied.length).toBeGreaterThan(0);
    expect(a.applied.filter((x) => b.applied.includes(x))).toEqual([]);
    const again = await migrate(f.db);
    expect(again.applied).toEqual([]);
    expect(again.skipped.length).toBe(a.applied.length + b.applied.length);
  });

  test("an edited, already-applied migration is refused", async () => {
    const f = await freshDb();
    cleanup.push(f.drop);
    const dir = mkdtempSync(join(tmpdir(), "inout-mig-"));
    cpSync(join(import.meta.dir, "../../db/migrations"), dir, { recursive: true });
    await migrate(f.db, dir);
    writeFileSync(join(dir, "001_core.sql"), "-- tampered\n", { flag: "a" });
    await expect(migrate(f.db, dir)).rejects.toThrow(/modified after being applied/);
    rmSync(dir, { recursive: true, force: true });
  });
});
