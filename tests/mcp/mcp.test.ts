import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, ORIGIN, setup, type Client, type TestCtx } from "../helpers.ts";

let ctx: TestCtx;
let owner: Client;
let token: string;
let tokenId: string;

beforeAll(async () => {
  ctx = await setup({ now: () => new Date("2026-10-15T12:00:00Z") });
  owner = await loggedIn(ctx);
  const r = await owner.post("/api/v1/agents", { label: "Claude Desktop" });
  if (r.status !== 201) throw new Error(`agent create failed ${r.status} ${JSON.stringify(r.body)}`);
  token = r.body.token;
  tokenId = r.body.agent.id;
  await owner.post("/api/v1/transactions", { direction: "expense", amountMinor: 4200, occurredAt: "2026-10-03T10:00:00+02:00", scope: "personal", description: "Obiad" });
  await owner.post("/api/v1/transactions", { direction: "income", amountMinor: 100000, occurredAt: "2026-10-05T10:00:00+02:00", scope: "business", description: "Faktura" });
});
afterAll(() => ctx.close());

let nextId = 1;
async function rpc(method: string, params?: unknown, opts: { token?: string | null; headers?: Record<string, string>; id?: number | null } = {}) {
  const h: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", ...opts.headers };
  const t = opts.token === undefined ? token : opts.token;
  if (t) h.authorization = `Bearer ${t}`;
  const msg: Record<string, unknown> = { jsonrpc: "2.0", method };
  if (opts.id !== null) msg.id = opts.id ?? nextId++;
  if (params !== undefined) msg.params = params;
  const res = await ctx.app.fetch(new Request(`${ORIGIN}/api/v1/mcp`, { method: "POST", headers: h, body: JSON.stringify(msg) }));
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

const call = (name: string, args: Record<string, unknown> = {}) => rpc("tools/call", { name, arguments: args });

describe("agent tokens", () => {
  test("token is shown once with the agt_ prefix and listed by hint only", async () => {
    expect(token).toMatch(/^agt_[A-Za-z0-9_-]{40,}$/);
    const r = await owner.get("/api/v1/agents");
    expect(r.status).toBe(200);
    const a = r.body.agents.find((x: any) => x.id === tokenId);
    expect(a).toMatchObject({ label: "Claude Desktop", hint: token.slice(-4), revokedAt: null });
    expect(JSON.stringify(r.body)).not.toContain(token);
  });

  test("managing tokens needs the owner session", async () => {
    const r = await ctx.app.fetch(new Request(`${ORIGIN}/api/v1/agents`));
    expect(r.status).toBe(401);
  });

  test("an agent token cannot call the owner API", async () => {
    const r = await ctx.app.fetch(new Request(`${ORIGIN}/api/v1/transactions`, { headers: { authorization: `Bearer ${token}` } }));
    expect(r.status).toBe(401);
  });
});

describe("mcp transport", () => {
  test("rejects a missing or unknown token with 401 and a Bearer challenge", async () => {
    const a = await rpc("ping", undefined, { token: null });
    expect(a.status).toBe(401);
    expect(a.headers.get("www-authenticate")).toContain("Bearer");
    const b = await rpc("ping", undefined, { token: "agt_" + "x".repeat(43) });
    expect(b.status).toBe(401);
  });

  test("a device token is not an agent token", async () => {
    const d = await owner.post("/api/v1/devices", { label: "iPhone" });
    const r = await rpc("ping", undefined, { token: d.body.token });
    expect(r.status).toBe(401);
  });

  test("initialize negotiates a supported version and advertises tools", async () => {
    const r = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(r.body.result.protocolVersion).toBe("2025-06-18");
    expect(r.body.result.capabilities.tools).toBeDefined();
    expect(r.body.result.serverInfo.name).toBe("inout");
  });

  test("initialize with an unknown version answers with the latest supported one", async () => {
    const r = await rpc("initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(r.body.result.protocolVersion).toBe("2025-11-25");
  });

  test("an unsupported MCP-Protocol-Version header is 400", async () => {
    const r = await rpc("ping", undefined, { headers: { "mcp-protocol-version": "1999-01-01" } });
    expect(r.status).toBe(400);
  });

  test("notifications are accepted with 202 and no body", async () => {
    const r = await rpc("notifications/initialized", undefined, { id: null });
    expect(r.status).toBe(202);
    expect(r.body).toBeNull();
  });

  test("a foreign Origin is rejected (DNS rebinding guard)", async () => {
    const r = await rpc("ping", undefined, { headers: { origin: "https://evil.example" } });
    expect(r.status).toBe(403);
  });

  test("GET answers 405 because the server offers no SSE stream", async () => {
    const r = await ctx.app.fetch(new Request(`${ORIGIN}/api/v1/mcp`, { headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" } }));
    expect(r.status).toBe(405);
  });

  test("malformed JSON is a JSON-RPC parse error", async () => {
    const r = await ctx.app.fetch(
      new Request(`${ORIGIN}/api/v1/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{" }),
    );
    expect(r.status).toBe(400);
    expect((await r.json()).error.code).toBe(-32700);
  });

  test("an unknown method is -32601", async () => {
    const r = await rpc("resources/list");
    expect(r.body.error.code).toBe(-32601);
  });

  test("using the token records last use", async () => {
    await rpc("ping");
    const [row] = await ctx.db`select last_used_at from agent_tokens where id = ${tokenId}`;
    expect(row.last_used_at).not.toBeNull();
  });
});

describe("mcp tools", () => {
  test("tools/list offers only read-only tools with input schemas", async () => {
    const r = await rpc("tools/list");
    const tools = r.body.result.tools as any[];
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "get_invoice",
      "get_received_invoice",
      "get_summary",
      "get_transaction",
      "list_categories",
      "list_invoices",
      "list_received_invoices",
      "list_transactions",
    ]);
    for (const t of tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.description.length).toBeGreaterThan(20);
    }
  });

  test("get_summary returns the app-computed totals for the month", async () => {
    const r = await call("get_summary", { month: "2026-10" });
    expect(r.body.result.isError).toBe(false);
    const s = r.body.result.structuredContent;
    expect(s).toMatchObject({ from: "2026-10-01", to: "2026-10-31", incomeMinor: 100000, expenseMinor: 4200, netCashFlowMinor: 95800 });
    expect(JSON.parse(r.body.result.content[0].text)).toEqual(s);
  });

  test("get_summary defaults to the current month and filters by scope", async () => {
    const r = await call("get_summary", { scope: "business" });
    expect(r.body.result.structuredContent).toMatchObject({ month: "2026-10", incomeMinor: 100000, expenseMinor: 0 });
  });

  test("list_transactions filters and get_transaction returns the audit trail", async () => {
    const r = await call("list_transactions", { from: "2026-10-01", to: "2026-10-31", direction: "expense" });
    const list = r.body.result.structuredContent.transactions;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ amountMinor: 4200, description: "Obiad" });
    const d = await call("get_transaction", { id: list[0].id });
    expect(d.body.result.structuredContent.id).toBe(list[0].id);
    expect(Array.isArray(d.body.result.structuredContent.audit)).toBe(true);
  });

  test("list_categories and list_invoices answer", async () => {
    const c = await call("list_categories");
    expect(c.body.result.structuredContent.categories.length).toBeGreaterThan(0);
    const i = await call("list_invoices");
    expect(i.body.result.structuredContent).toMatchObject({ invoices: [], openReceivables: { count: 0 } });
    const rc = await call("list_received_invoices");
    expect(rc.body.result.structuredContent).toEqual({ invoices: [] });
  });

  test("bad arguments come back as a tool error the agent can read, not a protocol error", async () => {
    const a = await call("get_summary", { month: "październik" });
    expect(a.body.result.isError).toBe(true);
    expect(a.body.result.content[0].text).toContain("month must be YYYY-MM");
    const b = await call("get_invoice", { id: crypto.randomUUID() });
    expect(b.body.result.isError).toBe(true);
    expect(b.body.result.content[0].text).toContain("not found");
    const c = await call("list_transactions", { direction: "sideways" });
    expect(c.body.result.isError).toBe(true);
  });

  test("an unknown tool is -32602", async () => {
    const r = await call("delete_everything");
    expect(r.body.error.code).toBe(-32602);
  });

  test("a revoked token stops working at once", async () => {
    const created = await owner.post("/api/v1/agents", { label: "temp" });
    const t = created.body.token as string;
    expect((await rpc("ping", undefined, { token: t })).status).toBe(200);
    const rv = await owner.post(`/api/v1/agents/${created.body.agent.id}/revoke`);
    expect(rv.status).toBe(200);
    expect((await rpc("ping", undefined, { token: t })).status).toBe(401);
  });
});
