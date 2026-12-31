import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { sha256Base64 } from "../../integrations/ksef/fa3.ts";
import { createImportedInvoice } from "../../apps/api/src/modules/invoices/service.ts";
import { computeLines } from "../../packages/domain/src/invoices.ts";

let ctx: TestCtx;
let c: Client;
let buyerId: string;
let otherBuyerId: string;

const line = (price: string, qty = "1") => ({ name: "Usługa", unit: "szt.", quantity: qty, unitNetPrice: price, vatRate: "23" });
const body = (over: Record<string, unknown> = {}) => ({
  buyerId,
  issueDate: "2026-05-10",
  saleDate: "2026-05-10",
  dueDate: "2026-05-24",
  placeOfIssue: "Kraków",
  paymentMethod: "transfer",
  lines: [line("100.00")],
  ...over,
});

async function issued(over: Record<string, unknown> = {}) {
  const d = await c.post("/api/v1/invoicing/invoices", body(over));
  expect(d.status).toBe(201);
  const i = await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
  expect(i.status).toBe(200);
  return i.body.invoice;
}
const detail = async (id: string) => (await c.get(`/api/v1/invoicing/invoices/${id}`)).body;
const edit = (inv: any, over: Record<string, unknown> = {}) => c.put(`/api/v1/invoicing/invoices/${inv.id}/issued`, { ...body(over), version: inv.version });
const row = async (id: string) => (await ctx.db`select number, issued_at, seller_snapshot, document_html, document_sha256, amount_due_minor, version from invoices where id = ${id}`)[0];
const frozen = (r: { status: number; body: any }) => expect({ status: r.status, code: r.body.error?.code }).toEqual({ status: 409, code: "invoice_frozen" });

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
  expect((await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca", nip: generateSyntheticNip(), addressLine1: "ul. Testowa 1", vatStatus: "vat" })).status).toBe(200);
  buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Inna 2" })).body.id;
  otherBuyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Drugi Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Trzecia 3" })).body.id;
});
afterAll(() => ctx.close());

describe("editing an issued invoice before KSeF", () => {
  test("changes buyer, lines, totals and the document; keeps number, issue time and seller; logs edited", async () => {
    const inv = await issued();
    expect(inv.editable).toBe(true);
    const before = await row(inv.id);
    // The seller changes after issue; the edited document still shows the snapshot.
    await c.put("/api/v1/invoicing/seller", { name: "Nowa Nazwa Sprzedawcy", nip: generateSyntheticNip(), addressLine1: "ul. Nowa 9", vatStatus: "vat" });

    const r = await edit(inv, { buyerId: otherBuyerId, lines: [line("300.00", "2")], notes: "Poprawione" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ number: inv.number, status: "issued", buyerId: otherBuyerId, notes: "Poprawione", version: inv.version + 1, editable: true });
    expect(r.body.totals).toMatchObject({ netMinor: 60000, vatMinor: 13800, grossMinor: 73800 });
    expect(r.body.buyerSnapshot.name).toBe("Drugi Nabywca");
    expect(r.body.sellerSnapshot).toEqual(before.seller_snapshot);
    expect(r.body.events[0].kind).toBe("edited");

    const after = await row(inv.id);
    expect(after.number).toBe(before.number);
    expect(after.issued_at).toEqual(before.issued_at);
    expect(Number(after.amount_due_minor)).toBe(73800);
    expect(after.document_html).not.toBe(before.document_html);
    expect(after.document_html).toContain("738,00");
    expect(after.document_html).toContain("Drugi Nabywca");
    expect(after.document_html).toContain("Sprzedawca");
    expect(after.document_html).not.toContain("Nowa Nazwa Sprzedawcy");
    expect(after.document_sha256).toBe(createHash("sha256").update(after.document_html).digest("hex"));
    const doc = await c.get(`/api/v1/invoicing/invoices/${inv.id}/document`);
    expect(doc.body).toBe(after.document_html);
    expect(doc.headers.get("x-document-sha256")).toBe(after.document_sha256);
  });

  test("a stale version is refused", async () => {
    const inv = await issued();
    const r = await c.put(`/api/v1/invoicing/invoices/${inv.id}/issued`, { ...body(), version: inv.version - 1 });
    expect({ status: r.status, code: r.body.error.code }).toEqual({ status: 409, code: "conflict" });
  });

  test("a queued submission the worker has not touched is rebuilt with the edit", async () => {
    const inv = await issued();
    expect((await c.post(`/api/v1/invoicing/invoices/${inv.id}/ksef`)).status).toBe(202);
    const queued = await detail(inv.id);
    expect(queued.editable).toBe(true);
    const [oldSub] = await ctx.db`select xml, xml_sha256_b64 from ksef_submissions where invoice_id = ${inv.id}`;

    const r = await edit(queued, { lines: [line("250.00")] });
    expect(r.status).toBe(200);
    const [sub] = await ctx.db`select state, xml, xml_sha256_b64 from ksef_submissions where invoice_id = ${inv.id}`;
    expect(sub.state).toBe("queued");
    expect(sub.xml).not.toBe(oldSub.xml);
    expect(sub.xml).toContain("307.50");
    expect(sub.xml).toContain(`<P_2>${inv.number}</P_2>`);
    expect(sub.xml_sha256_b64).toBe(sha256Base64(sub.xml));
  });

  test("refused once the worker has made any attempt", async () => {
    const inv = await issued();
    await c.post(`/api/v1/invoicing/invoices/${inv.id}/ksef`);
    const [sub] = await ctx.db`select id from ksef_submissions where invoice_id = ${inv.id}`;
    await ctx.db`insert into ksef_attempts (submission_id, kind, outcome) values (${sub.id}, 'send', 'session_failed')`;
    expect((await detail(inv.id)).editable).toBe(false);
    const r = await edit(await detail(inv.id), { lines: [line("1.00")] });
    frozen(r);
    expect(r.body.error.message).toMatch(/correction/);
  });

  test("refused when the submission is past queued or holds a session", async () => {
    for (const change of ["state = 'submitted'", "session_reference = 'S-1'", "state = 'accepted'"]) {
      const inv = await issued();
      await c.post(`/api/v1/invoicing/invoices/${inv.id}/ksef`);
      await ctx.db.unsafe(`update ksef_submissions set ${change} where invoice_id = '${inv.id}'`);
      const d = await detail(inv.id);
      expect({ change, editable: d.editable }).toEqual({ change, editable: false });
      frozen(await edit(d, { lines: [line("1.00")] }));
    }
  });

  test("refused for an imported invoice", async () => {
    const id = await ctx.db.begin((tx) =>
      createImportedInvoice(tx as any, "test", {
        buyerId,
        number: "OBCA/1/2026",
        issueDate: "2026-05-10",
        saleDate: "2026-05-10",
        dueDate: "2026-05-24",
        currency: "PLN",
        netMinor: 10000,
        vatMinor: 2300,
        grossMinor: 12300,
        lines: [{ name: "Usługa", netMinor: 10000, vatRate: "23", grossMinor: 12300 }],
        fileSha256: "0".repeat(64),
        buyerName: "Nabywca",
        buyerAddress: "ul. Inna 2",
      }),
    );
    const d = await detail(id);
    expect(d.editable).toBe(false);
    frozen(await edit(d));
  });

  test("refused when an issued correction refers to the invoice; a draft correction does not block", async () => {
    const inv = await issued();
    const kor = await c.post(`/api/v1/invoicing/invoices/${inv.id}/corrections`, { ...body(), correctionReason: "Rabat", lines: [line("80.00")] });
    expect(kor.status).toBe(201);
    expect((await detail(inv.id)).editable).toBe(true);
    expect((await c.post(`/api/v1/invoicing/invoices/${kor.body.id}/issue`, {})).status).toBe(200);
    const d = await detail(inv.id);
    expect(d.editable).toBe(false);
    frozen(await edit(d, { lines: [line("1.00")] }));
  });

  test("a correction is editable under the same rules and its delta is recomputed against the original", async () => {
    const inv = await issued({ lines: [line("100.00")] });
    const k1 = await c.post(`/api/v1/invoicing/invoices/${inv.id}/corrections`, { ...body(), correctionReason: "Rabat", lines: [line("80.00")] });
    const i1 = await c.post(`/api/v1/invoicing/invoices/${k1.body.id}/issue`, {});
    const kor = i1.body.invoice;
    expect(kor.editable).toBe(true);
    expect(kor.totals.delta.grossMinor).toBe(-2460);

    const r = await c.put(`/api/v1/invoicing/invoices/${kor.id}/issued`, { ...body(), correctionReason: "Większy rabat", lines: [line("50.00")], version: kor.version });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ number: kor.number, kind: "correction", correctionReason: "Większy rabat" });
    expect(r.body.totals.before.grossMinor).toBe(12300);
    expect(r.body.totals.after.grossMinor).toBe(6150);
    expect(r.body.totals.delta.grossMinor).toBe(-6150);
    const html = (await row(kor.id)).document_html as string;
    expect(html).toContain(`Korekta faktury nr <strong>${inv.number}</strong>`);
    expect(html).toContain("Większy rabat");
    expect((await detail(inv.id)).settlement.amountDueMinor).toBe(6150);

    // A correction that changes nothing is refused, as at issue.
    const same = await c.put(`/api/v1/invoicing/invoices/${kor.id}/issued`, { ...body(), correctionReason: "x", lines: [line("100.00")], version: r.body.version });
    expect(same.status).toBe(400);

    // A later issued correction freezes the earlier one.
    const k2 = await c.post(`/api/v1/invoicing/invoices/${inv.id}/corrections`, { ...body(), correctionReason: "Jeszcze", lines: [line("40.00")] });
    expect((await c.post(`/api/v1/invoicing/invoices/${k2.body.id}/issue`, {})).status).toBe(200);
    const d = await detail(kor.id);
    expect(d.editable).toBe(false);
    frozen(await c.put(`/api/v1/invoicing/invoices/${kor.id}/issued`, { ...body(), correctionReason: "x", lines: [line("60.00")], version: d.version }));
  });

  test("an issue date in another numbering period is refused; within the period it is accepted", async () => {
    const inv = await issued();
    const r = await edit(inv, { issueDate: "2027-01-02", saleDate: "2027-01-02", dueDate: "2027-01-10" });
    expect({ status: r.status, field: r.body.error?.details?.field }).toEqual({ status: 400, field: "issueDate" });
    const ok = await edit(inv, { issueDate: "2026-11-30", saleDate: "2026-11-30", dueDate: "2026-12-10" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ number: inv.number, issueDate: "2026-11-30" });

    // A monthly series ties the number to its month.
    expect((await c.put("/api/v1/invoicing/numbering/vat", { format: "M/{NR}/{MM}/{RRRR}", reset: "monthly" })).status).toBe(200);
    const m = await issued();
    expect(m.number).toBe("M/1/05/2026");
    const moved = await edit(m, { issueDate: "2026-06-01", saleDate: "2026-06-01", dueDate: "2026-06-10" });
    expect({ status: moved.status, field: moved.body.error?.details?.field }).toEqual({ status: 400, field: "issueDate" });
    expect((await edit(m, { issueDate: "2026-05-31", saleDate: "2026-05-31", dueDate: "2026-06-10" })).status).toBe(200);
    await c.put("/api/v1/invoicing/numbering/vat", { format: "TEST-FV/{NR}/{RRRR}", reset: "yearly" });
  });

  test("the period check follows the format that made the number, not the series as changed since", async () => {
    const inv = await issued();
    expect(inv.number).toMatch(/^TEST-FV\/\d+\/2026$/);
    expect((await c.put("/api/v1/invoicing/numbering/vat", { format: "NEW-{NR}", reset: "never" })).status).toBe(200);
    const r = await edit(inv, { issueDate: "2027-01-02", saleDate: "2027-01-02", dueDate: "2027-01-10" });
    expect({ status: r.status, field: r.body.error?.details?.field }).toEqual({ status: 400, field: "issueDate" });

    expect((await c.put("/api/v1/invoicing/numbering/vat", { format: "M/{NR}/{MM}/{RRRR}", reset: "monthly" })).status).toBe(200);
    const m = await issued();
    expect((await c.put("/api/v1/invoicing/numbering/vat", { format: "Y/{NR}/{RRRR}", reset: "yearly" })).status).toBe(200);
    const moved = await edit(m, { issueDate: "2026-06-01", saleDate: "2026-06-01", dueDate: "2026-06-10" });
    expect({ status: moved.status, field: moved.body.error?.details?.field }).toEqual({ status: 400, field: "issueDate" });
    expect((await edit(m, { issueDate: "2026-05-02", saleDate: "2026-05-02", dueDate: "2026-06-10" })).status).toBe(200);
    await c.put("/api/v1/invoicing/numbering/vat", { format: "TEST-FV/{NR}/{RRRR}", reset: "yearly" });
  });

  test("payments above the new amount due are refused", async () => {
    const inv = await issued();
    expect((await c.post(`/api/v1/invoicing/invoices/${inv.id}/payments`, { newTransaction: { amountMinor: 12300, occurredAt: "2026-05-12T10:00:00+02:00" } })).status).toBe(201);
    const d = await detail(inv.id);
    const r = await edit(d, { lines: [line("50.00")] });
    expect({ status: r.status, code: r.body.error.code }).toEqual({ status: 409, code: "over_allocation" });
    expect(Number((await row(inv.id)).amount_due_minor)).toBe(12300);
  });

  test("the currency cannot change: payments and corrections are in the invoice currency", async () => {
    const us = (await c.post("/api/v1/invoicing/buyers", { name: "US Buyer", taxId: "12-3456789", countryCode: "US", addressLine1: "1 Main St" })).body.id;
    const np = [{ name: "Consulting", unit: "h", quantity: "1", unitNetPrice: "100.00", vatRate: "np I" }];
    const inv = await issued({ buyerId: us, lines: np, buyerAccountsForTax: false });
    expect(inv.currency).toBe("PLN");
    expect((await c.post(`/api/v1/invoicing/invoices/${inv.id}/payments`, { newTransaction: { amountMinor: 10000, occurredAt: "2026-05-12T10:00:00+02:00" } })).status).toBe(201);
    const d = await detail(inv.id);
    const r = await edit(d, { buyerId: us, lines: np, currency: "USD" });
    expect({ status: r.status, code: r.body.error?.code, field: r.body.error?.details?.field }).toEqual({ status: 400, code: "validation_failed", field: "currency" });
    expect((await detail(inv.id)).currency).toBe("PLN");
    // Naming the same currency is fine.
    expect((await edit(d, { buyerId: us, lines: np, currency: "PLN" })).status).toBe(200);
  });

  test("with a correction draft open, buyer, split payment and sale kind stay as the draft copied them", async () => {
    const inv = await issued();
    const k = await c.post(`/api/v1/invoicing/invoices/${inv.id}/corrections`, { ...body(), correctionReason: "Rabat", lines: [line("80.00")] });
    expect(k.status).toBe(201);
    for (const [over, field] of [[{ buyerId: otherBuyerId }, "buyerId"], [{ splitPayment: true }, "splitPayment"], [{ saleKind: "goods" }, "saleKind"]] as const) {
      const r = await edit(await detail(inv.id), over);
      expect({ field, status: r.status, got: r.body.error?.details?.field }).toEqual({ field, status: 400, got: field });
    }
    // Lines and dates may still change; the draft correction recomputes against them.
    expect((await edit(await detail(inv.id), { lines: [line("120.00")] })).status).toBe(200);
    expect((await c.del(`/api/v1/invoicing/invoices/${k.body.id}`)).status).toBe(200);
    expect((await edit(await detail(inv.id), { buyerId: otherBuyerId, splitPayment: true, saleKind: "goods" })).status).toBe(200);
  });

  test("a new buyer turns the public link off; other edits keep it", async () => {
    const inv = await issued();
    const share = await c.post(`/api/v1/invoicing/invoices/${inv.id}/share`);
    expect(share.status).toBe(201);
    const path = new URL(share.body.url).pathname;
    expect((await c.get(path)).status).toBe(200);

    expect((await edit(await detail(inv.id), { lines: [line("110.00")] })).status).toBe(200);
    const same = await c.get(path);
    expect(same.status).toBe(200);
    expect(same.body).toContain("135,30");

    const r = await edit(await detail(inv.id), { buyerId: otherBuyerId });
    expect(r.status).toBe(200);
    const gone = await c.get(path);
    expect(String(gone.body)).not.toContain("Drugi Nabywca");
    expect(gone.status).toBe(404);
    expect(r.body.share).toEqual({ active: false, createdAt: null });
    expect(r.body.events.slice(0, 2).map((e: any) => e.kind).sort()).toEqual(["edited", "share_disabled"]);
  });

  test("drafts are not edited through this endpoint", async () => {
    const d = await c.post("/api/v1/invoicing/invoices", body());
    frozen(await edit(d.body));
  });
});

describe("corrections and a concurrent edit of the original", () => {
  test("a correction issued while the original's edit commits starts from the edited totals", async () => {
    const inv = await issued({ lines: [line("100.00")] });
    const k = await c.post(`/api/v1/invoicing/invoices/${inv.id}/corrections`, { ...body(), correctionReason: "Rabat", lines: [line("80.00")] });
    expect(k.status).toBe(201);
    let issuing!: Promise<{ status: number; body: any }>;
    // Stands in for the edit transaction: it holds the original and commits new totals.
    await ctx.db.begin(async (tx) => {
      await tx`select id from invoices where id = ${inv.id} for update`;
      issuing = c.post(`/api/v1/invoicing/invoices/${k.body.id}/issue`, {});
      await Bun.sleep(300);
      const edited = computeLines([line("100.00", "2")]);
      await tx`select set_config('inout.invoice_reedit', ${inv.id}, true)`;
      await tx`update invoices set totals_snapshot = ${edited}, amount_due_minor = ${edited.grossMinor} where id = ${inv.id}`;
    });
    const r = await issuing;
    expect(r.status).toBe(200);
    expect(r.body.invoice.totals.before.grossMinor).toBe(24600);
    expect(r.body.invoice.totals.delta.grossMinor).toBe(9840 - 24600);
  });
});

describe("the freeze stays in force outside the edit", () => {
  test("a direct update or delete of an issued invoice or its lines still raises", async () => {
    const inv = await issued();
    expect(await rawError(() => ctx.db`update invoices set notes = 'x' where id = ${inv.id}`)).toMatch(/is issued and frozen/);
    expect(await rawError(() => ctx.db`update invoice_lines set name = 'x' where invoice_id = ${inv.id}`)).toMatch(/lines of an issued invoice are frozen/);
    expect(await rawError(() => ctx.db`delete from invoices where id = ${inv.id}`)).toMatch(/is issued and frozen/);
  });

  test("after an edit the same connection pool is frozen again", async () => {
    const inv = await issued();
    expect((await edit(inv, { lines: [line("10.00")] })).status).toBe(200);
    // Every pooled connection, including the one that ran the edit.
    for (let i = 0; i < 25; i++) {
      expect(await rawError(() => ctx.db`update invoices set notes = 'x' where id = ${inv.id}`)).toMatch(/is issued and frozen/);
      expect(await rawError(() => ctx.db`update invoice_lines set name = 'x' where invoice_id = ${inv.id}`)).toMatch(/lines of an issued invoice are frozen/);
    }
  });

  test("the bypass is scoped to one invoice id; even then number, status, seller and deletes stay frozen", async () => {
    const inv = await issued();
    const other = await issued();
    const bypassed = (q: string, value: string = inv.id) =>
      rawError(() =>
        ctx.db.begin(async (tx) => {
          await tx`select set_config('inout.invoice_reedit', ${value}, true)`;
          await tx.unsafe(q);
        }),
      );
    // A generic switch or another invoice's id opens nothing.
    expect(await bypassed(`update invoices set notes = 'x' where id = '${inv.id}'`, "on")).toMatch(/is issued and frozen/);
    expect(await bypassed(`update invoices set notes = 'x' where id = '${inv.id}'`, other.id)).toMatch(/is issued and frozen/);
    expect(await bypassed(`update invoice_lines set name = 'x' where invoice_id = '${inv.id}'`, "on")).toMatch(/lines of an issued invoice are frozen/);
    expect(await bypassed(`update invoice_lines set name = 'x' where invoice_id = '${inv.id}'`, other.id)).toMatch(/lines of an issued invoice are frozen/);
    expect(await bypassed(`update invoices set notes = 'x' where id in ('${inv.id}', '${other.id}')`)).toMatch(/is issued and frozen/);
    // With its own id, the identity of the invoice still cannot change.
    expect(await bypassed(`update invoices set number = 'X/1' where id = '${inv.id}'`)).toMatch(/is issued and frozen/);
    expect(await bypassed(`update invoices set status = 'draft' where id = '${inv.id}'`)).toMatch(/is issued and frozen/);
    expect(await bypassed(`update invoices set seller_snapshot = '{}'::jsonb where id = '${inv.id}'`)).toMatch(/is issued and frozen/);
    expect(await bypassed(`update invoices set issued_at = now() - interval '1 day' where id = '${inv.id}'`)).toMatch(/is issued and frozen/);
    expect(await bypassed(`delete from invoices where id = '${inv.id}'`)).toMatch(/is issued and frozen/);
    // The positive controls: its own id lets an allowed column and its lines change.
    expect(await bypassed(`update invoices set notes = 'via bypass' where id = '${inv.id}'`)).toBe("ok");
    expect(await bypassed(`update invoice_lines set name = 'via bypass' where invoice_id = '${inv.id}'`)).toBe("ok");
  });
});
