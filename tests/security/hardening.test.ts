// Regression tests for the security review of 2026-11-28.
import { describe, expect, test } from "bun:test";
import { Client, loggedIn, OWNER, ORIGIN, setup } from "../helpers.ts";
import { clientKeyFromForwarded } from "../../apps/api/src/modules/auth/routes.ts";
import type { InsightsProvider } from "../../integrations/ai/provider.ts";

const wrong = { ...OWNER, password: "wrong-password-x" };

describe("login throttle", () => {
  test("parallel wrong passwords cannot exceed the per-client cap", async () => {
    const s = await setup();
    try {
      const rs = await Promise.all(Array.from({ length: 20 }, () => new Client(s).post("/api/v1/auth/login", wrong)));
      const tries = rs.filter((r) => r.status === 401).length;
      expect(tries).toBeLessThanOrEqual(5);
      expect(rs.filter((r) => r.status === 429).length).toBe(20 - tries);
    } finally {
      await s.close();
    }
  });

  test("failures from other clients do not lock out a client that never failed", async () => {
    const s = await setup({ trustProxy: true });
    try {
      // 32 failures crosses the global threshold, which must slow logins down, not refuse them.
      for (let i = 0; i < 32; i++) {
        await new Client(s).req("POST", "/api/v1/auth/login", wrong, { "x-forwarded-for": `203.0.113.${i}` });
      }
      const ok = await new Client(s).req("POST", "/api/v1/auth/login", OWNER, { "x-forwarded-for": "198.51.100.7" });
      expect(ok.status).toBe(200);
    } finally {
      await s.close();
    }
  }, 20_000);

  test("behind a proxy the client key is the address the proxy appended, not a client-supplied one", () => {
    expect(clientKeyFromForwarded("1.1.1.1, 2.2.2.2, 198.51.100.7")).toBe("198.51.100.7");
    expect(clientKeyFromForwarded(" 198.51.100.7 ")).toBe("198.51.100.7");
  });
});

describe("HTTP hardening", () => {
  test("a chunked body over the limit is refused before parsing", async () => {
    const s = await setup();
    try {
      const big = new ReadableStream({
        start(ctrl) {
          const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
          for (let i = 0; i < 8; i++) ctrl.enqueue(chunk);
          ctrl.close();
        },
      });
      const r = await s.app.fetch(new Request(`${ORIGIN}/api/v1/auth/login`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: big }));
      expect(r.status).toBe(413);
    } finally {
      await s.close();
    }
  });

  test("invoice preview keeps its own CSP so inline invoice styles render", async () => {
    const s = await setup();
    try {
      const c = await loggedIn(s);
      const { generateSyntheticNip } = await import("../../integrations/ksef/selfsigned.ts");
      await c.put("/api/v1/invoicing/seller", { name: "S", nip: generateSyntheticNip(), addressLine1: "ul. A 1", vatStatus: "vat" });
      const buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "B", nip: generateSyntheticNip(), addressLine1: "ul. B 2" })).body.id;
      const d = await c.post("/api/v1/invoicing/invoices", { buyerId, issueDate: "2026-06-01", saleDate: "2026-06-01", dueDate: "2026-06-15", lines: [{ name: "U", unit: "szt.", quantity: "1", unitNetPrice: "1.00", vatRate: "23" }] });
      const r = await c.get(`/api/v1/invoicing/invoices/${d.body.id}/preview`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-ancestors 'self'");
    } finally {
      await s.close();
    }
  });

  test("a malformed percent-encoded path is a 400, not a 500", async () => {
    const s = await setup({ staticDir: import.meta.dir });
    try {
      const r = await s.app.fetch(new Request(`${ORIGIN}/%E0%A4%A`));
      expect(r.status).toBe(400);
    } finally {
      await s.close();
    }
  });
});

describe("AI privacy and limits", () => {
  test("owner-created category codes never reach the provider", async () => {
    const seen: string[] = [];
    const provider: InsightsProvider = { name: "fake", async explain(req: unknown) { seen.push(JSON.stringify(req)); return { summary: "", observations: [] }; } } as any;
    const s = await setup({ ai: { provider, monthlyLimit: 10, timeoutMs: 2000 } });
    try {
      const c = await loggedIn(s);
      const cat = await c.post("/api/v1/categories", { code: "rent_jan_kowalski", name: "Czynsz Jan Kowalski", direction: "expense" });
      expect(cat.status).toBe(201);
      await c.post("/api/v1/transactions", { currency: "PLN", scope: "personal", direction: "expense", amountMinor: 1000, occurredAt: "2026-08-10T12:00:00+02:00", categoryId: cat.body.id });
      const r = await c.post("/api/v1/insights/explain", { month: "2026-08" });
      expect(r.body.status).toBe("ok");
      expect(seen.join("")).not.toContain("kowalski");
      expect(seen.join("")).toContain("expense.custom_");
    } finally {
      await s.close();
    }
  });

  test("parallel explain calls stay within the monthly limit", async () => {
    let calls = 0;
    const provider: InsightsProvider = { name: "fake", async explain() { calls++; await Bun.sleep(50); return { summary: "", observations: [] }; } } as any;
    const s = await setup({ ai: { provider, monthlyLimit: 2, timeoutMs: 2000 } });
    try {
      const c = await loggedIn(s);
      await c.post("/api/v1/transactions", { currency: "PLN", scope: "personal", direction: "expense", amountMinor: 1000, occurredAt: "2026-08-10T12:00:00+02:00" });
      const rs = await Promise.all(Array.from({ length: 6 }, () => c.post("/api/v1/insights/explain", { month: "2026-08" })));
      expect(calls).toBe(2);
      expect(rs.filter((r) => r.body.status === "limited").length).toBe(4);
    } finally {
      await s.close();
    }
  });
});
