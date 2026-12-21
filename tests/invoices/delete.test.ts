// Deleting invoices: drafts are removed, issued invoices are hidden and can be restored.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { createImportedInvoice } from "../../apps/api/src/modules/invoices/service.ts";
import { openReceivables } from "../../apps/api/src/modules/ledger/service.ts";
import { reviewQueue } from "../../apps/api/src/modules/bank/service.ts";

let ctx: TestCtx;
let c: Client;
let buyerId: string;

const API = "/api/v1/invoicing/invoices";
const line = (price: string) => ({ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: price, vatRate: "23" });
const body = (price = "100.00") => ({ buyerId, issueDate: "2026-07-01", saleDate: "2026-07-01", dueDate: "2026-07-15", paymentMethod: "transfer", lines: [line(price)] });

async function draft(price = "100.00") {
  const d = await c.post(API, body(price));
  expect(d.status).toBe(201);
  return d.body;
}
async function issued(price = "100.00") {
  const d = await draft(price);
  const i = await c.post(`${API}/${d.id}/issue`, {});
  expect(i.status).toBe(200);
  return i.body.invoice;
}
const detail = async (id: string) => (await c.get(`${API}/${id}`)).body;
const listIds = async (q = "") => ((await c.get(`${API}${q}`)).body.invoices as any[]).map((i) => i.id);
const err = (r: { status: number; body: any }) => ({ status: r.status, code: r.body.error?.code });
const events = async (id: string) => (await ctx.db`select kind from invoice_events where invoice_id = ${id} order by id`).map((e: any) => e.kind);

async function rawError(q: () => Promise<unknown>): Promise<string> {
  try {
    await q();
    return "ok";
  } catch (e: any) {
    return String(e?.message ?? e);
  }
}

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  expect((await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca", nip: generateSyntheticNip(), addressLine1: "ul. Testowa 1", bankAccount: "PL61109010140000071219812874", vatStatus: "vat" })).status).toBe(200);
  buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Inna 2" })).body.id;
});
afterAll(() => ctx.close());

describe("drafts", () => {
  test("DELETE removes a draft and its rows", async () => {
    const d = await draft();
    const r = await c.del(`${API}/${d.id}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, mode: "draft" });
    expect((await ctx.db`select count(*)::int as n from invoices where id = ${d.id}`)[0].n).toBe(0);
    expect((await c.get(`${API}/${d.id}`)).status).toBe(404);
  });

  test("unknown id is 404", async () => {
    expect(err(await c.del(`${API}/00000000-0000-4000-8000-000000000000`))).toEqual({ status: 404, code: "not_found" });
  });
});

describe("issued invoices", () => {
  test("delete hides the invoice from the list, receivables and bank proposals; detail stays readable", async () => {
    const keep = await issued("50.00");
    const inv = await issued("200.00");
    const before = await openReceivables(ctx.db);
    expect(await listIds()).toContain(inv.id);

    // A bank row whose title names the invoice: proposed while the invoice is open.
    const [acct] = await ctx.db`insert into bank_accounts (name, provider, currency) values ('Konto', 'other', 'PLN') returning id`;
    await ctx.db`insert into bank_transactions (bank_account_id, external_id, booked_on, amount_minor, currency, title, raw, pln_minor)
      values (${acct.id}, 'ext-del-1', '2026-07-05', 24600, 'PLN', ${"Zapłata " + inv.number}, '{}'::jsonb, 24600)`;
    const proposed = async () => (await reviewQueue(ctx.db)).rows.find((r: any) => r.title === "Zapłata " + inv.number)?.proposal;
    expect((await proposed())?.invoiceId).toBe(inv.id);

    const r = await c.del(`${API}/${inv.id}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, mode: "issued" });

    expect(await listIds()).not.toContain(inv.id);
    expect(await listIds()).toContain(keep.id);
    expect(await listIds("?deleted=true")).toEqual([inv.id]);
    const after = await openReceivables(ctx.db);
    expect(after.remainingMinor).toBe(before.remainingMinor - 24600);
    expect(after.count).toBe(before.count - 1);
    expect(await proposed()).toBeNull();

    const d = await detail(inv.id);
    expect(d.deletedAt).not.toBeNull();
    expect(d.editable).toBe(false);
    expect(d.number).toBe(inv.number);
    expect((await events(inv.id)).at(-1)).toBe("deleted");
    // The stored document is untouched.
    const [row] = await ctx.db`select document_sha256, status from invoices where id = ${inv.id}`;
    expect(row).toEqual({ document_sha256: inv.documentSha256, status: "issued" });
  });

  test("the number stays taken: the next issue does not reuse it", async () => {
    const a = await issued();
    expect((await c.del(`${API}/${a.id}`)).status).toBe(200);
    const b = await issued();
    expect(b.number).not.toBe(a.number);
    const n = (s: string) => Number(s.split("/").at(-2));
    expect(n(b.number)).toBe(n(a.number) + 1);
  });

  test("restore brings it back everywhere and is logged", async () => {
    const inv = await issued("300.00");
    await c.del(`${API}/${inv.id}`);
    const r = await c.post(`${API}/${inv.id}/restore`);
    expect(r.status).toBe(200);
    expect(r.body.deletedAt).toBeNull();
    expect(r.body.editable).toBe(true);
    expect(await listIds()).toContain(inv.id);
    expect(await listIds("?deleted=true")).not.toContain(inv.id);
    expect((await events(inv.id)).slice(-2)).toEqual(["deleted", "restored"]);
  });

  test("a deleted invoice is read-only: edit, payment, share, correction, KSeF and duplicate are refused", async () => {
    const inv = await issued();
    await c.del(`${API}/${inv.id}`);
    const fresh = await detail(inv.id);
    expect(err(await c.put(`${API}/${inv.id}/issued`, { ...body("1.00"), version: fresh.version }))).toEqual({ status: 409, code: "invoice_deleted" });
    expect(err(await c.post(`${API}/${inv.id}/payments`, { newTransaction: { amountMinor: 100, occurredAt: new Date().toISOString() } }))).toEqual({ status: 409, code: "invoice_deleted" });
    expect(err(await c.post(`${API}/${inv.id}/share`))).toEqual({ status: 409, code: "invoice_deleted" });
    expect(err(await c.post(`${API}/${inv.id}/corrections`, { ...body("1.00"), correctionReason: "rabat" }))).toEqual({ status: 409, code: "invoice_deleted" });
    expect(err(await c.post(`${API}/${inv.id}/ksef`))).toEqual({ status: 409, code: "invoice_deleted" });
    expect(err(await c.post(`${API}/${inv.id}/duplicate`))).toEqual({ status: 409, code: "invoice_deleted" });
  });

  test("delete drops the public link and logs share_disabled", async () => {
    const inv = await issued();
    const s = await c.post(`${API}/${inv.id}/share`);
    const token = s.body.url.split("/").at(-1);
    expect((await c.get(`/api/v1/public/invoices/${token}`)).status).toBe(200);
    await c.del(`${API}/${inv.id}`);
    expect((await c.get(`/api/v1/public/invoices/${token}`)).status).toBe(404);
    expect((await ctx.db`select count(*)::int as n from invoice_shares where invoice_id = ${inv.id}`)[0].n).toBe(0);
    expect((await events(inv.id)).slice(-2)).toEqual(["share_disabled", "deleted"]);
  });

  test("payments stay as rows but leave the settlement readers with the invoice", async () => {
    const inv = await issued("100.00");
    expect((await c.post(`${API}/${inv.id}/payments`, { newTransaction: { amountMinor: 5000, occurredAt: new Date().toISOString() } })).status).toBe(201);
    await c.del(`${API}/${inv.id}`);
    expect((await ctx.db`select count(*)::int as n from invoice_payments where invoice_id = ${inv.id}`)[0].n).toBe(1);
    expect(err(await c.del(`${API}/${inv.id}/payments/${(await detail(inv.id)).payments[0].id}`))).toEqual({ status: 409, code: "invoice_deleted" });
  });

  test("blocked while a correction of it exists, draft or issued; allowed once the corrections are deleted", async () => {
    const inv = await issued("100.00");
    const kor = await c.post(`${API}/${inv.id}/corrections`, { ...body("80.00"), correctionReason: "rabat" });
    expect(kor.status).toBe(201);
    expect(err(await c.del(`${API}/${inv.id}`))).toEqual({ status: 409, code: "invoice_has_corrections" });
    expect((await c.post(`${API}/${kor.body.id}/issue`, {})).status).toBe(200);
    expect(err(await c.del(`${API}/${inv.id}`))).toEqual({ status: 409, code: "invoice_has_corrections" });

    // The issued correction is deleted first: it leaves the original's amount due and its list of corrections.
    expect((await detail(inv.id)).settlement.amountDueMinor).toBe(9840);
    expect((await c.del(`${API}/${kor.body.id}`)).status).toBe(200);
    expect((await detail(inv.id)).settlement.amountDueMinor).toBe(12300);
    expect((await detail(inv.id)).corrections).toEqual([]);
    expect((await c.del(`${API}/${inv.id}`)).status).toBe(200);

    // A correction cannot come back while its original is deleted.
    expect(err(await c.post(`${API}/${kor.body.id}/restore`))).toEqual({ status: 409, code: "invoice_deleted" });
    expect((await c.post(`${API}/${inv.id}/restore`)).status).toBe(200);
    expect((await c.post(`${API}/${kor.body.id}/restore`)).status).toBe(200);
    expect((await detail(inv.id)).settlement.amountDueMinor).toBe(9840);
  });

  test("an imported invoice is hidden the same way; its upload stays accepted and linked", async () => {
    const id = await ctx.db.begin((tx) =>
      createImportedInvoice(tx as any, "test", {
        buyerId,
        number: "OBCA/DEL/1",
        issueDate: "2026-07-01",
        saleDate: "2026-07-01",
        dueDate: "2026-07-15",
        currency: "PLN",
        netMinor: 10000,
        vatMinor: 2300,
        grossMinor: 12300,
        lines: [{ name: "Usługa", netMinor: 10000, vatRate: "23", grossMinor: 12300 }],
        fileSha256: "1".repeat(64),
        buyerName: "Nabywca",
        buyerAddress: null,
      }),
    );
    expect((await c.del(`${API}/${id}`)).status).toBe(200);
    expect(await listIds()).not.toContain(id);
    // The number of the outside invoice stays taken too.
    const dup = await rawError(() =>
      ctx.db.begin((tx) =>
        createImportedInvoice(tx as any, "test", { buyerId, number: "OBCA/DEL/1", issueDate: "2026-07-01", saleDate: "2026-07-01", dueDate: "2026-07-15", currency: "PLN", netMinor: 1, vatMinor: 0, grossMinor: 1, lines: [], fileSha256: "2".repeat(64), buyerName: "Nabywca", buyerAddress: null }),
      ),
    );
    expect(dup).toMatch(/already exists/);
    expect((await c.post(`${API}/${id}/restore`)).status).toBe(200);
  });
});

describe("the database freeze", () => {
  test("only a change of deleted_at alone gets through; any other change and a hard delete still raise", async () => {
    const inv = await issued();
    const other = await issued();
    // Positive control: deleted_at alone, both ways.
    expect(await rawError(() => ctx.db`update invoices set deleted_at = now() where id = ${inv.id}`)).toBe("ok");
    expect(await rawError(() => ctx.db`update invoices set deleted_at = null where id = ${inv.id}`)).toBe("ok");
    // deleted_at together with anything else, or anything else alone.
    expect(await rawError(() => ctx.db`update invoices set deleted_at = now(), notes = 'x' where id = ${inv.id}`)).toMatch(/is issued and frozen/);
    expect(await rawError(() => ctx.db`update invoices set deleted_at = now(), updated_at = now() where id = ${inv.id}`)).toMatch(/is issued and frozen/);
    expect(await rawError(() => ctx.db`update invoices set deleted_at = now(), document_html = 'x' where id = ${inv.id}`)).toMatch(/is issued and frozen/);
    expect(await rawError(() => ctx.db`update invoices set notes = 'x' where id = ${inv.id}`)).toMatch(/is issued and frozen/);
    expect(await rawError(() => ctx.db`update invoices set notes = notes where id = ${inv.id}`)).toMatch(/is issued and frozen/);
    expect(await rawError(() => ctx.db`delete from invoices where id = ${inv.id}`)).toMatch(/is issued and frozen/);
    await ctx.db`update invoices set deleted_at = now() where id = ${inv.id}`;
    expect(await rawError(() => ctx.db`delete from invoices where id = ${inv.id}`)).toMatch(/is issued and frozen/);
    // The edit bypass cannot reach a deleted invoice, nor flip deleted_at of another.
    const bypassed = (q: string, value: string) =>
      rawError(() =>
        ctx.db.begin(async (tx) => {
          await tx`select set_config('inout.invoice_reedit', ${value}, true)`;
          await tx.unsafe(q);
        }),
      );
    expect(await bypassed(`update invoices set notes = 'x' where id = '${inv.id}'`, inv.id)).toMatch(/is issued and frozen/);
    expect(await bypassed(`update invoices set deleted_at = now(), notes = 'x' where id = '${other.id}'`, other.id)).toMatch(/is issued and frozen/);
    expect(await bypassed(`update invoices set notes = 'via bypass' where id = '${other.id}'`, other.id)).toBe("ok");
    // A draft never carries deleted_at.
    const d = await draft();
    expect(await rawError(() => ctx.db`update invoices set deleted_at = now() where id = ${d.id}`)).toMatch(/invoices_deleted_issued/);
  });
});
