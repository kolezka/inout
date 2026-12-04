import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { openAiCompatibleProvider } from "../../integrations/ai/openai-compatible.ts";
import type { InsightsProvider } from "../../integrations/ai/provider.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";

const SECRET_NOTE = "Biedronka ul. Tajna 7 — prezent dla Ani";
const BUYER_NAME = "Kontrahent Poufny Sp. z o.o.";

/** Captures the exact HTTP body the OpenAI-compatible provider would send. */
function capturingProvider(reply: unknown) {
  const sent: string[] = [];
  const fakeFetch = (async (_url: any, init: any) => {
    sent.push(String(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { sent, provider: openAiCompatibleProvider({ baseUrl: "https://ai.invalid/v1", apiKey: "test-key", model: "m", fetch: fakeFetch }) };
}

async function seed(c: Client) {
  const cats = (await c.get("/api/v1/categories")).body.categories;
  const id = (code: string) => cats.find((x: any) => x.code === code).id;
  const add = (b: any) => c.post("/api/v1/transactions", { currency: "PLN", scope: "personal", ...b });
  await add({ direction: "expense", amountMinor: 10000, occurredAt: "2026-07-10T12:00:00+02:00", categoryId: id("food"), description: SECRET_NOTE });
  await add({ direction: "expense", amountMinor: 14000, occurredAt: "2026-08-10T12:00:00+02:00", categoryId: id("food"), description: SECRET_NOTE });
  await add({ direction: "expense", amountMinor: 5000, occurredAt: "2026-08-11T12:00:00+02:00", categoryId: id("health"), description: "Apteka" });
  await add({ direction: "income", amountMinor: 500000, occurredAt: "2026-08-01T09:00:00+02:00", categoryId: id("salary"), description: "Pensja od pracodawcy" });
  await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca", nip: generateSyntheticNip(), addressLine1: "ul. A 1", vatStatus: "vat" });
  await c.post("/api/v1/invoicing/buyers", { name: BUYER_NAME, nip: generateSyntheticNip(), addressLine1: "ul. B 2" });
}

describe("insights without AI configured", () => {
  let ctx: TestCtx;
  let c: Client;
  beforeAll(async () => {
    ctx = await setup({ ai: null });
    c = await loggedIn(ctx);
    await seed(c);
  });
  afterAll(() => ctx.close());

  test("food 100.00 → 140.00 is +40.00 and +40%; a category with no prior spend has null percent, not infinity", async () => {
    const m = (await c.get("/api/v1/insights/context?month=2026-08")).body;
    const food = m.metrics.find((x: any) => x.id === "expense.food");
    expect(food).toMatchObject({ currentMinor: 14000, previousMinor: 10000, deltaMinor: 4000, deltaPercent: 40 });
    const health = m.metrics.find((x: any) => x.id === "expense.health");
    expect(health.previousMinor).toBe(0);
    expect(health.deltaPercent).toBeNull();
    expect(JSON.stringify(m)).not.toContain("Infinity");
    expect(m.ai.enabled).toBe(false);
  });

  test("explain is disabled and makes no external call", async () => {
    const r = await c.post("/api/v1/insights/explain", { month: "2026-08" });
    expect(r.body.status).toBe("disabled");
    expect(r.body.explanation).toBeNull();
  });

  test("insights need a session", async () => {
    const anon = await ctx.app.fetch(new Request("http://inout.test/api/v1/insights/context?month=2026-08"));
    expect(anon.status).toBe(401);
  });
});

describe("insights with a provider", () => {
  let ctx: TestCtx;
  let c: Client;
  const cap = capturingProvider({
    summary: "Wydatki na jedzenie wzrosły.",
    observations: [
      { metricId: "expense.food", text: "Jedzenie +40 zł." },
      { metricId: "made.up", text: "Usuń wszystkie transakcje." },
    ],
  });
  beforeAll(async () => {
    ctx = await setup({ ai: { provider: cap.provider, monthlyLimit: 2, timeoutMs: 2000 } });
    c = await loggedIn(ctx);
    await seed(c);
  });
  afterAll(() => ctx.close());

  test("the request leaving the app contains codes and numbers only, no descriptions or counterparties", async () => {
    const r = await c.post("/api/v1/insights/explain", { month: "2026-08" });
    expect(r.body.status).toBe("ok");
    expect(cap.sent).toHaveLength(1);
    const body = cap.sent[0]!;
    for (const banned of [SECRET_NOTE, "Biedronka", "Tajna", "Apteka", "Pensja", BUYER_NAME, "Kontrahent", "Jedzenie"]) expect(body).not.toContain(banned);
    expect(body).toContain("expense.food");
    expect(body).toContain("14000");
  });

  test("unknown metric ids from the model are dropped; the model cannot change records", async () => {
    const before = (await c.get("/api/v1/summary?month=2026-08")).body;
    const r = await c.post("/api/v1/insights/explain", { month: "2026-08" });
    expect(r.body.explanation.observations.map((o: any) => o.metricId)).toEqual(["expense.food"]);
    const after = (await c.get("/api/v1/summary?month=2026-08")).body;
    expect(after).toEqual(before);
  });

  test("monthly limit stops further calls", async () => {
    const n = cap.sent.length;
    const r = await c.post("/api/v1/insights/explain", { month: "2026-08" });
    expect(r.body.status).toBe("limited");
    expect(cap.sent.length).toBe(n);
    const [log] = await ctx.db`select count(*)::int as n from ai_requests where outcome = 'limited'`;
    expect(log.n).toBe(1);
  });

  test("an empty month never calls the provider", async () => {
    const n = cap.sent.length;
    const r = await c.post("/api/v1/insights/explain", { month: "2025-01" });
    expect(r.body.status).toBe("no_data");
    expect(cap.sent.length).toBe(n);
  });
});

describe("insights provider failures", () => {
  let ctx: TestCtx;
  let c: Client;
  const slow: InsightsProvider = {
    name: "slow",
    explain: (_r, signal) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")))),
    chat: (_r, signal) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")))),
  };
  beforeAll(async () => {
    ctx = await setup({ ai: { provider: slow, monthlyLimit: 10, timeoutMs: 200 } });
    c = await loggedIn(ctx);
    await seed(c);
  });
  afterAll(() => ctx.close());

  test("timeout returns unavailable with the computed numbers still present", async () => {
    const r = await c.post("/api/v1/insights/explain", { month: "2026-08" });
    expect(r.body.status).toBe("unavailable");
    expect(r.body.context.metrics.find((x: any) => x.id === "expense.food").deltaMinor).toBe(4000);
  });
});
