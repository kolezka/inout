import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { device, deviceReq, loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";

let ctx: TestCtx;
let owner: Client;
beforeAll(async () => {
  ctx = await setup();
  owner = await loggedIn(ctx);
});
afterAll(() => ctx.close());

const payload = (over: Record<string, unknown> = {}) => ({
  eventId: crypto.randomUUID(),
  direction: "expense",
  amountMinor: 2350,
  currency: "PLN",
  occurredAt: "2026-10-03T08:15:00+02:00",
  merchant: "Piekarnia",
  cardAlias: "Visa ...",
  ...over,
});

const count = async () => (await ctx.db`select count(*)::int as n from transactions where source = 'shortcut'`)[0].n as number;

describe("shortcut ingestion", () => {
  test("first submit 201, identical replay 200 with the same id", async () => {
    const d = await device(ctx, owner);
    const p = payload();
    const before = await count();
    const a = await deviceReq(ctx, d.token, p);
    const b = await deviceReq(ctx, d.token, p);
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    expect(b.body.replayed).toBe(true);
    expect(await count()).toBe(before + 1);
  });

  test("reused eventId with a changed payload is 409 and inserts nothing", async () => {
    const d = await device(ctx, owner);
    const p = payload();
    await deviceReq(ctx, d.token, p);
    const before = await count();
    const r = await deviceReq(ctx, d.token, { ...p, amountMinor: 2351 });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("idempotency_conflict");
    expect(await count()).toBe(before);
  });

  test("two separate purchases with the same amount, merchant and time are two expenses", async () => {
    const d = await device(ctx, owner);
    const common = { amountMinor: 1500, merchant: "Automat", occurredAt: "2026-10-04T09:00:00+02:00" };
    const before = await count();
    const a = await deviceReq(ctx, d.token, payload(common));
    const b = await deviceReq(ctx, d.token, payload(common));
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.id).not.toBe(b.body.id);
    expect(await count()).toBe(before + 2);
  });

  test("simultaneous retries of one event create exactly one row", async () => {
    const d = await device(ctx, owner);
    const p = payload();
    const before = await count();
    const results = await Promise.all(Array.from({ length: 8 }, () => deviceReq(ctx, d.token, p)));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(7);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(await count()).toBe(before + 1);
  });

  test("lost response: client retries after the server committed and gets the same row", async () => {
    const d = await device(ctx, owner);
    const p = payload();
    // First request completes server-side; the client never reads the body (simulated drop).
    await ctx.app.fetch(new Request("http://inout.test/api/v1/shortcuts/transactions", { method: "POST", headers: { authorization: `Bearer ${d.token}`, "content-type": "application/json" }, body: JSON.stringify(p) }));
    const retry = await deviceReq(ctx, d.token, p);
    expect(retry.status).toBe(200);
    const rows = await ctx.db`select count(*)::int as n from shortcut_events where event_id = ${p.eventId}`;
    expect(rows[0].n).toBe(1);
  });

  test("dedup survives credential rotation for the same logical device", async () => {
    const d = await device(ctx, owner);
    const p = payload();
    const a = await deviceReq(ctx, d.token, p);
    const rot = await owner.post(`/api/v1/devices/${d.id}/rotate`);
    const b = await deviceReq(ctx, rot.body.token, p);
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
  });

  test("the same eventId on two different devices is two events", async () => {
    const d1 = await device(ctx, owner, "A");
    const d2 = await device(ctx, owner, "B");
    const p = payload();
    expect((await deviceReq(ctx, d1.token, p)).status).toBe(201);
    expect((await deviceReq(ctx, d2.token, p)).status).toBe(201);
  });

  test("entry lands in the monthly summary as uncategorised and can be categorised in place", async () => {
    const d = await device(ctx, owner);
    const p = payload({ occurredAt: "2026-11-02T10:00:00+01:00", amountMinor: 777 });
    const r = await deviceReq(ctx, d.token, p);
    let s = (await owner.get("/api/v1/summary?month=2026-11")).body;
    expect(s.expenseMinor).toBe(777);
    expect(s.uncategorizedCount).toBe(1);
    const t = (await owner.get(`/api/v1/transactions/${r.body.id}`)).body;
    expect(t.source).toBe("shortcut");
    expect(t.merchant).toBe("Piekarnia");
    const food = (await owner.get("/api/v1/categories")).body.categories.find((c: any) => c.code === "food").id;
    await owner.put(`/api/v1/transactions/${t.id}`, { direction: "expense", amountMinor: 777, currency: "PLN", occurredAt: t.occurredAt, categoryId: food, version: t.version });
    s = (await owner.get("/api/v1/summary?month=2026-11")).body;
    expect(s.count).toBe(1);
    expect(s.uncategorizedCount).toBe(0);
  });

  test("income via shortcut, and validation errors", async () => {
    const d = await device(ctx, owner);
    expect((await deviceReq(ctx, d.token, payload({ direction: "income", merchant: undefined }))).status).toBe(201);
    expect((await deviceReq(ctx, d.token, payload({ eventId: "short" }))).status).toBe(400);
    expect((await deviceReq(ctx, d.token, payload({ currency: "USD" }))).body.error.code).toBe("unsupported_currency");
    expect((await deviceReq(ctx, d.token, payload({ amountMinor: "23,50" }))).body.error.code).toBe("invalid_amount");
  });
});

describe("shortcut install link", () => {
  test("device list returns the configured iCloud link and the host to paste", async () => {
    const url = "https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef";
    const c = await setup({ iosShortcutUrl: url });
    try {
      const o = await loggedIn(c);
      const r = await o.get("/api/v1/devices");
      expect(r.body.shortcut).toEqual({ url, host: c.config.publicOrigin });
    } finally {
      await c.close();
    }
  });

  test("without a configured link the url is null", async () => {
    expect((await owner.get("/api/v1/devices")).body.shortcut.url).toBeNull();
  });
});

describe("Wallet shortcut without maths", () => {
  const wallet = (over: Record<string, unknown> = {}) => ({ direction: "expense", currency: "PLN", amount: "23,50 zł", merchant: "Żabka", cardAlias: "mBank Visa", occurredAt: "2026-11-29T21:43:16+01:00", ...over });

  test("amount text is parsed and a retry without eventId is one entry", async () => {
    const d = await device(ctx, owner);
    const before = await count();
    const a = await deviceReq(ctx, d.token, wallet());
    expect(a.status).toBe(201);
    expect(a.body.transaction.amountMinor).toBe(2350);
    const b = await deviceReq(ctx, d.token, wallet());
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    expect(await count()).toBe(before + 1);
  });

  test("a different second or merchant is a separate entry", async () => {
    const d = await device(ctx, owner);
    const a = await deviceReq(ctx, d.token, wallet({ merchant: "Lidl" }));
    const b = await deviceReq(ctx, d.token, wallet({ merchant: "Lidl", occurredAt: "2026-11-29T21:43:17+01:00" }));
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.id).not.toBe(a.body.id);
  });

  test("other amount formats from Wallet", async () => {
    const d = await device(ctx, owner);
    for (const [amount, minor] of [["PLN 1 234,56", 123456], ["12.30", 1230], ["7 zł", 700]] as const) {
      const r = await deviceReq(ctx, d.token, wallet({ amount, merchant: `M ${amount}` }));
      expect(r.status).toBe(201);
      expect(r.body.transaction.amountMinor).toBe(minor);
    }
    expect((await deviceReq(ctx, d.token, wallet({ amount: "abc" }))).body.error.code).toBe("invalid_amount");
  });

  test("a text eventId (not a UUID) deduplicates", async () => {
    const d = await device(ctx, owner);
    const p = wallet({ eventId: "2026-11-29T21:43:16-4821" });
    const a = await deviceReq(ctx, d.token, p);
    expect((await deviceReq(ctx, d.token, p)).body.id).toBe(a.body.id);
  });
});

describe("shortcut file download", () => {
  test("owner gets an unsigned plist with the host and no token", async () => {
    const res = await ctx.app.fetch(new Request(`${ctx.config.publicOrigin}/api/v1/devices/shortcut-file`, { headers: { cookie: owner.cookie } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("InOut.shortcut");
    const body = await res.text();
    expect(body).toContain(`<string>${ctx.config.publicOrigin}</string>`);
    expect(body).toContain("/api/v1/shortcuts/transactions");
    expect(body).toContain("WFWorkflowImportQuestions");
    expect(body).toContain("WFWalletTransactionTrigger");
    expect(body).not.toMatch(/dev_[A-Za-z0-9_-]{20,}/);
  });

  test("anonymous gets 401", async () => {
    const res = await ctx.app.fetch(new Request(`${ctx.config.publicOrigin}/api/v1/devices/shortcut-file`));
    expect(res.status).toBe(401);
  });
});
