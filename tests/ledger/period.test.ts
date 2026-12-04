import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb, loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { migrate } from "../../scripts/migrate.ts";
import { addDays, checkPeriod, isDate, localDateOf, monthPeriod, periodDays, periodMonth, previousPeriod } from "../../packages/domain/src/period.ts";

describe("period arithmetic", () => {
  test("isDate rejects impossible calendar days", () => {
    expect(isDate("2026-02-28")).toBe(true);
    expect(isDate("2028-02-29")).toBe(true);
    for (const bad of ["2026-02-29", "2026-02-30", "2026-13-01", "2026-1-01", "2026-01-01T00:00", "", null, 20260101]) expect(isDate(bad)).toBe(false);
  });

  test("month periods know their last day, including leap February", () => {
    expect(monthPeriod("2026-02")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(monthPeriod("2028-02")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(monthPeriod("2026-12")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
  });

  test("a full calendar month compares with the previous calendar month, not the previous 31 days", () => {
    expect(previousPeriod(monthPeriod("2026-03"))).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(previousPeriod(monthPeriod("2026-01"))).toEqual({ from: "2025-12-01", to: "2025-12-31" });
  });

  test("any other range compares with the same number of days right before it", () => {
    const p = { from: "2026-11-05", to: "2026-11-18" };
    const prev = previousPeriod(p);
    expect(prev).toEqual({ from: "2026-10-22", to: "2026-11-04" });
    expect(periodDays(prev)).toBe(periodDays(p));
    expect(previousPeriod({ from: "2026-03-01", to: "2026-03-01" })).toEqual({ from: "2026-02-28", to: "2026-02-28" });
  });

  test("periodMonth names only exact calendar months", () => {
    expect(periodMonth({ from: "2026-11-01", to: "2026-11-30" })).toBe("2026-11");
    expect(periodMonth({ from: "2026-11-01", to: "2026-11-29" })).toBeNull();
    expect(periodMonth({ from: "2026-11-01", to: "2026-12-31" })).toBeNull();
  });

  test("day arithmetic crosses DST and year ends without drift", () => {
    expect(addDays("2026-03-28", 2)).toBe("2026-03-30");
    expect(addDays("2026-10-24", 2)).toBe("2026-10-26");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(periodDays({ from: "2026-01-01", to: "2026-12-31" })).toBe(365);
  });

  test("the Warsaw day of an instant, not the UTC day", () => {
    expect(localDateOf(new Date("2026-03-31T22:15:00Z"))).toBe("2026-04-01");
    expect(localDateOf(new Date("2026-07-01T21:59:00Z"))).toBe("2026-07-01");
  });

  test("checkPeriod rejects reversed and over-long ranges", () => {
    expect(checkPeriod("2026-11-10", "2026-11-09")).toEqual({ error: "reversed" });
    expect(checkPeriod("2024-01-01", "2026-01-01")).toEqual({ error: "too_long" });
    expect(checkPeriod("2024-01-01", "2025-12-31")).toEqual({ period: { from: "2024-01-01", to: "2025-12-31" } });
    expect(checkPeriod("2026-11-31", "2026-12-01")).toEqual({ error: "invalid_from" });
  });
});

describe("date range queries", () => {
  let ctx: TestCtx;
  let c: Client;
  let cat: Record<string, string>;
  beforeAll(async () => {
    ctx = await setup();
    c = await loggedIn(ctx);
    cat = Object.fromEntries((await c.get("/api/v1/categories")).body.categories.map((x: any) => [x.code, x.id]));
    const add = (amountMinor: number, occurredAt: string) => c.post("/api/v1/transactions", { currency: "PLN", scope: "personal", direction: "expense", categoryId: cat.food, amountMinor, occurredAt });
    // Warsaw midnight edges: 23:30 local on 9 Nov is still 9 Nov; 00:10 local on 15 Nov is 15 Nov.
    await add(100, "2026-11-09T23:30:00+01:00");
    await add(200, "2026-11-10T00:10:00+01:00");
    await add(300, "2026-11-14T23:59:00+01:00");
    await add(400, "2026-11-15T00:10:00+01:00");
    // The 5 days before 10–14 Nov.
    await add(1000, "2026-11-05T12:00:00+01:00");
  });
  afterAll(() => ctx.close());

  test("transactions in a range include both end days in Warsaw time and nothing outside", async () => {
    const r = await c.get("/api/v1/transactions?from=2026-11-10&to=2026-11-14");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ from: "2026-11-10", to: "2026-11-14", month: null, truncated: false });
    expect(r.body.transactions.map((t: any) => t.amountMinor).sort((a: number, b: number) => a - b)).toEqual([200, 300]);
  });

  test("month and the matching from/to return the same rows and name the month", async () => {
    const byMonth = (await c.get("/api/v1/transactions?month=2026-11")).body;
    const byRange = (await c.get("/api/v1/transactions?from=2026-11-01&to=2026-11-30")).body;
    expect(byRange.month).toBe("2026-11");
    expect(byMonth).toMatchObject({ from: "2026-11-01", to: "2026-11-30", month: "2026-11" });
    expect(byRange.transactions).toEqual(byMonth.transactions);
  });

  test("summary of a range compares with the same number of days right before it", async () => {
    const s = (await c.get("/api/v1/summary?from=2026-11-10&to=2026-11-14")).body;
    expect(s).toMatchObject({ from: "2026-11-10", to: "2026-11-14", month: null, previousFrom: "2026-11-05", previousTo: "2026-11-09", previousMonth: null });
    expect(s.expenseMinor).toBe(500);
    expect(s.byCategory.find((r: any) => r.categoryCode === "food")).toMatchObject({ amountMinor: 500, previousMinor: 1100, deltaMinor: -600 });
  });

  test("summary of a calendar month still reports the previous month", async () => {
    const s = (await c.get("/api/v1/summary?month=2026-11")).body;
    expect(s).toMatchObject({ month: "2026-11", previousMonth: "2026-10", previousFrom: "2026-10-01", previousTo: "2026-10-31" });
  });

  test("insights context and explain take a range", async () => {
    const ctxBody = (await c.get("/api/v1/insights/context?from=2026-11-10&to=2026-11-14")).body;
    expect(ctxBody.period).toEqual({ from: "2026-11-10", to: "2026-11-14" });
    expect(ctxBody.previousPeriod).toEqual({ from: "2026-11-05", to: "2026-11-09" });
    expect(ctxBody.metrics.find((m: any) => m.id === "expense.food")).toMatchObject({ currentMinor: 500, previousMinor: 1100 });
    const r = await c.post("/api/v1/insights/explain", { from: "2026-11-10", to: "2026-11-14" });
    expect(r.status).toBe(200);
    expect(r.body.context.period).toEqual({ from: "2026-11-10", to: "2026-11-14" });
  });

  test.each([
    ["/api/v1/transactions?from=2026-11-10", "to"],
    ["/api/v1/transactions?to=2026-11-10", "from"],
    ["/api/v1/transactions?from=2026-11-31&to=2026-12-01", "from"],
    ["/api/v1/transactions?from=2026-11-10&to=2026-11-09", "to"],
    ["/api/v1/transactions?from=2023-01-01&to=2026-01-01", "to"],
    ["/api/v1/transactions?month=2026-11&from=2026-11-01&to=2026-11-30", "month"],
    ["/api/v1/summary?from=2026-11-10&to=nope", "to"],
    ["/api/v1/insights/context?from=2026-11-10", "to"],
  ])("%s is rejected with field %s", async (path, field) => {
    const r = await c.get(path);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("validation_failed");
    expect(r.body.error.details.field).toBe(field);
  });

  test("explain without a period is rejected rather than explaining the current month", async () => {
    for (const body of [{}, { from: "2026-11-10" }, { month: 202611 }]) {
      const r = await c.post("/api/v1/insights/explain", body);
      expect(r.status).toBe(400);
    }
  });
});

test("007 turns logged AI request months into full periods", async () => {
  const all = join(import.meta.dir, "../../db/migrations");
  const dir = join(tmpdir(), `inout-mig-${process.pid}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  for (const f of await readdir(all)) if (f < "007") await copyFile(join(all, f), join(dir, f));
  const { db, drop } = await freshDb();
  try {
    await migrate(db, dir);
    await db`insert into ai_requests (month, provider, outcome, request_sha256) values ('2026-02', 'p', 'ok', 'x'), ('2025-12', 'p', 'ok', 'y')`;
    await migrate(db, all);
    const rows = await db`select to_char(period_from, 'YYYY-MM-DD') as f, to_char(period_to, 'YYYY-MM-DD') as t from ai_requests order by period_from`;
    expect(rows.map((r: any) => [r.f, r.t])).toEqual([["2025-12-01", "2025-12-31"], ["2026-02-01", "2026-02-28"]]);
  } finally {
    await drop();
    await rm(dir, { recursive: true, force: true });
  }
});
