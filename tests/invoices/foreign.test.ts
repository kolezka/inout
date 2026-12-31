// Foreign and EU buyers, USD invoices, English documents. Design: docs/design/foreign-invoices.md.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { parseTaxId, TaxIdError } from "../../packages/domain/src/parties.ts";
import { checkRates, InvoiceRuleError } from "../../packages/domain/src/invoices.ts";
import { normaliseRate, pickRate } from "../../apps/api/src/modules/invoices/nbp.ts";
import { fa3InputFromInvoice } from "../../apps/api/src/modules/ksef/service.ts";
import { buildFa3Xml } from "../../integrations/ksef/fa3.ts";
import { validateFa3 } from "../../integrations/ksef/validate.ts";

const API = "/api/v1/invoicing";

describe("tax id recognition", () => {
  test("PL7422265291, PL 742-226-52-91 and 7422265291 are the same Polish NIP", () => {
    for (const s of ["PL7422265291", "PL 742-226-52-91", "7422265291", "pl742.226.52.91"])
      expect(parseTaxId(s)).toEqual({ kind: "domestic", countryCode: "PL", taxId: "7422265291" });
  });
  test("a bad NIP checksum is refused, with or without the prefix", () => {
    expect(() => parseTaxId("PL7422265292")).toThrow(TaxIdError);
    expect(() => parseTaxId("7422265292")).toThrow("checksum");
  });
  test("EU VAT numbers take the country from the prefix; Greece is EL", () => {
    expect(parseTaxId("DE123456789")).toEqual({ kind: "eu", countryCode: "DE", taxId: "123456789", vatPrefix: "DE" });
    expect(parseTaxId("EL 094259216")).toMatchObject({ kind: "eu", countryCode: "GR", taxId: "094259216" });
    expect(parseTaxId("123456789", "DE")).toMatchObject({ kind: "eu", countryCode: "DE", vatPrefix: "DE" });
  });
  test("anything else is a foreign id for the chosen country, kept as typed; it may be empty", () => {
    expect(parseTaxId("12-3456789", "US")).toEqual({ kind: "foreign", countryCode: "US", taxId: "12-3456789" });
    expect(parseTaxId("", "US")).toEqual({ kind: "foreign", countryCode: "US", taxId: "" });
    // Ten digits for a US company is not a Polish NIP.
    expect(parseTaxId("1234567890", "US")).toMatchObject({ kind: "foreign", taxId: "1234567890" });
    expect(() => parseTaxId("12-3456789")).toThrow("country");
    expect(() => parseTaxId("", "PL")).toThrow(TaxIdError);
  });
});

describe("rate rules", () => {
  const ok = (rates: string[], currency: string, buyerKind: any, sellerVatStatus: any = "vat") => checkRates(rates, { currency, buyerKind, sellerVatStatus });
  test("USD carries no VAT: 23%, 0% and zw are refused, np I is accepted", () => {
    for (const r of ["23", "8", "5", "0", "zw"]) expect(() => ok([r], "USD", "foreign")).toThrow(InvoiceRuleError);
    expect(() => ok(["np I"], "USD", "foreign")).not.toThrow();
  });
  test("np II only for EU buyers; np never for Polish buyers", () => {
    expect(() => ok(["np II"], "PLN", "foreign")).toThrow("EU");
    expect(() => ok(["np II"], "PLN", "eu")).not.toThrow();
    expect(() => ok(["np I"], "PLN", "domestic")).toThrow(InvoiceRuleError);
  });
  test("a VAT-exempt seller may invoice services abroad with np I", () => {
    expect(() => ok(["np I"], "USD", "foreign", "exempt")).not.toThrow();
    expect(() => ok(["23"], "PLN", "domestic", "exempt")).toThrow(InvoiceRuleError);
  });
});

describe("NBP rate", () => {
  test("the newest table strictly before the date is used", () => {
    const body = { rates: [{ no: "229/A/NBP/2026", effectiveDate: "2026-11-26", mid: 3.91 }, { no: "230/A/NBP/2026", effectiveDate: "2026-11-27", mid: 3.9876 }, { no: "231/A/NBP/2026", effectiveDate: "2026-11-30", mid: 4.1 }] };
    expect(pickRate(body, "2026-11-30")).toEqual({ rate: "3.9876", tableNo: "230/A/NBP/2026", date: "2026-11-27" });
    expect(pickRate({ rates: [] }, "2026-11-30")).toBeNull();
    expect(normaliseRate("3.987600")).toBe("3.9876");
    expect(normaliseRate("4.000000")).toBe("4.0000");
    expect(normaliseRate("3.98765")).toBe("3.98765");
  });
});

describe("invoicing a US company in USD, in English", () => {
  let ctx: TestCtx;
  let c: Client;
  let usBuyer: string;
  let euBuyer: string;
  let plBuyer: string;
  const sellerNip = "9256116092"; // The FA(3) NIP pattern also excludes x00 prefixes, unlike a checksum alone.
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
  const issue = async (body: any, issueBody: any = {}) => {
    const d = await c.post(`${API}/invoices`, body);
    expect(d.status).toBe(201);
    const i = await c.post(`${API}/invoices/${d.body.id}/issue`, issueBody);
    expect(i.status).toBe(200);
    return i.body.invoice;
  };

  beforeAll(async () => {
    ctx = await setup();
    c = await loggedIn(ctx);
    expect((await c.put(`${API}/seller`, { name: "Sprzedawca Testowy", nip: sellerNip, addressLine1: "ul. Testowa 1, 00-001 Warszawa", vatStatus: "vat", bankAccount: "PL61109010140000071219812874" })).status).toBe(200);
    const us = await c.post(`${API}/buyers`, { name: "Acme Inc.", countryCode: "US", taxId: "12-3456789", addressLine1: "100 Market Street", addressLine2: "San Francisco, CA 94105" });
    expect(us.status).toBe(201);
    expect(us.body).toMatchObject({ kind: "foreign", countryCode: "US", taxId: "12-3456789", nip: null, language: "en" });
    usBuyer = us.body.id;
    const eu = await c.post(`${API}/buyers`, { name: "Beispiel GmbH", taxId: "DE123456789", addressLine1: "Hauptstraße 1, 10115 Berlin" });
    expect(eu.body).toMatchObject({ kind: "eu", countryCode: "DE", taxId: "123456789" });
    euBuyer = eu.body.id;
    // A NIP typed with the PL prefix is stored as the plain NIP.
    const pl = await c.post(`${API}/buyers`, { name: "Nabywca", taxId: `PL${generateSyntheticNip()}`, addressLine1: "ul. Przykładowa 2" });
    expect(pl.status).toBe(201);
    expect(pl.body).toMatchObject({ kind: "domestic", countryCode: "PL", language: "pl" });
    expect(pl.body.nip).toMatch(/^\d{10}$/);
    plBuyer = pl.body.id;
  });
  afterAll(() => ctx.close());

  test("legacy clients that send nip still work, and a bad NIP is a 400 naming taxId", async () => {
    const r = await c.post(`${API}/buyers`, { name: "Stary klient", nip: generateSyntheticNip(), addressLine1: "x" });
    expect(r.status).toBe(201);
    const bad = await c.post(`${API}/buyers`, { name: "Zły", taxId: "PL1234567890", addressLine1: "x" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.field).toBe("taxId");
  });

  test("a USD draft defaults to the buyer's language and refuses VAT rates", async () => {
    const d = await c.post(`${API}/invoices`, draft(usBuyer));
    expect(d.status).toBe(201);
    expect(d.body).toMatchObject({ currency: "USD", language: "en" });
    const bad = await c.post(`${API}/invoices`, draft(usBuyer, { lines: [{ name: "x", unit: "h", quantity: "1", unitNetPrice: "1.00", vatRate: "23" }] }));
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe("invoice_type_unsupported");
    const np2 = await c.post(`${API}/invoices`, draft(usBuyer, { lines: [{ name: "x", unit: "h", quantity: "1", unitNetPrice: "1.00", vatRate: "np II" }] }));
    expect(np2.status).toBe(422);
    const plNp = await c.post(`${API}/invoices`, draft(plBuyer, { currency: "PLN" }));
    expect(plNp.status).toBe(422);
    await c.del(`${API}/invoices/${d.body.id}`);
  });

  test("issued: English document with USD amounts, the NBP rate, PL-prefixed seller NIP, and FA(3) that passes the XSD", async () => {
    const inv = await issue(draft(usBuyer));
    expect(inv).toMatchObject({ currency: "USD", language: "en", fx: { rate: "3.9876", tableNo: "231/A/NBP/2026", date: "2026-11-27" } });
    expect(inv.settlement).toMatchObject({ amountDueMinor: 340000, remainingMinor: 340000 });
    const html = (await c.get(`${API}/invoices/${inv.id}/document`)).body as string;
    expect(html).toContain('<html lang="en">');
    expect(html).toContain("<h1>Invoice no. ");
    expect(html).toContain("USD\u00a03,400.00");
    expect(html).toContain("Tax ID: 12-3456789");
    expect(html).toContain(`PL${sellerNip}`);
    expect(html).toContain("Reverse charge");
    expect(html).toContain("1 USD = 3.9876 PLN");
    expect(html).not.toMatch(/Faktura|Nabywca|Razem/);

    const [row] = await ctx.db`select * from invoices where id = ${inv.id}`;
    const xml = buildFa3Xml(fa3InputFromInvoice(row));
    expect(xml).toContain("<KodKraju>US</KodKraju><NrID>12-3456789</NrID>");
    expect(xml).toContain("<KodWaluty>USD</KodWaluty>");
    expect(xml).toContain("<P_13_8>3400.00</P_13_8>");
    expect(xml).toContain("<P_18>1</P_18>");
    expect(xml).not.toContain("KursWalutyZ");
    expect((await validateFa3(xml)).valid).toBe(true);
  });

  test("a USD invoice with no saved exchange rate cannot silently omit it from a new export", async () => {
    const inv = await issue(draft(usBuyer));
    const [row] = await ctx.db`select * from invoices where id = ${inv.id}`;
    expect(() => fa3InputFromInvoice({ ...row, fx_rate: null })).toThrow(/exchange rate/);
  });

  test("USD XML download preserves the issued date and the frozen rate on each line", async () => {
    const buyer = await c.post(`${API}/buyers`, { name: "Sample LLC", countryCode: "US", taxId: "", addressLine1: "1 Main St" });
    const item = { name: "Consulting", unit: "h", quantity: "1", unitNetPrice: "50.00", vatRate: "np I" };
    const inv = await issue(draft(buyer.body.id, { saleDate: "2026-12-01", lines: [item, { ...item, name: "Support" }] }), {
      fx: { rate: "3.912345", tableNo: "TEST/A", date: "2026-11-30" },
    });
    const url = `${API}/invoices/${inv.id}/ksef`;
    const res = await c.get(`${url}/xml`);
    expect(res.status).toBe(200);
    expect(res.body).toContain("<BrakID>1</BrakID>");
    expect(res.body).toContain("<P_1>2026-12-01</P_1>");
    expect(res.body).toContain("<P_13_8>100.00</P_13_8><P_15>100.00</P_15>");
    expect(res.body.split("<P_12>np I</P_12><KursWaluty>3.912345</KursWaluty></FaWiersz>").length - 1).toBe(2);
    expect(res.body).not.toContain("KursWalutyZ");
    expect((await c.post(url)).status).toBe(202);
    const [saved] = await ctx.db`select xml from ksef_submissions where invoice_id = ${inv.id}`;
    expect(saved.xml).toBe(res.body);
  });

  test("EU buyer with np II goes to FA(3) as KodUE + NrVatUE", async () => {
    const inv = await issue(draft(euBuyer, { currency: "PLN", language: "pl", lines: [{ name: "Usługa IT", unit: "h", quantity: "1", unitNetPrice: "100.00", vatRate: "np II" }] }));
    const [row] = await ctx.db`select * from invoices where id = ${inv.id}`;
    const xml = buildFa3Xml(fa3InputFromInvoice(row));
    expect(xml).toContain("<KodUE>DE</KodUE><NrVatUE>123456789</NrVatUE>");
    expect(xml).toContain("<P_13_9>100.00</P_13_9>");
    expect(xml).not.toContain("KursWaluty");
    expect((await validateFa3(xml)).valid).toBe(true);
    const html = (await c.get(`${API}/invoices/${inv.id}/document`)).body;
    expect(html).toContain("NIP UE: DE123456789");
    expect(html).toContain("Odwrotne obciążenie");
  });

  test("a Northern Ireland EU buyer keeps XI in the download and document, GB in the address", async () => {
    const buyer = await c.post(`${API}/buyers`, { name: "NI Ltd", countryCode: "GB", taxId: "XI123456789", addressLine1: "1 Belfast Road" });
    const inv = await issue(draft(buyer.body.id, { currency: "PLN", language: "pl", lines: [{ name: "Towar", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }] }));
    const xml = await c.get(`${API}/invoices/${inv.id}/ksef/xml`);
    expect(xml.status).toBe(200);
    expect(xml.body).toContain("<KodUE>XI</KodUE><NrVatUE>123456789</NrVatUE>");
    expect(xml.body).toContain("<KodKraju>GB</KodKraju>");
    expect((await c.get(`${API}/invoices/${inv.id}/document`)).body).toContain("NIP UE: XI123456789");
  });

  test("a foreign buyer without a tax id is sent as BrakID", async () => {
    const b = await c.post(`${API}/buyers`, { name: "John Smith LLC", countryCode: "US", taxId: "", addressLine1: "1 Main St" });
    const inv = await issue(draft(b.body.id));
    const [row] = await ctx.db`select * from invoices where id = ${inv.id}`;
    const xml = buildFa3Xml(fa3InputFromInvoice(row));
    expect(xml).toContain("<BrakID>1</BrakID>");
    expect((await validateFa3(xml)).valid).toBe(true);
  });

  test("payment in PLN settles USD; open receivables are per currency and never mixed", async () => {
    const before = (await c.get(`${API}/invoices`)).body.openReceivables;
    const inv = await issue(draft(usBuyer, { lines: [{ name: "Consulting", unit: "h", quantity: "10", unitNetPrice: "100.00", vatRate: "np I" }] }));
    const after = (await c.get(`${API}/invoices`)).body.openReceivables;
    expect(after.remainingMinor).toBe(before.remainingMinor); // the PLN figure does not move
    const usd = (r: any) => r.byCurrency.find((x: any) => x.currency === "USD")?.remainingMinor ?? 0;
    expect(usd(after) - usd(before)).toBe(100000);

    // Without the USD amount the payment is refused.
    const nt = { amountMinor: 398760, occurredAt: "2026-12-10T10:00:00+01:00", description: "Acme" };
    expect((await c.post(`${API}/invoices/${inv.id}/payments`, { newTransaction: nt })).status).toBe(400);
    const p = await c.post(`${API}/invoices/${inv.id}/payments`, { newTransaction: nt, settledMinor: 100000 });
    expect(p.status).toBe(201);
    expect(p.body).toMatchObject({ amountMinor: 398760, settledMinor: 100000 });
    expect(p.body.settlement).toMatchObject({ status: "paid", currency: "USD", remainingMinor: 0 });
    expect(usd((await c.get(`${API}/invoices`)).body.openReceivables)).toBe(usd(before));
  });

  test("a correction keeps the currency, language and NBP rate of the original and refuses changing them", async () => {
    const orig = await issue(draft(usBuyer));
    const K = `${API}/invoices/${orig.id}/corrections`;
    const body = { ...draft(usBuyer), correctionReason: "Hours billed twice", lines: [{ name: "Software development services", unit: "h", quantity: "30", unitNetPrice: "85.00", vatRate: "np I" }] };
    expect((await c.post(K, { ...body, currency: "PLN" })).status).toBe(422);
    expect((await c.post(K, { ...body, language: "pl" })).status).toBe(422);
    const { currency: _c, ...noCurrency } = body;
    const d = await c.post(K, noCurrency);
    expect(d.status).toBe(201);
    expect(d.body).toMatchObject({ currency: "USD", language: "en" });
    // Even with another NBP answer, the correction repeats the original rate.
    const i = await c.post(`${API}/invoices/${d.body.id}/issue`, { fx: { rate: "4.5", tableNo: "999/A/NBP/2026", date: "2026-12-05" } });
    expect(i.status).toBe(200);
    expect(i.body.invoice.fx).toEqual(orig.fx);
    const [row] = await ctx.db`select * from invoices where id = ${d.body.id}`;
    const xml = buildFa3Xml(fa3InputFromInvoice(row, { number: orig.number, issueDate: "2026-12-01" }));
    expect((await validateFa3(xml)).valid).toBe(true);
    expect(xml).toContain("<KodWaluty>USD</KodWaluty>");
    expect(xml).toContain("<KursWaluty>3.9876</KursWaluty><StanPrzed>1</StanPrzed>");
    expect(xml).toContain("<KursWaluty>3.9876</KursWaluty></FaWiersz>");
  });

  test("a restored correction cannot export a stale exchange rate after the original changed", async () => {
    const orig = await issue(draft(usBuyer), { fx: { rate: "4.0123", tableNo: "TEST/A", date: "2026-11-27" } });
    const url = `${API}/invoices/${orig.id}`;
    const change = draft(usBuyer, { correctionReason: "Discount", lines: [{ name: "Service", unit: "h", quantity: "1", unitNetPrice: "50.00", vatRate: "np I" }] });
    const kor = await c.post(`${url}/corrections`, change);
    expect(kor.status).toBe(201);
    const correction = `${API}/invoices/${kor.body.id}`;
    expect((await c.post(`${correction}/issue`)).body.invoice.fx.rate).toBe("4.0123");
    expect((await c.del(correction)).status).toBe(200);
    const edit = await c.put(`${url}/issued`, { ...draft(usBuyer, { saleDate: "2026-12-01" }), version: orig.version });
    expect(edit.body.fx.rate).toBe("3.9876");
    expect((await c.post(`${url}/ksef`)).status).toBe(202);
    await ctx.db`update ksef_submissions set state = 'accepted', ksef_number = '9134338650-20261201-7D28BC400001-AE', accepted_at = now() where invoice_id = ${orig.id}`;
    expect((await c.post(`${correction}/restore`)).status).toBe(200);
    const download = await c.get(`${correction}/ksef/xml`);
    const send = await c.post(`${correction}/ksef`);
    expect([download.status, send.status]).toEqual([409, 409]);
    expect(await ctx.db`select id from ksef_submissions where invoice_id = ${kor.body.id}`).toHaveLength(0);

    const restored = await c.get(correction);
    expect((await c.put(`${correction}/issued`, { ...change, version: restored.body.version })).status).toBe(200);
    const updated = await c.get(`${correction}/ksef/xml`);
    expect(updated.status).toBe(200);
    expect(updated.body).toContain("<KursWaluty>3.9876</KursWaluty><StanPrzed>1</StanPrzed>");
  });

  test("without NBP the owner can type the rate", async () => {
    const ctx2 = await setup({}, { fx: async () => { throw new Error("offline"); } });
    try {
      const c2 = await loggedIn(ctx2);
      await c2.put(`${API}/seller`, { name: "S", nip: generateSyntheticNip(), addressLine1: "a", vatStatus: "vat" });
      const b = await c2.post(`${API}/buyers`, { name: "Acme", countryCode: "US", taxId: "1", addressLine1: "a" });
      const d = await c2.post(`${API}/invoices`, draft(b.body.id));
      const manual = await c2.post(`${API}/invoices/${d.body.id}/issue`, { fx: { rate: "3,95", tableNo: "230/A/NBP/2026", date: "2026-11-27" } });
      expect(manual.status).toBe(200);
      expect(manual.body.invoice.fx).toEqual({ rate: "3.9500", tableNo: "230/A/NBP/2026", date: "2026-11-27" });
    } finally {
      await ctx2.close();
    }
  });

  test("templates: an English invoice uses the English built-in even when a custom Polish default exists", async () => {
    const list = (await c.get(`${API}/templates`)).body.templates;
    expect(list.filter((t: any) => t.builtin).map((t: any) => [t.id, t.language, t.isDefault])).toEqual([["builtin", "pl", true], ["builtin-en", "en", true]]);
    const pl = (await c.get(`${API}/templates/builtin`)).body.html as string;
    const custom = await c.post(`${API}/templates`, { name: "Mój PL", html: pl.replace("<body>", "<body><p>MÓJ SZABLON</p>") });
    expect(custom.status).toBe(201);
    expect((await c.post(`${API}/templates/${custom.body.id}/default`)).status).toBe(200);
    const en = await issue(draft(usBuyer));
    expect((await c.get(`${API}/invoices/${en.id}/document`)).body).not.toContain("MÓJ SZABLON");
    const plInv = await issue(draft(plBuyer, { currency: "PLN", lines: [{ name: "x", unit: "szt.", quantity: "1", unitNetPrice: "1.00", vatRate: "23" }] }));
    expect((await c.get(`${API}/invoices/${plInv.id}/document`)).body).toContain("MÓJ SZABLON");
    // An English custom template is checked against the USD sample: VAT amounts are not required, the rate line is.
    const enHtml = (await c.get(`${API}/templates/builtin-en`)).body.html as string;
    const broken = await c.post(`${API}/templates`, { name: "EN bez kursu", language: "en", html: enHtml.replace("{{#fx}}<p>{{fx.text}}</p>{{/fx}}", "") });
    expect(broken.status).toBe(400);
    expect(broken.body.error.details.missing).toContain("kurs NBP");
  });
});
