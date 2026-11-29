import { Hono } from "hono";
import type { Env } from "../../context.ts";
import { requireSession } from "../auth/routes.ts";
import { amount, fail, instant, obj, str, uuid } from "../../../../../packages/contracts/src/index.ts";
import { computeLines, InvoiceRuleError, isValidNip, normalizeNip } from "../../../../../packages/domain/src/invoices.ts";
import { addPayment, buildPreview, createDraft, deleteDraft, invoiceDetail, issueInvoice, listInvoices, parseDraft, removePayment, updateDraft } from "./service.ts";
import { enqueueKsef, ksefDetail, operatorAction } from "../ksef/service.ts";
import { openReceivables } from "../ledger/service.ts";
import { BUILTIN_ID, checkTemplate, createTemplate, getTemplate, listTemplates, saveTemplate, setDefaultTemplate } from "./templates.ts";

function party(o: Record<string, unknown>) {
  const nip = normalizeNip(str(o, "nip", { max: 20 })!);
  if (!isValidNip(nip)) throw fail("validation_failed", "Invalid NIP checksum", 400, { field: "nip" });
  return {
    name: str(o, "name", { max: 256, min: 1 })!,
    nip,
    addressLine1: str(o, "addressLine1", { max: 200, min: 1 })!,
    addressLine2: str(o, "addressLine2", { max: 200, optional: true }) ?? "",
    email: str(o, "email", { max: 200, optional: true }) ?? "",
  };
}

function ver(o: Record<string, unknown>) {
  if (typeof o.version !== "number") throw fail("validation_failed", "version is required", 400, { field: "version" });
  return o.version;
}

const templateIdParam = (v: string) => (v === BUILTIN_ID ? v : uuid(v, "id"));
function templateHtml(o: Record<string, unknown>): string {
  const html = o.html;
  if (typeof html !== "string" || !html.trim()) throw fail("validation_failed", "html is required", 400, { field: "html" });
  if (html.length > 200_000) throw fail("validation_failed", "Template is too long", 400, { field: "html" });
  return html;
}

export function invoiceRoutes() {
  const r = new Hono<Env>();
  r.use("*", requireSession);

  // Stateless totals for the editor, so the browser never does invoice arithmetic.
  r.post("/totals", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    if (!Array.isArray(o.lines)) throw fail("validation_failed", "lines must be an array", 400, { field: "lines" });
    try {
      const t = computeLines(o.lines.map((l: any) => ({ name: String(l?.name ?? ""), unit: String(l?.unit ?? ""), quantity: String(l?.quantity ?? ""), unitNetPrice: String(l?.unitNetPrice ?? ""), vatRate: String(l?.vatRate ?? "") })) as any);
      return c.json({ totals: { netMinor: t.netMinor, vatMinor: t.vatMinor, grossMinor: t.grossMinor, byRate: t.byRate } });
    } catch (e) {
      if (e instanceof InvoiceRuleError) throw fail("validation_failed", e.message, 400, e.field ? { field: e.field } : undefined);
      throw e;
    }
  });

  r.get("/seller", async (c) => {
    const [s] = await c.get("deps").db`select * from seller_profile where id = 1`;
    return c.json({
      seller: s
        ? { name: s.name, nip: s.nip, addressLine1: s.address_line1, addressLine2: s.address_line2, bankAccount: s.bank_account, email: s.email, vatStatus: s.vat_status, exemptionBasis: s.exemption_basis, confirmedAt: s.confirmed_at }
        : null,
      environment: c.get("deps").config.ksefEnvironment,
    });
  });

  r.put("/seller", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const p = party(o);
    const vatStatus = o.vatStatus === "exempt" ? "exempt" : o.vatStatus === "vat" ? "vat" : null;
    if (!vatStatus) throw fail("validation_failed", "vatStatus must be vat or exempt", 400, { field: "vatStatus" });
    const basis = str(o, "exemptionBasis", { max: 256, optional: true }) ?? "";
    if (vatStatus === "exempt" && !basis) throw fail("validation_failed", "Exemption basis is required", 400, { field: "exemptionBasis" });
    const bank = (str(o, "bankAccount", { max: 40, optional: true }) ?? "").replace(/\s/g, "");
    // Any edit clears the owner confirmation, so production stays blocked until re-confirmed.
    await c.get("deps").db`
      insert into seller_profile (id, name, nip, address_line1, address_line2, bank_account, email, vat_status, exemption_basis, confirmed_at)
      values (1, ${p.name}, ${p.nip}, ${p.addressLine1}, ${p.addressLine2}, ${bank}, ${p.email}, ${vatStatus}, ${basis}, null)
      on conflict (id) do update set name = excluded.name, nip = excluded.nip, address_line1 = excluded.address_line1, address_line2 = excluded.address_line2,
        bank_account = excluded.bank_account, email = excluded.email, vat_status = excluded.vat_status, exemption_basis = excluded.exemption_basis,
        confirmed_at = null, updated_at = now()`;
    return c.json({ ok: true });
  });

  r.get("/buyers", async (c) => {
    const rows = await c.get("deps").db`select id, name, nip, address_line1, address_line2, email from buyers where archived_at is null order by name`;
    return c.json({ buyers: rows.map((b: any) => ({ id: b.id, name: b.name, nip: b.nip, addressLine1: b.address_line1, addressLine2: b.address_line2, email: b.email })) });
  });

  r.post("/buyers", async (c) => {
    const p = party(obj(await c.req.json().catch(() => null)));
    const [b] = await c.get("deps").db`insert into buyers (name, nip, address_line1, address_line2, email) values (${p.name}, ${p.nip}, ${p.addressLine1}, ${p.addressLine2}, ${p.email}) returning id`;
    return c.json({ id: b.id }, 201);
  });

  // Editing a buyer never touches issued invoices: they hold their own snapshot.
  r.put("/buyers/:id", async (c) => {
    const id = uuid(c.req.param("id"), "id");
    const p = party(obj(await c.req.json().catch(() => null)));
    const rows = await c.get("deps").db`update buyers set name = ${p.name}, nip = ${p.nip}, address_line1 = ${p.addressLine1}, address_line2 = ${p.addressLine2}, email = ${p.email}, updated_at = now() where id = ${id} returning id`;
    if (!rows.length) throw fail("not_found", "Buyer not found", 404);
    return c.json({ ok: true });
  });

  r.get("/invoices", async (c) => {
    const db = c.get("deps").db;
    const [invoices, receivables] = await Promise.all([listInvoices(db), openReceivables(db)]);
    return c.json({ invoices, openReceivables: receivables });
  });

  r.post("/invoices", async (c) => {
    const deps = c.get("deps");
    const o = obj(await c.req.json().catch(() => null));
    const d = parseDraft(o, "vat");
    d.buyerId = uuid(d.buyerId, "buyerId");
    const id = await createDraft(deps.db, deps.config.ksefEnvironment, d);
    return c.json(await invoiceDetail(deps.db, id), 201);
  });

  r.get("/invoices/:id", async (c) => c.json(await invoiceDetail(c.get("deps").db, uuid(c.req.param("id"), "id"))));

  r.put("/invoices/:id", async (c) => {
    const deps = c.get("deps");
    const id = uuid(c.req.param("id"), "id");
    const o = obj(await c.req.json().catch(() => null));
    const [k] = await deps.db`select kind from invoices where id = ${id}`;
    if (!k) throw fail("not_found", "Invoice not found", 404);
    const d = parseDraft(o, k.kind);
    d.buyerId = uuid(d.buyerId, "buyerId");
    await updateDraft(deps.db, id, ver(o), d);
    return c.json(await invoiceDetail(deps.db, id));
  });

  r.delete("/invoices/:id", async (c) => {
    await deleteDraft(c.get("deps").db, uuid(c.req.param("id"), "id"));
    return c.json({ ok: true });
  });

  r.post("/invoices/:id/corrections", async (c) => {
    const deps = c.get("deps");
    const id = uuid(c.req.param("id"), "id");
    const d = parseDraft(obj(await c.req.json().catch(() => null)), "correction");
    d.buyerId = uuid(d.buyerId, "buyerId");
    const cid = await createDraft(deps.db, deps.config.ksefEnvironment, d, id);
    return c.json(await invoiceDetail(deps.db, cid), 201);
  });

  r.get("/invoices/:id/preview", async (c) => {
    const html = await buildPreview(c.get("deps").db, uuid(c.req.param("id"), "id"));
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-ancestors 'self'" } });
  });

  r.get("/invoices/:id/document", async (c) => {
    const id = uuid(c.req.param("id"), "id");
    const [inv] = await c.get("deps").db`select number, document_html, document_sha256 from invoices where id = ${id} and status = 'issued'`;
    if (!inv) throw fail("not_found", "Issued document not found", 404);
    const file = `faktura-${String(inv.number).replace(/[^A-Za-z0-9-]+/g, "_")}.html`;
    return new Response(inv.document_html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-disposition": `attachment; filename="${file}"`,
        "x-document-sha256": inv.document_sha256,
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-ancestors 'self'",
      },
    });
  });

  r.get("/invoices/:id/pdf", async (c) => {
    const deps = c.get("deps");
    const id = uuid(c.req.param("id"), "id");
    if (!deps.pdf) throw fail("internal", "PDF rendering is not available on this server", 503);
    const [inv] = await deps.db`select number, status from invoices where id = ${id}`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    // Issued: rendered from the stored, hashed document, so the PDF always matches it.
    const html = await buildPreview(deps.db, id);
    const pdf = await deps.pdf.render(html);
    const file = inv.status === "issued" ? `faktura-${String(inv.number).replace(/[^A-Za-z0-9-]+/g, "_")}.pdf` : "szkic-faktury.pdf";
    return new Response(pdf, { headers: { "content-type": "application/pdf", "content-disposition": `${c.req.query("inline") === "1" ? "inline" : "attachment"}; filename="${file}"`, "cache-control": "no-store" } });
  });

  r.get("/templates", async (c) => c.json({ templates: await listTemplates(c.get("deps").db) }));

  r.get("/templates/:id", async (c) => c.json(await getTemplate(c.get("deps").db, templateIdParam(c.req.param("id")))));

  r.post("/templates", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const name = str(o, "name", { min: 1, max: 80 })!;
    const html = templateHtml(o);
    return c.json(await createTemplate(c.get("deps").db, name, html, c.get("deps").pdf), 201);
  });

  r.put("/templates/:id", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const name = str(o, "name", { min: 1, max: 80 })!;
    return c.json(await saveTemplate(c.get("deps").db, templateIdParam(c.req.param("id")), name, templateHtml(o), c.get("deps").pdf));
  });

  r.post("/templates/:id/default", async (c) => c.json({ templates: await setDefaultTemplate(c.get("deps").db, templateIdParam(c.req.param("id"))) }));

  // Live preview while editing: renders the posted source with sample data. Never stored.
  r.post("/templates/preview", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const res = await checkTemplate(templateHtml(o), c.get("deps").pdf);
    return c.json({ html: res.html, missing: res.missing });
  });

  r.post("/templates/preview.pdf", async (c) => {
    const deps = c.get("deps");
    if (!deps.pdf) throw fail("internal", "PDF rendering is not available on this server", 503);
    const o = obj(await c.req.json().catch(() => null));
    const res = await checkTemplate(templateHtml(o), deps.pdf);
    return new Response(await deps.pdf.render(res.html), { headers: { "content-type": "application/pdf", "content-disposition": 'inline; filename="wzor.pdf"', "cache-control": "no-store" } });
  });

  r.post("/invoices/:id/issue", async (c) => {
    const deps = c.get("deps");
    const id = uuid(c.req.param("id"), "id");
    const res = await issueInvoice(deps.db, id, { allowProduction: process.env.KSEF_ALLOW_PRODUCTION === "true" });
    return c.json({ ...res, invoice: await invoiceDetail(deps.db, id) });
  });

  r.post("/invoices/:id/payments", async (c) => {
    const deps = c.get("deps");
    const id = uuid(c.req.param("id"), "id");
    const o = obj(await c.req.json().catch(() => null));
    let res;
    if (o.newTransaction) {
      const n = obj(o.newTransaction);
      res = await addPayment(deps.db, id, { newTransaction: { amountMinor: amount(n), occurredAt: instant(n, "occurredAt")!, description: str(n, "description", { max: 500, optional: true }) ?? "" } });
    } else {
      res = await addPayment(deps.db, id, { transactionId: uuid(o.transactionId, "transactionId"), amountMinor: o.amountMinor === undefined ? undefined : amount(o) });
    }
    return c.json(res, 201);
  });

  r.delete("/invoices/:id/payments/:paymentId", async (c) => {
    const res = await removePayment(c.get("deps").db, uuid(c.req.param("id"), "id"), uuid(c.req.param("paymentId"), "paymentId"));
    return c.json({ settlement: res });
  });

  r.post("/invoices/:id/ksef", async (c) => {
    const deps = c.get("deps");
    const res = await enqueueKsef(deps.db, uuid(c.req.param("id"), "id"));
    return c.json(res, res.created ? 202 : 200);
  });

  r.get("/invoices/:id/ksef", async (c) => c.json(await ksefDetail(c.get("deps").db, uuid(c.req.param("id"), "id"))));

  r.get("/invoices/:id/ksef/upo", async (c) => {
    const [k] = await c.get("deps").db`select upo_xml, ksef_number from ksef_submissions where invoice_id = ${uuid(c.req.param("id"), "id")}`;
    if (!k?.upo_xml) throw fail("not_found", "UPO not available yet", 404);
    return new Response(k.upo_xml, { headers: { "content-type": "application/xml", "content-disposition": `attachment; filename="UPO-${k.ksef_number}.xml"` } });
  });

  r.post("/invoices/:id/ksef/operator", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const action = o.action;
    if (action !== "retry_reconcile" && action !== "mark_rejected_resend") throw fail("validation_failed", "Unknown operator action", 400, { field: "action" });
    const note = str(o, "note", { max: 500, min: 3 })!;
    return c.json(await operatorAction(c.get("deps").db, uuid(c.req.param("id"), "id"), action, note));
  });

  return r;
}
