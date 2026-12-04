import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, loggedIn, OWNER, setup, type TestCtx } from "../helpers.ts";
import type { InsightsProvider } from "../../integrations/ai/provider.ts";
import { createHash } from "node:crypto";

const SECRET = createHash("sha256").update("settings-test-secret-key-0123456789").digest();
const OTHER_SECRET = createHash("sha256").update("another-secret-key-0123456789abcdef").digest();
const API_KEY = "sk-test-abcdefgh12345678";
const SERVER_KEY = "sk-server-ZZZZ";
const AUG = { from: "2026-08-01", to: "2026-08-31" };

/** Records every connection the app builds from stored settings and every call made through it. */
function factory(fail?: () => Error) {
  const made: { baseUrl: string; apiKey: string; model: string }[] = [];
  const calls: string[] = [];
  const make = (o: { baseUrl: string; apiKey: string; model: string }): InsightsProvider => {
    made.push(o);
    return {
      name: `fake:${o.model}`,
      explain: async () => {
        calls.push("explain");
        if (fail) throw fail();
        return { summary: "ok", observations: [] };
      },
      chat: async () => {
        calls.push("chat");
        return { answer: "Wydatki: {{total.expense:current}}.", metricIds: ["total.expense"] };
      },
    };
  };
  return { made, calls, make };
}

const serverProvider: InsightsProvider = {
  name: "server:fake",
  explain: async () => ({ summary: "server", observations: [] }),
  chat: async () => ({ answer: "server", metricIds: [] }),
};

async function spend(c: Client) {
  const cats = (await c.get("/api/v1/categories")).body.categories;
  const food = cats.find((x: any) => x.code === "food").id;
  await c.post("/api/v1/transactions", { currency: "PLN", scope: "personal", direction: "expense", amountMinor: 1200, occurredAt: "2026-08-10T12:00:00+02:00", categoryId: food });
}

const ask = async (c: Client) => {
  const id = (await c.post("/api/v1/assistant/conversations", AUG)).body.conversation.id;
  return (await c.post(`/api/v1/assistant/conversations/${id}/messages`, { text: "Ile wydałem?" })).body;
};

describe("settings without server AI and without a secret key", () => {
  let ctx: TestCtx;
  let c: Client;
  const f = factory();
  beforeAll(async () => {
    ctx = await setup({ ai: null, secretKey: null }, { aiFactory: f.make });
    c = await loggedIn(ctx);
    await spend(c);
  });
  afterAll(() => ctx.close());

  test("needs a session", async () => {
    const anon = new Client(ctx);
    expect((await anon.get("/api/v1/settings")).status).toBe(401);
    expect((await anon.put("/api/v1/settings/ai", { mode: "off" })).status).toBe(401);
  });

  test("defaults come from the server config", async () => {
    const r = await c.get("/api/v1/settings");
    expect(r.status).toBe(200);
    expect(r.body.ai).toMatchObject({ mode: "off", enabled: false, server: null, canStoreKey: false, monthlyLimit: 50, timeoutMs: 15000, usedThisMonth: 0 });
    expect(r.body.app).toMatchObject({ sessionTtlHours: 24, assistantRetentionDays: 30, iosShortcutUrl: null });
    expect(r.body.server).toMatchObject({ ksefEnvironment: "test", trustProxy: false });
  });

  test("server mode is refused when the server has no AI", async () => {
    const r = await c.put("/api/v1/settings/ai", { mode: "server" });
    expect(r.status).toBe(400);
    expect(r.body.error.details.field).toBe("mode");
  });

  test("an API key cannot be stored without INOUT_SECRET_KEY", async () => {
    const r = await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "https://ai.example/v1", model: "m1", apiKey: API_KEY });
    expect(r.status).toBe(400);
    expect(r.body.error.details.field).toBe("apiKey");
    expect((await ctx.db`select count(*)::int as n from app_settings`)[0].n).toBe(0);
  });

  test("bad addresses and models are refused", async () => {
    for (const baseUrl of ["ftp://x/v1", "not a url", "https://u:p@ai.example/v1", "https://ai.example/v1?k=1", ""]) {
      const r = await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl, model: "m" });
      expect(r.status).toBe(400);
      expect(r.body.error.details.field).toBe("baseUrl");
    }
    expect((await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "https://ai.example/v1", model: " " })).body.error.details.field).toBe("model");
    expect((await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "https://ai.example/v1", model: "m", monthlyLimit: -1 })).body.error.details.field).toBe("monthlyLimit");
    expect((await c.put("/api/v1/settings/ai", { mode: "nope" })).body.error.details.field).toBe("mode");
  });

  test("a keyless local connection turns the assistant on without a restart", async () => {
    expect((await ask(c)).status).toBe("disabled");
    const r = await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "http://localhost:11434/v1/", model: "llama", monthlyLimit: 5 });
    expect(r.status).toBe(200);
    expect(r.body.ai).toMatchObject({ mode: "custom", enabled: true, monthlyLimit: 5, custom: { baseUrl: "http://localhost:11434/v1", model: "llama", hasKey: false } });
    const a = await ask(c);
    expect(a.status).toBe("ok");
    expect(f.made.at(-1)).toEqual({ baseUrl: "http://localhost:11434/v1", apiKey: "", model: "llama" });
    expect((await c.get("/api/v1/insights/context?from=2026-08-01&to=2026-08-31")).body.ai).toEqual({ enabled: true, provider: "fake:llama" });
  });

  test("a monthly limit of 0 stops further calls", async () => {
    await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "http://localhost:11434/v1", model: "llama", monthlyLimit: 0 });
    const before = f.calls.length;
    expect((await ask(c)).status).toBe("limited");
    expect(f.calls.length).toBe(before);
  });

  test("off disables every AI path", async () => {
    await c.put("/api/v1/settings/ai", { mode: "off", monthlyLimit: null });
    expect((await ask(c)).status).toBe("disabled");
    expect((await c.post("/api/v1/insights/explain", AUG)).body.status).toBe("disabled");
    expect((await c.get("/api/v1/assistant/conversations")).body.ai).toEqual({ enabled: false });
    expect((await c.post("/api/v1/settings/ai/test")).body).toEqual({ ok: false, error: "disabled" });
    // Switching off keeps the stored connection for later.
    expect((await c.get("/api/v1/settings")).body.ai.custom.model).toBe("llama");
  });
});

describe("custom AI with a stored key", () => {
  let ctx: TestCtx;
  let c: Client;
  const f = factory();
  beforeAll(async () => {
    ctx = await setup({ ai: { provider: serverProvider, monthlyLimit: 50, timeoutMs: 1000 }, aiServer: { baseUrl: "https://server.example/v1", model: "srv" }, secretKey: SECRET }, { aiFactory: f.make });
    c = await loggedIn(ctx);
    await spend(c);
  });
  afterAll(() => ctx.close());

  test("server mode is the default when the server has AI; its key is never shown", async () => {
    const r = await c.get("/api/v1/settings");
    expect(r.body.ai).toMatchObject({ mode: "server", enabled: true, server: { baseUrl: "https://server.example/v1", model: "srv" }, canStoreKey: true });
    expect(JSON.stringify(r.body)).not.toContain(SERVER_KEY);
  });

  test("the key is stored encrypted, shown only as a hint, and used for calls", async () => {
    const r = await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "https://ai.example/v1", model: "m1", apiKey: API_KEY });
    expect(r.status).toBe(200);
    expect(r.body.ai.custom).toEqual({ baseUrl: "https://ai.example/v1", model: "m1", hasKey: true, keyHint: "…5678", keyUnreadable: false });
    expect(JSON.stringify(r.body)).not.toContain(API_KEY);
    expect(JSON.stringify((await c.get("/api/v1/settings")).body)).not.toContain(API_KEY);
    const [row] = await ctx.db`select ai_api_key_enc from app_settings`;
    expect(Buffer.from(row.ai_api_key_enc).toString("latin1")).not.toContain(API_KEY);
    expect((await ask(c)).status).toBe("ok");
    expect(f.made.at(-1)).toEqual({ baseUrl: "https://ai.example/v1", apiKey: API_KEY, model: "m1" });
  });

  test("saving without apiKey keeps the key; a new address drops it", async () => {
    await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "https://ai.example/v1", model: "m2" });
    await ask(c);
    expect(f.made.at(-1)).toEqual({ baseUrl: "https://ai.example/v1", apiKey: API_KEY, model: "m2" });
    const r = await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "https://evil.example/v1", model: "m2" });
    expect(r.body.ai.custom.hasKey).toBe(false);
    await ask(c);
    expect(f.made.at(-1)).toEqual({ baseUrl: "https://evil.example/v1", apiKey: "", model: "m2" });
  });

  test("clearKey removes the stored key", async () => {
    await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "https://ai.example/v1", model: "m1", apiKey: API_KEY });
    const r = await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "https://ai.example/v1", model: "m1", clearKey: true });
    expect(r.body.ai.custom).toMatchObject({ hasKey: false, keyHint: null });
  });

  test("the connection test sends made-up numbers and does not use the monthly limit", async () => {
    await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "https://ai.example/v1", model: "m1", apiKey: API_KEY });
    const used = (await c.get("/api/v1/settings")).body.ai.usedThisMonth;
    const r = await c.post("/api/v1/settings/ai/test");
    expect(r.body.ok).toBe(true);
    expect((await c.get("/api/v1/settings")).body.ai.usedThisMonth).toBe(used);
  });

  test("back to server mode uses the server provider again", async () => {
    await c.put("/api/v1/settings/ai", { mode: "server" });
    expect((await c.get("/api/v1/insights/context?from=2026-08-01&to=2026-08-31")).body.ai.provider).toBe("server:fake");
  });

  test("a key sealed with another secret is reported and not used", async () => {
    await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "https://ai.example/v1", model: "m1", apiKey: API_KEY });
    const other = await setup({ ai: null, secretKey: OTHER_SECRET }, { aiFactory: f.make });
    try {
      const [row] = await ctx.db`select * from app_settings`;
      await other.db`insert into app_settings ${other.db({ ...row })}`;
      const oc = await loggedIn(other);
      const r = await oc.get("/api/v1/settings");
      expect(r.body.ai).toMatchObject({ mode: "custom", enabled: false, custom: { hasKey: true, keyUnreadable: true } });
    } finally {
      await other.close();
    }
  });
});

describe("connection test failures", () => {
  let ctx: TestCtx;
  let c: Client;
  beforeAll(async () => {
    ctx = await setup({ ai: null, secretKey: SECRET }, { aiFactory: factory(() => new Error("provider status 401")).make });
    c = await loggedIn(ctx);
  });
  afterAll(() => ctx.close());

  test("reports the provider status", async () => {
    await c.put("/api/v1/settings/ai", { mode: "custom", baseUrl: "https://ai.example/v1", model: "m1", apiKey: API_KEY });
    expect((await c.post("/api/v1/settings/ai/test")).body).toMatchObject({ ok: false, error: "status_401" });
  });
});

describe("application settings", () => {
  let ctx: TestCtx;
  let c: Client;
  beforeAll(async () => {
    ctx = await setup({ ai: null });
    c = await loggedIn(ctx);
  });
  afterAll(() => ctx.close());

  test("session length applies to the next login", async () => {
    expect((await c.put("/api/v1/settings/app", { sessionTtlHours: 0 })).status).toBe(400);
    expect((await c.put("/api/v1/settings/app", { sessionTtlHours: 2 })).body.app.sessionTtlHours).toBe(2);
    const fresh = new Client(ctx);
    const res = await fresh.req("POST", "/api/v1/auth/login", OWNER);
    expect(res.headers.get("set-cookie")).toMatch(/Max-Age=7200/);
    const [s] = await ctx.db`select extract(epoch from expires_at - created_at)::int as secs from sessions order by created_at desc limit 1`;
    expect(s.secs).toBeGreaterThan(7190);
    expect(s.secs).toBeLessThan(7210);
    expect((await c.put("/api/v1/settings/app", { sessionTtlHours: null })).body.app.sessionTtlHours).toBe(24);
  });

  test("assistant retention follows the setting", async () => {
    await c.put("/api/v1/settings/app", { assistantRetentionDays: 7 });
    const id = (await c.post("/api/v1/assistant/conversations", AUG)).body.conversation.id;
    await ctx.db`update ai_conversations set updated_at = now() - interval '8 days' where id = ${id}`;
    expect((await c.get(`/api/v1/assistant/conversations/${id}`)).status).toBe(404);
    expect((await c.get("/api/v1/assistant/conversations")).body.retentionDays).toBe(7);
  });

  test("the iOS shortcut link is validated and shown on the devices list", async () => {
    expect((await c.put("/api/v1/settings/app", { iosShortcutUrl: "https://evil.example/shortcuts/0123456789abcdef0123456789abcdef" })).body.error.details.field).toBe("iosShortcutUrl");
    const url = "https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef";
    await c.put("/api/v1/settings/app", { iosShortcutUrl: url });
    expect((await c.get("/api/v1/devices")).body.shortcut.url).toBe(url);
    await c.put("/api/v1/settings/app", { iosShortcutUrl: "" });
    expect((await c.get("/api/v1/devices")).body.shortcut.url).toBeNull();
  });
});
