// Seller bank details, split payment, sale kind and "Wystaw podobną". Design: docs/design/invoice-detail-parity.md, Phase 2.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { renderInvoiceHtml } from "../../apps/api/src/modules/invoices/document.ts";
import { isoDate } from "../../apps/api/src/modules/invoices/service.ts";
import { fa3InputFromInvoice } from "../../apps/api/src/modules/ksef/service.ts";
import { buildFa3Xml } from "../../integrations/ksef/fa3.ts";
import { validateFa3 } from "../../integrations/ksef/validate.ts";
import { SAMPLES } from "./fixtures/document-samples.ts";

const API = "/api/v1/invoicing";
// generateSyntheticNip can start with x00, which the FA(3) XSD NIP pattern refuses.
const xsdNip = (): string => {
  for (;;) {
    const n = generateSyntheticNip();
    if (/^[1-9]((\d[1-9])|([1-9]\d))\d{7}$/.test(n)) return n;
  }
};

describe("built-in document: split payment and seller bank details", () => {
  test("printed only when present", () => {
    const base = SAMPLES.test!;
    const plain = renderInvoiceHtml(base);
    expect(plain).not.toContain("podzielonej");
    expect(plain).not.toContain("SWIFT");
    const pl = renderInvoiceHtml({ ...base, splitPayment: true, seller: { ...base.seller, bankName: "mBank S.A.", swift: "BREXPLPWXXX" } });
    expect(pl).toContain("<p>Mechanizm podzielonej płatności</p>");
    expect(pl).toContain("<p>Bank: mBank S.A.</p>");
    expect(pl).toContain("<p>SWIFT: BREXPLPWXXX</p>");
    const en = renderInvoiceHtml({ ...base, language: "en", splitPayment: true, seller: { ...base.seller, bankName: "mBank S.A.", swift: "BREXPLPWXXX" } });
    expect(en).toContain("<p>Split payment</p>");
    expect(en).toContain("<p>Bank: mBank S.A.</p>");
  });
});

describe("invoice detail: seller details, split payment, sale kind, duplicate", () => {
  let ctx: TestCtx;
  let c: Client;
  let buyer: string;
  const draft = (over: Record<string, unknown> = {}) => ({
    buyerId: buyer,
    issueDate: "2026-12-01",
    saleDate: "2026-11-30",
    dueDate: "2026-12-15",
    placeOfIssue: "Kraków",
    paymentMethod: "transfer",
    notes: "Dziękujemy",
    lines: [
      { name: "Usługa A", unit: "h", quantity: "3", unitNetPrice: "33.33", vatRate: "23" },
      { name: "Usługa B", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "8" },
    ],
    ...over,
  });
  const seller = (over: Record<string, unknown> = {}) => ({ name: "Sprzedawca", nip: xsdNip(), addressLine1: "ul. Testowa 1", vatStatus: "vat", bankAccount: "PL61109010140000071219812874", ...over });
  const issued = async (over: Record<string, unknown> = {}) => {
    const d = await c.post(`${API}/invoices`, draft(over));
    expect(d.status).toBe(201);
    const i = await c.post(`${API}/invoices/${d.body.id}/issue`, {});
    expect(i.status).toBe(200);
    return (await c.get(`${API}/invoices/${d.body.id}`)).body;
  };

  beforeAll(async () => {
    ctx = await setup();
    c = await loggedIn(ctx);
    expect((await c.put(`${API}/seller`, seller())).status).toBe(200);
    buyer = (await c.post(`${API}/buyers`, { name: "Nabywca", nip: xsdNip(), addressLine1: "ul. Przykładowa 2" })).body.id;
  });
  afterAll(() => ctx.close());

  test("without bank name, SWIFT and signatory the seller snapshot keeps its old keys", async () => {
    const inv = await issued();
    expect(Object.keys(inv.sellerSnapshot)).not.toContain("bankName");
    expect(Object.keys(inv.sellerSnapshot)).not.toContain("swift");
    expect(Object.keys(inv.sellerSnapshot)).not.toContain("signatoryName");
  });

  test("seller settings keep bank name, SWIFT and signatory; the snapshot carries them", async () => {
    const put = await c.put(`${API}/seller`, seller({ bankName: " mBank S.A. ", swift: "brexplpw", signatoryName: "Jan Kowalski" }));
    expect(put.status).toBe(200);
    const s = (await c.get(`${API}/seller`)).body.seller;
    expect(s).toMatchObject({ bankName: "mBank S.A.", swift: "BREXPLPW", signatoryName: "Jan Kowalski" });
    const inv = await issued();
    expect(inv.sellerSnapshot).toMatchObject({ bankName: "mBank S.A.", swift: "BREXPLPW", signatoryName: "Jan Kowalski" });
  });

  test("a malformed SWIFT is refused naming the field", async () => {
    const r = await c.put(`${API}/seller`, seller({ swift: "NOT A BIC" }));
    expect(r.status).toBe(400);
    expect(r.body.error.details.field).toBe("swift");
  });

  test("split payment and sale kind default off and service, and are saved on create and update", async () => {
    const d0 = await c.post(`${API}/invoices`, draft());
    expect(d0.body).toMatchObject({ splitPayment: false, saleKind: "service" });
    const d = await c.post(`${API}/invoices`, draft({ splitPayment: true, saleKind: "goods" }));
    expect(d.status).toBe(201);
    expect(d.body).toMatchObject({ splitPayment: true, saleKind: "goods" });
    const u = await c.put(`${API}/invoices/${d.body.id}`, { ...draft({ splitPayment: false, saleKind: "service" }), version: d.body.version });
    expect(u.status).toBe(200);
    expect(u.body).toMatchObject({ splitPayment: false, saleKind: "service" });
    const bad = await c.post(`${API}/invoices`, draft({ saleKind: "rent" }));
    expect(bad.status).toBe(400);
    const badSplit = await c.post(`${API}/invoices`, draft({ splitPayment: "yes" }));
    expect(badSplit.status).toBe(400);
  });

  test("detail lines carry VAT and gross per line", async () => {
    const d = await c.post(`${API}/invoices`, draft());
    expect(d.body.lines[0]).toMatchObject({ netMinor: 9999, vatMinor: 2300, grossMinor: 12299 });
    expect(d.body.lines[1]).toMatchObject({ netMinor: 10000, vatMinor: 800, grossMinor: 10800 });
  });

  test("a correction inherits split payment and sale kind and cannot change them", async () => {
    const orig = await issued({ splitPayment: true, saleKind: "goods" });
    const body = { ...draft(), correctionReason: "Rabat", lines: [{ name: "Usługa A", unit: "h", quantity: "2", unitNetPrice: "33.33", vatRate: "23" }] };
    const k = await c.post(`${API}/invoices/${orig.id}/corrections`, body);
    expect(k.status).toBe(201);
    expect(k.body).toMatchObject({ splitPayment: true, saleKind: "goods" });
    const change = await c.post(`${API}/invoices/${orig.id}/corrections`, { ...body, splitPayment: false });
    expect(change.status).toBe(422);
    const changeKind = await c.put(`${API}/invoices/${k.body.id}`, { ...body, saleKind: "service", version: k.body.version });
    expect(changeKind.status).toBe(422);
  });

  test("FA(3) P_18A is 1 with split payment and 2 without, both valid against the XSD", async () => {
    const split = await issued({ splitPayment: true });
    const plain = await issued();
    for (const [inv, flag] of [[split, "1"], [plain, "2"]] as const) {
      const [row] = await ctx.db`select * from invoices where id = ${inv.id}`;
      const xml = buildFa3Xml(fa3InputFromInvoice(row));
      expect(xml).toContain(`<P_18A>${flag}</P_18A>`);
      expect((await validateFa3(xml)).errors).toEqual([]);
    }
  });

  test("the issued document prints split payment", async () => {
    const inv = await issued({ splitPayment: true });
    const doc = await c.get(`${API}/invoices/${inv.id}/document`);
    expect(String(doc.body)).toContain("Mechanizm podzielonej płatności");
  });

  test("duplicate: same buyer, lines and settings, dates from today, due keeps the term", async () => {
    const orig = await issued({ splitPayment: true, saleKind: "goods", currency: "PLN", language: "en" });
    const r = await c.post(`${API}/invoices/${orig.id}/duplicate`, {});
    expect(r.status).toBe(201);
    const today = isoDate(new Date());
    const due = new Date(`${today}T00:00:00Z`);
    due.setUTCDate(due.getUTCDate() + 14);
    expect(r.body).toMatchObject({
      kind: "vat",
      status: "draft",
      number: null,
      buyerId: orig.buyerId,
      currency: "PLN",
      language: "en",
      paymentMethod: "transfer",
      notes: "Dziękujemy",
      placeOfIssue: "Kraków",
      splitPayment: true,
      saleKind: "goods",
      templateId: orig.templateId,
      environment: orig.environment,
      issueDate: today,
      saleDate: today,
      dueDate: due.toISOString().slice(0, 10),
    });
    expect(r.body.id).not.toBe(orig.id);
    expect(r.body.lines.map((l: any) => [l.name, l.unit, l.quantity, l.unitNetPrice, l.vatRate])).toEqual(orig.lines.map((l: any) => [l.name, l.unit, l.quantity, l.unitNetPrice, l.vatRate]));
  });

  test("duplicate refuses a correction with 409, and an unknown invoice with 404", async () => {
    const orig = await issued();
    const k = await c.post(`${API}/invoices/${orig.id}/corrections`, { ...draft(), correctionReason: "Rabat", lines: [{ name: "Usługa A", unit: "h", quantity: "1", unitNetPrice: "33.33", vatRate: "23" }] });
    const r = await c.post(`${API}/invoices/${k.body.id}/duplicate`, {});
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("invoice_type_unsupported");
    const missing = await c.post(`${API}/invoices/00000000-0000-4000-8000-000000000000/duplicate`, {});
    expect(missing.status).toBe(404);
  });

  test("ksef carries the sent and accepted timestamps (null before sending)", async () => {
    const inv = await issued();
    expect(inv.ksef).toMatchObject({ state: "not_sent", sentAt: null, acceptedAt: null });
  });
});
