import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { localMonthOf } from "../../packages/domain/src/ledger.ts";
import { parseAmountToMinor } from "../../packages/domain/src/money.ts";

let ctx: TestCtx;
let c: Client;
let food: string;
let salary: string;

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  const cats = (await c.get("/api/v1/categories")).body.categories;
  food = cats.find((x: any) => x.code === "food").id;
  salary = cats.find((x: any) => x.code === "salary").id;
});
afterAll(() => ctx.close());

const add = (b: Record<string, unknown>) => c.post("/api/v1/transactions", { currency: "PLN", scope: "personal", ...b });

describe("monthly cash flow", () => {
  test("income 1000.00 and expense 12.34 give net 987.66", async () => {
    expect((await add({ direction: "income", amountMinor: 100000, occurredAt: "2026-02-10T10:00:00+01:00", categoryId: salary })).status).toBe(201);
    expect((await add({ direction: "expense", amountMinor: 1234, occurredAt: "2026-02-11T10:00:00+01:00", categoryId: food })).status).toBe(201);
    const s = (await c.get("/api/v1/summary?month=2026-02")).body;
    expect(s.incomeMinor).toBe(100000);
    expect(s.expenseMinor).toBe(1234);
    expect(s.netCashFlowMinor).toBe(98766);
  });

  test("2026-03-31T22:15:00Z belongs to April in Warsaw", async () => {
    expect(localMonthOf(new Date("2026-03-31T22:15:00Z"))).toBe("2026-04");
    await add({ direction: "expense", amountMinor: 500, occurredAt: "2026-03-31T22:15:00Z", categoryId: food });
    expect((await c.get("/api/v1/summary?month=2026-03")).body.expenseMinor).toBe(0);
    expect((await c.get("/api/v1/summary?month=2026-04")).body.expenseMinor).toBe(500);
  });

  test("winter boundary: 2026-01-31T23:30:00Z is February", async () => {
    await add({ direction: "expense", amountMinor: 700, occurredAt: "2026-01-31T23:30:00Z", categoryId: food });
    expect((await c.get("/api/v1/summary?month=2026-01")).body.expenseMinor).toBe(0);
    expect((await c.get("/api/v1/summary?month=2026-02")).body.expenseMinor).toBe(1234 + 700);
  });

  test("two identical intentional purchases count twice", async () => {
    const body = { direction: "expense", amountMinor: 999, occurredAt: "2026-05-05T12:00:00+02:00", categoryId: food, merchant: "Sklep" };
    const a = await add(body);
    const b = await add(body);
    expect(a.body.id).not.toBe(b.body.id);
    expect((await c.get("/api/v1/summary?month=2026-05")).body.expenseMinor).toBe(1998);
  });

  test("editing changes totals once and versions guard lost updates", async () => {
    const t = (await add({ direction: "expense", amountMinor: 1000, occurredAt: "2026-06-01T12:00:00+02:00", categoryId: food })).body;
    const upd = await c.put(`/api/v1/transactions/${t.id}`, { direction: "expense", amountMinor: 1500, currency: "PLN", occurredAt: t.occurredAt, categoryId: food, version: t.version });
    expect(upd.status).toBe(200);
    expect((await c.get("/api/v1/summary?month=2026-06")).body.expenseMinor).toBe(1500);
    const stale = await c.put(`/api/v1/transactions/${t.id}`, { direction: "expense", amountMinor: 2000, currency: "PLN", occurredAt: t.occurredAt, version: t.version });
    expect(stale.status).toBe(409);
    expect((await c.get("/api/v1/summary?month=2026-06")).body.expenseMinor).toBe(1500);
  });

  test("void removes from totals once and stays auditable", async () => {
    const t = (await add({ direction: "expense", amountMinor: 300, occurredAt: "2026-07-01T12:00:00+02:00" })).body;
    expect((await c.get("/api/v1/summary?month=2026-07")).body.expenseMinor).toBe(300);
    const v = await c.post(`/api/v1/transactions/${t.id}/void`, { version: t.version, reason: "pomyłka" });
    expect(v.status).toBe(200);
    const again = await c.post(`/api/v1/transactions/${t.id}/void`, { version: v.body.version });
    expect(again.status).toBe(200);
    expect((await c.get("/api/v1/summary?month=2026-07")).body.expenseMinor).toBe(0);
    const d = (await c.get(`/api/v1/transactions/${t.id}`)).body;
    expect(d.voidedAt).not.toBeNull();
    expect(d.audit.map((a: any) => a.action)).toEqual(["created", "voided"]);
    expect((await c.get("/api/v1/transactions?month=2026-07&includeVoided=1")).body.transactions).toHaveLength(1);
  });

  test("categorising an uncategorised entry does not create another", async () => {
    const t = (await add({ direction: "expense", amountMinor: 4200, occurredAt: "2026-08-01T12:00:00+02:00" })).body;
    let s = (await c.get("/api/v1/summary?month=2026-08")).body;
    expect(s.uncategorizedCount).toBe(1);
    await c.put(`/api/v1/transactions/${t.id}`, { direction: "expense", amountMinor: 4200, currency: "PLN", occurredAt: t.occurredAt, categoryId: food, version: t.version });
    s = (await c.get("/api/v1/summary?month=2026-08")).body;
    expect(s.count).toBe(1);
    expect(s.uncategorizedCount).toBe(0);
    expect(s.byCategory[0].categoryCode).toBe("food");
  });

  test("validation: unsupported currency, float amounts, missing offset", async () => {
    const base = { direction: "expense", occurredAt: "2026-09-01T12:00:00+02:00" };
    expect((await add({ ...base, amountMinor: 100, currency: "EUR" })).body.error.code).toBe("unsupported_currency");
    expect((await add({ ...base, amountMinor: 12.5 })).body.error.code).toBe("invalid_amount");
    expect((await add({ ...base, amountMinor: -5 })).body.error.code).toBe("invalid_amount");
    expect((await add({ ...base, amountMinor: 1e15 })).body.error.code).toBe("invalid_amount");
    expect((await add({ direction: "expense", amountMinor: 100, occurredAt: "2026-09-01T12:00:00" })).status).toBe(400);
    expect((await add({ ...base, amountMinor: 100, categoryId: salary })).status).toBe(400); // income category on expense
  });

  test("locale amount parsing is exact", () => {
    expect(parseAmountToMinor("12,34")).toBe(1234);
    expect(parseAmountToMinor("1 234,50 zł")).toBe(123450);
    expect(parseAmountToMinor("1,234.56")).toBe(123456);
    expect(parseAmountToMinor("0.1")).toBe(10);
    expect(() => parseAmountToMinor("1.005")).toThrow();
    expect(() => parseAmountToMinor("abc")).toThrow();
  });

  test("values persist across a fresh connection (refresh)", async () => {
    const { createDb } = await import("../../apps/api/src/db.ts");
    const { createApp } = await import("../../apps/api/src/app.ts");
    const db2 = createDb(ctx.url, { max: 1 });
    const app2 = createApp({ db: db2, config: ctx.config });
    const res = await app2.fetch(new Request("http://inout.test/api/v1/summary?month=2026-02", { headers: { cookie: c.cookie } }));
    expect((await res.json()).netCashFlowMinor).toBe(100000 - 1234 - 700);
    await db2.close();
  });
});
