// Ryczałt per line and its estimate. Design: docs/design/invoice-detail-parity.md, Phase 3.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { computeLines, InvoiceRuleError, LUMP_SUM_RATES, lumpSumTaxMinor } from "../../packages/domain/src/invoices.ts";
import { documentView, renderInvoiceHtml } from "../../apps/api/src/modules/invoices/document.ts";
import { fa3InputFromInvoice } from "../../apps/api/src/modules/ksef/service.ts";
import { buildFa3Xml } from "../../integrations/ksef/fa3.ts";
import { SAMPLES } from "./fixtures/document-samples.ts";

const API = "/api/v1/invoicing";
const line = (over: Record<string, unknown> = {}) => ({ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "10.00", vatRate: "23", ...over });

describe("lump sum rates in the domain", () => {
  test("the allowed rates", () => {
    expect([...LUMP_SUM_RATES]).toEqual(["17", "15", "14", "12.5", "12", "10", "8.5", "5.5", "3", "2"]);
  });

  test("computeLines keeps a valid rate, leaves the key out when absent, refuses others naming the line", () => {
    const t = computeLines([line({ lumpSumRate: "8.5" }), line(), line({ lumpSumRate: null })] as any);
    expect(t.lines[0]!.lumpSumRate).toBe("8.5");
    expect(Object.keys(t.lines[1]!)).not.toContain("lumpSumRate");
    expect(Object.keys(t.lines[2]!)).not.toContain("lumpSumRate");
    let err: unknown;
    try {
      computeLines([line(), line({ lumpSumRate: "9" })] as any);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(InvoiceRuleError);
    expect((err as InvoiceRuleError).field).toBe("lines.1.lumpSumRate");
  });

  test("estimate: net times rate per line, half away from zero, lines without a rate skipped", () => {
    expect(lumpSumTaxMinor([{ netMinor: 9999, lumpSumRate: "12.5" }, { netMinor: 10000, lumpSumRate: "3" }, { netMinor: 50000 }])).toBe(1250 + 300);
    expect(lumpSumTaxMinor([{ netMinor: 4, lumpSumRate: "12.5" }])).toBe(1);
    expect(lumpSumTaxMinor([{ netMinor: 1, lumpSumRate: "12.5" }])).toBe(0);
    expect(lumpSumTaxMinor([{ netMinor: -4, lumpSumRate: "12.5" }])).toBe(-1);
    // Each line is rounded on its own: 3 x 0.125 would be 0.375 if summed first.
    expect(lumpSumTaxMinor([{ netMinor: 1, lumpSumRate: "12.5" }, { netMinor: 1, lumpSumRate: "12.5" }, { netMinor: 1, lumpSumRate: "12.5" }])).toBe(0);
  });

  test("estimate for a foreign invoice converts each line to PLN first", () => {
    // 1000.00 USD at 3.9876 = 3987.60 PLN, 12% = 478.512 -> 478.51; 333.33 USD = 1329.186708 -> 1329.19 PLN, 8.5% = 112.98115 -> 112.98.
    expect(lumpSumTaxMinor([{ netMinor: 100000, lumpSumRate: "12" }, { netMinor: 33333, lumpSumRate: "8.5" }], "3.9876")).toBe(47851 + 11298);
  });

  test("no line with a rate gives null", () => {
    expect(lumpSumTaxMinor([{ netMinor: 100 }, { netMinor: 5, lumpSumRate: null }])).toBeNull();
    expect(lumpSumTaxMinor([])).toBeNull();
  });
});

describe("built-in templates ignore the rate; custom templates see it only when set", () => {
  test("view lines", () => {
    const base = SAMPLES.test!;
    const withRate = { ...base, totals: { ...base.totals, lines: base.totals.lines.map((l, i) => (i === 0 ? { ...l, lumpSumRate: "12" } : l)) } };
    const v = documentView(withRate as any) as any;
    expect(v.lines[0].lumpSumRate).toBe("12%");
    expect(Object.keys(v.lines[1] ?? {})).not.toContain("lumpSumRate");
    expect(renderInvoiceHtml(withRate as any)).toBe(renderInvoiceHtml(base));
  });
});

describe("invoices with ryczałt", () => {
  let ctx: TestCtx;
  let c: Client;
  let buyer: string;
  let usBuyer: string;
  const seller = (over: Record<string, unknown> = {}) => ({ name: "Sprzedawca", nip: generateSyntheticNip(), addressLine1: "ul. Testowa 1", vatStatus: "vat", ...over });
  const draft = (over: Record<string, unknown> = {}) => ({
    buyerId: buyer,
    issueDate: "2026-12-01",
    saleDate: "2026-11-30",
    dueDate: "2026-12-15",
    paymentMethod: "transfer",
    lines: [line({ quantity: "3", unitNetPrice: "33.33", lumpSumRate: "12.5" }), line({ unitNetPrice: "100.00", vatRate: "8", lumpSumRate: "3" }), line({ unitNetPrice: "500.00", lumpSumRate: null })],
    ...over,
  });

  beforeAll(async () => {
    ctx = await setup();
    c = await loggedIn(ctx);
    buyer = (await c.post(`${API}/buyers`, { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Przykładowa 2" })).body.id;
    usBuyer = (await c.post(`${API}/buyers`, { name: "Acme Inc.", countryCode: "US", taxId: "12-3456789", addressLine1: "100 Market Street" })).body.id;
  });
  afterAll(() => ctx.close());

  test("seller settings: tax form defaults to none, lump sum keeps its default rate, bad values refused", async () => {
    expect((await c.put(`${API}/seller`, seller())).status).toBe(200);
    expect((await c.get(`${API}/seller`)).body.seller).toMatchObject({ incomeTaxForm: "none", lumpSumRate: null });
    expect((await c.put(`${API}/seller`, seller({ incomeTaxForm: "scale", lumpSumRate: "12" }))).status).toBe(200);
    // A default rate means nothing outside ryczałt, so it is not kept.
    expect((await c.get(`${API}/seller`)).body.seller).toMatchObject({ incomeTaxForm: "scale", lumpSumRate: null });
    const bad = await c.put(`${API}/seller`, seller({ incomeTaxForm: "flat" }));
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.field).toBe("incomeTaxForm");
    const badRate = await c.put(`${API}/seller`, seller({ incomeTaxForm: "lump_sum", lumpSumRate: "9" }));
    expect(badRate.status).toBe(400);
    expect(badRate.body.error.details.field).toBe("lumpSumRate");
    expect((await c.put(`${API}/seller`, seller({ incomeTaxForm: "lump_sum", lumpSumRate: "8.5" }))).status).toBe(200);
    expect((await c.get(`${API}/seller`)).body.seller).toMatchObject({ incomeTaxForm: "lump_sum", lumpSumRate: "8.5" });
  });

  test("draft lines keep their rate; an omitted rate takes the seller default, an explicit null stays empty", async () => {
    const d = await c.post(`${API}/invoices`, draft({ lines: [...draft().lines, line({ name: "Bez stawki w żądaniu" })] }));
    expect(d.status).toBe(201);
    expect(d.body.lines.map((l: any) => l.lumpSumRate ?? null)).toEqual(["12.5", "3", null, "8.5"]);
    expect(Object.keys(d.body.lines[2])).not.toContain("lumpSumRate");
    const u = await c.put(`${API}/invoices/${d.body.id}`, { ...draft({ lines: [line({ lumpSumRate: "17" })] }), version: d.body.version });
    expect(u.status).toBe(200);
    expect(u.body.lines[0].lumpSumRate).toBe("17");
    const bad = await c.post(`${API}/invoices`, draft({ lines: [line({ lumpSumRate: "11" })] }));
    expect(bad.status).toBe(400);
  });

  test("no default when the seller is not on ryczałt", async () => {
    await c.put(`${API}/seller`, seller({ incomeTaxForm: "linear" }));
    const d = await c.post(`${API}/invoices`, draft({ lines: [line()] }));
    expect(Object.keys(d.body.lines[0])).not.toContain("lumpSumRate");
    expect(d.body.lumpSumTaxMinor).toBeNull();
    await c.put(`${API}/seller`, seller({ incomeTaxForm: "lump_sum", lumpSumRate: "8.5" }));
  });

  test("detail estimate in PLN for a PLN invoice", async () => {
    const d = await c.post(`${API}/invoices`, draft());
    expect(d.body.lumpSumTaxMinor).toBe(1250 + 300);
  });

  test("detail estimate for a USD invoice uses the invoice rate, after issue", async () => {
    const d = await c.post(`${API}/invoices`, draft({ buyerId: usBuyer, currency: "USD", buyerAccountsForTax: false, lines: [line({ unitNetPrice: "1000.00", vatRate: "np I", lumpSumRate: "12" }), line({ unitNetPrice: "333.33", vatRate: "np I", lumpSumRate: "8.5" })] }));
    expect(d.status).toBe(201);
    // A foreign draft has no rate yet, so no PLN estimate.
    expect(d.body.lumpSumTaxMinor).toBeNull();
    expect((await c.post(`${API}/invoices/${d.body.id}/issue`, {})).status).toBe(200);
    const inv = (await c.get(`${API}/invoices/${d.body.id}`)).body;
    expect(inv.fx.rate).toBe("3.9876");
    expect(inv.lumpSumTaxMinor).toBe(47851 + 11298);
  });

  test("issued: not in FA(3); a correction keeps rates per line; duplicate copies them", async () => {
    const d = await c.post(`${API}/invoices`, draft());
    expect((await c.post(`${API}/invoices/${d.body.id}/issue`, {})).status).toBe(200);
    const [row] = await ctx.db`select * from invoices where id = ${d.body.id}`;
    expect(buildFa3Xml(fa3InputFromInvoice(row))).not.toContain("12.5");
    const k = await c.post(`${API}/invoices/${d.body.id}/corrections`, { ...draft(), correctionReason: "Rabat", lines: [line({ quantity: "3", unitNetPrice: "30.00", lumpSumRate: "12.5" }), line({ unitNetPrice: "100.00", vatRate: "8" })] });
    expect(k.status).toBe(201);
    // Corrections take the lines as sent, with no seller default.
    expect(k.body.lines.map((l: any) => l.lumpSumRate ?? null)).toEqual(["12.5", null]);
    const dup = await c.post(`${API}/invoices/${d.body.id}/duplicate`, {});
    expect(dup.status).toBe(201);
    expect(dup.body.lines.map((l: any) => l.lumpSumRate ?? null)).toEqual(["12.5", "3", null]);
  });
});
