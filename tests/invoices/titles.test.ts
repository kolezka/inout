// Per-invoice document and transfer titles: optional, display only, defaults unchanged.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { freshDb, loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { migrate } from "../../scripts/migrate.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { buildFa3Xml } from "../../integrations/ksef/fa3.ts";
import { fa3InputFromInvoice } from "../../apps/api/src/modules/ksef/service.ts";
import { documentView, renderInvoiceHtml } from "../../apps/api/src/modules/invoices/document.ts";
import { SAMPLES } from "./fixtures/document-samples.ts";

let ctx: TestCtx;
let c: Client;
let buyerId: string;

const API = "/api/v1/invoicing/invoices";
const body = (over: Record<string, unknown> = {}) => ({
  buyerId,
  issueDate: "2026-08-03",
  saleDate: "2026-08-03",
  dueDate: "2026-08-17",
  paymentMethod: "transfer",
  lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }],
  ...over,
});
const create = (over: Record<string, unknown> = {}) => c.post(API, body(over));
async function issue(over: Record<string, unknown> = {}) {
  const d = await create(over);
  expect(d.status).toBe(201);
  const i = await c.post(`${API}/${d.body.id}/issue`, {});
  expect(i.status).toBe(200);
  return i.body.invoice;
}
const html = async (id: string) => (await ctx.db`select document_html from invoices where id = ${id}`)[0].document_html as string;
const bad = (r: { status: number; body: any }) => ({ status: r.status, code: r.body.error?.code, field: r.body.error?.details?.field });

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  expect((await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca", nip: generateSyntheticNip(), addressLine1: "ul. Testowa 1", bankAccount: "PL61109010140000071219812874", vatStatus: "vat" })).status).toBe(200);
  buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Inna 2" })).body.id;
});
afterAll(() => ctx.close());

describe("validation", () => {
  test("trimmed; empty or blank is the default; 120 characters is the limit; control characters are refused", async () => {
    const ok = await create({ documentTitle: "  Rachunek  ", transferTitle: "   " });
    expect(ok.status).toBe(201);
    expect({ d: ok.body.documentTitle, t: ok.body.transferTitle }).toEqual({ d: "Rachunek", t: null });
    expect((await create({ documentTitle: "x".repeat(120) })).status).toBe(201);
    expect(bad(await create({ documentTitle: "x".repeat(121) }))).toEqual({ status: 400, code: "validation_failed", field: "documentTitle" });
    expect(bad(await create({ transferTitle: "y".repeat(121) }))).toEqual({ status: 400, code: "validation_failed", field: "transferTitle" });
    for (const v of ["a\u0007b", "a\nb", "a\tb", "a\u0085b", "a\u2028b"]) {
      expect(bad(await create({ documentTitle: v }))).toEqual({ status: 400, code: "validation_failed", field: "documentTitle" });
      expect(bad(await create({ transferTitle: v }))).toEqual({ status: 400, code: "validation_failed", field: "transferTitle" });
    }
    expect(bad(await create({ documentTitle: 5 }))).toEqual({ status: 400, code: "validation_failed", field: "documentTitle" });
    // The column refuses what the API would never write.
    expect(await ctx.db`update invoices set document_title = '' where id = ${ok.body.id}`.then(() => "ok", (e) => String(e.message))).toMatch(/check constraint/);
  });

  test("a draft save replaces the titles; omitting them goes back to the defaults", async () => {
    const d = (await create({ documentTitle: "Rachunek", transferTitle: "Zamówienie 7" })).body;
    const u = await c.put(`${API}/${d.id}`, { ...body(), version: d.version });
    expect(u.status).toBe(200);
    expect({ d: u.body.documentTitle, t: u.body.transferTitle }).toEqual({ d: null, t: null });
  });
});

describe("rendering", () => {
  test("null titles render exactly what was rendered before titles existed", () => {
    for (const d of Object.values(SAMPLES)) {
      expect(renderInvoiceHtml({ ...d, documentTitle: null, transferTitle: null })).toBe(renderInvoiceHtml(d));
      expect(documentView({ ...d, documentTitle: null, transferTitle: null })).toEqual(documentView(d));
    }
  });

  test("a custom document title is in <title> and the heading of the preview and the issued document, escaped", async () => {
    const d = (await create({ documentTitle: "Rachunek <A&B>" })).body;
    const preview = await c.get(`${API}/${d.id}/preview`);
    expect(preview.body).toContain("<title>Rachunek &lt;A&amp;B&gt; szkic</title>");
    expect(preview.body).toContain("<h1>Rachunek &lt;A&amp;B&gt; (szkic)</h1>");
    const inv = (await c.post(`${API}/${d.id}/issue`, {})).body.invoice;
    const doc = await html(inv.id);
    expect(doc).toContain(`<title>Rachunek &lt;A&amp;B&gt; ${inv.number}</title>`);
    expect(doc).toContain(`<h1>Rachunek &lt;A&amp;B&gt; nr ${inv.number}</h1>`);
    expect(doc).not.toContain("Faktura VAT");
    // The English template takes it the same way.
    const en = await issue({ documentTitle: "Pro forma", language: "en" });
    expect(await html(en.id)).toContain(`<title>Pro forma ${en.number}</title>`);
  });

  test("defaults stay: Faktura VAT, Faktura korygująca, and the number as transfer title", async () => {
    const inv = await issue();
    expect(await html(inv.id)).toContain(`<title>Faktura VAT ${inv.number}</title>`);
    const kor = await c.post(`${API}/${inv.id}/corrections`, { ...body({ lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "80.00", vatRate: "23" }] }), correctionReason: "rabat" });
    const k = (await c.post(`${API}/${kor.body.id}/issue`, {})).body.invoice;
    expect(await html(k.id)).toContain(`<title>Faktura korygująca ${k.number}</title>`);
  });

  test("a correction may carry its own document title", async () => {
    const inv = await issue();
    const kor = await c.post(`${API}/${inv.id}/corrections`, { ...body({ documentTitle: "Nota korygująca" }), lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "90.00", vatRate: "23" }], correctionReason: "rabat" });
    expect(kor.status).toBe(201);
    const k = (await c.post(`${API}/${kor.body.id}/issue`, {})).body.invoice;
    expect(await html(k.id)).toContain(`<title>Nota korygująca ${k.number}</title>`);
  });

  test("an owner template prints the custom transfer title, and the number when there is none", async () => {
    const tpl = await c.post("/api/v1/invoicing/templates/gallery/rachunek", { language: "pl" });
    expect(tpl.status).toBe(201);
    const custom = await issue({ templateId: tpl.body.id, transferTitle: "Zamówienie 42/2026", documentTitle: "Rachunek" });
    const doc = await html(custom.id);
    expect(doc).toContain("<dd>Zamówienie 42/2026</dd>");
    expect(doc).toContain("<h1>Rachunek</h1>");
    expect(doc).toContain("<title>Rachunek ");
    const plain = await issue({ templateId: tpl.body.id });
    expect(await html(plain.id)).toContain(`<dd>${plain.number}</dd>`);
  });
});

describe("issued edit and duplicate", () => {
  test("the issued edit changes the titles and re-renders the document", async () => {
    const inv = await issue();
    const before = (await ctx.db`select document_sha256 from invoices where id = ${inv.id}`)[0].document_sha256;
    const r = await c.put(`${API}/${inv.id}/issued`, { ...body({ documentTitle: "Rachunek" }), version: inv.version });
    expect(r.status).toBe(200);
    expect(r.body.documentTitle).toBe("Rachunek");
    expect(await html(inv.id)).toContain(`<title>Rachunek ${inv.number}</title>`);
    expect(r.body.documentSha256).not.toBe(before);
  });

  test("Wystaw podobną copies the document title, not the transfer title", async () => {
    const inv = await issue({ documentTitle: "Rachunek", transferTitle: "Zamówienie 1" });
    const dup = await c.post(`${API}/${inv.id}/duplicate`);
    expect(dup.status).toBe(201);
    expect({ d: dup.body.documentTitle, t: dup.body.transferTitle }).toEqual({ d: "Rachunek", t: null });
  });
});

describe("KSeF", () => {
  test("the FA(3) XML does not change with the titles", async () => {
    const inv = await issue({ documentTitle: "Rachunek specjalny", transferTitle: "Tytuł przelewu XYZ" });
    expect((await c.post(`${API}/${inv.id}/ksef`)).status).toBe(202);
    const [sub] = await ctx.db`select xml from ksef_submissions where invoice_id = ${inv.id}`;
    const [row] = await ctx.db`select * from invoices where id = ${inv.id}`;
    expect(sub.xml).toBe(buildFa3Xml(fa3InputFromInvoice({ ...row, document_title: null, transfer_title: null })));
    expect(sub.xml).not.toContain("Rachunek specjalny");
    expect(sub.xml).not.toContain("XYZ");
  });
});

describe("migration 025", () => {
  test("issued invoices keep their stored document and hash; the new columns are null", async () => {
    const { db, drop } = await freshDb();
    const dir = mkdtempSync(join(tmpdir(), "inout-mig-"));
    try {
      const all = join(import.meta.dir, "../../db/migrations");
      for (const f of readdirSync(all).filter((f) => f < "025_")) copyFileSync(join(all, f), join(dir, f));
      await migrate(db, dir);
      const [b] = await db`insert into buyers (name, nip, tax_id, address_line1) values ('Nabywca', '7422265291', '7422265291', 'ul. Inna 2') returning id`;
      const [s] = await db`select id from numbering_series where code = 'FV-TEST'`;
      const [inv] = await db`insert into invoices (kind, environment, series_id, buyer_id, issue_date, sale_date, due_date)
        values ('vat', 'test', ${s.id}, ${b.id}, '2026-05-10', '2026-05-10', '2026-05-10') returning id`;
      const doc = "<!doctype html><title>Faktura VAT TEST-FV/1/2026</title>";
      await db`update invoices set status = 'issued', number = 'TEST-FV/1/2026', number_format = 'TEST-FV/{NR}/{RRRR}', number_reset = 'yearly', seller_snapshot = '{}'::jsonb,
        buyer_snapshot = '{}'::jsonb, totals_snapshot = '{}'::jsonb, amount_due_minor = 0, document_html = ${doc}, document_sha256 = 'abc', issued_at = now() where id = ${inv.id}`;
      const before = (await db`select to_jsonb(i) as j from invoices i where id = ${inv.id}`)[0].j;
      const r = await migrate(db);
      expect(r.applied).toContain("025_invoice_titles.sql");
      const after = (await db`select to_jsonb(i) as j from invoices i where id = ${inv.id}`)[0].j;
      expect(after).toEqual({ ...before, document_title: null, transfer_title: null, buyer_accounts_for_tax: null, service_from: null, income_method: null, vat_fx_method: null });
      expect(after.document_html).toBe(doc);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await drop();
    }
  });
});
