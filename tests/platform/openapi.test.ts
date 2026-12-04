import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openApiDocument } from "../../apps/api/src/openapi/spec.ts";
import { setup, type TestCtx } from "../helpers.ts";

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
const DOC_PATHS = new Set(["/api", "/api/openapi.json", "/api/docs", "/api/docs/init.js", "/api/docs/:asset"]);

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(() => ctx.close());

type Doc = { paths: Record<string, Record<string, any>>; components: Record<string, Record<string, unknown>> };
const doc = () => openApiDocument() as unknown as Doc;

/** "GET /invoicing/{id}" for every operation the spec documents, with health paths at the root. */
function specOps(): Set<string> {
  const out = new Set<string>();
  for (const [path, item] of Object.entries(doc().paths)) {
    for (const m of METHODS) {
      if (!item[m]) continue;
      const full = path.startsWith("/health/") ? path : `/api/v1${path === "/" ? "" : path}`;
      out.add(`${m.toUpperCase()} ${full}`);
    }
  }
  return out;
}

/** The same keys for every route the running app registers (middleware and catch-alls excluded). */
function appOps(): Set<string> {
  const out = new Set<string>();
  for (const r of ctx.app.routes) {
    if (r.method === "ALL" || r.path.includes("*") || DOC_PATHS.has(r.path)) continue;
    if (!r.path.startsWith("/api/v1") && !r.path.startsWith("/health/")) continue;
    const path = r.path.replace(/\/$/, "").replace(/:([A-Za-z_]+)(\{[^}]*\})?/g, "{$1}");
    out.add(`${r.method} ${path}`);
  }
  return out;
}

describe("openapi spec", () => {
  test("documents every route the app serves, and nothing else", () => {
    const app = appOps();
    const spec = specOps();
    expect(app.size).toBeGreaterThan(40);
    expect([...app].filter((k) => !spec.has(k)).sort()).toEqual([]);
    expect([...spec].filter((k) => !app.has(k)).sort()).toEqual([]);
  });

  test("every $ref resolves and operationIds are unique", () => {
    const d = doc();
    const refs = JSON.stringify(d).match(/"#\/components\/[^"]+"/g) ?? [];
    const missing = refs
      .map((r) => r.slice(2, -1).split("/"))
      .filter(([, , kind, name]) => !(d.components[kind!] && name! in d.components[kind!]!))
      .map((p) => p.join("/"));
    expect([...new Set(missing)]).toEqual([]);

    const ids = Object.values(d.paths).flatMap((item) => METHODS.flatMap((m) => (item[m] ? [item[m].operationId] : [])));
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(ids.length).toBe(new Set(ids).size);
  });

  test("operations have tags that are declared and a response map", () => {
    const d = openApiDocument() as unknown as Doc & { tags: { name: string }[] };
    const tags = new Set(d.tags.map((t) => t.name));
    for (const [path, item] of Object.entries(d.paths)) {
      for (const m of METHODS) {
        const op = item[m];
        if (!op) continue;
        expect({ op: `${m} ${path}`, tagged: op.tags?.every((t: string) => tags.has(t)) && op.tags.length > 0 }).toEqual({ op: `${m} ${path}`, tagged: true });
        expect(Object.keys(op.responses ?? {}).length).toBeGreaterThan(0);
      }
    }
  });
});

describe("docs routes", () => {
  test("openapi.json is public and parses as OpenAPI 3.1", async () => {
    const res = await ctx.app.request("/api/openapi.json");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { openapi: string; servers: { url: string }[] };
    expect(body.openapi).toBe("3.1.0");
    expect(body.servers[0]!.url).toBe("/api/v1");
  });

  test("/api redirects to the UI, which is public and keeps scripts on 'self'", async () => {
    const root = await ctx.app.request("/api");
    expect(root.status).toBe(302);
    expect(root.headers.get("location")).toBe("/api/docs");

    const page = await ctx.app.request("/api/docs");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<script src="/api/docs/swagger-ui-bundle.js">');
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'self';");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  test("serves the pinned UI assets and nothing else from the package", async () => {
    const js = await ctx.app.request("/api/docs/swagger-ui-bundle.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect((await js.text()).length).toBeGreaterThan(100_000);

    const css = await ctx.app.request("/api/docs/swagger-ui.css");
    expect(css.status).toBe(200);

    const init = await ctx.app.request("/api/docs/init.js");
    expect(await init.text()).toContain("validatorUrl: null");

    for (const p of ["/api/docs/package.json", "/api/docs/index.html", "/api/docs/..%2Fpackage.json", "/api/docs/constructor"]) {
      expect({ p, status: (await ctx.app.request(p)).status }).toEqual({ p, status: 404 });
    }
  });

  test("unknown /api paths still return the JSON 404", async () => {
    const res = await ctx.app.request("/api/nope");
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error.code).toBe("not_found");
  });
});
