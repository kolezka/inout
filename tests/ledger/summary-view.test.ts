import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";

let ctx: TestCtx;
let c: Client;
let cat: Record<string, string>;

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  cat = Object.fromEntries((await c.get("/api/v1/categories")).body.categories.map((x: any) => [x.code, x.id]));
});
afterAll(() => ctx.close());

const add = (b: Record<string, unknown>) => c.post("/api/v1/transactions", { currency: "PLN", scope: "personal", direction: "expense", ...b });

describe("month view summary", () => {
  test("category comparison with previous month comes from the server; prior zero is null, not infinity", async () => {
    await add({ amountMinor: 10000, occurredAt: "2026-09-10T10:00:00+02:00", categoryId: cat.food });
    await add({ amountMinor: 14000, occurredAt: "2026-10-10T10:00:00+02:00", categoryId: cat.food });
    await add({ amountMinor: 5000, occurredAt: "2026-10-11T10:00:00+02:00", categoryId: cat.health });
    const s = (await c.get("/api/v1/summary?month=2026-10")).body;
    expect(s.previousMonth).toBe("2026-09");
    expect(s.byCategory.find((r: any) => r.categoryCode === "food")).toMatchObject({ amountMinor: 14000, previousMinor: 10000, deltaMinor: 4000, deltaPercent: 40 });
    expect(s.byCategory.find((r: any) => r.categoryCode === "health")).toMatchObject({ previousMinor: 0, deltaPercent: null });
  });

  test("scope filter splits personal and business; omitted scope keeps the total", async () => {
    await add({ amountMinor: 1000, occurredAt: "2026-08-10T10:00:00+02:00", categoryId: cat.food });
    await add({ amountMinor: 3000, occurredAt: "2026-08-11T10:00:00+02:00", categoryId: cat.business_costs, scope: "business" });
    const all = (await c.get("/api/v1/summary?month=2026-08")).body;
    const personal = (await c.get("/api/v1/summary?month=2026-08&scope=personal")).body;
    const business = (await c.get("/api/v1/summary?month=2026-08&scope=business")).body;
    expect([all.expenseMinor, personal.expenseMinor, business.expenseMinor]).toEqual([4000, 1000, 3000]);
    expect(business.scope).toBe("business");
    expect((await c.get("/api/v1/summary?month=2026-08&scope=other")).status).toBe(400);
  });

  test("open receivables show the unpaid rest of issued invoices and do not touch cash flow", async () => {
    expect((await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca", nip: generateSyntheticNip(), addressLine1: "ul. Testowa 1", vatStatus: "vat" })).status).toBe(200);
    const b = await c.post("/api/v1/invoicing/buyers", { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Druga 2" });
    const d = await c.post("/api/v1/invoicing/invoices", {
      buyerId: b.body.id, issueDate: "2026-07-01", saleDate: "2026-07-01", dueDate: "2026-07-15", placeOfIssue: "Warszawa", paymentMethod: "transfer",
      lines: [{ name: "Usługa", unit: "szt.", quantity: "2", unitNetPrice: "100.00", vatRate: "23" }],
    });
    const before = (await c.get("/api/v1/summary?month=2026-07")).body;
    expect((await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {})).status).toBe(200);
    const after = (await c.get("/api/v1/summary?month=2026-07")).body;
    expect(after.openReceivables.remainingMinor - before.openReceivables.remainingMinor).toBe(24600);
    expect(after.netCashFlowMinor).toBe(before.netCashFlowMinor);
    await c.post(`/api/v1/invoicing/invoices/${d.body.id}/payments`, { newTransaction: { amountMinor: 10000, occurredAt: "2026-07-05T10:00:00+02:00" } });
    const paid = (await c.get("/api/v1/summary?month=2026-07")).body;
    expect(paid.openReceivables.remainingMinor - before.openReceivables.remainingMinor).toBe(14600);
    expect(paid.netCashFlowMinor - before.netCashFlowMinor).toBe(10000);
    // The invoice list reports the same receivables total the month view uses.
    const list = (await c.get("/api/v1/invoicing/invoices")).body;
    expect(list.openReceivables).toEqual(paid.openReceivables);
    expect(list.invoices.find((i: any) => i.id === d.body.id).remainingMinor).toBe(14600);
  });
});
