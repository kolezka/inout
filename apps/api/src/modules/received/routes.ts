import { Hono } from "hono";
import type { Env } from "../../context.ts";
import { fail, obj, uuid } from "../../../../../packages/contracts/src/index.ts";
import { isIsoDate } from "../../../../../packages/domain/src/invoices.ts";
import { requireSession } from "../auth/routes.ts";
import {
  MAX_FILE,
  getReceived,
  listReceived,
  nextToReview,
  parseReview,
  readFile,
  removeReceived,
  retryExtraction,
  saveReview,
  setPaid,
  supplierHistory,
  upload,
} from "./service.ts";

// The stored file is shown in an iframe or img on the review screen; nothing in it may run.
// Chrome refuses to open its PDF viewer in a sandboxed document, so PDFs rely on default-src 'none' alone.
const FILE_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'";
const fileCsp = (mime: string) => (mime === "application/pdf" ? FILE_CSP : `${FILE_CSP}; sandbox`);

export function receivedRoutes() {
  const r = new Hono<Env>();
  r.use("*", requireSession);

  r.get("/", async (c) => c.json({ invoices: await listReceived(c.get("deps").db) }));

  // Raw body: the file itself, its name URI-encoded in X-File-Name. The global 256 KB limit is lifted for this route only.
  r.post("/", async (c) => {
    const len = Number(c.req.header("content-length") ?? "0");
    if (len > MAX_FILE) throw fail("validation_failed", "File is larger than 20 MB", 413, { field: "file" });
    let name = "faktura";
    try {
      name = decodeURIComponent(c.req.header("x-file-name") ?? "faktura");
    } catch {
      throw fail("validation_failed", "X-File-Name must be URI-encoded", 400, { field: "fileName" });
    }
    const buf = new Uint8Array(await c.req.arrayBuffer());
    return c.json({ invoice: await upload(c.get("deps"), name, buf) }, 201);
  });

  r.get("/:id", async (c) => {
    const db = c.get("deps").db;
    const id = uuid(c.req.param("id"), "id");
    const invoice = await getReceived(db, id);
    const [history, next] = await Promise.all([supplierHistory(db, invoice.supplierTaxId, id), nextToReview(db, id)]);
    return c.json({ invoice, supplierHistory: history, next });
  });

  r.get("/:id/file", async (c) => {
    const f = await readFile(c.get("deps").db, uuid(c.req.param("id"), "id"));
    c.header("content-type", f.mime);
    c.header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    c.header("content-security-policy", fileCsp(f.mime));
    c.header("x-content-type-options", "nosniff");
    c.header("cache-control", "private, max-age=3600");
    return c.body(f.data as Uint8Array<ArrayBuffer>);
  });

  r.put("/:id", async (c) => {
    const d = parseReview(await c.req.json().catch(() => null));
    return c.json({ invoice: await saveReview(c.get("deps").db, uuid(c.req.param("id"), "id"), d, false) });
  });

  r.post("/:id/accept", async (c) => {
    const d = parseReview(await c.req.json().catch(() => null));
    return c.json({ invoice: await saveReview(c.get("deps").db, uuid(c.req.param("id"), "id"), d, true) });
  });

  r.post("/:id/paid", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    if (typeof o.version !== "number") throw fail("validation_failed", "version is required", 400, { field: "version" });
    const paidOn = o.paidOn === null || o.paidOn === undefined || o.paidOn === "" ? null : o.paidOn;
    if (paidOn !== null && (typeof paidOn !== "string" || !isIsoDate(paidOn))) throw fail("validation_failed", "paidOn must be a date YYYY-MM-DD", 400, { field: "paidOn" });
    return c.json({ invoice: await setPaid(c.get("deps").db, uuid(c.req.param("id"), "id"), o.version, paidOn as string | null) });
  });

  r.post("/:id/extract", async (c) => c.json({ invoice: await retryExtraction(c.get("deps"), uuid(c.req.param("id"), "id")) }));

  r.delete("/:id", async (c) => {
    await removeReceived(c.get("deps").db, uuid(c.req.param("id"), "id"));
    return c.body(null, 204);
  });

  return r;
}
