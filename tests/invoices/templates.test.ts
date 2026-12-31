import { afterAll, beforeAll, describe, expect, jest, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { Client, loggedIn, setup, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { BUILTIN_TEMPLATE } from "../../apps/api/src/modules/invoices/document.ts";
import { chromiumPdf, type PdfRenderer } from "../../apps/api/src/modules/invoices/pdf.ts";
import { visibleTextApprox } from "../../apps/api/src/modules/invoices/templates.ts";

let ctx: TestCtx;
let c: Client;
let buyerId: string;
// Records what was sent to the renderer, so tests can check the PDF comes from the right HTML.
const rendered: string[] = [];
// Visible-text checks use the real browser when present, so CSS hiding is tested for real.
const chrome = process.env.CHROME_PATH ?? "/usr/bin/chromium";
const hasChrome = existsSync(chrome);
const realPdf = hasChrome ? chromiumPdf(chrome) : null;
const fakePdf: PdfRenderer = {
  async render(html) { rendered.push(html); return new TextEncoder().encode(`%PDF-fake ${html.length}`); },
  visibleText: (html) => (realPdf ? realPdf.visibleText(html) : Promise.resolve(visibleTextApprox(html))),
  async close() {},
};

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
afterAll(async () => {
  await ctx.close();
  await realPdf?.close();
});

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
    const html = BUILTIN_TEMPLATE.replace(/\{\{taxIdLabel\}\}: \{\{taxId\}\}/g, "").replace("{{{tables.rates}}}", "");
    const r = await c.post(T, { name: "Bez NIP", html });
    expect(r.status).toBe(400);
    expect(r.body.error.details.missing).toEqual(expect.arrayContaining(["NIP sprzedawcy", "NIP nabywcy", "VAT dla stawki 23%"]));
  });

  test("a required value hidden in a comment, the head or a script does not count", async () => {
    const hidden = "<!-- {{seller.nip}} --><script>{{buyer.nip}}</script>";
    const html = BUILTIN_TEMPLATE.replace(/\{\{taxIdLabel\}\}: \{\{taxId\}\}/g, "").replace("</head>", `<meta name="x" content="{{seller.nip}}"></head>`).replace("<body>", `<body>${hidden}`);
    const r = await c.post(T, { name: "Ukryty NIP", html });
    expect(r.status).toBe(400);
    expect(r.body.error.details.missing).toEqual(expect.arrayContaining(["NIP sprzedawcy", "NIP nabywcy"]));
  });

  test("a template that drops the correction block is refused for corrections", async () => {
    const html = BUILTIN_TEMPLATE.replace(/\{\{#correction\}\}[\s\S]*?\{\{\/correction\}\}/g, "").replace("{{amountDue.value}}", "{{totals.gross}}");
    const r = await c.post(T, { name: "Bez korekty", html });
    expect(r.status).toBe(400);
    expect(r.body.error.details.missing).toEqual(expect.arrayContaining(["korekta: numer korygowanej faktury", "korekta: przyczyna", "korekta: kwota do zwrotu"]));
  });

  test("a required field inside an attribute that contains > does not count", async () => {
    const html = BUILTIN_TEMPLATE.replace(/\{\{taxIdLabel\}\}: \{\{taxId\}\}/g, "").replace("<body>", '<body><div title="> {{seller.nip}} {{buyer.nip}}">x</div>');
    const r = await c.post(T, { name: "Atrybut", html });
    expect(r.status).toBe(400);
    expect(r.body.error.details.missing).toEqual(expect.arrayContaining(["NIP sprzedawcy", "NIP nabywcy"]));
  });

  test.skipIf(!hasChrome)("required fields hidden by CSS do not count", async () => {
    const wrap = (style: string) => BUILTIN_TEMPLATE.replace('<div class="parties">', `<div class="parties" style="${style}">`);
    for (const [name, html] of [
      ["display none", wrap("display:none")],
      ["white tiny", wrap("color:#fff;font-size:1px")],
      ["off page", wrap("position:absolute;left:-9999px")],
      ["faint", wrap("opacity:.1")],
      ["print only hidden", BUILTIN_TEMPLATE.replace("</style>", "@media print{.parties{display:none}}</style>")],
      ["noscript", BUILTIN_TEMPLATE.replace('<div class="parties">', "<noscript><div>").replace('</div>\n{{#correction}}', "</div></noscript>\n{{#correction}}")],
    ] as const) {
      const r = await c.post(`${T}/preview`, { html });
      expect({ name, missing: r.body.missing }).toEqual({ name, missing: expect.arrayContaining(["nazwa sprzedawcy", "NIP nabywcy"]) });
    }
  });

  test("a syntax error is a 400 with the line number", async () => {
    const r = await c.post(T, { name: "Zepsuty", html: "<p>\n{{#lines}}\n<b>{{name}}</b>" });
    expect(r.status).toBe(400);
    expect(r.body.error.details).toMatchObject({ field: "html", line: 2 });
  });

  test("names are unique, case-insensitive", async () => {
    expect((await c.post(T, { name: "firmowy", html: custom("x") })).status).toBe(409);
  });

  test("concurrent default changes all succeed and leave exactly one default", async () => {
    const ids = [];
    for (const n of ["Równoległy A", "Równoległy B", "Równoległy C"]) ids.push((await c.post(T, { name: n, html: custom(n) })).body.id);
    const rs = await Promise.all([...ids, ...ids].map((id) => c.post(`${T}/${id}/default`)));
    expect(rs.map((r) => r.status)).toEqual(Array(6).fill(200));
    expect((await c.get(T)).body.templates.filter((t: any) => t.isDefault && t.language === "pl").length).toBe(1);
    await c.post(`${T}/builtin/default`);
  });

  test("documents are served with a CSP that blocks scripts and framing by other sites", async () => {
    const d = (await c.post("/api/v1/invoicing/invoices", draftBody())).body;
    const csp = (await c.get(`/api/v1/invoicing/invoices/${d.id}/preview`)).headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toContain("script-src");
  });

  test("editing adds a version only when the source changes", async () => {
    const t = (await c.get(T)).body.templates.find((x: any) => x.name === "Firmowy");
    expect((await c.put(`${T}/${t.id}`, { name: "Firmowy", html: custom("WERSJA-1") })).body.version).toBe(1);
    expect((await c.put(`${T}/${t.id}`, { name: "Firmowy", html: custom("WERSJA-2") })).body.version).toBe(2);
  });

  test("the editor's preview frame gets the sample as its own document, with the CSP that allows inline styles", async () => {
    const r = await c.post(`${T}/preview`, { html: custom("RAMKA") });
    expect(r.status).toBe(200);
    const frame = await c.get(`${T}/preview/${r.body.frameToken}`);
    expect(frame.status).toBe(200);
    expect(frame.headers.get("content-type")).toContain("text/html");
    // A srcdoc frame inherited the app's `style-src 'self'` and lost the template's <style>.
    expect(frame.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-ancestors 'self'");
    expect(frame.body).toContain("RAMKA");
    expect(frame.body).toContain("Nabywca Testowy sp. z o.o.");
    expect((await c.get(`${T}/preview/${r.body.frameToken}`)).status).toBe(404);
    expect((await new Client(ctx).get(`${T}/preview/${(await c.post(`${T}/preview`, { html: custom("X") })).body.frameToken}`)).status).toBe(401);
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
      const b = await c2.post("/api/v1/invoicing/buyers", { name: "Nabywca PDF", nip: "9512370578", addressLine1: "ul. Krótka 2" });
      const d = await c2.post("/api/v1/invoicing/invoices", { ...draftBody(), buyerId: b.body.id });
      expect(d.status).toBe(201);
      const r = await c2.get(`/api/v1/invoicing/invoices/${d.body.id}/pdf`);
      expect(r.status).toBe(503);
      expect((await c2.get("/api/v1/invoicing/invoices/00000000-0000-4000-8000-000000000000/pdf")).status).toBe(404);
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
describe.skipIf(!hasChrome)("Chromium renderer", () => {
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

  test("file:// stays unreadable from a template, in every loading path", async () => {
    const secret = `/tmp/inout-pdf-secret-${process.pid}.txt`;
    await Bun.write(secret, "TOPSECRET-FILE-CONTENT");
    const u = `file://${secret}`;
    const html = `<!doctype html><html><head><link rel="stylesheet" href="${u}"><style>@import url("${u}");</style></head><body>
      <p>OK</p><iframe src="${u}"></iframe><object data="${u}"></object><embed src="${u}"><img src="${u}">
      <svg><image href="${u}" width="10" height="10"/></svg><iframe src="data:text/html,<iframe src='${u}'></iframe>"></iframe></body></html>`;
    const bytes = await pdf.render(html);
    const path = `/tmp/inout-pdf-test-${process.pid}-file.pdf`;
    await Bun.write(path, bytes);
    const text = Bun.spawnSync(["pdftotext", path, "-"]).stdout.toString();
    if (text) {
      expect(text).toContain("OK");
      expect(text).not.toContain("TOPSECRET");
    }
    expect(await pdf.visibleText(html)).not.toContain("TOPSECRET");
  });

  // Only advance time on a warm browser. Startup and recovery use the real clock.
  async function renderWithElapsedTime(ms: number, renderer: PdfRenderer = pdf) {
    jest.useFakeTimers();
    try {
      const pending = renderer.render("<p>pending</p>");
      // Let the queue arm the deadline before Chromium can reply over the socket.
      await Promise.resolve();
      jest.advanceTimersByTime(ms);
      return await pending;
    } finally {
      jest.useRealTimers();
    }
  }

  test.serial("a render just inside the deadline keeps the same browser", async () => {
    await pdf.render("<p>warm</p>");
    const first = pdf.pid();
    expect(first).not.toBeNull();
    const bytes = await renderWithElapsedTime(9_999);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    expect(pdf.pid()).toBe(first);
  });

  test.serial("a render past the deadline kills the browser and the next render works", async () => {
    await pdf.render("<p>warm</p>");
    const first = pdf.pid();
    expect(first).not.toBeNull();
    await expect(renderWithElapsedTime(10_000)).rejects.toMatchObject({ status: 503, code: "internal", message: "PDF rendering timed out" });
    expect(() => process.kill(first!, 0)).toThrow();
    const ok = await pdf.render("<p>after</p>");
    expect(new TextDecoder().decode(ok.slice(0, 5))).toBe("%PDF-");
    expect(pdf.pid()).not.toBeNull();
    expect(pdf.pid()).not.toBe(first);
  });

  test.serial("a late close from the timed-out browser cannot orphan its replacement", async () => {
    const renderer = chromiumPdf(chrome);
    const NativeSocket = globalThis.WebSocket;
    const lateClose = new CloseEvent("close");
    let first: WebSocket | undefined;
    let second: WebSocket | undefined;
    // Deliver the old socket's close while the replacement is still connecting.
    globalThis.WebSocket = class extends NativeSocket {
      constructor(...args: ConstructorParameters<typeof NativeSocket>) {
        super(...args);
        if (first) {
          second = this;
          first.dispatchEvent(lateClose);
        } else {
          first = this;
          this.addEventListener("close", (event) => {
            if (event !== lateClose) event.stopImmediatePropagation();
          });
        }
      }
    };
    try {
      await renderer.render("<p>warm</p>");
      const oldPid = renderer.pid()!;
      await expect(renderWithElapsedTime(10_000, renderer)).rejects.toMatchObject({ status: 503, message: "PDF rendering timed out" });
      expect(() => process.kill(oldPid, 0)).toThrow();
      const bytes = await renderer.render("<p>after</p>");
      expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
      const newPid = renderer.pid()!;
      expect(newPid).not.toBe(oldPid);
      expect(process.kill(newPid, 0)).toBe(true);
      await renderer.close();
      expect(() => process.kill(newPid, 0)).toThrow();
    } finally {
      globalThis.WebSocket = NativeSocket;
      // If the regression returns, close the lost browser through its own CDP connection.
      if (second?.readyState === NativeSocket.OPEN) second.send(JSON.stringify({ id: 0, method: "Browser.close" }));
      await renderer.close();
    }
  });

  test.serial("close before a queued render starts cannot detach its browser", async () => {
    const renderer = chromiumPdf(chrome);
    const pending = renderer.render("<p>queued</p>");
    await renderer.close();
    await pending;
    const pid = renderer.pid()!;
    expect(process.kill(pid, 0)).toBe(true);
    await renderer.close();
    try {
      process.kill(pid, 0);
    } catch (error) {
      expect(error).toMatchObject({ code: "ESRCH" });
      return;
    }
    process.kill(pid, "SIGKILL");
    throw new Error("The queued browser survived close()");
  });

  test("renders queue one at a time and all finish", async () => {
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => pdf.render(`<p>doc ${i}</p>`)));
    for (const b of results) expect(new TextDecoder().decode(b.slice(0, 5))).toBe("%PDF-");
  });

  test("an overly long document is refused before printing", async () => {
    await expect(pdf.render(`<div style="height:${60 * 1123}px">tall</div>`)).rejects.toThrow("too long");
  });

  test("the built-in template renders through Chromium", async () => {
    const { SAMPLES } = await import("./fixtures/document-samples.ts");
    const { renderInvoiceHtml } = await import("../../apps/api/src/modules/invoices/document.ts");
    const bytes = await pdf.render(renderInvoiceHtml(SAMPLES.correction!));
    expect(bytes.length).toBeGreaterThan(5000);
  });
});
