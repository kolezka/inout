import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Client, loggedIn, ORIGIN, setup, type TestCtx } from "../helpers.ts";
import { createImportedInvoice } from "../../apps/api/src/modules/invoices/service.ts";
import { sha256Base64 } from "../../integrations/ksef/fa3.ts";
import { findXmllint, validateFa3 } from "../../integrations/ksef/validate.ts";

const API = "/api/v1/invoicing";
const invoices = `${API}/invoices`;
const download = (id: string) => `${invoices}/${id}/ksef/xml`;
const dates = { issueDate: "2026-06-01", saleDate: "2026-06-01", dueDate: "2026-06-15" };
let ctx: TestCtx;
let c: Client;
let buyerId: string;

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  const buyer = await c.post(`${API}/buyers`, { name: "Nabywca", nip: "5265877635", addressLine1: "ul. Inna 2" });
  expect(buyer.status).toBe(201);
  buyerId = buyer.body.id;
});
afterAll(() => ctx.close());

async function draft(exempt = false) {
  const seller = {
    name: "Sprzedawca", nip: "9256116092", addressLine1: "ul. Testowa 1",
    vatStatus: exempt ? "exempt" : "vat", exemptionBasis: exempt ? "art. 113 ust. 1 ustawy o VAT" : "",
  };
  expect((await c.put(`${API}/seller`, seller)).status).toBe(200);
  const d = await c.post(invoices, {
    buyerId, ...dates, paymentMethod: "transfer",
    lines: [{ name: "Usługa", unit: "szt.", quantity: "2", unitNetPrice: "50.00", vatRate: exempt ? "zw" : "23" }],
  });
  expect(d.status).toBe(201);
  return d.body.id as string;
}

async function issued(exempt = false) {
  const id = await draft(exempt);
  const r = await c.post(`${invoices}/${id}/issue`);
  expect(r.status).toBe(200);
  return r.body.invoice;
}

async function deliveryCounts() {
  const [counts] = await ctx.db`select
    (select count(*)::int from ksef_submissions) as submissions,
    (select count(*)::int from jobs where queue = 'ksef') as jobs,
    (select count(*)::int from invoice_events where kind = 'ksef_sent') as sent`;
  return counts;
}

describe("GET /invoices/:id/ksef/xml", () => {
  test("downloads a valid UTF-8 FA(3) attachment without sending or queueing", async () => {
    const inv = await issued();
    const before = await deliveryCounts();
    const r = await c.get(download(inv.id));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/^application\/xml;\s*charset=utf-8$/i);
    expect(r.headers.get("content-disposition")).toBe(`attachment; filename="faktura-${inv.number.replaceAll("/", "_")}.xml"`);
    expect(r.headers.get("cache-control")).toContain("no-store");
    expect(await validateFa3(r.body)).toMatchObject({ valid: true, errors: [] });
    expect(r.body).toContain("Usługa");
    expect(r.body).toContain(`<P_2>${inv.number}</P_2>`);
    expect(r.body).toContain("<P_13_1>100.00</P_13_1>");
    expect(r.body).toContain("<P_14_1>23.00</P_14_1>");
    expect(r.body).toContain("<P_15>123.00</P_15>");
    expect(await deliveryCounts()).toEqual(before);
  });

  test("returns the exact frozen submission bytes instead of rebuilding", async () => {
    const { id } = await issued();
    expect((await c.post(`${invoices}/${id}/ksef`)).status).toBe(202);
    const [sub] = await ctx.db`select xml from ksef_submissions where invoice_id = ${id}`;
    const frozen = sub.xml + "\r\n"; // Valid XML, distinguishable from a deterministic rebuild.
    await ctx.db`update ksef_submissions set xml = ${frozen}, xml_sha256_b64 = ${sha256Base64(frozen)} where invoice_id = ${id}`;
    const before = await deliveryCounts();
    const r = await ctx.app.fetch(new Request(ORIGIN + download(id), { headers: { cookie: c.cookie } }));
    expect(r.status).toBe(200);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(new TextEncoder().encode(frozen));
    expect(await deliveryCounts()).toEqual(before);
  });

  test("requires authentication and reports missing invoices", async () => {
    const { id } = await issued();
    expect((await new Client(ctx).get(download(id))).status).toBe(401);
    expect((await c.get(download(crypto.randomUUID()))).status).toBe(404);
  });

  test("refuses drafts and invoices issued outside the app", async () => {
    const id = await draft();
    const imported = await ctx.db.begin((tx) => createImportedInvoice(tx, "test", {
      buyerId, ...dates, number: "OBCA/1/2026", currency: "PLN", buyerName: "Nabywca", buyerAddress: "ul. Inna 2",
      netMinor: 10000, vatMinor: 2300, grossMinor: 12300, lines: [], fileSha256: "0".repeat(64),
    }));
    const draftResponse = await c.get(download(id));
    const importedResponse = await c.get(download(imported));
    expect({ draft: draftResponse.status, imported: importedResponse.status }).toEqual({ draft: 400, imported: 400 });
  });

  test("refuses a deleted invoice even if it has saved XML", async () => {
    const { id } = await issued();
    expect((await c.post(`${invoices}/${id}/ksef`)).status).toBe(202);
    expect((await c.del(`${invoices}/${id}`)).status).toBe(200);
    expect((await c.get(download(id))).status).toBe(409);
  });

  test("refuses unsupported VAT-exempt sellers", async () => {
    const { id } = await issued(true);
    expect((await c.get(download(id))).status).toBe(422);
  });

  test("refuses the download without an XSD validator, even if the structural check passes", async () => {
    const { id } = await issued();
    const which = spyOn(Bun, "which").mockReturnValue(null);
    try {
      expect(findXmllint()).toBeNull();
      const res = await c.get(download(id));
      expect(res.status).toBe(503);
      expect(res.headers.has("content-disposition")).toBe(false);
    } finally {
      which.mockRestore();
    }
  });

  test("rejects data outside the FA(3) schema instead of downloading an invalid file", async () => {
    const id = await draft();
    await ctx.db`update seller_profile set email = 'invalid' where id = 1`;
    expect((await c.post(`${invoices}/${id}/issue`)).status).toBe(200);
    const res = await c.get(download(id));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("validation_failed");
    expect(res.headers.has("content-disposition")).toBe(false);
  });
});
