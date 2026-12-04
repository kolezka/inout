import { Hono } from "hono";
import { dirname, join } from "node:path";
import type { Env } from "../context.ts";
import { openApiDocument } from "./spec.ts";

// Served from the pinned swagger-ui-dist package, never a CDN, so script-src stays 'self'.
const UI_DIR = dirname(Bun.resolveSync("swagger-ui-dist/package.json", import.meta.dir));
const ASSETS: Record<string, string> = {
  "swagger-ui.css": "text/css; charset=utf-8",
  "swagger-ui-bundle.js": "text/javascript; charset=utf-8",
  "favicon-32x32.png": "image/png",
};

// Swagger UI sets inline style attributes, so this page alone allows inline styles. Scripts stay 'self' only.
const DOCS_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'";

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>InOut API</title>
<link rel="icon" type="image/png" href="/api/docs/favicon-32x32.png">
<link rel="stylesheet" href="/api/docs/swagger-ui.css">
</head>
<body>
<div id="swagger-ui"></div>
<script src="/api/docs/swagger-ui-bundle.js"></script>
<script src="/api/docs/init.js"></script>
</body>
</html>`;

// validatorUrl null stops the UI from sending the spec to validator.swagger.io.
const INIT = `window.ui = SwaggerUIBundle({ url: "/api/openapi.json", dom_id: "#swagger-ui", deepLinking: true, validatorUrl: null, tryItOutEnabled: false });\n`;

/** Public API docs, mounted at /api: GET /api, /api/docs and /api/openapi.json. */
export function docsRoutes() {
  const r = new Hono<Env>();

  r.get("/", (c) => c.redirect("/api/docs", 302));

  r.get("/openapi.json", (c) => {
    c.header("cache-control", "no-cache");
    return c.json(openApiDocument());
  });

  r.get("/docs", (c) => {
    c.header("content-security-policy", DOCS_CSP);
    c.header("cache-control", "no-cache");
    return c.html(PAGE);
  });

  r.get("/docs/init.js", (c) => {
    c.header("content-type", "text/javascript; charset=utf-8");
    c.header("cache-control", "no-cache");
    return c.body(INIT);
  });

  r.get("/docs/:asset", async (c) => {
    const name = c.req.param("asset");
    const type = Object.hasOwn(ASSETS, name) ? ASSETS[name] : undefined;
    if (!type) return c.json({ error: { code: "not_found", message: "Not found" } }, 404);
    return new Response(Bun.file(join(UI_DIR, name)), { headers: { "content-type": type, "cache-control": "public, max-age=86400" } });
  });

  return r;
}
