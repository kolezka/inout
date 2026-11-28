import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, OWNER, device, deviceReq, loggedIn, setup, type TestCtx } from "../helpers.ts";

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(() => ctx.close());

const entry = (eventId = crypto.randomUUID()) => ({ eventId, direction: "expense", amountMinor: 1299, currency: "PLN", occurredAt: "2026-03-10T12:00:00+01:00", merchant: "Kawiarnia" });

describe("single-owner access", () => {
  test("anonymous private reads return 401", async () => {
    const anon = new Client(ctx);
    for (const p of ["/api/v1/transactions", "/api/v1/summary", "/api/v1/invoicing/invoices", "/api/v1/devices", "/api/v1/insights/context"]) {
      expect((await anon.get(p)).status).toBe(401);
    }
  });

  test("wrong password is rejected, then login works and sets a hardened cookie", async () => {
    const c = new Client(ctx);
    expect((await c.post("/api/v1/auth/login", { ...OWNER, password: "nope-nope-nope" })).status).toBe(401);
    const ok = await c.req("POST", "/api/v1/auth/login", OWNER);
    expect(ok.status).toBe(200);
    const sc = ok.headers.get("set-cookie")!;
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/SameSite=Strict/i);
    expect(sc).toMatch(/Max-Age=86400/);
    expect((await c.get("/api/v1/auth/me")).body.username).toBe("owner");
  });

  test("session token is stored hashed", async () => {
    const c = await loggedIn(ctx);
    const raw = c.cookie.split("=")[1]!;
    const rows = await ctx.db`select count(*)::int as n from sessions where encode(token_hash, 'escape') like ${"%" + raw + "%"}`;
    expect(rows[0].n).toBe(0);
  });

  test("cross-origin cookie write fails; missing Origin fails", async () => {
    const c = await loggedIn(ctx);
    const body = { direction: "expense", amountMinor: 100, currency: "PLN", occurredAt: "2026-03-10T12:00:00+01:00" };
    const evil = await c.req("POST", "/api/v1/transactions", body, { origin: "https://evil.example" });
    expect(evil.status).toBe(403);
    expect(evil.body.error.code).toBe("csrf_failed");
    c.origin = null;
    expect((await c.req("POST", "/api/v1/transactions", body)).status).toBe(403);
    c.origin = "http://inout.test";
    expect((await c.req("POST", "/api/v1/transactions", body, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await c.post("/api/v1/transactions", body)).status).toBe(201);
  });

  test("logout revokes the session server-side", async () => {
    const c = await loggedIn(ctx);
    const saved = c.cookie;
    expect((await c.post("/api/v1/auth/logout")).status).toBe(200);
    c.cookie = saved; // replaying the old cookie must not work
    expect((await c.get("/api/v1/auth/me")).status).toBe(401);
  });

  test("revoke other sessions", async () => {
    const a = await loggedIn(ctx);
    const b = await loggedIn(ctx);
    expect((await a.post("/api/v1/auth/sessions/revoke-others")).status).toBe(200);
    expect((await b.get("/api/v1/auth/me")).status).toBe(401);
    expect((await a.get("/api/v1/auth/me")).status).toBe(200);
  });

  test("device credential can create entries but cannot read anything", async () => {
    const owner = await loggedIn(ctx);
    const d = await device(ctx, owner);
    expect((await deviceReq(ctx, d.token, entry())).status).toBe(201);
    for (const p of ["/api/v1/transactions", "/api/v1/summary", "/api/v1/invoicing/invoices", "/api/v1/devices"]) {
      const r = await ctx.app.fetch(new Request(`http://inout.test${p}`, { headers: { authorization: `Bearer ${d.token}` } }));
      expect(r.status).toBe(401);
    }
    // nor use session-only write routes
    const w = await deviceReq(ctx, d.token, { direction: "expense", amountMinor: 1, occurredAt: "2026-03-10T12:00:00+01:00" }, "/api/v1/transactions");
    expect(w.status).toBe(401);
    const stored = await ctx.db`select count(*)::int as n from device_credentials where token_hint = ${d.token.slice(-4)} and token_hash is not null`;
    expect(stored[0].n).toBe(1);
  });

  test("revoked device credential cannot add", async () => {
    const owner = await loggedIn(ctx);
    const d = await device(ctx, owner);
    expect((await owner.post(`/api/v1/devices/${d.id}/revoke`)).status).toBe(200);
    expect((await deviceReq(ctx, d.token, entry())).status).toBe(401);
  });

  test("rotation invalidates the old token and keeps the device", async () => {
    const owner = await loggedIn(ctx);
    const d = await device(ctx, owner);
    const rot = await owner.post(`/api/v1/devices/${d.id}/rotate`);
    expect(rot.body.deviceId).toBe(d.id);
    expect((await deviceReq(ctx, d.token, entry())).status).toBe(401);
    expect((await deviceReq(ctx, rot.body.token, entry())).status).toBe(201);
  });

  test("login is throttled after repeated failures", async () => {
    const fresh = await setup();
    try {
      const c = new Client(fresh);
      for (let i = 0; i < 5; i++) expect((await c.post("/api/v1/auth/login", { ...OWNER, password: "wrong-password-x" })).status).toBe(401);
      const r = await c.post("/api/v1/auth/login", OWNER);
      expect(r.status).toBe(429);
    } finally {
      await fresh.close();
    }
  });

  test("secure cookie with __Host- prefix on https origin", async () => {
    const s = await setup({ publicOrigin: "https://inout.example" });
    try {
      const r = await s.app.fetch(
        new Request("https://inout.example/api/v1/auth/login", { method: "POST", headers: { origin: "https://inout.example", "content-type": "application/json" }, body: JSON.stringify(OWNER) }),
      );
      const sc = r.headers.get("set-cookie")!;
      expect(sc).toMatch(/^__Host-inout_session=/);
      expect(sc).toMatch(/Secure/);
    } finally {
      await s.close();
    }
  });
});
