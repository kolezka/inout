import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Client, loggedIn, ORIGIN, setup, type TestCtx } from "../helpers.ts";
import type { ExtractRequest, InsightsProvider, RawExtraction } from "../../integrations/ai/provider.ts";
import { settleExtractions } from "../../apps/api/src/modules/received/service.ts";

// Made-up identifiers with valid check digits.
const OWNER_NIP = "7422265291";
const BUYER_NIP = "1234567802";
const BASE = "/api/v1/invoicing/issued-uploads";

const PDF = new TextEncoder().encode("%PDF-1.4\n% fake issued pdf\n");

const f = (value: string, confidence = 0.99, reason = "") => ({ value, confidence, reason });
let number = 0;
function answer(over: Partial<Record<string, ReturnType<typeof f>>> = {}): RawExtraction {
  return {
    fields: {
      buyerName: f("Klient Testowy sp. z o.o."),
      buyerTaxId: f(BUYER_NIP),
      buyerAddress: f("ul. Długa 1, 00-001 Warszawa"),
      sellerTaxId: f(OWNER_NIP),
      number: f(`ZEW/${++number}/2025`),
      issueDate: f("03.11.2025"),
      saleDate: f("31.10.2025"),
      dueDate: f("17.11.2025"),
      currency: f("PLN"),
      net: f("1 000,00"),
      vat: f("230,00"),
      gross: f("1 230,00"),
      ...over,
    },
    lines: [{ name: "Usługa programistyczna", net: "1000,00", vatRate: "23", gross: "1230,00" }],
  };
}

let raw: () => RawExtraction = () => answer();
const seen: ExtractRequest[] = [];
const provider: InsightsProvider = {
  name: "fake",
  explain: async () => ({ summary: "", observations: [] }),
  chat: async () => ({ answer: "", metricIds: [] }),
  extract: async (req) => {
    seen.push(req);
    return raw();
  },
};

let ctx: TestCtx;
let c: Client;
let n = 0;

async function send(path: string, bytes = PDF, name = "faktura.pdf") {
  const body = new Uint8Array([...bytes, ...new TextEncoder().encode(`\n%${n++}`)]);
  const res = await ctx.app.fetch(
    new Request(`${ORIGIN}${path}`, { method: "POST", headers: { cookie: c.cookie, origin: ORIGIN, "x-file-name": encodeURIComponent(name) }, body }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
async function uploaded(path = BASE) {
  const r = await send(path);
  expect(r.status).toBe(201);
  await settleExtractions();
  return (await c.get(`${path}/${r.body.invoice.id}`)).body.invoice;
}
const reviewBody = (inv: any, over: Record<string, unknown> = {}) => ({
  version: inv.version,
  buyerName: inv.buyerName,
  buyerTaxId: inv.buyerTaxId,
  buyerCountry: inv.buyerCountry,
  buyerAddress: inv.buyerAddress,
  number: inv.number,
  issueDate: inv.issueDate,
  saleDate: inv.saleDate,
  dueDate: inv.dueDate,
  currency: inv.currency,
  netMinor: inv.netMinor,
  vatMinor: inv.vatMinor,
  grossMinor: inv.grossMinor,
  lines: inv.lines,
  ...over,
});
async function accepted(over: Record<string, unknown> = {}) {
  const inv = await uploaded();
  const r = await c.post(`${BASE}/${inv.id}/accept`, reviewBody(inv, over));
  expect(r.status).toBe(200);
  return r.body.invoice;
}
const pdf = { render: async () => new Uint8Array([0x25]), visibleText: async () => "", close: async () => {} };

beforeAll(async () => {
  ctx = await setup({ ai: { provider, monthlyLimit: 500, timeoutMs: 1000 } }, { pdfText: async () => "Faktura VAT ZEW/1/2025 sprzedawca NIP 7422265291 nabywca", pdf: pdf as any });
  c = await loggedIn(ctx);
  const s = await c.put("/api/v1/invoicing/seller", { name: "Właściciel", nip: OWNER_NIP, addressLine1: "ul. Testowa 1, 00-001 Warszawa", vatStatus: "vat" });
  expect(s.status).toBe(200);
});
afterAll(async () => {
  await settleExtractions();
  await ctx.close();
});
beforeEach(() => {
  raw = () => answer();
  seen.length = 0;
});

describe("upload and review", () => {
  test("an issued upload is read as a sales invoice with buyer fields", async () => {
    const inv = await uploaded();
    expect(inv.status).toBe("review");
    expect(inv).toMatchObject({ buyerName: "Klient Testowy sp. z o.o.", buyerTaxId: BUYER_NIP, buyerCountry: "PL", buyerAddress: "ul. Długa 1, 00-001 Warszawa", saleDate: "2025-10-31", grossMinor: 123000, sellerMismatch: false, invoiceId: null, lowFields: [] });
    expect(inv.fieldsTotal).toBe(11);
    expect(inv.supplierName).toBeUndefined();
    expect(seen[0]!.direction).toBe("issued");
    // Nothing but the document goes to the model: no profile data.
    expect(Object.keys(seen[0]!).sort()).toEqual(["direction", "kind", "text"]);
  });

  test("a document whose seller is not the owner is flagged", async () => {
    raw = () => answer({ sellerTaxId: f(BUYER_NIP) });
    expect((await uploaded()).sellerMismatch).toBe(true);
  });

  test("issued and received uploads never mix", async () => {
    const issued = await uploaded();
    const received = await uploaded("/api/v1/invoicing/received");
    const issuedIds = (await c.get(BASE)).body.invoices.map((x: any) => x.id);
    const receivedIds = (await c.get("/api/v1/invoicing/received")).body.invoices.map((x: any) => x.id);
    expect(issuedIds).toContain(issued.id);
    expect(issuedIds).not.toContain(received.id);
    expect(receivedIds).toContain(received.id);
    expect(receivedIds).not.toContain(issued.id);
    expect((await c.get(`/api/v1/invoicing/received/${issued.id}`)).status).toBe(404);
    expect((await c.get(`${BASE}/${received.id}`)).status).toBe(404);
    expect((await c.del(`/api/v1/invoicing/received/${issued.id}`)).status).toBe(404);
  });

  test("the same file cannot be both a received and an issued invoice", async () => {
    const bytes = new TextEncoder().encode("%PDF-1.4 shared");
    const post = (path: string) => ctx.app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { cookie: c.cookie, origin: ORIGIN, "x-file-name": "a.pdf" }, body: bytes }));
    expect((await post("/api/v1/invoicing/received")).status).toBe(201);
    expect((await post(BASE)).status).toBe(409);
    await settleExtractions();
  });

  test("a draft save keeps the upload in review", async () => {
    const inv = await uploaded();
    const r = await c.put(`${BASE}/${inv.id}`, reviewBody(inv, { buyerName: "Inna nazwa" }));
    expect(r.status).toBe(200);
    expect(r.body.invoice).toMatchObject({ status: "review", buyerName: "Inna nazwa", invoiceId: null });
  });
});

describe("accept", () => {
  test("creates an issued imported receivable that can be paid", async () => {
    const before = (await c.get("/api/v1/invoicing/invoices")).body.openReceivables.remainingMinor as number;
    const up = await accepted();
    expect(up.status).toBe("accepted");
    expect(up.invoiceId).toBeString();

    const inv = (await c.get(`/api/v1/invoicing/invoices/${up.invoiceId}`)).body;
    expect(inv).toMatchObject({ kind: "vat", status: "issued", origin: "imported", sourceUploadId: up.id, number: up.number, issueDate: "2025-11-03", saleDate: "2025-10-31", dueDate: "2025-11-17", currency: "PLN" });
    expect(inv.totals).toMatchObject({ netMinor: 100000, vatMinor: 23000, grossMinor: 123000, byRate: [{ vatRate: "23", netMinor: 100000, vatMinor: 23000, grossMinor: 123000 }] });
    expect(inv.lines).toHaveLength(1);
    expect(inv.settlement).toMatchObject({ status: "unpaid", remainingMinor: 123000 });
    expect(inv.ksef.state).toBe("not_sent");
    const [row] = await ctx.db`select series_id, document_html, document_sha256, (select file_sha256 from received_invoices where id = ${up.id}) as file_sha from invoices where id = ${up.invoiceId}`;
    expect(row.series_id).toBeNull();
    expect(row.document_html).toBeNull();
    expect(row.document_sha256).toBe(row.file_sha);

    const list = (await c.get("/api/v1/invoicing/invoices")).body;
    expect(list.invoices.find((x: any) => x.id === up.invoiceId)).toMatchObject({ origin: "imported", sourceUploadId: up.id, settlementStatus: "unpaid" });
    expect(list.openReceivables.remainingMinor).toBe(before + 123000);

    const pay = await c.post(`/api/v1/invoicing/invoices/${up.invoiceId}/payments`, { newTransaction: { amountMinor: 123000, occurredAt: "2025-11-15T10:00:00+01:00" } });
    expect(pay.status).toBe(201);
    expect(pay.body.settlement).toMatchObject({ status: "paid", remainingMinor: 0 });
    expect((await c.get("/api/v1/invoicing/invoices")).body.openReceivables.remainingMinor).toBe(before);
  });

  test("an existing buyer with that NIP is reused and not changed; an unknown one is created", async () => {
    const b = await c.post("/api/v1/invoicing/buyers", { name: "Stała Nazwa", nip: "5260250274", addressLine1: "ul. Stara 5" });
    expect(b.status).toBe(201);
    const reused = await accepted({ buyerTaxId: "526-025-02-74", buyerName: "Nazwa z dokumentu", buyerAddress: "ul. Nowa 9" });
    const detail = (await c.get(`/api/v1/invoicing/invoices/${reused.invoiceId}`)).body;
    expect(detail.buyerId).toBe(b.body.id);
    expect(detail.buyerName).toBe("Nazwa z dokumentu");
    const [snap] = await ctx.db`select buyer_snapshot from invoices where id = ${reused.invoiceId}`;
    expect(snap.buyer_snapshot).toMatchObject({ name: "Nazwa z dokumentu", addressLine1: "ul. Nowa 9", nip: "5260250274" });
    const listed = (await c.get("/api/v1/invoicing/invoices")).body.invoices.find((x: any) => x.id === reused.invoiceId);
    expect(listed.buyerName).toBe("Nazwa z dokumentu");
    const buyers = (await c.get("/api/v1/invoicing/buyers")).body.buyers;
    expect(buyers.find((x: any) => x.id === b.body.id)).toMatchObject({ name: "Stała Nazwa", addressLine1: "ul. Stara 5" });

    const count = buyers.length;
    const created = await accepted({ buyerTaxId: "DE123456789", buyerCountry: null, buyerName: "Kunde GmbH", currency: "EUR" });
    const inv = (await c.get(`/api/v1/invoicing/invoices/${created.invoiceId}`)).body;
    expect(inv.currency).toBe("EUR");
    const after = (await c.get("/api/v1/invoicing/buyers")).body.buyers;
    expect(after).toHaveLength(count + 1);
    expect(after.find((x: any) => x.id === inv.buyerId)).toMatchObject({ name: "Kunde GmbH", kind: "eu", countryCode: "DE", taxId: "123456789", language: "en" });
  });

  test("accept needs the buyer tax id, a valid amount split and a free number", async () => {
    const inv = await uploaded();
    const noId = await c.post(`${BASE}/${inv.id}/accept`, reviewBody(inv, { buyerTaxId: null }));
    expect(noId.status).toBe(400);
    expect(noId.body.error.details.field).toBe("buyerTaxId");
    const badSplit = await c.post(`${BASE}/${inv.id}/accept`, reviewBody(inv, { vatMinor: 20000 }));
    expect(badSplit.status).toBe(400);
    expect(badSplit.body.error.details.field).toBe("grossMinor");

    const first = await accepted();
    const dup = await c.post(`${BASE}/${inv.id}/accept`, reviewBody(inv, { number: first.number }));
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toContain(first.number);
    // Nothing of the failed accept stayed behind.
    expect((await c.get(`${BASE}/${inv.id}`)).body.invoice).toMatchObject({ status: "review", invoiceId: null });
  });

  test("an accepted upload is the frozen invoice's original: no edit, no delete", async () => {
    const up = await accepted();
    expect((await c.put(`${BASE}/${up.id}`, reviewBody(up))).status).toBe(409);
    const del = await c.del(`${BASE}/${up.id}`);
    expect(del.status).toBe(409);
    const file = await ctx.app.fetch(new Request(`${ORIGIN}${BASE}/${up.id}/file`, { headers: { cookie: c.cookie } }));
    expect(file.status).toBe(200);
    expect(file.headers.get("content-security-policy")).toStartWith("default-src 'none';");
  });

  test("an upload still in review can be deleted", async () => {
    const inv = await uploaded();
    expect((await c.del(`${BASE}/${inv.id}`)).status).toBe(204);
    expect((await c.get(`${BASE}/${inv.id}`)).status).toBe(404);
  });
});

describe("guards on imported invoices", () => {
  test("not sent to KSeF", async () => {
    const up = await accepted();
    const r = await c.post(`/api/v1/invoicing/invoices/${up.invoiceId}/ksef`);
    expect(r.status).toBe(400);
    expect(r.body.error.message).toContain("issued outside the app");
    const [k] = await ctx.db`select count(*)::int as n from ksef_submissions where invoice_id = ${up.invoiceId}`;
    expect(k.n).toBe(0);
  });

  test("not corrected from the app", async () => {
    const up = await accepted();
    const inv = (await c.get(`/api/v1/invoicing/invoices/${up.invoiceId}`)).body;
    const r = await c.post(`/api/v1/invoicing/invoices/${up.invoiceId}/corrections`, {
      buyerId: inv.buyerId,
      issueDate: "2025-12-01",
      saleDate: "2025-12-01",
      dueDate: "2025-12-15",
      correctionReason: "Rabat",
      lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "900.00", vatRate: "23" }],
    });
    expect(r.status).toBe(422);
    expect(r.body.error.message).toContain("outside the app");
  });

  test("no document, PDF or preview of ours", async () => {
    const up = await accepted();
    for (const p of ["document", "pdf", "preview"]) {
      const r = await c.get(`/api/v1/invoicing/invoices/${up.invoiceId}/${p}`);
      expect([p, r.status]).toEqual([p, 404]);
      expect(r.body.error.message).toContain("original file");
    }
  });

  test("an invoice made in the app still issues and goes to KSeF", async () => {
    const b = await c.post("/api/v1/invoicing/buyers", { name: "Nabywca Aplikacji", nip: "9512370578", addressLine1: "ul. Krótka 2" });
    const d = await c.post("/api/v1/invoicing/invoices", {
      buyerId: b.body.id,
      issueDate: "2026-12-01",
      saleDate: "2026-12-01",
      dueDate: "2026-12-15",
      lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }],
    });
    expect(d.status).toBe(201);
    expect(d.body).toMatchObject({ origin: "app", sourceUploadId: null });
    const i = await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
    expect(i.status).toBe(200);
    expect(i.body.number).toMatch(/^TEST-FV\//);
    const k = await c.post(`/api/v1/invoicing/invoices/${d.body.id}/ksef`);
    expect(k.status).toBe(202);
  });

  test("an imported number in the app's series is skipped when the app issues", async () => {
    const [ctr] = await ctx.db`select c.last_value from numbering_counters c join numbering_series s on s.id = c.series_id where s.code = 'FV-TEST' and c.period = '2026'`;
    const next = Number(ctr?.last_value ?? 0) + 1;
    await accepted({ number: `TEST-FV/${next}/2026`, issueDate: "2026-11-20", saleDate: "2026-11-20", dueDate: "2026-11-30" });
    const b = await c.post("/api/v1/invoicing/buyers", { name: "Nabywca Numeracji", nip: "9512370578", addressLine1: "ul. Krótka 3" });
    const d = await c.post("/api/v1/invoicing/invoices", {
      buyerId: b.body.id,
      issueDate: "2026-12-02",
      saleDate: "2026-12-02",
      dueDate: "2026-12-16",
      lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }],
    });
    const i = await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
    expect(i.status).toBe(200);
    expect(i.body.number).toBe(`TEST-FV/${next + 1}/2026`);
  });
});

describe("np lines", () => {
  const npAnswer = () => ({ ...answer({ net: f("1 000,00"), vat: f("0,00"), gross: f("1 000,00") }), lines: [{ name: "Usługa poza krajem", net: "1000,00", vatRate: "np", gross: "1000,00" }] });

  test("a bare np read by the model stays for review but blocks accept until np I or np II is chosen", async () => {
    raw = npAnswer;
    const inv = await uploaded();
    expect(inv.lines[0].vatRate).toBe("np");
    const r = await c.post(`${BASE}/${inv.id}/accept`, reviewBody(inv));
    expect(r.status).toBe(400);
    expect(r.body.error.details.field).toBe("lines.0.vatRate");
    const ok = await c.post(`${BASE}/${inv.id}/accept`, reviewBody(inv, { lines: [{ ...inv.lines[0], vatRate: "np II" }] }));
    expect(ok.status).toBe(200);
    const detail = (await c.get(`/api/v1/invoicing/invoices/${ok.body.invoice.invoiceId}`)).body;
    expect(detail.lines).toHaveLength(1);
    expect(detail.totals.byRate).toEqual([{ vatRate: "np II", netMinor: 100000, vatMinor: 0, grossMinor: 100000 }]);
  });

  test("received uploads keep the plain np rate", async () => {
    raw = npAnswer;
    const r = await uploaded("/api/v1/invoicing/received");
    expect(r.lines[0].vatRate).toBe("np");
    const bad = await c.put(`/api/v1/invoicing/received/${r.id}`, { version: r.version, supplierName: "X", lines: [{ name: "a", netMinor: 1, vatRate: "np I", grossMinor: 1 }] });
    expect(bad.status).toBe(400);
  });
});

describe("concurrent accept", () => {
  test("a number taken by a concurrent transaction after the precheck returns 409, not 500", async () => {
    const b = await c.post("/api/v1/invoicing/buyers", { name: "Wyścig", nip: "9512370578", addressLine1: "ul. Szybka 1" });
    const d = await c.post("/api/v1/invoicing/invoices", {
      buyerId: b.body.id, issueDate: "2025-11-01", saleDate: "2025-11-01", dueDate: "2025-11-15",
      lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }],
    });
    expect(d.status).toBe(201);
    const inv = await uploaded();
    const taken = `RACE/${inv.id.slice(0, 8)}`;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // An uncommitted row holds the number: the precheck cannot see it, the insert waits on the unique index.
    const other = ctx.db.begin(async (tx) => {
      await tx`update invoices set number = ${taken} where id = ${d.body.id}`;
      locked();
      await held;
    });
    await isLocked;
    const pending = c.post(`${BASE}/${inv.id}/accept`, reviewBody(inv, { number: taken }));
    await Bun.sleep(200);
    release();
    await other;
    const r = await pending;
    expect(r.status).toBe(409);
    expect(r.body.error.details.field).toBe("number");
    expect(r.body.error.message).toBe(`An invoice numbered ${taken} already exists`);
    expect((await c.get(`${BASE}/${inv.id}`)).body.invoice).toMatchObject({ status: "review", invoiceId: null });
  });
});

describe("direction on delete", () => {
  test("deleting an upload being read through the other direction is 404, not 409", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    raw = (() => gate.then(() => answer())) as any;
    const r = await send(BASE);
    expect(r.status).toBe(201);
    const id = r.body.invoice.id;
    expect((await c.del(`/api/v1/invoicing/received/${id}`)).status).toBe(404);
    expect((await c.del(`${BASE}/${id}`)).status).toBe(409);
    release();
    await settleExtractions();
  });
});

describe("pdf route without a renderer", () => {
  test("an imported invoice answers 404 original-file, not 503", async () => {
    const { createApp } = await import("../../apps/api/src/app.ts");
    const bare = createApp({ db: ctx.db, config: ctx.config });
    const up = await accepted();
    const r = await bare.fetch(new Request(`${ORIGIN}/api/v1/invoicing/invoices/${up.invoiceId}/pdf`, { headers: { cookie: c.cookie } }));
    expect(r.status).toBe(404);
    expect(((await r.json()) as any).error.message).toContain("original file");
  });
});

describe("foreign buyer outside the EU", () => {
  test("a US tax id needs buyerCountry, as the review form sends it", async () => {
    const inv = await uploaded();
    const missing = await c.post(`${BASE}/${inv.id}/accept`, reviewBody(inv, { buyerTaxId: "12-3456789", buyerCountry: null, buyerName: "Client Inc.", currency: "USD" }));
    expect(missing.status).toBe(400);
    expect(missing.body.error.details.field).toBe("buyerTaxId");
    const ok = await c.post(`${BASE}/${inv.id}/accept`, reviewBody(inv, { buyerTaxId: "12-3456789", buyerCountry: "us", buyerName: "Client Inc.", currency: "USD" }));
    expect(ok.status).toBe(200);
    const detail = (await c.get(`/api/v1/invoicing/invoices/${ok.body.invoice.invoiceId}`)).body;
    const buyer = (await c.get("/api/v1/invoicing/buyers")).body.buyers.find((x: any) => x.id === detail.buyerId);
    expect(buyer).toMatchObject({ countryCode: "US", name: "Client Inc." });
  });

  test("a buyer abroad may have no tax id; a Polish one still needs a NIP", async () => {
    const inv = await uploaded();
    const polish = await c.post(`${BASE}/${inv.id}/accept`, reviewBody(inv, { buyerTaxId: null, buyerCountry: "PL" }));
    expect(polish.status).toBe(400);
    expect(polish.body.error.details.field).toBe("buyerTaxId");
    const noCountry = await c.post(`${BASE}/${inv.id}/accept`, reviewBody(inv, { buyerTaxId: null, buyerCountry: null }));
    expect(noCountry.status).toBe(400);
    expect(noCountry.body.error.details.field).toBe("buyerTaxId");

    const ok = await c.post(`${BASE}/${inv.id}/accept`, reviewBody(inv, { buyerTaxId: "", buyerCountry: "us", buyerName: "No Id LLC", currency: "USD" }));
    expect(ok.status).toBe(200);
    expect(ok.body.invoice).toMatchObject({ buyerTaxId: null, buyerCountry: "US" });
    const detail = (await c.get(`/api/v1/invoicing/invoices/${ok.body.invoice.invoiceId}`)).body;
    const buyer = (await c.get("/api/v1/invoicing/buyers")).body.buyers.find((x: any) => x.id === detail.buyerId);
    expect(buyer).toMatchObject({ kind: "foreign", countryCode: "US", taxId: "", nip: null, name: "No Id LLC" });

    // The same buyer without a tax id is found again by name and country, not added twice.
    const again = await accepted({ buyerTaxId: null, buyerCountry: "US", buyerName: "No Id LLC", currency: "USD" });
    expect((await c.get(`/api/v1/invoicing/invoices/${again.invoiceId}`)).body.buyerId).toBe(detail.buyerId);
  });
});
