// Backup → isolated restore → compare. Needs pg_dump/pg_restore (PG_BIN_DIR or PATH); skipped with a reason otherwise.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loggedIn, setup, type TestCtx } from "../helpers.ts";
import { createBackup, verifyBackup } from "../../ops/backup/cli.ts";
import { decryptBackup, encryptBackup, generateBackupKeyPair, pgBin } from "../../ops/backup/lib.ts";

const hasPgTools = (() => {
  try {
    return Bun.spawnSync([pgBin("pg_dump"), "--version"]).exitCode === 0;
  } catch {
    return false;
  }
})();
if (!hasPgTools) console.warn("tests/ops/backup: pg_dump not found (set PG_BIN_DIR); restore round trip skipped");

const keys = generateBackupKeyPair();

describe("backup encryption", () => {
  test("round trip; a wrong key or a flipped byte is refused", () => {
    const plain = Buffer.from("PGDMP synthetic content ąę");
    const enc = encryptBackup(plain, keys.publicPem);
    expect(enc.includes(plain)).toBe(false);
    expect(decryptBackup(enc, keys.privatePem).equals(plain)).toBe(true);
    expect(() => decryptBackup(enc, generateBackupKeyPair().privatePem)).toThrow();
    const bad = Buffer.from(enc);
    bad[bad.length - 20] = bad[bad.length - 20]! ^ 1;
    expect(() => decryptBackup(bad, keys.privatePem)).toThrow();
  });
});

describe.skipIf(!hasPgTools)("backup and isolated restore", () => {
  let ctx: TestCtx;
  let dir: string;
  beforeAll(async () => {
    ctx = await setup();
    dir = mkdtempSync(join(tmpdir(), "inout-bak-"));
    const c = await loggedIn(ctx);
    await c.post("/api/v1/transactions", { direction: "income", amountMinor: 100000, currency: "PLN", occurredAt: "2026-03-01T10:00:00+01:00", description: "Syntetyczny wpływ" });
    await c.post("/api/v1/transactions", { direction: "expense", amountMinor: 1234, currency: "PLN", occurredAt: "2026-03-31T22:15:00Z", description: "Syntetyczny wydatek" });
  });
  afterAll(async () => {
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("encrypted dump, off-host copy, restore into a scratch DB matches the source table by table", async () => {
    const r = await createBackup({ databaseUrl: ctx.url, publicPem: keys.publicPem, dir: join(dir, "local"), offhostDir: join(dir, "offhost"), keep: 5 });
    expect(existsSync(r.offhost!)).toBe(true);
    const bytes = readFileSync(r.file);
    expect(bytes.includes(Buffer.from("Syntetyczny"))).toBe(false);
    expect(bytes.includes(Buffer.from("PGDMP"))).toBe(false);

    const admin = Object.assign(new URL(ctx.url), { pathname: "/postgres" }).toString();
    const v = await verifyBackup({ file: r.offhost!, privatePem: keys.privatePem, scratchAdminUrl: admin, sourceUrl: ctx.url });
    expect(v.diffs).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.restored.transactions!.rows).toBe(2);
    expect(v.restored.schema_migrations!.rows).toBeGreaterThanOrEqual(3);
  });

  test("a change after the backup is detected by the comparison", async () => {
    const r = await createBackup({ databaseUrl: ctx.url, publicPem: keys.publicPem, dir: join(dir, "local") });
    await ctx.db`update transactions set description = 'zmienione po kopii' where amount_minor = 1234`;
    const admin = Object.assign(new URL(ctx.url), { pathname: "/postgres" }).toString();
    const v = await verifyBackup({ file: r.file, privatePem: keys.privatePem, scratchAdminUrl: admin, sourceUrl: ctx.url });
    expect(v.ok).toBe(false);
    expect(v.diffs.some((d) => d.startsWith("transactions"))).toBe(true);
  });

  test("retention keeps the newest N files", async () => {
    const local = join(dir, "keep");
    for (let i = 0; i < 4; i++) await createBackup({ databaseUrl: ctx.url, publicPem: keys.publicPem, dir: local, keep: 2, now: new Date(Date.UTC(2026, 0, 1 + i)) });
    const left = readdirSync(local).filter((f) => f.endsWith(".inoutbak")).sort();
    expect(left).toHaveLength(2);
    expect(left[1]).toContain("2026-01-04");
  });
});

// Guard against an empty test file if both are skipped.
test("backup suite loaded", () => {
  writeFileSync(join(tmpdir(), "inout-bak-suite-ran"), String(hasPgTools));
});
