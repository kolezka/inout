import { Hono } from "hono";
import type { Env } from "../../context.ts";
import { requireSession } from "../auth/routes.ts";
import { amount, fail, instant, obj, str, uuid } from "../../../../../packages/contracts/src/index.ts";
import { computeLines, invoiceFileName, InvoiceRuleError, isIsoDate, isLumpSumRate, LUMP_SUM_RATES, isValidNip, normalizeNip } from "../../../../../packages/domain/src/invoices.ts";
import { parseTaxId, TaxIdError } from "../../../../../packages/domain/src/parties.ts";
import { manualFx } from "./nbp.ts";
import { isInvoiceCurrency } from "../../../../../packages/domain/src/money.ts";
import { manualReceipt } from "../ksef/manual.ts";
import { fxReferenceDate, periodRate } from "./periodic-fx.ts";
import { addPayment, buildPreview, fillIncomeFx, createDraft, deleteInvoice, duplicateInvoice, editIssuedInvoice, importedNoDocument, invoiceDetail, isoDate, issueInvoice, listInvoices, parseDraft, removePayment, restoreInvoice, updateDraft } from "./service.ts";
import { enqueueKsef, invoiceXml, ksefDetail, operatorAction } from "../ksef/service.ts";
import { openReceivables } from "../ledger/service.ts";
import { BUILTIN_ID, isBuiltinId, checkTemplate, createTemplate, getTemplate, installGalleryTemplate, listTemplates, saveTemplate, setDefaultTemplate } from "./templates.ts";
import { GALLERY, galleryPreset } from "./gallery.ts";
import { recordEvent, sourceOf } from "./events.ts";
import { addAttachment, readAttachment, removeAttachment } from "./attachments.ts";
import { disableShare, enableShare } from "./share.ts";
import { contentDisposition, rawFile } from "../../uploads.ts";
import { storePreview, takePreview } from "./preview-store.ts";
import { numberingView, parseNumberingInput, SERIES_KINDS, updateNumbering, type SeriesKind } from "./numbering.ts";

// Owner-written HTML: inline styles, data: images and fonts, no scripts, framed only by this app.
const DOCUMENT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-ancestors 'self'";

const LOGO_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const LOGO_MAX = 200_000;
// Same rule as the seller_profile check: a raster data URI or nothing. SVG can carry script.
function sellerLogo(o: Record<string, unknown>): string {
  const v = o.logo;
  if (v === undefined || v === null || v === "") return "";
  if (typeof v !== "string" || !LOGO_RE.test(v)) throw fail("validation_failed", "logo must be a PNG, JPEG or WebP data URI", 400, { field: "logo" });
  if (v.length > LOGO_MAX) throw fail("validation_failed", "logo is too large", 400, { field: "logo" });
  return v;
}

function party(o: Record<string, unknown>) {
  const nip = normalizeNip(str(o, "nip", { max: 20 })!).toUpperCase().replace(/^PL/, "");
  if (!isValidNip(nip)) throw fail("validation_failed", "Invalid NIP checksum", 400, { field: "nip" });
  return {
    name: str(o, "name", { max: 256, min: 1 })!,
    nip,
    addressLine1: str(o, "addressLine1", { max: 200, min: 1 })!,
    addressLine2: str(o, "addressLine2", { max: 200, optional: true }) ?? "",
    email: str(o, "email", { max: 200, optional: true }) ?? "",
  };
}

/** Buyer fields: tax id in any accepted spelling (PL7422265291, DE123456789, a US EIN) plus country and language. */
function buyerInput(o: Record<string, unknown>) {
  const country = str(o, "countryCode", { max: 2, optional: true });
  const rawId = typeof o.taxId === "string" ? o.taxId : typeof o.nip === "string" ? o.nip : "";
  if (rawId.length > 60) throw fail("validation_failed", "Tax id too long", 400, { field: "taxId" });
  let id;
  try {
    id = parseTaxId(rawId, country ?? undefined);
  } catch (e) {
    if (e instanceof TaxIdError) throw fail("validation_failed", e.message, 400, { field: "taxId" });
    throw e;
  }
  const language = o.language === undefined ? (id.kind === "domestic" ? "pl" : "en") : o.language;
  if (language !== "pl" && language !== "en") throw fail("validation_failed", "language must be pl or en", 400, { field: "language" });
  return {
    name: str(o, "name", { max: 256, min: 1 })!,
    kind: id.kind,
    countryCode: id.countryCode,
    taxId: id.taxId,
    nip: id.kind === "domestic" ? id.taxId : null,
    language,
    addressLine1: str(o, "addressLine1", { max: 200, min: 1 })!,
    addressLine2: str(o, "addressLine2", { max: 200, optional: true }) ?? "",
    email: str(o, "email", { max: 200, optional: true }) ?? "",
  };
}

const buyerApi = (b: any) => ({ id: b.id, name: b.name, kind: b.kind, countryCode: b.country_code, taxId: b.tax_id, nip: b.nip, language: b.language, addressLine1: b.address_line1, addressLine2: b.address_line2, email: b.email });

const settled = (o: Record<string, unknown>) => (o.settledMinor === undefined ? undefined : amount(o, "settledMinor"));

function ver(o: Record<string, unknown>) {
  if (typeof o.version !== "number") throw fail("validation_failed", "version is required", 400, { field: "version" });
  return o.version;
}

const templateIdParam = (v: string) => (isBuiltinId(v) ? v : uuid(v, "id"));
function templateLanguage(o: Record<string, unknown>) {
  if (o.language === undefined) return "pl" as const;
  if (o.language !== "pl" && o.language !== "en") throw fail("validation_failed", "language must be pl or en", 400, { field: "language" });
  return o.language;
}
function templateHtml(o: Record<string, unknown>): string {
  const html = o.html;
  if (typeof html !== "string" || !html.trim()) throw fail("validation_failed", "html is required", 400, { field: "html" });
  if (html.length > 200_000) throw fail("validation_failed", "Template is too long", 400, { field: "html" });
  return html;
}

const confirmationColumn = { test: "test_confirmed_at", demo: "demo_confirmed_at", prod: "confirmed_at" } as const;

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

  // The NBP rate the issue step would use for these dates; the editor shows it before issue.
  r.get("/fx-preview", async (c) => {
    const currency = c.req.query("currency");
    if (!isInvoiceCurrency(currency) || currency === "PLN") throw fail("validation_failed", "currency must be a supported foreign currency", 400, { field: "currency" });
    const dates: Record<string, string> = {};
    for (const k of ["saleDate", "issueDate"]) {
      const v = c.req.query(k);
      if (!isIsoDate(v)) throw fail("validation_failed", `${k} must be YYYY-MM-DD`, 400, { field: k });
      dates[k] = v;
    }
    const fx = c.get("deps").fx;
    if (!fx) throw fail("fx_unavailable", "No exchange-rate source configured", 503);
    const method = c.req.query("vatMethod");
    if (method !== undefined && method !== "nbp" && method !== "income") throw fail("validation_failed", "Unsupported VAT method", 400, { field: "vatMethod" });
    const before = fxReferenceDate(dates.saleDate!, dates.issueDate!, method);
    return c.json(method ? await periodRate(before, fx) : await fx(currency, before));
  });

  r.get("/seller", async (c) => {
    const { db, config } = c.get("deps");
    const [s] = await db`select * from seller_profile where id = 1`;
    const column = confirmationColumn[config.ksefEnvironment];
    return c.json({
      seller: s
        ? { name: s.name, nip: s.nip, addressLine1: s.address_line1, addressLine2: s.address_line2, bankAccount: s.bank_account, bankName: s.bank_name, swift: s.swift, signatoryName: s.signatory_name, incomeTaxForm: s.income_tax_form, lumpSumRate: s.lump_sum_rate ?? null, email: s.email, vatStatus: s.vat_status, exemptionBasis: s.exemption_basis, logo: s.logo, confirmedAt: s[column] }
        : null,
      revision: s?.revision ?? null,
      environment: config.ksefEnvironment,
    });
  });

  r.post("/seller/confirm", async (c) => {
    const { db, config } = c.get("deps");
    const body = obj(await c.req.json().catch(() => null));
    if (body.confirmed !== true) throw fail("validation_failed", "Explicit seller confirmation is required", 400);
    const revision = uuid(body.revision, "revision");
    if (body.environment !== config.ksefEnvironment) throw fail("conflict", "KSeF environment changed; reload settings", 409);
    const column = confirmationColumn[config.ksefEnvironment];
    const [saved] = await db`update seller_profile set ${db(column)} = coalesce(${db(column)}, now())
      where id = 1 and revision = ${revision} returning id`;
    if (!saved) throw fail("conflict", "Seller profile changed; review the saved data again", 409);
    return c.json({ ok: true });
  });

  r.put("/seller", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const p = party(o);
    const vatStatus = o.vatStatus === "exempt" ? "exempt" : o.vatStatus === "vat" ? "vat" : null;
    if (!vatStatus) throw fail("validation_failed", "vatStatus must be vat or exempt", 400, { field: "vatStatus" });
    const basis = str(o, "exemptionBasis", { max: 256, optional: true }) ?? "";
    if (vatStatus === "exempt" && !basis) throw fail("validation_failed", "Exemption basis is required", 400, { field: "exemptionBasis" });
    const bank = (str(o, "bankAccount", { max: 40, optional: true }) ?? "").replace(/\s/g, "");
    const bankName = str(o, "bankName", { max: 100, optional: true }) ?? "";
    const swift = (str(o, "swift", { max: 11, optional: true }) ?? "").toUpperCase();
    if (swift && !/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(swift)) throw fail("validation_failed", "swift must be an 8 or 11 character BIC", 400, { field: "swift" });
    const signatoryName = str(o, "signatoryName", { max: 100, optional: true }) ?? "";
    const incomeTaxForm = String(o.incomeTaxForm ?? "none");
    if (!["none", "lump_sum", "scale", "linear"].includes(incomeTaxForm)) throw fail("validation_failed", "incomeTaxForm must be none, lump_sum, scale or linear", 400, { field: "incomeTaxForm" });
    const rawRate = o.lumpSumRate ?? null;
    if (rawRate !== null && rawRate !== "" && !isLumpSumRate(rawRate)) throw fail("validation_failed", `lumpSumRate must be one of ${LUMP_SUM_RATES.join(", ")}`, 400, { field: "lumpSumRate" });
    // A default rate only applies to ryczałt.
    const lumpSumRate = incomeTaxForm === "lump_sum" && rawRate ? rawRate : null;
    const logo = sellerLogo(o);
    // Any edit clears the owner confirmation, so production stays blocked until re-confirmed.
    await c.get("deps").db`
      insert into seller_profile (id, name, nip, address_line1, address_line2, bank_account, bank_name, swift, signatory_name, income_tax_form, lump_sum_rate, email, vat_status, exemption_basis, logo, confirmed_at)
      values (1, ${p.name}, ${p.nip}, ${p.addressLine1}, ${p.addressLine2}, ${bank}, ${bankName}, ${swift}, ${signatoryName}, ${incomeTaxForm}, ${lumpSumRate}, ${p.email}, ${vatStatus}, ${basis}, ${logo}, null)
      on conflict (id) do update set name = excluded.name, nip = excluded.nip, address_line1 = excluded.address_line1, address_line2 = excluded.address_line2,
        bank_account = excluded.bank_account, bank_name = excluded.bank_name, swift = excluded.swift, signatory_name = excluded.signatory_name, income_tax_form = excluded.income_tax_form, lump_sum_rate = excluded.lump_sum_rate, email = excluded.email, vat_status = excluded.vat_status, exemption_basis = excluded.exemption_basis,
        logo = excluded.logo, confirmed_at = null, updated_at = now()`;
    return c.json({ ok: true });
  });

  // Number templates and counters of the current KSeF environment; issued numbers never change.
  r.get("/numbering", async (c) => {
    const deps = c.get("deps");
    return c.json(await numberingView(deps.db, deps.config.ksefEnvironment, isoDate(new Date())));
  });

  r.put("/numbering/:kind", async (c) => {
    const deps = c.get("deps");
    const kind = c.req.param("kind") as SeriesKind;
    if (!SERIES_KINDS.includes(kind)) throw fail("validation_failed", "kind must be vat or correction", 400, { field: "kind" });
    const input = parseNumberingInput(obj(await c.req.json().catch(() => null)));
    return c.json(await updateNumbering(deps.db, deps.config.ksefEnvironment, kind, input, isoDate(new Date())));
  });

  r.get("/buyers", async (c) => {
    const rows = await c.get("deps").db`select * from buyers where archived_at is null order by name`;
    return c.json({ buyers: rows.map(buyerApi) });
  });

  r.post("/buyers", async (c) => {
    const p = buyerInput(obj(await c.req.json().catch(() => null)));
    const [b] = await c.get("deps").db`insert into buyers (name, kind, country_code, tax_id, nip, language, address_line1, address_line2, email)
      values (${p.name}, ${p.kind}, ${p.countryCode}, ${p.taxId}, ${p.nip}, ${p.language}, ${p.addressLine1}, ${p.addressLine2}, ${p.email}) returning *`;
    return c.json(buyerApi(b), 201);
  });

  // Editing a buyer never touches issued invoices: they hold their own snapshot.
  r.put("/buyers/:id", async (c) => {
    const id = uuid(c.req.param("id"), "id");
    const p = buyerInput(obj(await c.req.json().catch(() => null)));
    const rows = await c.get("deps").db`update buyers set name = ${p.name}, kind = ${p.kind}, country_code = ${p.countryCode}, tax_id = ${p.taxId}, nip = ${p.nip}, language = ${p.language},
      address_line1 = ${p.addressLine1}, address_line2 = ${p.addressLine2}, email = ${p.email}, updated_at = now() where id = ${id} returning id`;
    if (!rows.length) throw fail("not_found", "Buyer not found", 404);
    return c.json({ ok: true });
  });

  r.get("/invoices", async (c) => {
    const db = c.get("deps").db;
    const deleted = c.req.query("deleted");
    if (deleted !== undefined && deleted !== "true" && deleted !== "false") throw fail("validation_failed", "deleted must be true or false", 400, { field: "deleted" });
    const [invoices, receivables] = await Promise.all([listInvoices(db, { deleted: deleted === "true" }), openReceivables(db)]);
    return c.json({ invoices, openReceivables: receivables });
  });

  r.post("/invoices", async (c) => {
    const deps = c.get("deps");
    const o = obj(await c.req.json().catch(() => null));
    const d = parseDraft(o, "vat");
    d.buyerId = uuid(d.buyerId, "buyerId");
    const id = await createDraft(deps.db, deps.config.ksefEnvironment, d, { source: sourceOf(c) });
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

  // Same body as the draft save. Only for an issued invoice not yet sent to KSeF; it keeps its number.
  r.put("/invoices/:id/issued", async (c) => {
    const deps = c.get("deps");
    const id = uuid(c.req.param("id"), "id");
    const o = obj(await c.req.json().catch(() => null));
    const [k] = await deps.db`select kind from invoices where id = ${id}`;
    if (!k) throw fail("not_found", "Invoice not found", 404);
    const d = parseDraft(o, k.kind);
    d.buyerId = uuid(d.buyerId, "buyerId");
    await editIssuedInvoice(deps.db, id, ver(o), d, { scope: deps.config, pdf: deps.pdf, fx: deps.fx, source: sourceOf(c) });
    return c.json(await invoiceDetail(deps.db, id));
  });

  r.delete("/invoices/:id", async (c) => {
    const res = await deleteInvoice(c.get("deps").db, uuid(c.req.param("id"), "id"), sourceOf(c));
    return c.json({ ok: true, mode: res.mode });
  });

  r.post("/invoices/:id/restore", async (c) => {
    const deps = c.get("deps");
    const id = uuid(c.req.param("id"), "id");
    await restoreInvoice(deps.db, id, sourceOf(c), deps.config);
    return c.json(await invoiceDetail(deps.db, id));
  });

  r.post("/invoices/:id/corrections", async (c) => {
    const deps = c.get("deps");
    const id = uuid(c.req.param("id"), "id");
    const d = parseDraft(obj(await c.req.json().catch(() => null)), "correction");
    d.buyerId = uuid(d.buyerId, "buyerId");
    const cid = await createDraft(deps.db, deps.config.ksefEnvironment, d, { source: sourceOf(c), correctedId: id });
    return c.json(await invoiceDetail(deps.db, cid), 201);
  });

  r.post("/invoices/:id/duplicate", async (c) => {
    const { db, config } = c.get("deps");
    const id = await duplicateInvoice(db, uuid(c.req.param("id"), "id"), isoDate(new Date()), sourceOf(c), config);
    return c.json(await invoiceDetail(db, id), 201);
  });

  r.get("/invoices/:id/preview", async (c) => {
    const deps = c.get("deps");
    const html = await buildPreview(deps.db, uuid(c.req.param("id"), "id"), deps.pdf);
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": DOCUMENT_CSP } });
  });

  r.get("/invoices/:id/document", async (c) => {
    const id = uuid(c.req.param("id"), "id");
    const db = c.get("deps").db;
    const [inv] = await db`select number, origin, document_html, document_sha256 from invoices where id = ${id} and status = 'issued'`;
    if (!inv) throw fail("not_found", "Issued document not found", 404);
    if (inv.origin === "imported") throw importedNoDocument();
    await recordEvent(db, id, "html_downloaded", sourceOf(c));
    const file = invoiceFileName(inv.number, "html");
    return new Response(inv.document_html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-disposition": `attachment; filename="${file}"`,
        "x-document-sha256": inv.document_sha256,
        "content-security-policy": DOCUMENT_CSP,
      },
    });
  });

  r.get("/invoices/:id/pdf", async (c) => {
    const deps = c.get("deps");
    const id = uuid(c.req.param("id"), "id");
    const [inv] = await deps.db`select number, status, origin from invoices where id = ${id}`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    if (inv.origin === "imported") throw importedNoDocument();
    if (!deps.pdf) throw fail("internal", "PDF rendering is not available on this server", 503);
    // Issued: rendered from the stored, hashed document, so the PDF always matches it.
    const html = await buildPreview(deps.db, id, deps.pdf);
    const pdf = await deps.pdf.render(html);
    // The inline preview is viewing, not a download. Recorded after rendering, so a failed render leaves no event.
    if (c.req.query("inline") !== "1") await recordEvent(deps.db, id, "pdf_downloaded", sourceOf(c));
    const file = inv.status === "issued" ? invoiceFileName(inv.number, "pdf") : "szkic-faktury.pdf";
    return new Response(pdf, { headers: { "content-type": "application/pdf", "content-disposition": `${c.req.query("inline") === "1" ? "inline" : "attachment"}; filename="${file}"`, "cache-control": "no-store" } });
  });

  r.get("/templates", async (c) => c.json({ templates: await listTemplates(c.get("deps").db) }));

  // Ready-made designs; adding one copies it into the owner's templates.
  r.get("/templates/gallery", (c) => c.json({ gallery: GALLERY.map(({ slug, name, description }) => ({ slug, name, description })) }));

  r.get("/templates/gallery/:slug", (c) => c.json(galleryPreset(c.req.param("slug"))));

  r.post("/templates/gallery/:slug", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    return c.json(await installGalleryTemplate(c.get("deps").db, c.req.param("slug"), templateLanguage(o), c.get("deps").pdf), 201);
  });

  r.get("/templates/:id", async (c) => c.json(await getTemplate(c.get("deps").db, templateIdParam(c.req.param("id")))));

  r.post("/templates", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const name = str(o, "name", { min: 1, max: 80 })!;
    const html = templateHtml(o);
    return c.json(await createTemplate(c.get("deps").db, name, html, c.get("deps").pdf, templateLanguage(o)), 201);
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
    const res = await checkTemplate(templateHtml(o), c.get("deps").pdf, templateLanguage(o));
    return c.json({ html: res.html, missing: res.missing, frameToken: storePreview(res.html) });
  });

  // The editor's frame loads the last rendered sample by token. A srcdoc frame would inherit the app's CSP,
  // which blocks the template's <style>; a response of its own carries the document CSP instead.
  r.get("/templates/preview/:token", (c) => {
    const html = takePreview(c.req.param("token"));
    if (html === undefined) throw fail("not_found", "Preview expired", 404);
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": DOCUMENT_CSP, "cache-control": "no-store" } });
  });

  r.post("/templates/preview.pdf", async (c) => {
    const deps = c.get("deps");
    if (!deps.pdf) throw fail("internal", "PDF rendering is not available on this server", 503);
    const o = obj(await c.req.json().catch(() => null));
    const res = await checkTemplate(templateHtml(o), deps.pdf, templateLanguage(o));
    return new Response(await deps.pdf.render(res.html), { headers: { "content-type": "application/pdf", "content-disposition": 'inline; filename="wzor.pdf"', "cache-control": "no-store" } });
  });

  r.post("/invoices/:id/issue", async (c) => {
    const deps = c.get("deps");
    const id = uuid(c.req.param("id"), "id");
    const o = await c.req.json().catch(() => ({}));
    const fxManual = o && typeof o === "object" && o.fx ? manualFx(o.fx) : undefined;
    const res = await issueInvoice(deps.db, id, { scope: deps.config, pdf: deps.pdf, fx: deps.fx, manualFx: fxManual, source: sourceOf(c) });
    return c.json({ ...res, invoice: await invoiceDetail(deps.db, id) });
  });

  r.post("/invoices/:id/income-fx", async (c) => {
    const deps = c.get("deps");
    const id = uuid(c.req.param("id"), "id");
    const o = obj(await c.req.json().catch(() => null));
    await fillIncomeFx(deps.db, id, ver(o), { scope: deps.config, fx: deps.fx });
    return c.json(await invoiceDetail(deps.db, id));
  });

  r.post("/invoices/:id/payments", async (c) => {
    const deps = c.get("deps");
    const id = uuid(c.req.param("id"), "id");
    const o = obj(await c.req.json().catch(() => null));
    let res;
    if (o.newTransaction) {
      const n = obj(o.newTransaction);
      res = await addPayment(deps.db, id, { newTransaction: { amountMinor: amount(n), occurredAt: instant(n, "occurredAt")!, description: str(n, "description", { max: 500, optional: true }) ?? "" }, settledMinor: settled(o) }, sourceOf(c));
    } else {
      res = await addPayment(deps.db, id, { transactionId: uuid(o.transactionId, "transactionId"), amountMinor: o.amountMinor === undefined ? undefined : amount(o), settledMinor: settled(o) }, sourceOf(c));
    }
    return c.json(res, 201);
  });

  r.delete("/invoices/:id/payments/:paymentId", async (c) => {
    const res = await removePayment(c.get("deps").db, uuid(c.req.param("id"), "id"), uuid(c.req.param("paymentId"), "paymentId"), sourceOf(c));
    return c.json({ settlement: res });
  });

  // Older servers ignore POST bodies. PUT makes a mode-aware client fail closed on rollback.
  r.on(["POST", "PUT"], "/invoices/:id/ksef", async (c) => {
    const deps = c.get("deps");
    // Older clients queue without a body. Invalid JSON must never start a delivery.
    const raw = await c.req.arrayBuffer();
    let input: unknown;
    try {
      input = raw.byteLength === 0 ? {} : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
      throw fail("validation_failed", "Expected a JSON object");
    }
    const body = obj(input);
    if (Object.keys(body).some((key) => key !== "offlineMode")) throw fail("validation_failed", "Unexpected KSeF delivery option");
    const { offlineMode } = body;
    if ((c.req.method === "PUT" || offlineMode !== undefined) && typeof offlineMode !== "boolean")
      throw fail("validation_failed", "offlineMode must be a boolean", 400, { field: "offlineMode" });
    const res = await enqueueKsef(deps.db, uuid(c.req.param("id"), "id"), sourceOf(c), deps.config, offlineMode);
    return c.json(res, res.created ? 202 : 200);
  });

  r.post("/invoices/:id/attachments", async (c) => {
    const f = await rawFile(c, "zalacznik");
    const a = await addAttachment(c.get("deps").db, uuid(c.req.param("id"), "id"), f.name, f.bytes, sourceOf(c));
    return c.json({ attachment: a }, 201);
  });

  r.get("/invoices/:id/attachments/:attachmentId", async (c) => {
    const f = await readAttachment(c.get("deps").db, uuid(c.req.param("id"), "id"), uuid(c.req.param("attachmentId"), "attachmentId"));
    c.header("content-type", f.mime);
    c.header("content-disposition", contentDisposition("attachment", f.name));
    c.header("x-content-type-options", "nosniff");
    c.header("content-security-policy", "default-src 'none'; sandbox");
    c.header("cache-control", "private, no-store");
    return c.body(f.data as Uint8Array<ArrayBuffer>);
  });

  r.delete("/invoices/:id/attachments/:attachmentId", async (c) => {
    await removeAttachment(c.get("deps").db, uuid(c.req.param("id"), "id"), uuid(c.req.param("attachmentId"), "attachmentId"), sourceOf(c));
    return c.json({ ok: true });
  });

  r.post("/invoices/:id/share", async (c) => {
    const deps = c.get("deps");
    const token = await enableShare(deps.db, uuid(c.req.param("id"), "id"), sourceOf(c));
    // Shown once; afterwards the detail only says the link is active.
    return c.json({ url: `${deps.config.publicOrigin}/api/v1/public/invoices/${token}` }, 201);
  });

  r.delete("/invoices/:id/share", async (c) => {
    await disableShare(c.get("deps").db, uuid(c.req.param("id"), "id"), sourceOf(c));
    return c.json({ ok: true });
  });

  r.get("/invoices/:id/ksef", async (c) => c.json(await ksefDetail(c.get("deps").db, uuid(c.req.param("id"), "id"))));

  r.get("/invoices/:id/ksef/xml", async (c) => {
    const invoiceId = uuid(c.req.param("id"), "id");
    const { number, xml } = await c.get("deps").db.begin(async (tx) => {
      await tx`set transaction isolation level repeatable read, read only`;
      return invoiceXml(tx, invoiceId);
    });
    return new Response(xml, {
      headers: {
        "content-type": "application/xml; charset=utf-8",
        "content-disposition": `attachment; filename="${invoiceFileName(number, "xml")}"`,
        "cache-control": "private, no-store",
      },
    });
  });

  for (const action of ["verify", "confirm"] as const) {
    r.post(`/invoices/:id/ksef/manual/${action}`, async (c) => {
      const body = await c.req.json().catch(() => null);
      c.header("cache-control", "private, no-store");
      return c.json(await manualReceipt(c.get("deps"), uuid(c.req.param("id"), "id"), body, action, sourceOf(c)));
    });
  }

  r.get("/invoices/:id/ksef/upo", async (c) => {
    const [k] = await c.get("deps").db`select upo_xml, ksef_number from ksef_submissions where invoice_id = ${uuid(c.req.param("id"), "id")}`;
    if (!k?.upo_xml) throw fail("not_found", "UPO not available yet", 404);
    return new Response(k.upo_xml, { headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "content-type": "application/xml", "content-disposition": `attachment; filename="UPO-${k.ksef_number}.xml"` } });
  });

  r.post("/invoices/:id/ksef/operator", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const action = o.action;
    if (action !== "retry_reconcile" && action !== "mark_rejected_resend" && action !== "confirm_queued_tax") throw fail("validation_failed", "Unknown operator action", 400, { field: "action" });
    const note = str(o, "note", { max: 500, min: 3 })!;
    const deps = c.get("deps");
    const review = o.buyerAccountsForTax === undefined && o.xmlSha256 === undefined ? undefined : { buyerAccountsForTax: o.buyerAccountsForTax, xmlSha256: o.xmlSha256 };
    return c.json(await operatorAction(deps.db, uuid(c.req.param("id"), "id"), action, note, deps.config, review));
  });

  return r;
}
