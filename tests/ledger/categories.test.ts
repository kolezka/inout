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

// Entries and the category's direction or archive flag must never disagree, even when requests overlap.
describe("concurrency", () => {
  test("direction change and a new entry never both succeed", async () => {
    let mismatched = 0;
    for (let i = 0; i < 15; i++) {
      const k = (await c.post("/api/v1/categories", { name: `Wyścig ${i}`, direction: "expense" })).body;
      await Promise.all([spend(k.id), c.put(`/api/v1/categories/${k.id}`, { name: `Wyścig ${i}`, direction: "income" })]);
      const [row] = await ctx.db`select count(*)::int as n from transactions t join categories c on c.id = t.category_id where c.id = ${k.id} and t.direction <> c.direction`;
      mismatched += row.n;
    }
    expect(mismatched).toBe(0);
  });

  test("an entry sent while the category is being archived is refused", async () => {
    const k = (await c.post("/api/v1/categories", { name: "Zamykana", direction: "expense" })).body;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // Archive in a transaction that stays open until the entry request is in flight.
    const archiving = ctx.db.begin(async (tx: any) => {
      await tx`update categories set archived_at = now() where id = ${k.id}`;
      locked();
      await held;
    });
    await isLocked;
    const entry = spend(k.id);
    await Bun.sleep(200);
    release();
    await archiving;
    expect((await entry).status).toBe(400);
  });

  test("parallel creates of one name report a name conflict", async () => {
    const rs = await Promise.all(Array.from({ length: 6 }, () => c.post("/api/v1/categories", { name: "Równoległa", direction: "expense" })));
    expect(rs.filter((r) => r.status === 201).length).toBe(1);
    for (const r of rs.filter((r) => r.status !== 201)) expect(r.body.error.details).toMatchObject({ field: "name" });
  });

  test("a taken name with a free explicit code reports the name", async () => {
    const r = await c.post("/api/v1/categories", { name: "Mieszkanie", code: "zupelnie_nowy", direction: "expense" });
    expect(r.status).toBe(409);
    expect(r.body.error.details).toMatchObject({ field: "name" });
  });
});

describe("generated codes", () => {
  test("an underscore in the base is matched literally when picking a suffix", async () => {
    // "aaxb" would match LIKE 'aa_b%' with an unescaped underscore and push the new code to a suffix.
    await c.post("/api/v1/categories", { name: "Inny", code: "aaxb_9", direction: "expense" });
    const r = await c.post("/api/v1/categories", { name: "Aa b", direction: "expense" });
    expect(r.body.code).toBe("aa_b");
  });

  test("taken suffixes are skipped", async () => {
    await c.post("/api/v1/categories", { name: "Pies A", code: "pies", direction: "expense" });
    await c.post("/api/v1/categories", { name: "Pies B", code: "pies_2", direction: "expense" });
    const r = await c.post("/api/v1/categories", { name: "Pies", direction: "income" });
    expect(r.status).toBe(201);
    expect(r.body.code).toBe("pies_3");
  });

  test("a very long name gives a code within the limit, and its twin a distinct one", async () => {
    const name = "Bardzo długa nazwa kategorii która przekracza limit kodu";
    const a = (await c.post("/api/v1/categories", { name, direction: "expense" })).body;
    const b = (await c.post("/api/v1/categories", { name: name + " 2", direction: "expense" })).body;
    for (const x of [a, b]) expect(x.code).toMatch(/^[a-z][a-z0-9_]{1,31}$/);
    expect(a.code).not.toBe(b.code);
  });
});

test("archive and restore of an unknown category are 404", async () => {
  const id = "00000000-0000-4000-8000-000000000000";
  expect((await c.post(`/api/v1/categories/${id}/archive`)).status).toBe(404);
  expect((await c.post(`/api/v1/categories/${id}/restore`)).status).toBe(404);
});
