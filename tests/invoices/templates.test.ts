import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { BUILTIN_TEMPLATE } from "../../apps/api/src/modules/invoices/document.ts";
import { chromiumPdf, type PdfRenderer } from "../../apps/api/src/modules/invoices/pdf.ts";

let ctx: TestCtx;
let c: Client;
let buyerId: string;
// Records what was sent to the renderer, so tests can check the PDF comes from the right HTML.
const rendered: string[] = [];
const fakePdf: PdfRenderer = { async render(html) { rendered.push(html); return new TextEncoder().encode(`%PDF-fake ${html.length}`); }, async close() {} };

const T = "/api/v1/invoicing/templates";
const custom = (marker: string) => BUILTIN_TEMPLATE.replace("<body>", `<body><p class="marker">${marker}</p>`);
const draftBody = (over: Record<string, unknown> = {}) => ({
  buyerId, issueDate: "2026-06-10", saleDate: "2026-06-10", dueDate: "2026-06-24", placeOfIssue: "Kraków", paymentMethod: "transfer",
  lines: [{ name: "Usługa szablonowa", unit: "szt.", quantity: "2", unitNetPrice: "100.00", vatRate: "23" }], ...over,
});
async function issue(over: Record<string, unknown> = {}) {
  const d = await c.post("/api/v1/invoicing/invoices", draftBody(over));
  expect(d.status).toBe(201);
  const i = await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
  expect(i.status).toBe(200);
  return i.body.invoice;
}

beforeAll(async () => {
  ctx = await setup({}, { pdf: fakePdf });
  c = await loggedIn(ctx);
  await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca Szablonowy", nip: generateSyntheticNip(), addressLine1: "ul. Testowa 1", vatStatus: "vat" });
  buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Nabywca Szablonowy", nip: generateSyntheticNip(), addressLine1: "ul. Kupiecka 2" })).body.id;
});
afterAll(() => ctx.close());

describe("template list", () => {
  test("the built-in template is listed, read-only and the default", async () => {
    const r = await c.get(T);
    expect(r.body.templates[0]).toMatchObject({ id: "builtin", builtin: true, isDefault: true, version: 1 });
    expect((await c.get(`${T}/builtin`)).body.html).toBe(BUILTIN_TEMPLATE);
    expect((await c.put(`${T}/builtin`, { name: "x", html: BUILTIN_TEMPLATE })).status).toBe(409);
  });
});

describe("saving templates", () => {
  test("a copy of the built-in template is accepted", async () => {
    const r = await c.post(T, { name: "Firmowy", html: custom("WERSJA-1") });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: "Firmowy", version: 1, builtin: false, isDefault: false });
  });

  test("a template that drops required fields is refused and names them", async () => {
    const html = BUILTIN_TEMPLATE.replace(/NIP: \{\{nip\}\}/g, "").replace("{{{tables.rates}}}", "");
    const r = await c.post(T, { name: "Bez NIP", html });
    expect(r.status).toBe(400);
    expect(r.body.error.details.missing).toEqual(expect.arrayContaining(["NIP sprzedawcy", "NIP nabywcy", "VAT dla stawki 23%"]));
  });

  test("a required value hidden in a comment, the head or a script does not count", async () => {
    const hidden = "<!-- {{seller.nip}} --><script>{{buyer.nip}}</script>";
    const html = BUILTIN_TEMPLATE.replace(/NIP: \{\{nip\}\}/g, "").replace("</head>", `<meta name="x" content="{{seller.nip}}"></head>`).replace("<body>", `<body>${hidden}`);
    const r = await c.post(T, { name: "Ukryty NIP", html });
    expect(r.status).toBe(400);
    expect(r.body.error.details.missing).toEqual(expect.arrayContaining(["NIP sprzedawcy", "NIP nabywcy"]));
  });

  test("a syntax error is a 400 with the line number", async () => {
    const r = await c.post(T, { name: "Zepsuty", html: "<p>\n{{#lines}}\n<b>{{name}}</b>" });
    expect(r.status).toBe(400);
    expect(r.body.error.details).toMatchObject({ field: "html", line: 2 });
  });

  test("names are unique, case-insensitive", async () => {
    expect((await c.post(T, { name: "firmowy", html: custom("x") })).status).toBe(409);
  });

  test("editing adds a version only when the source changes", async () => {
    const t = (await c.get(T)).body.templates.find((x: any) => x.name === "Firmowy");
    expect((await c.put(`${T}/${t.id}`, { name: "Firmowy", html: custom("WERSJA-1") })).body.version).toBe(1);
    expect((await c.put(`${T}/${t.id}`, { name: "Firmowy", html: custom("WERSJA-2") })).body.version).toBe(2);
  });

  test("preview renders sample data and reports missing fields without saving", async () => {
    const before = (await c.get(T)).body.templates.length;
    const ok = await c.post(`${T}/preview`, { html: custom("PODGLAD") });
    expect(ok.body.missing).toEqual([]);
    expect(ok.body.html).toContain("PODGLAD");
    expect(ok.body.html).toContain("Nabywca Testowy sp. z o.o.");
    const bad = await c.post(`${T}/preview`, { html: "<p>{{number}}</p>" });
    expect(bad.status).toBe(200);
    expect(bad.body.missing.length).toBeGreaterThan(5);
    expect((await c.get(T)).body.templates.length).toBe(before);
  });
});

describe("templates and issued invoices", () => {
  test("the default template is used at issue, and the issued document never changes afterwards", async () => {
    const t = (await c.get(T)).body.templates.find((x: any) => x.name === "Firmowy");
    await c.post(`${T}/${t.id}/default`);
    const inv = await issue();
    const doc1 = await c.get(`/api/v1/invoicing/invoices/${inv.id}/document`);
    expect(doc1.body).toContain("WERSJA-2");
    expect(inv.templateVersionId).toBe(t.versionId === undefined ? expect.any(String) : (await c.get(`${T}/${t.id}`)).body.versionId);

    await c.put(`${T}/${t.id}`, { name: "Firmowy", html: custom("WERSJA-3") });
    const doc2 = await c.get(`/api/v1/invoicing/invoices/${inv.id}/document`);
    expect(doc2.body).toBe(doc1.body);
    expect(createHash("sha256").update(doc2.body).digest("hex")).toBe(doc1.headers.get("x-document-sha256")!);
    await c.post(`${T}/builtin/default`);
  });

  test("a draft can pin a template; the preview and the issued document use it", async () => {
    const pinned = (await c.post(T, { name: "Przypięty", html: custom("PRZYPIETY") })).body;
    const d = (await c.post("/api/v1/invoicing/invoices", draftBody({ templateId: pinned.id }))).body;
    expect(d.templateId).toBe(pinned.id);
    expect((await c.get(`/api/v1/invoicing/invoices/${d.id}/preview`)).body).toContain("PRZYPIETY");
    await c.post(`/api/v1/invoicing/invoices/${d.id}/issue`, {});
    expect((await c.get(`/api/v1/invoicing/invoices/${d.id}/document`)).body).toContain("PRZYPIETY");
  });

  test("an unknown template id on a draft is refused", async () => {
    const r = await c.post("/api/v1/invoicing/invoices", draftBody({ templateId: "00000000-0000-4000-8000-000000000000" }));
    expect(r.status).toBe(400);
    expect(r.body.error.details).toMatchObject({ field: "templateId" });
  });

  test("with the built-in default, documents are unchanged from before templates", async () => {
    const inv = await issue();
    expect(inv.templateVersionId).toBeNull();
    const doc = (await c.get(`/api/v1/invoicing/invoices/${inv.id}/document`)).body as string;
    expect(doc).not.toContain('class="marker"');
    expect(doc.startsWith("<!doctype html><html lang=\"pl\"><head><meta charset=\"utf-8\"><title>Faktura VAT ")).toBe(true);
  });
});

describe("PDF download", () => {
  test("issued invoice PDF is rendered from the stored document", async () => {
    const inv = await issue();
    const doc = (await c.get(`/api/v1/invoicing/invoices/${inv.id}/document`)).body;
    rendered.length = 0;
    const r = await c.req("GET", `/api/v1/invoicing/invoices/${inv.id}/pdf`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/pdf");
    expect(r.headers.get("content-disposition")).toMatch(/^attachment; filename="faktura-TEST-FV_\d+_2026\.pdf"$/);
    expect(rendered).toEqual([doc]);
  });

  test("a draft PDF carries the draft banner", async () => {
    const d = (await c.post("/api/v1/invoicing/invoices", draftBody())).body;
    rendered.length = 0;
    const r = await c.req("GET", `/api/v1/invoicing/invoices/${d.id}/pdf`);
    expect(r.status).toBe(200);
    expect(rendered[0]).toContain("PODGLĄD SZKICU");
  });

  test("without a renderer the PDF endpoint answers 503", async () => {
    const s = await setup();
    try {
      const c2 = await loggedIn(s);
      const r = await c2.get("/api/v1/invoicing/invoices/00000000-0000-4000-8000-000000000000/pdf");
      expect(r.status).toBe(503);
    } finally {
      await s.close();
    }
  });

  test("PDF needs a session", async () => {
    const anon = new (c.constructor as any)(ctx);
    expect((await anon.get("/api/v1/invoicing/invoices/00000000-0000-4000-8000-000000000000/pdf")).status).toBe(401);
    expect((await anon.post(`${T}/preview`, { html: "x" })).status).toBe(401);
  });
});

// Real Chromium: skipped where no browser is installed (the image and CI have one at CHROME_PATH or /usr/bin/chromium).
const chrome = process.env.CHROME_PATH ?? "/usr/bin/chromium";
describe.skipIf(!existsSync(chrome))("Chromium renderer", () => {
  const pdf = chromiumPdf(chrome);
  afterAll(() => pdf.close());

  test("renders an A4 PDF with Polish text, scripts off and no network", async () => {
    const hits: string[] = [];
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(r) { hits.push(new URL(r.url).pathname); return new Response(""); } });
    try {
      const html = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="http://127.0.0.1:${srv.port}/a.css"></head>
        <body><h1 id="h">Zażółć gęślą jaźń</h1><img src="http://127.0.0.1:${srv.port}/i.png"><iframe src="file:///etc/passwd"></iframe>
        <script>document.getElementById('h').textContent='JS RAN';fetch('http://127.0.0.1:${srv.port}/x')</script></body></html>`;
      const bytes = await pdf.render(html);
      expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
      const path = `/tmp/inout-pdf-test-${process.pid}.pdf`;
      await Bun.write(path, bytes);
      const text = Bun.spawnSync(["pdftotext", path, "-"]).stdout.toString();
      const info = Bun.spawnSync(["pdfinfo", path]).stdout.toString();
      if (text) expect(text).toContain("Zażółć gęślą jaźń");
      if (text) expect(text).not.toContain("JS RAN");
      if (info) expect(info).toMatch(/Page size:\s+59[45]\.\d+ x 84[12]\.\d+ pts \(A4\)/);
      await Bun.sleep(200);
      expect(hits).toEqual([]);
    } finally {
      srv.stop(true);
    }
  });

  test("the built-in template renders through Chromium", async () => {
    const { SAMPLES } = await import("./fixtures/document-samples.ts");
    const { renderInvoiceHtml } = await import("../../apps/api/src/modules/invoices/document.ts");
    const bytes = await pdf.render(renderInvoiceHtml(SAMPLES.correction!));
    expect(bytes.length).toBeGreaterThan(5000);
  });
});
