import { Hono, type Context } from "hono";
import type { Env } from "../../context.ts";
import { sharedInvoice } from "./share.ts";

// The stored HTML is user-template output: no scripts, no network, no forms, not framable, sandboxed.
const PUBLIC_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox";

function publicHeaders(c: Context<Env>) {
  c.header("cache-control", "no-store");
  c.header("x-robots-tag", "noindex, nofollow");
  c.header("referrer-policy", "no-referrer");
  c.header("x-content-type-options", "nosniff");
}

const fileBase = (number: string) => `faktura-${number.replace(/[^A-Za-z0-9-]+/g, "_")}`;

/**
 * Read-only invoice behind an unguessable link. No session and no cookies are read, so nothing
 * session-specific (last_seen_at, Origin checks) runs. Unknown, disabled and non-issued all give the same 404.
 */
export function publicInvoiceRoutes() {
  const r = new Hono<Env>();
  r.use("*", async (c, next) => {
    publicHeaders(c);
    await next();
  });
  const notFound = (c: Context<Env>) => c.json({ error: { code: "not_found", message: "Not found" } }, 404);

  r.get("/invoices/:token", async (c) => {
    const inv = await sharedInvoice(c.get("deps").db, c.req.param("token"));
    if (!inv) return notFound(c);
    c.header("content-security-policy", PUBLIC_CSP);
    c.header("content-type", "text/html; charset=utf-8");
    return c.body(inv.html);
  });

  r.get("/invoices/:token/pdf", async (c) => {
    const deps = c.get("deps");
    const inv = await sharedInvoice(deps.db, c.req.param("token"));
    if (!inv) return notFound(c);
    if (!deps.pdf) return c.json({ error: { code: "internal", message: "PDF rendering is not available on this server" } }, 503);
    const pdf = await deps.pdf.render(inv.html);
    c.header("content-type", "application/pdf");
    c.header("content-disposition", `inline; filename="${fileBase(inv.number)}.pdf"`);
    return c.body(pdf as Uint8Array<ArrayBuffer>);
  });

  r.all("*", notFound);
  return r;
}
