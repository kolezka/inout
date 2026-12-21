import { operationalSignals } from "./signals.ts";
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { bodyLimit } from "hono/body-limit";
import { join, normalize } from "node:path";
import type { Deps, Env } from "./context.ts";
import { schemaReady } from "./db.ts";
import { readdirSync } from "node:fs";
import { ApiError } from "../../../packages/contracts/src/index.ts";
import { authRoutes } from "./modules/auth/routes.ts";
import { ledgerRoutes } from "./modules/ledger/routes.ts";
import { bankRoutes } from "./modules/bank/routes.ts";
import { deviceRoutes, shortcutIngestRoutes } from "./modules/shortcuts/routes.ts";
import { invoiceRoutes } from "./modules/invoices/routes.ts";
import { insightsRoutes } from "./modules/insights/routes.ts";
import { settingsRoutes } from "./modules/settings/routes.ts";
import { assistantRoutes } from "./modules/assistant/routes.ts";
import { issuedUploadRoutes, receivedRoutes } from "./modules/received/routes.ts";
import { isUploadPath, MAX_FILE } from "./uploads.ts";
import { publicInvoiceRoutes } from "./modules/invoices/public.ts";
import type { Context } from "hono";
import { log } from "./log.ts";
import { docsRoutes } from "./openapi/routes.ts";
import { agentRoutes, mcpRoutes } from "./modules/mcp/routes.ts";

const MAX_BODY = 256 * 1024;
const EXPECTED_MIGRATIONS = readdirSync(join(import.meta.dir, "..", "..", "..", "db", "migrations")).filter((f) => /^\d{3}_.+\.sql$/.test(f));

export function createApp(deps: Deps) {
  const app = new Hono<Env>();

  app.use("*", async (c, next) => {
    c.set("deps", deps);
    const started = performance.now();
    await next();
    // Method, route and status only. No bodies, query strings or headers.
    if (c.req.path.startsWith("/api/")) {
      log("info", "http", { method: c.req.method, route: c.req.routePath, status: c.res.status, ms: Math.round(performance.now() - started) });
    }
  });

  // Enforced on the stream too, so a chunked body without Content-Length cannot bypass it.
  // Invoice uploads, attachments and bank imports are the only routes that take a file, so only they get the larger limit.
  const tooLarge = (c: Context) => c.json({ error: { code: "validation_failed", message: "Body too large" } }, 413);
  const smallBody = bodyLimit({ maxSize: MAX_BODY, onError: tooLarge });
  const fileBody = bodyLimit({ maxSize: MAX_FILE + 64 * 1024, onError: tooLarge });
  app.use("*", (c, next) => (isUploadPath(c.req.method, c.req.path) ? fileBody : smallBody)(c, next));

  app.use(
    "*",
    secureHeaders({
      // Invoice preview and document set a stricter-but-different CSP of their own.
      overwrite: false,
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        baseUri: ["'none'"],
      },
      referrerPolicy: "no-referrer",
    }),
  );

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } }, err.status as any);
    }
    const pgCode = (err as any)?.errno ?? (err as any)?.code;
    if (pgCode === "P0001") return c.json({ error: { code: "invoice_frozen", message: "Issued invoices cannot be changed; create a correction" } }, 409);
    log("error", "unhandled", { route: c.req.routePath, name: err.name, pgCode: typeof pgCode === "string" ? pgCode : undefined });
    return c.json({ error: { code: "internal", message: "Internal error" } }, 500);
  });

  app.get("/health/live", (c) => c.json({ status: "live" }));
  app.get("/health/ready", async (c) => {
    const r = await schemaReady(deps.db, EXPECTED_MIGRATIONS);
    const ok = r.db && r.schema;
    return c.json({ status: ok ? "ready" : "not_ready", ...r }, ok ? 200 : 503);
  });

  // For an uptime monitor: 503 when backups are stale or KSeF delivery is stuck. Counts only.
  app.get("/health/signals", async (c) => {
    const s = await operationalSignals(deps.db, deps.config.now?.() ?? new Date());
    return c.json(s, s.ok ? 200 : 503);
  });

  const api = new Hono<Env>();
  api.route("/auth", authRoutes());
  api.route("/shortcuts", shortcutIngestRoutes());
  api.route("/devices", deviceRoutes());
  // No session: mounted before the routers whose "*" middleware requires one (ledger sits at "/").
  api.route("/public", publicInvoiceRoutes());
  api.route("/invoicing/received", receivedRoutes());
  api.route("/invoicing/issued-uploads", issuedUploadRoutes());
  api.route("/invoicing", invoiceRoutes());
  api.route("/insights", insightsRoutes());
  api.route("/assistant", assistantRoutes());
  api.route("/settings", settingsRoutes());
  api.route("/agents", agentRoutes());
  api.route("/mcp", mcpRoutes());
  api.route("/bank", bankRoutes());
  api.route("/", ledgerRoutes());
  app.route("/api/v1", api);
  app.route("/api", docsRoutes());

  app.all("/api/*", (c) => c.json({ error: { code: "not_found", message: "Not found" } }, 404));

  if (deps.config.staticDir) {
    const root = deps.config.staticDir;
    app.get("*", async (c) => {
      let path: string;
      try {
        path = decodeURIComponent(c.req.path);
      } catch {
        return c.text("Bad request", 400);
      }
      const rel = normalize(path).replace(/^(\.\.[/\\])+/, "");
      const candidate = join(root, rel);
      if (candidate.startsWith(root) && rel !== "/" && (await Bun.file(candidate).exists())) {
        const immutable = /\.[0-9a-z]{8}\.(js|css)$/.test(candidate);
        return new Response(Bun.file(candidate), { headers: { "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache" } });
      }
      // SPA fallback
      return new Response(Bun.file(join(root, "index.html")), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
    });
  }

  return app;
}
