// Behaviour the Coolify stack relies on: owner bootstrap from env, KSeF secrets from env, idle worker without secrets.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { freshDb } from "../helpers.ts";
import { migrate } from "../../scripts/migrate.ts";
import { credentialsFromEnv } from "../../apps/worker/src/ksef.ts";
import type { Db } from "../../apps/api/src/db.ts";

const root = join(import.meta.dir, "..", "..");
let db: Db;
let url: string;
let drop: () => Promise<void>;

beforeAll(async () => {
  ({ db, url, drop } = await freshDb());
  await migrate(db);
});
afterAll(async () => {
  await db.close();
  await drop();
});

async function run(args: string[], env: Record<string, string>, waitMs = 15000) {
  const p = Bun.spawn(["bun", "run", ...args], { cwd: root, env: { PATH: process.env.PATH!, HOME: process.env.HOME ?? "/tmp", ...env }, stdout: "pipe", stderr: "pipe" });
  const code = await Promise.race([p.exited, Bun.sleep(waitMs).then(() => null)]);
  if (code === null) return { p, code, out: "" };
  return { p, code, out: (await new Response(p.stdout).text()) + (await new Response(p.stderr).text()) };
}

describe("deploy bootstrap", () => {
  test("owner ensure: no env does nothing, env creates once, second run is a no-op and keeps the password", async () => {
    let r = await run(["scripts/owner.ts", "ensure"], { DATABASE_URL: url });
    expect(r.code).toBe(0);
    expect(r.out).toContain("no owner yet");
    r = await run(["scripts/owner.ts", "ensure"], { DATABASE_URL: url, INOUT_OWNER_USERNAME: "mariusz", INOUT_OWNER_PASSWORD: "first password 123" });
    expect(r.code).toBe(0);
    const [a] = await db`select username, password_hash from owner where id = 1`;
    expect(a.username).toBe("mariusz");
    r = await run(["scripts/owner.ts", "ensure"], { DATABASE_URL: url, INOUT_OWNER_USERNAME: "other", INOUT_OWNER_PASSWORD: "second password 456" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("exists");
    const [b] = await db`select username, password_hash from owner where id = 1`;
    expect(b).toEqual(a);
  });

  test("owner ensure refuses a weak password", async () => {
    const other = await freshDb();
    await migrate(other.db);
    const r = await run(["scripts/owner.ts", "ensure"], { DATABASE_URL: other.url, INOUT_OWNER_USERNAME: "mariusz", INOUT_OWNER_PASSWORD: "short" });
    expect(r.code).toBe(1);
    expect((await other.db`select count(*)::int as n from owner`)[0].n).toBe(0);
    await other.db.close();
    await other.drop();
  });

  test("KSeF credentials from env: all or nothing", () => {
    expect(credentialsFromEnv({})).toBeNull();
    expect(credentialsFromEnv({ KSEF_NIP: " 123 ", KSEF_SEAL_CERT_PEM: "c", KSEF_SEAL_KEY_PEM: "k" })).toEqual({ nip: "123", certPem: "c", keyPem: "k" });
    expect(() => credentialsFromEnv({ KSEF_NIP: "123" })).toThrow(/KSEF_SEAL_CERT_PEM/);
  });

  test("worker without any KSeF credentials stays up idle and stops cleanly on SIGTERM", async () => {
    const r = await run(["apps/worker/src/ksef.ts"], { DATABASE_URL: url }, 2500);
    expect(r.code).toBeNull();
    r.p.kill("SIGTERM");
    expect(await r.p.exited).toBe(0);
    expect(await new Response(r.p.stdout).text()).toContain("KSeF delivery disabled");
  });

  test("worker with partial credentials exits 2 with a clear message", async () => {
    const r = await run(["apps/worker/src/ksef.ts"], { DATABASE_URL: url, KSEF_NIP: "123" });
    expect(r.code).toBe(2);
    expect(r.out).toContain("incomplete");
  });
});
