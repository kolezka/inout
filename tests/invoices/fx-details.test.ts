// Exchange rate, PLN amounts and amount in words. Design: docs/design/invoice-detail-parity.md, Phase 1.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { toPlnMinor } from "../../packages/domain/src/money.ts";
import { amountInWords } from "../../packages/domain/src/words.ts";
import { fail } from "../../packages/contracts/src/index.ts";
import { documentView } from "../../apps/api/src/modules/invoices/document.ts";
import type { FxLookup } from "../../apps/api/src/modules/invoices/nbp.ts";
import { SAMPLES } from "./fixtures/document-samples.ts";

const API = "/api/v1/invoicing";

describe("toPlnMinor", () => {
  test("exact decimal product, half up", () => {
    expect(toPlnMinor(916666, "4.0176")).toBe(3682797);
    expect(toPlnMinor(340000, "3.9876")).toBe(1355784);
    // 1 cent at 0.5 PLN is exactly half a grosz: rounds up.
    expect(toPlnMinor(1, "0.5")).toBe(1);
    expect(toPlnMinor(1, "0.4999")).toBe(0);
    expect(toPlnMinor(-1, "0.5")).toBe(-1);
    expect(toPlnMinor(0, "4.0176")).toBe(0);
  });
  test("a malformed rate is refused", () => {
    expect(() => toPlnMinor(100, "abc")).toThrow();
    expect(() => toPlnMinor(100, "")).toThrow();
  });
});

describe("amountInWords", () => {
  test("Polish", () => {
    expect(amountInWords(916666, "USD", "pl")).toBe("dziewięć tysięcy sto sześćdziesiąt sześć USD 66/100");
    expect(amountInWords(0, "PLN", "pl")).toBe("zero PLN 00/100");
    expect(amountInWords(100, "PLN", "pl")).toBe("jeden PLN 00/100");
    expect(amountInWords(100000, "PLN", "pl")).toBe("tysiąc PLN 00/100");
    expect(amountInWords(200000, "PLN", "pl")).toBe("dwa tysiące PLN 00/100");
    expect(amountInWords(500000, "PLN", "pl")).toBe("pięć tysięcy PLN 00/100");
    expect(amountInWords(1200000, "PLN", "pl")).toBe("dwanaście tysięcy PLN 00/100");
    expect(amountInWords(2200000, "PLN", "pl")).toBe("dwadzieścia dwa tysiące PLN 00/100");
    expect(amountInWords(2100000, "PLN", "pl")).toBe("dwadzieścia jeden tysięcy PLN 00/100");
    expect(amountInWords(11400000, "PLN", "pl")).toBe("sto czternaście tysięcy PLN 00/100");
    expect(amountInWords(100000000, "PLN", "pl")).toBe("milion PLN 00/100");
    expect(amountInWords(300000000, "PLN", "pl")).toBe("trzy miliony PLN 00/100");
    expect(amountInWords(1500000000, "PLN", "pl")).toBe("piętnaście milionów PLN 00/100");
    expect(amountInWords(123456789, "PLN", "pl")).toBe("milion dwieście trzydzieści cztery tysiące pięćset sześćdziesiąt siedem PLN 89/100");
    expect(amountInWords(5, "PLN", "pl")).toBe("zero PLN 05/100");
    expect(amountInWords(-85000, "USD", "pl")).toBe("minus osiemset pięćdziesiąt USD 00/100");
  });
  test("English", () => {
    expect(amountInWords(916666, "USD", "en")).toBe("nine thousand one hundred sixty-six USD 66/100");
    expect(amountInWords(0, "USD", "en")).toBe("zero USD 00/100");
    expect(amountInWords(100000000, "USD", "en")).toBe("one million USD 00/100");
    expect(amountInWords(1101500, "USD", "en")).toBe("eleven thousand fifteen USD 00/100");
    expect(amountInWords(-85000, "USD", "en")).toBe("minus eight hundred fifty USD 00/100");
  });
});

describe("document view", () => {
  test("exposes the amount due in words for custom templates, unsigned like amountDue", () => {
    expect(documentView(SAMPLES.draft!).amountInWords).toBe(amountInWords(SAMPLES.draft!.totals.grossMinor, "PLN", "pl"));
    const k = SAMPLES.correction!;
    expect(documentView(k).amountInWords).toBe(amountInWords(Math.abs(k.correction!.delta.grossMinor), "PLN", "pl"));
    expect(documentView({ ...SAMPLES.draft!, language: "en", currency: "USD" }).amountInWords).toBe(amountInWords(SAMPLES.draft!.totals.grossMinor, "USD", "en"));
  });
});

describe("invoice detail and fx preview", () => {
  let ctx: TestCtx;
  let c: Client;
  let usBuyer: string;
  let plBuyer: string;
  const draft = (buyerId: string, over: Record<string, unknown> = {}) => ({
    buyerId,
    buyerAccountsForTax: true,
    currency: "USD",
    issueDate: "2026-12-01",
    saleDate: "2026-11-30",
    dueDate: "2026-12-15",
    placeOfIssue: "Kraków",
    paymentMethod: "transfer",
    lines: [{ name: "Software development services", unit: "h", quantity: "40", unitNetPrice: "85.00", vatRate: "np I" }],
    ...over,
  });
  const issue = async (body: any) => {
    const d = await c.post(`${API}/invoices`, body);
    expect(d.status).toBe(201);
    expect((await c.post(`${API}/invoices/${d.body.id}/issue`, {})).status).toBe(200);
    return (await c.get(`${API}/invoices/${d.body.id}`)).body;
  };

  beforeAll(async () => {
    ctx = await setup();
    c = await loggedIn(ctx);
    expect((await c.put(`${API}/seller`, { name: "Sprzedawca", nip: generateSyntheticNip(), addressLine1: "ul. Testowa 1", vatStatus: "vat", bankAccount: "PL61109010140000071219812874" })).status).toBe(200);
    usBuyer = (await c.post(`${API}/buyers`, { name: "Acme Inc.", countryCode: "US", taxId: "12-3456789", addressLine1: "100 Market Street" })).body.id;
    plBuyer = (await c.post(`${API}/buyers`, { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Przykładowa 2" })).body.id;
  });
  afterAll(() => ctx.close());

  test("an issued USD invoice has PLN amounts at the frozen rate and the gross in words, in its language", async () => {
    const en = await issue(draft(usBuyer));
    expect(en.fx).toEqual({ rate: "3.9876", tableNo: "231/A/NBP/2026", date: "2026-11-27" });
    expect(en.pln).toEqual({ netMinor: 1355784, vatMinor: 0, grossMinor: 1355784 });
    expect(en.amountInWords).toBe("three thousand four hundred USD 00/100");
    const pl = await issue(draft(usBuyer, { language: "pl" }));
    expect(pl.amountInWords).toBe("trzy tysiące czterysta USD 00/100");
  });

  test("a PLN invoice has words but no PLN block; a draft has words from live totals", async () => {
    const d = await c.post(`${API}/invoices`, draft(plBuyer, { currency: "PLN", lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }] }));
    const detail = (await c.get(`${API}/invoices/${d.body.id}`)).body;
    expect(detail.pln).toBeNull();
    expect(detail.amountInWords).toBe("sto dwadzieścia trzy PLN 00/100");
  });

  test("a correction reads its own amount due, negative as minus", async () => {
    const orig = await issue(draft(usBuyer));
    const k = await c.post(`${API}/invoices/${orig.id}/corrections`, {
      ...draft(usBuyer),
      correctionReason: "Hours billed twice",
      lines: [{ name: "Software development services", unit: "h", quantity: "30", unitNetPrice: "85.00", vatRate: "np I" }],
    });
    expect(k.status).toBe(201);
    expect((await c.post(`${API}/invoices/${k.body.id}/issue`, {})).status).toBe(200);
    const detail = (await c.get(`${API}/invoices/${k.body.id}`)).body;
    expect(detail.amountInWords).toBe("minus eight hundred fifty USD 00/100");
    expect(detail.pln).toEqual({ netMinor: toPlnMinor(detail.totals.netMinor, "3.9876"), vatMinor: 0, grossMinor: toPlnMinor(detail.totals.grossMinor, "3.9876") });
  });

  test("fx-preview uses the earlier of sale and issue date, like issue does", async () => {
    const a = await c.get(`${API}/fx-preview?currency=USD&saleDate=2026-11-30&issueDate=2026-12-01`);
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ rate: "3.9876", tableNo: "231/A/NBP/2026", date: "2026-11-27" });
    const b = await c.get(`${API}/fx-preview?currency=USD&saleDate=2026-12-05&issueDate=2026-12-01`);
    expect(b.body.date).toBe("2026-11-30");
  });

  test("fx-preview validates its query and needs a session", async () => {
    for (const q of ["currency=PLN&saleDate=2026-11-30&issueDate=2026-12-01", "currency=GBP&saleDate=2026-11-30&issueDate=2026-12-01", "currency=USD&saleDate=2026-11-3&issueDate=2026-12-01", "currency=USD&saleDate=2026-11-30", "saleDate=2026-11-30&issueDate=2026-12-01"]) {
      const r = await c.get(`${API}/fx-preview?${q}`);
      expect({ q, status: r.status, code: r.body?.error?.code }).toEqual({ q, status: 400, code: "validation_failed" });
    }
    const anon = await new Client(ctx).get(`${API}/fx-preview?currency=USD&saleDate=2026-11-30&issueDate=2026-12-01`);
    expect(anon.status).toBe(401);
  });

  test("fx-preview passes fx_unavailable through as 503", async () => {
    const offline: FxLookup = async () => {
      throw fail("fx_unavailable", "NBP down", 503);
    };
    const ctx2 = await setup({}, { fx: offline });
    try {
      const c2 = await loggedIn(ctx2);
      const r = await c2.get(`${API}/fx-preview?currency=USD&saleDate=2026-11-30&issueDate=2026-12-01`);
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe("fx_unavailable");
    } finally {
      await ctx2.close();
    }
  });
});
