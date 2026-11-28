import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";

let ctx: TestCtx;
let c: Client;
let buyerId: string;
let salesCat: string;

const MONTH = "2026-05";
const cash = async () => (await c.get(`/api/v1/summary?month=${MONTH}`)).body.incomeMinor as number;

const draftBody = (over: Record<string, unknown> = {}) => ({
  buyerId,
  issueDate: "2026-05-10",
  saleDate: "2026-05-10",
  dueDate: "2026-05-24",
  placeOfIssue: "Kraków",
  paymentMethod: "transfer",
  lines: [{ name: "Usługa testowa", unit: "szt.", quantity: "2", unitNetPrice: "100.00", vatRate: "23" }],
  ...over,
});

async function issued(over: Record<string, unknown> = {}) {
  const d = await c.post("/api/v1/invoicing/invoices", draftBody(over));
  expect(d.status).toBe(201);
  const i = await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
  expect(i.status).toBe(200);
  return i.body.invoice;
}

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  const s = await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca Testowy", nip: generateSyntheticNip(), addressLine1: "ul. Testowa 1, 00-001 Warszawa", vatStatus: "vat" });
  expect(s.status).toBe(200);
  const b = await c.post("/api/v1/invoicing/buyers", { name: "Nabywca Testowy", nip: generateSyntheticNip(), addressLine1: "ul. Przykładowa 2, 30-001 Kraków" });
  expect(b.status).toBe(201);
  buyerId = b.body.id;
  salesCat = (await c.get("/api/v1/categories")).body.categories.find((x: any) => x.code === "sales").id;
});
afterAll(() => ctx.close());

describe("invoice totals and settlement", () => {
  test("2 × 100.00 @ 23% gives net 200.00, VAT 46.00, gross 246.00", async () => {
    const d = await c.post("/api/v1/invoicing/invoices", draftBody());
    expect(d.body.totals).toMatchObject({ netMinor: 20000, vatMinor: 4600, grossMinor: 24600 });
    await c.del(`/api/v1/invoicing/invoices/${d.body.id}`);
  });

  test("issuing is a receivable: cash flow unchanged; linking an existing payment does not count it twice; paying the rest settles", async () => {
    const before = await cash();
    const inv = await issued();
    expect(inv.number).toMatch(/^TEST-FV\/\d+\/2026$/);
    expect(inv.settlement).toMatchObject({ status: "unpaid", amountDueMinor: 24600, remainingMinor: 24600 });
    expect(await cash()).toBe(before);

    // An income of 100.00 already on the ledger, linked to the invoice.
    const t = await c.post("/api/v1/transactions", { direction: "income", amountMinor: 10000, currency: "PLN", occurredAt: "2026-05-12T10:00:00+02:00", categoryId: salesCat, scope: "business" });
    expect(t.status).toBe(201);
    expect(await cash()).toBe(before + 10000);
    const link = await c.post(`/api/v1/invoicing/invoices/${inv.id}/payments`, { transactionId: t.body.id });
    expect(link.status).toBe(201);
    expect(link.body.createdTransaction).toBe(false);
    expect(link.body.settlement).toMatchObject({ status: "partially_paid", remainingMinor: 14600 });
    expect(await cash()).toBe(before + 10000);

    // Linking the same transaction again is refused.
    expect((await c.post(`/api/v1/invoicing/invoices/${inv.id}/payments`, { transactionId: t.body.id })).status).toBe(409);

    // Overpaying is refused.
    const over = await c.post(`/api/v1/invoicing/invoices/${inv.id}/payments`, { newTransaction: { amountMinor: 14601, occurredAt: "2026-05-20T10:00:00+02:00" } });
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe("over_allocation");

    const rest = await c.post(`/api/v1/invoicing/invoices/${inv.id}/payments`, { newTransaction: { amountMinor: 14600, occurredAt: "2026-05-20T10:00:00+02:00" } });
    expect(rest.status).toBe(201);
    expect(rest.body.createdTransaction).toBe(true);
    expect(rest.body.settlement).toMatchObject({ status: "paid", remainingMinor: 0 });
    expect(await cash()).toBe(before + 24600);
  });

  test("a linked transaction cannot be voided while it settles an invoice", async () => {
    const inv = await issued();
    const r = await c.post(`/api/v1/invoicing/invoices/${inv.id}/payments`, { newTransaction: { amountMinor: 5000, occurredAt: "2026-05-21T10:00:00+02:00" } });
    const v = await c.post(`/api/v1/transactions/${r.body.transactionId}/void`, { version: 1 });
    expect(v.status).toBe(409);
  });

  test("concurrent issuing yields distinct consecutive numbers", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await c.post("/api/v1/invoicing/invoices", draftBody())).body.id);
    const res = await Promise.all(ids.map((id) => c.post(`/api/v1/invoicing/invoices/${id}/issue`, {})));
    expect(res.every((r) => r.status === 200)).toBe(true);
    const nums = res.map((r) => Number(String(r.body.number).split("/")[1])).sort((a, b) => a - b);
    expect(new Set(nums).size).toBe(6);
    for (let i = 1; i < nums.length; i++) expect(nums[i]).toBe(nums[i - 1]! + 1);
  });

  test("issuing twice returns the same number", async () => {
    const d = await c.post("/api/v1/invoicing/invoices", draftBody());
    const a = await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
    const b = await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
    expect(b.body.number).toBe(a.body.number);
    expect(b.body.alreadyIssued).toBe(true);
  });

  test("downloaded document matches the stored hash and the database values", async () => {
    const inv = await issued();
    const r = await c.get(`/api/v1/invoicing/invoices/${inv.id}/document`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toContain("attachment");
    const html = r.body as string;
    const sha = createHash("sha256").update(html).digest("hex");
    expect(sha).toBe(r.headers.get("x-document-sha256")!);
    expect(sha).toBe(inv.documentSha256);
    expect(html).toContain(inv.number);
    expect(html).toContain("246,00");
    expect(html).toContain("46,00");
    expect(html).toContain("TEST");
  });

  test("issued invoices are frozen in the database", async () => {
    const inv = await issued();
    const put = await c.put(`/api/v1/invoicing/invoices/${inv.id}`, { ...draftBody(), version: inv.version });
    expect([409, 400]).toContain(put.status);
    const tryRaw = async (q: () => Promise<unknown>) => {
      try {
        await q();
        return "ok";
      } catch (e: any) {
        return e?.errno ?? e?.code ?? "error";
      }
    };
    expect(await tryRaw(() => ctx.db`update invoices set notes = 'x' where id = ${inv.id}`)).toBe("P0001");
    expect(await tryRaw(() => ctx.db`update invoice_lines set name = 'x' where invoice_id = ${inv.id}`)).toBe("P0001");
  });

  test("editing the seller after issue does not change the issued snapshot", async () => {
    const inv = await issued();
    await c.put("/api/v1/invoicing/seller", { name: "Nowa Nazwa", nip: generateSyntheticNip(), addressLine1: "ul. Inna 3", vatStatus: "vat" });
    const again = (await c.get(`/api/v1/invoicing/invoices/${inv.id}`)).body;
    expect(again.sellerSnapshot.name).toBe(inv.sellerSnapshot.name);
    expect(again.documentSha256).toBe(inv.documentSha256);
  });

  test("a correction changes the amount due of the original", async () => {
    const inv = await issued();
    const k = await c.post(`/api/v1/invoicing/invoices/${inv.id}/corrections`, draftBody({ correctionReason: "Rabat", lines: [{ name: "Usługa testowa", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }] }));
    expect(k.status).toBe(201);
    const ki = await c.post(`/api/v1/invoicing/invoices/${k.body.id}/issue`, {});
    expect(ki.status).toBe(200);
    expect(ki.body.number).toMatch(/^TEST-KOR\//);
    const d = (await c.get(`/api/v1/invoicing/invoices/${inv.id}`)).body;
    expect(d.settlement.amountDueMinor).toBe(12300);
  });

  test("invalid input is rejected", async () => {
    expect((await c.post("/api/v1/invoicing/invoices", draftBody({ lines: [{ name: "x", unit: "szt.", quantity: "1", unitNetPrice: "-1.00", vatRate: "23" }] }))).status).toBe(400);
    expect((await c.post("/api/v1/invoicing/invoices", draftBody({ dueDate: "2026-05-01" }))).status).toBe(400);
    expect((await c.post("/api/v1/invoicing/buyers", { name: "Zły", nip: "1234567890", addressLine1: "a" })).status).toBe(400);
  });
});
