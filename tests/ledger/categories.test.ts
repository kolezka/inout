import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";

let ctx: TestCtx;
let c: Client;

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
});
afterAll(() => ctx.close());

const list = async (q = "") => (await c.get(`/api/v1/categories${q}`)).body.categories as any[];
const byCode = async (code: string, q = "?includeArchived=1") => (await list(q)).find((x) => x.code === code);
const spend = (categoryId: string, direction = "expense") =>
  c.post("/api/v1/transactions", { currency: "PLN", scope: "personal", direction, amountMinor: 1000, occurredAt: "2026-11-10T12:00:00+01:00", categoryId });

describe("category list", () => {
  test("built-in categories are flagged and counted", async () => {
    const food = await byCode("food", "");
    expect(food).toMatchObject({ name: "Jedzenie", direction: "expense", builtin: true, archivedAt: null, usageCount: 0 });
    await spend(food.id);
    expect((await byCode("food")).usageCount).toBe(1);
  });

  test("voided transactions do not count as usage", async () => {
    const health = await byCode("health");
    const t = (await spend(health.id)).body;
    await c.post(`/api/v1/transactions/${t.id}/void`, { version: t.version, reason: "test" });
    expect((await byCode("health")).usageCount).toBe(0);
  });
});

describe("creating categories", () => {
  test("code is generated from a Polish name when omitted", async () => {
    const r = await c.post("/api/v1/categories", { name: "Czynsz garaż", direction: "expense" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ code: "czynsz_garaz", name: "Czynsz garaż", direction: "expense", builtin: false });
  });

  test("generated codes stay unique", async () => {
    const r = await c.post("/api/v1/categories", { name: "Czynsz: garaż!", direction: "expense" });
    expect(r.status).toBe(201);
    expect(r.body.code).toBe("czynsz_garaz_2");
  });

  test("a name of digits or symbols still yields a valid code", async () => {
    const r = await c.post("/api/v1/categories", { name: "2026 ✓", direction: "income" });
    expect(r.status).toBe(201);
    expect(r.body.code).toMatch(/^[a-z][a-z0-9_]{1,31}$/);
  });

  test("an explicit code is still accepted", async () => {
    const r = await c.post("/api/v1/categories", { name: "Kino", code: "cinema", direction: "expense" });
    expect(r.status).toBe(201);
    expect(r.body.code).toBe("cinema");
  });

  test("the same name twice in one direction is a conflict on name", async () => {
    const r = await c.post("/api/v1/categories", { name: "jedzenie", direction: "expense" });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: "conflict", details: { field: "name" } });
  });

  test("a taken explicit code is a conflict on code", async () => {
    const r = await c.post("/api/v1/categories", { name: "Inna nazwa", code: "food", direction: "expense" });
    expect(r.status).toBe(409);
    expect(r.body.error.details).toMatchObject({ field: "code" });
  });

  test("the same name is allowed in the other direction", async () => {
    expect((await c.post("/api/v1/categories", { name: "Kino", direction: "income" })).status).toBe(201);
  });
});

describe("editing categories", () => {
  test("rename keeps code and transactions", async () => {
    const food = await byCode("food");
    const r = await c.put(`/api/v1/categories/${food.id}`, { name: "Jedzenie i napoje" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ code: "food", name: "Jedzenie i napoje", direction: "expense" });
    const s = (await c.get("/api/v1/summary?month=2026-11")).body;
    expect(s.byCategory.find((x: any) => x.categoryCode === "food").categoryName).toBe("Jedzenie i napoje");
  });

  test("direction of an unused custom category can change", async () => {
    const k = (await c.post("/api/v1/categories", { name: "Zwroty", direction: "expense" })).body;
    const r = await c.put(`/api/v1/categories/${k.id}`, { name: "Zwroty", direction: "income" });
    expect(r.status).toBe(200);
    expect(r.body.direction).toBe("income");
  });

  // Transactions keep their direction; checkCategory would then reject every later edit of them.
  test("direction is locked once the category has transactions", async () => {
    const k = (await c.post("/api/v1/categories", { name: "Paliwo", direction: "expense" })).body;
    await spend(k.id);
    const r = await c.put(`/api/v1/categories/${k.id}`, { name: "Paliwo", direction: "income" });
    expect(r.status).toBe(409);
    expect(r.body.error.details).toMatchObject({ field: "direction", usageCount: 1 });
  });

  test("direction of a built-in category never changes", async () => {
    const other = await byCode("other_expense");
    const r = await c.put(`/api/v1/categories/${other.id}`, { name: "Inne wydatki", direction: "income" });
    expect(r.status).toBe(409);
    expect(r.body.error.details).toMatchObject({ field: "direction" });
  });

  test("rename onto another category's name is a conflict", async () => {
    const tr = await byCode("transport");
    const r = await c.put(`/api/v1/categories/${tr.id}`, { name: "Mieszkanie" });
    expect(r.status).toBe(409);
  });

  test("unknown category is 404", async () => {
    const r = await c.put("/api/v1/categories/00000000-0000-4000-8000-000000000000", { name: "X" });
    expect(r.status).toBe(404);
  });
});

describe("archiving categories", () => {
  test("archived category leaves the default list and rejects new entries", async () => {
    const k = (await c.post("/api/v1/categories", { name: "Siłownia", direction: "expense" })).body;
    const t = (await spend(k.id)).body;
    expect((await c.post(`/api/v1/categories/${k.id}/archive`)).status).toBe(200);
    expect((await list()).some((x) => x.id === k.id)).toBe(false);
    expect((await byCode(k.code)).archivedAt).not.toBeNull();
    expect((await spend(k.id)).status).toBe(400);
    // Past entries keep the category and still show it in the summary.
    const s = (await c.get("/api/v1/summary?month=2026-11")).body;
    expect(s.byCategory.some((x: any) => x.categoryCode === k.code)).toBe(true);
    expect((await c.get(`/api/v1/transactions?month=2026-11`)).body.transactions.find((x: any) => x.id === t.id).categoryId).toBe(k.id);
  });

  test("an old entry in an archived category can still be edited without changing its category", async () => {
    const k = (await c.post("/api/v1/categories", { name: "Basen", direction: "expense" })).body;
    const t = (await spend(k.id)).body;
    await c.post(`/api/v1/categories/${k.id}/archive`);
    const base = { currency: "PLN", scope: "personal", direction: "expense", occurredAt: "2026-11-10T12:00:00+01:00", categoryId: k.id };
    const r = await c.put(`/api/v1/transactions/${t.id}`, { ...base, amountMinor: 1500, description: "poprawka", version: t.version });
    expect(r.status).toBe(200);
    // Moving a different entry into the archived category is still refused.
    const other = (await spend((await byCode("food")).id)).body;
    expect((await c.put(`/api/v1/transactions/${other.id}`, { ...base, amountMinor: 1000, version: other.version })).status).toBe(400);
  });

  test("restore brings it back", async () => {
    const k = await byCode("silownia");
    const r = await c.post(`/api/v1/categories/${k.id}/restore`);
    expect(r.status).toBe(200);
    expect(r.body.archivedAt).toBeNull();
    expect((await spend(k.id)).status).toBe(201);
  });

  test("restore conflicts when an active category took the name meanwhile", async () => {
    const a = (await c.post("/api/v1/categories", { name: "Hobby", direction: "expense" })).body;
    await c.post(`/api/v1/categories/${a.id}/archive`);
    expect((await c.post("/api/v1/categories", { name: "Hobby", direction: "expense" })).status).toBe(201);
    expect((await c.post(`/api/v1/categories/${a.id}/restore`)).status).toBe(409);
  });

  test("archive is idempotent", async () => {
    const k = await byCode("silownia");
    expect((await c.post(`/api/v1/categories/${k.id}/archive`)).status).toBe(200);
    expect((await c.post(`/api/v1/categories/${k.id}/archive`)).status).toBe(200);
  });

  test("writes need a session", async () => {
    const anon = new (c.constructor as any)(ctx);
    const food = await byCode("food");
    expect((await anon.put(`/api/v1/categories/${food.id}`, { name: "X" })).status).toBe(401);
    expect((await anon.post(`/api/v1/categories/${food.id}/archive`)).status).toBe(401);
  });
});
