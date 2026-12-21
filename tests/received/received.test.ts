import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Client, loggedIn, ORIGIN, setup, type TestCtx } from "../helpers.ts";
import type { ExtractRequest, InsightsProvider, RawExtraction } from "../../integrations/ai/provider.ts";
import { settleExtractions } from "../../apps/api/src/modules/received/service.ts";

// Made-up identifiers with valid check digits.
const NIP = "1234567802";
const IBAN = "PL61109010140000071219812874";

const PDF = new TextEncoder().encode("%PDF-1.4\n% fake test pdf\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const f = (value: string, confidence = 0.99, reason = "") => ({ value, confidence, reason });
function answer(over: Partial<Record<string, ReturnType<typeof f>>> = {}): RawExtraction {
  return {
    fields: {
      supplierName: f("Przykładowy Dostawca sp. z o.o."),
      supplierTaxId: f(NIP),
      number: f("FV/12/2026"),
      issueDate: f("01.12.2026"),
      dueDate: f("15.12.2026"),
      currency: f("PLN"),
      net: f("1 000,00"),
      vat: f("230,00"),
      gross: f("1 230,00 zł"),
      bankAccount: f(IBAN),
      ...over,
    },
    lines: [{ name: "Usługa", net: "1000,00", vatRate: "23%", gross: "1230,00" }],
  };
}

let raw: RawExtraction | Error = answer();
const seen: ExtractRequest[] = [];
const provider: InsightsProvider = {
  name: "fake",
  explain: async () => ({ summary: "", observations: [] }),
  chat: async () => ({ answer: "", metricIds: [] }),
  extract: async (req) => {
    seen.push(req);
    if (raw instanceof Error) throw raw;
    return raw;
  },
};
let pdfText = "Faktura VAT FV/12/2026 Przykładowy Dostawca NIP 1234567802 Do zapłaty 1230,00 zł";

let ctx: TestCtx;
let c: Client;
let n = 0;

async function send(bytes: Uint8Array, name = "faktura.pdf") {
  // Distinct bytes per upload so the duplicate check does not fire unless a test wants it to.
  const body = new Uint8Array([...bytes, ...new TextEncoder().encode(`\n%${n++}`)]);
  const res = await ctx.app.fetch(
    new Request(`${ORIGIN}/api/v1/invoicing/received`, {
      method: "POST",
      headers: { cookie: c.cookie, origin: ORIGIN, "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(name) },
      body,
    }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
async function uploaded(bytes = PDF, name?: string) {
  const r = await send(bytes, name);
  expect(r.status).toBe(201);
  await settleExtractions();
  return (await c.get(`/api/v1/invoicing/received/${r.body.invoice.id}`)).body;
}
const reviewBody = (inv: any, over: Record<string, unknown> = {}) => ({
  version: inv.version,
  supplierName: inv.supplierName,
  supplierTaxId: inv.supplierTaxId,
  supplierCountry: inv.supplierCountry,
  number: inv.number,
  issueDate: inv.issueDate,
  dueDate: inv.dueDate,
  currency: inv.currency,
  netMinor: inv.netMinor,
  vatMinor: inv.vatMinor,
  grossMinor: inv.grossMinor,
  lines: inv.lines,
  bankAccount: inv.bankAccount,
  categoryId: inv.categoryId,
  scope: inv.scope,
  paidOn: inv.paidOn,
  ...over,
});

beforeAll(async () => {
  ctx = await setup({ ai: { provider, monthlyLimit: 50, timeoutMs: 1000 } }, { pdfText: async () => pdfText });
  c = await loggedIn(ctx);
});
afterAll(async () => {
  await settleExtractions();
  await ctx.close();
});
beforeEach(() => {
  raw = answer();
  seen.length = 0;
  pdfText = "Faktura VAT FV/12/2026 Przykładowy Dostawca NIP 1234567802 Do zapłaty 1230,00 zł";
});

describe("upload and extraction", () => {
  test("a PDF is read into review with every field high confidence", async () => {
    const { invoice } = await uploaded();
    expect(invoice.status).toBe("review");
    expect(invoice.fileMime).toBe("application/pdf");
    expect(invoice.supplierName).toBe("Przykładowy Dostawca sp. z o.o.");
    expect(invoice.supplierTaxId).toBe(NIP);
    expect(invoice.supplierCountry).toBe("PL");
    expect(invoice.issueDate).toBe("2026-12-01");
    expect(invoice.dueDate).toBe("2026-12-15");
    expect([invoice.netMinor, invoice.vatMinor, invoice.grossMinor]).toEqual([100000, 23000, 123000]);
    expect(invoice.lines).toEqual([{ name: "Usługa", netMinor: 100000, vatRate: "23", grossMinor: 123000 }]);
    expect(invoice.linesMatchTotal).toBe(true);
    expect(invoice.fieldsRead).toBe(10);
    expect(invoice.lowFields).toEqual([]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.kind).toBe("text");
  });

  test("only the document text goes to the model, no ledger data", async () => {
    await uploaded();
    const sent = JSON.stringify(seen[0]);
    expect(sent).toContain("FV/12/2026");
    expect(Object.keys(seen[0]!).sort()).toEqual(["kind", "text"]);
  });

  test("an image is sent as base64 with its sniffed type", async () => {
    await uploaded(PNG, "skan.png");
    expect(seen[0]).toMatchObject({ kind: "image", mime: "image/png" });
  });

  test("low model confidence and failed checks mark fields for review with a reason", async () => {
    raw = answer({ dueDate: f("2?.12.2026", 0.4, "Słabo czytelna cyfra"), bankAccount: f("PL61109010140000071219812800"), gross: f("1 300,00") });
    const { invoice } = await uploaded();
    expect(invoice.lowFields.sort()).toEqual(["bankAccount", "dueDate", "grossMinor"]);
    const ex = invoice.extraction.fields;
    expect(ex.dueDate.reason).toBe("Nieczytelna data: 2?.12.2026");
    expect(ex.bankAccount.reason).toContain("IBAN");
    expect(ex.grossMinor.reason).toContain("Netto + VAT");
    expect(invoice.fieldsRead).toBe(9);
  });

  test("a PDF without a text layer is not sent and asks for manual entry", async () => {
    pdfText = "   \n ";
    const { invoice } = await uploaded();
    expect(invoice.status).toBe("review");
    expect(invoice.extractionError).toBe("no_text");
    expect(seen).toHaveLength(0);
  });

  test("a provider failure leaves the invoice for manual review", async () => {
    raw = new Error("boom");
    const { invoice } = await uploaded();
    expect(invoice.extractionError).toBe("ai_unavailable");
    const [r] = await ctx.db`select outcome from ai_requests where kind = 'extract' order by id desc limit 1`;
    expect(r.outcome).toBe("error");
  });

  test("unknown file types and duplicates are refused", async () => {
    const txt = await send(new TextEncoder().encode("hello"), "a.txt");
    expect(txt.status).toBe(400);
    expect(txt.body.error.details.field).toBe("file");
    const bytes = new TextEncoder().encode("%PDF-1.4 duplicate");
    const first = await ctx.app.fetch(
      new Request(`${ORIGIN}/api/v1/invoicing/received`, { method: "POST", headers: { cookie: c.cookie, origin: ORIGIN, "x-file-name": "a.pdf" }, body: bytes }),
    );
    expect(first.status).toBe(201);
    const again = await ctx.app.fetch(
      new Request(`${ORIGIN}/api/v1/invoicing/received`, { method: "POST", headers: { cookie: c.cookie, origin: ORIGIN, "x-file-name": "a.pdf" }, body: bytes }),
    );
    expect(again.status).toBe(409);
    expect((await again.json()).error.details.id).toBe((await first.json()).invoice.id);
    await settleExtractions();
  });

  test("files over 256 KB pass the body limit on this route only", async () => {
    const big = new Uint8Array(600 * 1024);
    big.set(PDF);
    const r = await send(big, "duzy.pdf");
    expect(r.status).toBe(201);
    await settleExtractions();
    const other = await c.req("PUT", `/api/v1/invoicing/received/${r.body.invoice.id}`, undefined, { "content-type": "application/json" });
    expect(other.status).not.toBe(413);
    const json = await ctx.app.fetch(
      new Request(`${ORIGIN}/api/v1/categories`, { method: "POST", headers: { cookie: c.cookie, origin: ORIGIN, "content-type": "application/json" }, body: "x".repeat(300 * 1024) }),
    );
    expect(json.status).toBe(413);
  });

  test("the stored file is served with its type and a CSP that lets nothing in it run", async () => {
    const fetchFile = async (id: string) => ctx.app.fetch(new Request(`${ORIGIN}/api/v1/invoicing/received/${id}/file`, { headers: { cookie: c.cookie } }));
    const pdf = await fetchFile((await uploaded(PDF, "zażółć.pdf")).invoice.id);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    // Chrome will not show a PDF in a sandboxed document, so a PDF gets default-src 'none' (no script, no fetch) instead.
    const pdfCsp = pdf.headers.get("content-security-policy")!;
    expect(pdfCsp).toStartWith("default-src 'none';");
    expect(pdfCsp).not.toContain("script-src");
    expect(pdfCsp).toContain("frame-ancestors 'self'");
    expect(pdf.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await pdf.arrayBuffer()).slice(0, 5)).toEqual(PDF.slice(0, 5));

    const png = await fetchFile((await uploaded(PNG, "skan.png")).invoice.id);
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(png.headers.get("content-security-policy")).toStartWith("default-src 'none';");
    expect(png.headers.get("content-security-policy")).toEndWith("; sandbox");
  });

  test("everything needs a session", async () => {
    const anon = new Client(ctx);
    expect((await anon.get("/api/v1/invoicing/received")).status).toBe(401);
  });
});

describe("review", () => {
  test("accept stores the owner's values and leaves the review queue", async () => {
    const { invoice } = await uploaded();
    const r = await c.post(`/api/v1/invoicing/received/${invoice.id}/accept`, reviewBody(invoice, { number: "FV/12/2026/A", dueDate: "2026-12-20" }));
    expect(r.status).toBe(200);
    expect(r.body.invoice).toMatchObject({ status: "accepted", number: "FV/12/2026/A", dueDate: "2026-12-20", lowFields: [] });
    expect(r.body.invoice.acceptedAt).toBeString();
    const stale = await c.post(`/api/v1/invoicing/received/${invoice.id}/accept`, reviewBody(invoice));
    expect(stale.status).toBe(409);
  });

  test("a draft save keeps the invoice in review", async () => {
    const { invoice } = await uploaded();
    const r = await c.put(`/api/v1/invoicing/received/${invoice.id}`, reviewBody(invoice, { supplierName: null }));
    expect(r.status).toBe(200);
    expect(r.body.invoice.status).toBe("review");
    expect(r.body.invoice.supplierName).toBeNull();
  });

  test("accept refuses an incomplete invoice and bad values", async () => {
    const { invoice } = await uploaded();
    const noName = await c.post(`/api/v1/invoicing/received/${invoice.id}/accept`, reviewBody(invoice, { supplierName: "" }));
    expect(noName.status).toBe(400);
    expect(noName.body.error.details.field).toBe("supplierName");
    const zero = await c.post(`/api/v1/invoicing/received/${invoice.id}/accept`, reviewBody(invoice, { grossMinor: 0 }));
    expect(zero.body.error.code).toBe("invalid_amount");
    const nip = await c.post(`/api/v1/invoicing/received/${invoice.id}/accept`, reviewBody(invoice, { supplierTaxId: "1234567890" }));
    expect(nip.body.error.details.field).toBe("supplierTaxId");
    const acct = await c.post(`/api/v1/invoicing/received/${invoice.id}/accept`, reviewBody(invoice, { bankAccount: "PL00 1234" }));
    expect(acct.body.error.details.field).toBe("bankAccount");
    const due = await c.post(`/api/v1/invoicing/received/${invoice.id}/accept`, reviewBody(invoice, { dueDate: "2026-11-01" }));
    expect(due.body.error.details.field).toBe("dueDate");
    const cur = await c.post(`/api/v1/invoicing/received/${invoice.id}/accept`, reviewBody(invoice, { currency: "GBP" }));
    expect(cur.body.error.code).toBe("unsupported_currency");
    const cats = (await c.get("/api/v1/categories")).body.categories;
    const income = cats.find((x: any) => x.direction === "income").id;
    const cat = await c.post(`/api/v1/invoicing/received/${invoice.id}/accept`, reviewBody(invoice, { categoryId: income }));
    expect(cat.body.error.details.field).toBe("categoryId");
  });

  test("an EU supplier keeps its VAT prefix and country", async () => {
    raw = answer({ supplierTaxId: f("DE 123456789"), currency: f("EUR") });
    const { invoice } = await uploaded();
    expect(invoice.supplierTaxId).toBe("DE123456789");
    expect(invoice.supplierCountry).toBe("DE");
    expect(invoice.currency).toBe("EUR");
  });

  test("a supplier outside the EU is accepted with its country, as the review form sends it", async () => {
    raw = answer({ supplierTaxId: f("12-3456789"), currency: f("USD") });
    const { invoice } = await uploaded();
    const url = `/api/v1/invoicing/received/${invoice.id}/accept`;
    const missing = await c.post(url, reviewBody(invoice, { supplierTaxId: "12-3456789", supplierName: "Vendor Inc." }));
    expect(missing.status).toBe(400);
    expect(missing.body.error.details.field).toBe("supplierCountry");
    const badCountry = await c.post(url, reviewBody(invoice, { supplierTaxId: "12-3456789", supplierCountry: "USA" }));
    expect(badCountry.body.error.details.field).toBe("supplierCountry");
    // A country does not turn a Polish NIP with a bad checksum into a foreign id.
    const badNip = await c.post(url, reviewBody(invoice, { supplierTaxId: "PL1234567890", supplierCountry: "US" }));
    expect(badNip.body.error.details.field).toBe("supplierTaxId");
    const ok = await c.post(url, reviewBody(invoice, { supplierTaxId: "12-3456789", supplierCountry: "us", supplierName: "Vendor Inc." }));
    expect(ok.status).toBe(200);
    expect(ok.body.invoice).toMatchObject({ status: "accepted", supplierTaxId: "12-3456789", supplierCountry: "US" });
    // Saving again after accept round-trips the stored foreign id.
    const again = await c.put(`/api/v1/invoicing/received/${invoice.id}`, reviewBody(ok.body.invoice));
    expect(again.status).toBe(200);
    expect(again.body.invoice).toMatchObject({ supplierTaxId: "12-3456789", supplierCountry: "US" });
  });

  test("a known supplier's category is suggested from earlier accepted invoices", async () => {
    raw = answer({ supplierTaxId: f("7422265291") });
    const first = (await uploaded()).invoice;
    const cats = (await c.get("/api/v1/categories")).body.categories;
    const expense = cats.find((x: any) => x.direction === "expense").id;
    expect((await c.post(`/api/v1/invoicing/received/${first.id}/accept`, reviewBody(first, { categoryId: expense }))).status).toBe(200);
    const second = await uploaded();
    expect(second.invoice.categoryId).toBe(expense);
    expect(second.supplierHistory).toMatchObject({ count: 1, lastIssueDate: "2026-12-01", categoryId: expense });
  });

  test("next points at another invoice waiting for review", async () => {
    const a = (await uploaded()).invoice;
    const b = await uploaded();
    expect(b.next).not.toBeNull();
    expect(b.next.id).not.toBe(b.invoice.id);
    const queue = (await c.get("/api/v1/invoicing/received")).body.invoices.filter((x: any) => x.status === "review").map((x: any) => x.id);
    expect(queue).toContain(a.id);
  });

  test("paid is only for accepted invoices and can be undone", async () => {
    const { invoice } = await uploaded();
    const early = await c.post(`/api/v1/invoicing/received/${invoice.id}/paid`, { version: invoice.version, paidOn: "2026-12-03" });
    expect(early.status).toBe(409);
    const acc = (await c.post(`/api/v1/invoicing/received/${invoice.id}/accept`, reviewBody(invoice))).body.invoice;
    const paid = await c.post(`/api/v1/invoicing/received/${invoice.id}/paid`, { version: acc.version, paidOn: "2026-12-03" });
    expect(paid.body.invoice.paidOn).toBe("2026-12-03");
    const undo = await c.post(`/api/v1/invoicing/received/${invoice.id}/paid`, { version: paid.body.invoice.version, paidOn: null });
    expect(undo.body.invoice.paidOn).toBeNull();
  });

  test("retry reads the file again only from review", async () => {
    raw = new Error("down");
    const { invoice } = await uploaded();
    expect(invoice.extractionError).toBe("ai_unavailable");
    raw = answer();
    const r = await c.post(`/api/v1/invoicing/received/${invoice.id}/extract`);
    expect(r.status).toBe(200);
    await settleExtractions();
    const after = (await c.get(`/api/v1/invoicing/received/${invoice.id}`)).body.invoice;
    expect(after.extractionError).toBeNull();
    expect(after.grossMinor).toBe(123000);
    await c.post(`/api/v1/invoicing/received/${invoice.id}/accept`, reviewBody(after));
    expect((await c.post(`/api/v1/invoicing/received/${invoice.id}/extract`)).status).toBe(409);
  });

  test("delete removes the invoice and its file", async () => {
    const { invoice } = await uploaded();
    expect((await c.del(`/api/v1/invoicing/received/${invoice.id}`)).status).toBe(204);
    expect((await c.get(`/api/v1/invoicing/received/${invoice.id}`)).status).toBe(404);
  });
});

describe("without AI", () => {
  test("upload still works and the invoice waits for manual entry", async () => {
    const off = await setup({ ai: null });
    try {
      const oc = await loggedIn(off);
      const res = await off.app.fetch(
        new Request(`${ORIGIN}/api/v1/invoicing/received`, { method: "POST", headers: { cookie: oc.cookie, origin: ORIGIN, "x-file-name": "a.pdf" }, body: PDF }),
      );
      const id = (await res.json()).invoice.id;
      await settleExtractions();
      const inv = (await oc.get(`/api/v1/invoicing/received/${id}`)).body.invoice;
      expect(inv.status).toBe("review");
      expect(inv.extractionError).toBe("ai_disabled");
    } finally {
      await off.close();
    }
  });
});
