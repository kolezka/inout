import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { Env } from "../../context.ts";
import { ApiError, fail, obj, str, uuid } from "../../../../../packages/contracts/src/index.ts";
import { requireSession } from "../auth/routes.ts";
import { hashToken, newToken } from "../auth/tokens.ts";
import { log } from "../../log.ts";
import { TOOLS } from "./tools.ts";

/** Newest first. The server answers initialize with the client's version when listed here, else the newest. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;

const INSTRUCTIONS =
  "InOut is the owner's personal and business finance app: a ledger of income and expenses, sales invoices with KSeF delivery, and received cost invoices. " +
  "These tools only read data. Money is an integer in minor units (grosze for PLN). The app computes totals and comparisons; quote them instead of adding amounts up. " +
  "Periods use the Europe/Warsaw calendar; pass month (YYYY-MM) or from and to (YYYY-MM-DD).";

const unauthorized = (c: Context<Env>, message: string) =>
  c.json({ error: { code: "unauthorized", message } }, 401, { "www-authenticate": 'Bearer realm="inout-mcp"' });

/** Bearer agent token. It grants read access through the MCP endpoint and nothing else. */
const requireAgent: MiddlewareHandler<Env> = async (c, next) => {
  const m = /^Bearer\s+(agt_[A-Za-z0-9_-]{20,})$/.exec(c.req.header("authorization") ?? "");
  if (!m) return unauthorized(c, "Agent token required");
  const [row] = await c.get("deps").db`
    update agent_tokens set last_used_at = now()
    where token_hash = ${hashToken(m[1]!)} and revoked_at is null
    returning id`;
  if (!row) return unauthorized(c, "Agent token revoked or unknown");
  c.set("agent", { tokenId: row.id });
  await next();
};

/** Agents call from outside a browser and send no Origin. A browser page that does must be ours (DNS rebinding guard). */
const checkMcpOrigin: MiddlewareHandler<Env> = async (c, next) => {
  const origin = c.req.header("origin");
  if (origin !== undefined) {
    const { publicOrigin, extraOrigins } = c.get("deps").config;
    if (![publicOrigin, ...(extraOrigins ?? [])].includes(origin)) return c.json({ error: { code: "csrf_failed", message: "Cross-origin request rejected" } }, 403);
  }
  await next();
};

type Id = string | number | null;
const rpcError = (id: Id, code: number, message: string) => ({ jsonrpc: "2.0" as const, id, error: { code, message } });
const rpcResult = (id: Id, result: unknown) => ({ jsonrpc: "2.0" as const, id, result });

function toolResult(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, isError: false };
}

function toolError(message: string) {
  return { content: [{ type: "text", text: message }], isError: true };
}

async function dispatch(c: Context<Env>, id: Id, method: string, params: Record<string, unknown>) {
  switch (method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const version = (PROTOCOL_VERSIONS as readonly unknown[]).includes(asked) ? asked : PROTOCOL_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "inout", title: "InOut", version: "1" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: TOOLS.map(({ name, title, description, inputSchema }) => ({
          name,
          title,
          description,
          inputSchema,
          annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        })),
      });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`);
      const args = params.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) return rpcError(id, -32602, "arguments must be an object");
      try {
        const data = await tool.run(c.get("deps"), args as Record<string, unknown>);
        log("info", "mcp", { event: tool.name, state: "ok" });
        return rpcResult(id, toolResult(data));
      } catch (e) {
        // Validation and not-found errors go back to the model so it can correct the call.
        if (e instanceof ApiError) {
          log("info", "mcp", { event: tool.name, state: e.code });
          return rpcResult(id, toolError(e.message));
        }
        throw e;
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

/** MCP Streamable HTTP endpoint, stateless: every POST carries one JSON-RPC message and gets a JSON answer. */
export function mcpRoutes() {
  const r = new Hono<Env>();
  r.use("*", checkMcpOrigin, requireAgent);

  r.post("/", async (c) => {
    const pv = c.req.header("mcp-protocol-version");
    if (pv !== undefined && !(PROTOCOL_VERSIONS as readonly string[]).includes(pv)) {
      return c.json(rpcError(null, -32600, `Unsupported MCP-Protocol-Version: ${pv}`), 400);
    }
    let msg: unknown;
    try {
      msg = await c.req.json();
    } catch {
      return c.json(rpcError(null, -32700, "Parse error"), 400);
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || (msg as any).jsonrpc !== "2.0") {
      return c.json(rpcError(null, -32600, "Expected one JSON-RPC 2.0 message"), 400);
    }
    const m = msg as { id?: unknown; method?: unknown; params?: unknown };
    // Notifications and client responses need no answer.
    if (typeof m.method !== "string" || m.id === undefined) return c.body(null, 202);
    if (typeof m.id !== "string" && typeof m.id !== "number") return c.json(rpcError(null, -32600, "id must be a string or number"), 400);
    const params = m.params && typeof m.params === "object" && !Array.isArray(m.params) ? (m.params as Record<string, unknown>) : {};
    try {
      return c.json(await dispatch(c, m.id, m.method, params));
    } catch (e) {
      log("error", "mcp", { event: m.method, pgCode: typeof (e as any)?.code === "string" ? (e as any).code : undefined });
      return c.json(rpcError(m.id, -32603, "Internal error"));
    }
  });

  // GET (server stream) and DELETE (end session) are not offered: no SSE and no sessions.
  r.all("/", (c) => c.body(null, 405, { allow: "POST" }));
  return r;
}

/** Owner-side agent token management (session-protected). */
export function agentRoutes() {
  const r = new Hono<Env>();
  r.use("*", requireSession);

  r.get("/", async (c) => {
    const rows = await c.get("deps").db`
      select id, label, token_hint, created_at, last_used_at, revoked_at from agent_tokens order by created_at desc`;
    return c.json({
      agents: rows.map((a: any) => ({ id: a.id, label: a.label, hint: a.token_hint, createdAt: a.created_at, lastUsedAt: a.last_used_at, revokedAt: a.revoked_at })),
      endpoint: `${c.get("deps").config.publicOrigin}/api/v1/mcp`,
    });
  });

  r.post("/", async (c) => {
    const label = str(obj(await c.req.json().catch(() => null)), "label", { max: 60, min: 1 })!;
    const token = newToken("agt");
    const [a] = await c.get("deps").db`
      insert into agent_tokens (label, token_hash, token_hint) values (${label}, ${hashToken(token)}, ${token.slice(-4)}) returning id, label`;
    // The token is shown once; only its hash is stored.
    return c.json({ agent: { id: a.id, label: a.label }, token }, 201);
  });

  r.post("/:id/revoke", async (c) => {
    const id = uuid(c.req.param("id"), "id");
    const rows = await c.get("deps").db`update agent_tokens set revoked_at = now() where id = ${id} and revoked_at is null returning id`;
    if (!rows.length) throw fail("not_found", "Agent token not found or already revoked", 404);
    return c.json({ ok: true });
  });

  return r;
}
