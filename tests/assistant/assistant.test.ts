import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { openAiCompatibleProvider } from "../../integrations/ai/openai-compatible.ts";
import type { InsightsProvider } from "../../integrations/ai/provider.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";

const SECRET_NOTE = "Biedronka ul. Tajna 7 — prezent dla Ani";
const BUYER_NAME = "Kontrahent Poufny Sp. z o.o.";
const AUG = { from: "2026-08-01", to: "2026-08-31" };

/** Records each HTTP body the OpenAI-compatible adapter sends and answers with the next queued reply. */
function scriptedProvider() {
  const sent: any[] = [];
  const replies: unknown[] = [];
  const fakeFetch = (async (_url: any, init: any) => {
    sent.push(JSON.parse(String(init.body)));
    const reply = replies.shift() ?? { answer: "Brak odpowiedzi.", metricIds: [] };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { sent, replies, provider: openAiCompatibleProvider({ baseUrl: "https://ai.invalid/v1", apiKey: "test-key", model: "m", fetch: fakeFetch }) };
}

async function seed(c: Client) {
  const cats = (await c.get("/api/v1/categories")).body.categories;
  const id = (code: string) => cats.find((x: any) => x.code === code).id;
  const add = (b: any) => c.post("/api/v1/transactions", { currency: "PLN", scope: "personal", ...b });
  await add({ direction: "expense", amountMinor: 10000, occurredAt: "2026-07-10T12:00:00+02:00", categoryId: id("food"), description: SECRET_NOTE });
  await add({ direction: "expense", amountMinor: 14000, occurredAt: "2026-08-10T12:00:00+02:00", categoryId: id("food"), description: SECRET_NOTE });
  await add({ direction: "expense", amountMinor: 5000, occurredAt: "2026-08-11T12:00:00+02:00", categoryId: id("health"), description: "Apteka" });
  await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca", nip: generateSyntheticNip(), addressLine1: "ul. A 1", vatStatus: "vat" });
  await c.post("/api/v1/invoicing/buyers", { name: BUYER_NAME, nip: generateSyntheticNip(), addressLine1: "ul. B 2" });
}

const start = async (c: Client, period = AUG) => (await c.post("/api/v1/assistant/conversations", period)).body.conversation.id as string;

describe("assistant without AI configured", () => {
  let ctx: TestCtx;
  let c: Client;
  beforeAll(async () => {
    ctx = await setup({ ai: null });
    c = await loggedIn(ctx);
    await seed(c);
  });
  afterAll(() => ctx.close());

  test("a conversation keeps its range; a question returns disabled and stores nothing", async () => {
    const created = await c.post("/api/v1/assistant/conversations", AUG);
    expect(created.status).toBe(201);
    expect(created.body.conversation).toMatchObject({ title: "Nowa rozmowa", from: "2026-08-01", to: "2026-08-31" });
    const id = created.body.conversation.id;
    const r = await c.post(`/api/v1/assistant/conversations/${id}/messages`, { text: "Dlaczego wydatki wzrosły?" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: "disabled", messages: [] });
    const got = await c.get(`/api/v1/assistant/conversations/${id}`);
    expect(got.body.messages).toEqual([]);
    expect(got.body.ai.enabled).toBe(false);
    expect(got.body.context.metrics.find((m: any) => m.id === "expense.food").deltaMinor).toBe(4000);
  });

  test("input is validated", async () => {
    expect((await c.post("/api/v1/assistant/conversations", {})).status).toBe(400);
    expect((await c.post("/api/v1/assistant/conversations", { from: "2026-08-31", to: "2026-08-01" })).body.error.details.field).toBe("to");
    expect((await c.get("/api/v1/assistant/conversations/not-a-uuid")).status).toBe(400);
    expect((await c.get("/api/v1/assistant/conversations/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    const id = await start(c);
    expect((await c.post(`/api/v1/assistant/conversations/${id}/messages`, { text: "   " })).status).toBe(400);
    expect((await c.post(`/api/v1/assistant/conversations/${id}/messages`, { text: "x".repeat(501) })).status).toBe(400);
  });

  test("conversations older than 30 days are gone from the list and by id", async () => {
    const id = await start(c);
    await ctx.db`update ai_conversations set updated_at = now() - interval '31 days' where id = ${id}`;
    expect((await c.get(`/api/v1/assistant/conversations/${id}`)).status).toBe(404);
    const list = (await c.get("/api/v1/assistant/conversations")).body;
    expect(list.retentionDays).toBe(30);
    expect(list.ai).toEqual({ enabled: false });
    expect(list.conversations.map((x: any) => x.id)).not.toContain(id);
    const [left] = await ctx.db`select count(*)::int as n from ai_conversations where id = ${id}`;
    expect(left.n).toBe(0);
  });

  test("deleting removes the conversation", async () => {
    const id = await start(c);
    expect((await c.del(`/api/v1/assistant/conversations/${id}`)).status).toBe(204);
    expect((await c.get(`/api/v1/assistant/conversations/${id}`)).status).toBe(404);
  });

  test("the assistant needs a session", async () => {
    const anon = await ctx.app.fetch(new Request("http://inout.test/api/v1/assistant/conversations"));
    expect(anon.status).toBe(401);
  });
});

describe("assistant with a provider", () => {
  let ctx: TestCtx;
  let c: Client;
  const p = scriptedProvider();
  beforeAll(async () => {
    ctx = await setup({ ai: { provider: p.provider, monthlyLimit: 4, timeoutMs: 2000 } });
    c = await loggedIn(ctx);
    await seed(c);
  });
  afterAll(() => ctx.close());

  test("only codes, amounts and the redacted question leave the app", async () => {
    const id = await start(c);
    p.replies.push({ answer: "Jedzenie wzrosło o {{expense.food:delta}}.", metricIds: ["expense.food"] });
    const nip = generateSyntheticNip();
    const r = await c.post(`/api/v1/assistant/conversations/${id}/messages`, { text: `Czemu Jedzenie urosło? NIP ${nip}, konto PL61 1090 1014 0000 0712 1981 2874, mail jan@example.com` });
    expect(r.body.status).toBe("ok");
    const body = JSON.stringify(p.sent.at(-1));
    for (const banned of [SECRET_NOTE, "Biedronka", "Tajna", "Apteka", BUYER_NAME, "Kontrahent", nip, "1090", "jan@example.com"]) expect(body).not.toContain(banned);
    expect(body).toContain("expense.food");
    expect(body).toContain("14000");
    expect(body).toContain("[numer]");
    expect(body).toContain("[e-mail]");
  });

  test("amounts in the answer come from the app; digits the model wrote are dropped", async () => {
    const id = await start(c);
    p.replies.push({ answer: "Na jedzenie wydałeś {{expense.food:current}}, czyli o 999 zł więcej ({{expense.food:percent}}). {{made.up:current}}", metricIds: ["expense.food", "made.up"] });
    const r = await c.post(`/api/v1/assistant/conversations/${id}/messages`, { text: "Ile wydałem na jedzenie?" });
    const answer = r.body.messages[1];
    expect(answer.role).toBe("assistant");
    expect(answer.metricIds).toEqual(["expense.food"]);
    const values = answer.parts.filter((x: any) => x.t === "value");
    expect(values).toEqual([
      { t: "value", metricId: "expense.food", field: "current", minor: 14000 },
      { t: "value", metricId: "expense.food", field: "percent", minor: 40 },
    ]);
    const text = answer.parts.filter((x: any) => x.t === "text").map((x: any) => x.v).join("");
    expect(text).not.toMatch(/\d/);
    expect(answer.template).toBeUndefined();
  });

  test("later questions send earlier turns as templates, and the title is the first question", async () => {
    const id = await start(c);
    p.replies.push({ answer: "Zdrowie: {{expense.health:current}}.", metricIds: [] });
    await c.post(`/api/v1/assistant/conversations/${id}/messages`, { text: "Co ze zdrowiem?" });
    p.replies.push({ answer: "Nic więcej.", metricIds: [] });
    await c.post(`/api/v1/assistant/conversations/${id}/messages`, { text: "A poza tym?" });
    const last = p.sent.at(-1);
    expect(last.messages.slice(-3)).toEqual([
      { role: "user", content: "Co ze zdrowiem?" },
      { role: "assistant", content: "Zdrowie: {{expense.health:current}}." },
      { role: "user", content: "A poza tym?" },
    ]);
    const got = (await c.get(`/api/v1/assistant/conversations/${id}`)).body;
    expect(got.conversation.title).toBe("Co ze zdrowiem?");
    expect(got.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const list = (await c.get("/api/v1/assistant/conversations")).body.conversations;
    expect(list[0]).toMatchObject({ id, messageCount: 4 });
  });

  test("chat shares the monthly limit with explanations and stops calling out", async () => {
    // Earlier tests used four calls; the limit is 4.
    const n = p.sent.length;
    const id = await start(c);
    const r = await c.post(`/api/v1/assistant/conversations/${id}/messages`, { text: "Jeszcze jedno?" });
    expect(r.body.status).toBe("limited");
    expect(p.sent.length).toBe(n);
    expect((await c.post("/api/v1/insights/explain", AUG)).body.status).toBe("limited");
    const rows = await ctx.db`select kind, outcome from ai_requests order by id`;
    expect(rows.filter((x: any) => x.kind === "chat" && x.outcome === "ok")).toHaveLength(4);
  });
});

describe("assistant provider failures and empty periods", () => {
  let ctx: TestCtx;
  let c: Client;
  let calls = 0;
  const slow: InsightsProvider = {
    name: "slow",
    explain: () => Promise.reject(new Error("unused")),
    chat: (_r, signal) => {
      calls++;
      return new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted"))));
    },
  };
  beforeAll(async () => {
    ctx = await setup({ ai: { provider: slow, monthlyLimit: 10, timeoutMs: 200 } });
    c = await loggedIn(ctx);
    await seed(c);
  });
  afterAll(() => ctx.close());

  test("a timeout is stored as unavailable and the question is kept", async () => {
    const id = await start(c);
    const r = await c.post(`/api/v1/assistant/conversations/${id}/messages`, { text: "Dlaczego?" });
    expect(r.body.status).toBe("unavailable");
    expect(r.body.messages.map((m: any) => [m.role, m.status])).toEqual([["user", "ok"], ["assistant", "unavailable"]]);
    const [log] = await ctx.db`select kind, outcome, conversation_id from ai_requests`;
    expect(log).toMatchObject({ kind: "chat", outcome: "error", conversation_id: id });
  });

  test("an empty period never calls the provider", async () => {
    const before = calls;
    const id = await start(c, { from: "2025-01-01", to: "2025-01-31" });
    const r = await c.post(`/api/v1/assistant/conversations/${id}/messages`, { text: "Ile wydałem?" });
    expect(r.body.status).toBe("no_data");
    expect(calls).toBe(before);
  });
});
