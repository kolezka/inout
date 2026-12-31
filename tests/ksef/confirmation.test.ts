import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../../scripts/migrate.ts";
import { Client, freshDb, loggedIn, setup, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { processSubmission, runOnce, type KsefGateway } from "../../apps/worker/src/ksef-process.ts";
import { sha256Base64 } from "../../integrations/ksef/fa3.ts";

const sellerUrl = "/api/v1/invoicing/seller";
const confirmUrl = `${sellerUrl}/confirm`;
const invoices = "/api/v1/invoicing/invoices";
const seller = { name: "Firma testowa", nip: generateSyntheticNip(), addressLine1: "Testowa 1", vatStatus: "vat" };
let ctx: TestCtx;
let c: Client;
let buyerId: string;
const profile = async () => (await c.get(sellerUrl)).body;
async function confirm() {
  const { revision, environment } = await profile();
  expect((await c.post(confirmUrl, { revision, environment, confirmed: true })).status).toBe(200);
}
const input = () => ({ buyerId, issueDate: "2026-11-02", saleDate: "2026-11-02", dueDate: "2026-11-02",
    lines: [{ name: "Test", unit: "szt.", quantity: "1", unitNetPrice: "10", vatRate: "23" }] });
const draft = async () => {
  const r = await c.post(invoices, input());
  expect(r.status).toBe(201);
  return `${invoices}/${r.body.id}`;
};

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "Testowa 2" })).body.id;
});
afterAll(() => ctx.close());
beforeEach(async () => {
  ctx.config.ksefEnvironment = "test";
  ctx.config.allowKsefProduction = false;
  await ctx.db`update jobs set state = 'done'`;
  expect((await c.put(sellerUrl, seller)).status).toBe(200);
});

class LocalGateway implements KsefGateway {
  constructor(readonly environment: "test" | "demo" | "prod", readonly nip = seller.nip) {}
  opens = 0;
  sends = 0;
  onOpen = async () => {};
  async openSession() { this.opens++; await this.onOpen(); return { sessionRef: "local" }; }
  async send(_session: unknown, xml: string) { this.sends++; return { invoiceRef: "local", hashB64: sha256Base64(xml) }; }
  async status(): Promise<never> { throw new Error("unexpected status"); }
  async findByHash() { return null; }
  async close() {}
  async upo(): Promise<never> { throw new Error("unexpected UPO"); }
}

describe("owner review", () => {
  test("a pre-review database must not transfer a manual stamp to the new revision", async () => {
    const old = await freshDb();
    const dir = await mkdtemp(join(tmpdir(), "inout-pre-review-"));
    try {
      const migrations = join(import.meta.dir, "../../db/migrations");
      for (const f of await readdir(migrations)) if (f < "028_") await symlink(join(migrations, f), join(dir, f));
      await migrate(old.db, dir);
      await old.db`insert into seller_profile (name, nip, address_line1, vat_status, confirmed_at)
        values ('Test', ${seller.nip}, 'Test', 'vat', now())`;
      expect((await old.db`select confirmed_at from seller_profile`)[0].confirmed_at).not.toBeNull();
      await migrate(old.db);
      expect((await old.db`select confirmed_at from seller_profile`)[0].confirmed_at).toBeNull();
    } finally {
      await old.drop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("restore recovers the local record, but only a matching review can resume a cancelled send", async () => {
    ctx.config.ksefEnvironment = "prod";
    ctx.config.allowKsefProduction = true;
    await confirm();
    const url = await draft();
    expect((await c.post(`${url}/issue`)).status).toBe(200);
    const submission = (await c.post(`${url}/ksef`)).body.submissionId;
    expect(submission).toBeString();
    expect((await c.del(url)).status).toBe(200);
    await c.put(sellerUrl, { ...seller, addressLine1: "Testowa 3" });
    await confirm();
    const restored = await c.post(`${url}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.deletedAt).toBeNull();
    expect(restored.body.ksef.cancelled).toBe(true);
    expect((await c.post(`${url}/ksef`)).status).toBe(403);
    expect(await runOnce(ctx.db, new LocalGateway("prod"))).toBe(false);
    await c.put(sellerUrl, seller);
    await confirm();
    expect((await c.post(`${url}/ksef`)).body.submissionId).toBe(submission);
    expect((await c.get(`${url}/ksef`)).body.job.state).toBe("pending");
    expect((await c.get(`${url}/ksef`)).body.cancelledAt).toBeNull();
  });

  test("changing only presentation requires fresh confirmation, not reissuing the invoice", async () => {
    ctx.config.ksefEnvironment = "prod";
    ctx.config.allowKsefProduction = true;
    await confirm();
    const url = await draft();
    expect((await c.post(`${url}/issue`)).status).toBe(200);
    expect((await c.put(sellerUrl, { ...seller, signatoryName: "Test" })).status).toBe(200);
    expect((await c.post(`${url}/ksef`)).status).toBe(403);
    await confirm();
    expect((await c.post(`${url}/ksef`)).status).toBe(202);
  });

  test("an unsent local edit is not delivery", async () => {
    ctx.config.ksefEnvironment = "prod";
    ctx.config.allowKsefProduction = true;
    await confirm();
    const url = await draft();
    expect((await c.post(`${url}/issue`)).status).toBe(200);
    await c.put(sellerUrl, { ...seller, name: "Zmieniona" });
    const invoice = (await c.get(url)).body;
    expect(invoice.editable).toBe(true);
    expect((await c.put(`${url}/issued`, { ...input(), version: invoice.version, notes: "Edit" })).status).toBe(200);
    expect((await c.post(`${url}/ksef`)).status).toBe(403);
  });

  test("duplication cannot create a draft for a foreign environment", async () => {
    const url = await draft();
    expect((await c.post(`${url}/issue`)).status).toBe(200);
    ctx.config.ksefEnvironment = "demo";
    expect((await c.post(`${url}/duplicate`)).status).toBe(403);
  });

  test("requires a session, same origin, an explicit action and the displayed revision", async () => {
    const { revision, environment } = await profile();
    const input = { revision, environment, confirmed: true };
    expect((await new Client(ctx).post(confirmUrl, input)).status).toBe(401);
    expect((await c.req("POST", confirmUrl, input, { origin: "https://elsewhere.test" })).status).toBe(403);
    expect((await c.post(confirmUrl, { revision, environment })).status).toBe(400);
    expect((await c.post(confirmUrl, { ...input, environment: "prod" })).status).toBe(409);
    expect((await c.put(sellerUrl, { ...seller, confirmedAt: new Date().toISOString(), confirmed: true, name: "Zmieniona" })).status).toBe(200);
    expect((await c.post(confirmUrl, input)).status).toBe(409);
    expect((await profile()).seller.confirmedAt).toBeNull();
    await confirm();
    const first = (await profile()).seller.confirmedAt;
    expect(first).toBeString();
    await confirm();
    expect((await profile()).seller.confirmedAt).toBe(first);
    await ctx.db`delete from seller_profile`;
    expect((await c.post(confirmUrl, input)).status).toBe(409);
    expect((await profile()).revision).toBeNull();
  });

  test("TEST and DEMO reviews cannot authorize PROD; production gate and data changes still block issue", async () => {
    await confirm();
    ctx.config.ksefEnvironment = "demo";
    expect((await profile()).seller.confirmedAt).toBeNull();
    await confirm();
    const demo = await draft();
    ctx.config.ksefEnvironment = "prod";
    ctx.config.allowKsefProduction = true;
    expect((await profile()).seller.confirmedAt).toBeNull();
    expect((await c.post(`${demo}/issue`)).status).toBe(403);
    const url = await draft();
    expect((await c.post(`${url}/issue`)).status).toBe(403);
    await confirm();
    ctx.config.allowKsefProduction = false;
    expect((await c.post(`${url}/issue`)).status).toBe(403);
    ctx.config.allowKsefProduction = true;
    expect((await c.put(sellerUrl, { ...seller, bankAccount: "123" })).status).toBe(200);
    expect((await c.post(`${url}/issue`)).status).toBe(403);
    await confirm();
    expect((await c.post(`${url}/issue`)).status).toBe(200);
    await c.put(sellerUrl, seller);
    expect((await c.post(`${url}/ksef`)).status).toBe(403);
    await confirm();
    expect((await c.post(`${url}/ksef`)).status).toBe(403);
  });

  test("an edit during session opening cannot send the frozen invoice under a changed profile", async () => {
    ctx.config.ksefEnvironment = "prod";
    ctx.config.allowKsefProduction = true;
    await confirm();
    const url = await draft();
    expect((await c.post(`${url}/issue`)).status).toBe(200);
    expect((await c.post(`${url}/ksef`)).status).toBe(202);
    const gateway = new LocalGateway("prod");
    gateway.onOpen = async () => { await c.put(sellerUrl, { ...seller, name: "Nowa" }); };
    expect(await runOnce(ctx.db, gateway)).toBe(true);
    expect(gateway.opens).toBe(1);
    expect(gateway.sends).toBe(0);
    expect((await c.get(`${url}/ksef`)).body.sessionReference).toBeNull();
    await confirm();
    await ctx.db`update jobs set run_at = now() where state = 'pending'`;
    await runOnce(ctx.db, gateway);
    expect(gateway.opens).toBe(1);
    expect(gateway.sends).toBe(0);
  });

  test("a pending job can wait for review without spending its retry budget; in-flight work still reconciles", async () => {
    ctx.config.ksefEnvironment = "prod";
    ctx.config.allowKsefProduction = true;
    await confirm();
    const url = await draft();
    expect((await c.post(`${url}/issue`)).status).toBe(200);
    expect((await c.post(`${url}/ksef`)).status).toBe(202);
    // The pre-upgrade writer has no knowledge of the revision or non-production stamps.
    const old = await profile();
    await ctx.db`update seller_profile set updated_at = now(), confirmed_at = null where id = 1`;
    expect((await profile()).revision).not.toBe(old.revision);
    const gw = new LocalGateway("prod");
    expect(await runOnce(ctx.db, gw)).toBe(true);
    expect(gw.opens).toBe(0);
    const job = (await c.get(`${url}/ksef`)).body.job;
    expect(job.attempts).toBe(0);
    expect(job.sellerBlockedAt).toBeString();
    expect((await c.get("/health/signals")).body.problems).toContain("ksef_seller_blocked");
    await ctx.db`update jobs set run_at = now() where state = 'pending'`;
    await runOnce(ctx.db, gw);
    expect((await c.get(`${url}/ksef`)).body.job.sellerBlockedAt).toBe(job.sellerBlockedAt);
    await confirm();
    await ctx.db`update jobs set run_at = now() where state = 'pending'`;
    expect(await runOnce(ctx.db, gw)).toBe(true);
    expect(gw.sends).toBe(1);
    expect((await c.get("/health/signals")).body.problems).not.toContain("ksef_seller_blocked");
    await c.put(sellerUrl, { ...seller, name: "Zmienione" });
    await ctx.db`update jobs set run_at = now() where state = 'pending'`;
    let polls = 0;
    gw.status = async () => { polls++; throw new Error("local unavailable"); };
    expect(await runOnce(ctx.db, gw)).toBe(true);
    expect(polls).toBe(1);
    expect(gw.sends).toBe(1);
  });

  test("a foreign environment or NIP cannot claim a pending or stale job, or process it directly", async () => {
    const url = await draft();
    expect((await c.post(`${url}/issue`)).status).toBe(200);
    const id = (await c.post(`${url}/ksef`)).body.submissionId;
    expect(id).toBeString();
    for (const other of [new LocalGateway("prod"), new LocalGateway("demo"), new LocalGateway("test", generateSyntheticNip())]) {
      expect(await runOnce(ctx.db, other)).toBe(false);
      expect((await processSubmission(ctx.db, other, id, 1)).next).toBe("held");
      expect(other.opens).toBe(0);
      await ctx.db`update jobs set state = 'running', locked_at = now() - interval '1 hour' where dedupe_key = ${"ksef:" + id}`;
    }
    expect((await c.get(`${url}/ksef`)).body.job.attempts).toBe(0);
    const local = new LocalGateway("test");
    expect(await runOnce(ctx.db, local)).toBe(true);
    expect(local.sends).toBe(1);
    ctx.config.ksefEnvironment = "demo";
    expect((await c.post(`${url}/ksef`)).status).toBe(403);
  });
});
