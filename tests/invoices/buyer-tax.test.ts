import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromiumPdf } from "../../apps/api/src/modules/invoices/pdf.ts";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../../scripts/migrate.ts";
import { operationalSignals } from "../../apps/api/src/signals.ts";
import { buildPreview, createDraft, parseDraft, issueInvoice } from "../../apps/api/src/modules/invoices/service.ts";
import { enqueueKsef, invoiceXml, operatorAction } from "../../apps/api/src/modules/ksef/service.ts";
import { BUILTIN_TEMPLATE_EN } from "../../apps/api/src/modules/invoices/document.ts";
import { freshDb, loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { sha256Base64 } from "../../integrations/ksef/fa3.ts";
import { validateFa3 } from "../../integrations/ksef/validate.ts";
import { runOnce, processSubmission, type KsefGateway } from "../../apps/worker/src/ksef-process.ts";

const chrome = process.env.CHROME_PATH ?? "/usr/bin/chromium";
const pdf = existsSync(chrome) ? chromiumPdf(chrome) : undefined;
const api = "/api/v1/invoicing";
const invoices = `${api}/invoices`;
const nip = "9256116092";
let ctx: TestCtx, c: Client;
let us: string, eu: string, pl: string;
const line = (vatRate = "np I", quantity = "2") => ({ name: "Service", unit: "h", quantity, unitNetPrice: "50.00", vatRate });
const draft = (extra: object = {}) => ({
  buyerId: us, issueDate: "2026-12-01", saleDate: "2026-11-30", dueDate: "2026-12-15", language: "en",
  lines: [line()], ...extra,
});
async function issue(body: object, url = invoices) {
  const d = await c.post(url, body);
  expect(d.status).toBe(201);
  const i = await c.post(`${invoices}/${d.body.id}/issue`);
  expect(i.status).toBe(200);
  return i.body.invoice;
}
const submission = async (id: string) => (await ctx.db`select id, xml, xml_sha256_b64 from ksef_submissions where invoice_id = ${id}`)[0];

beforeAll(async () => {
  ctx = await setup({}, { pdf });
  c = await loggedIn(ctx);
  expect((await c.put(`${api}/seller`, { name: "Test seller", nip, addressLine1: "Test 1", vatStatus: "vat" })).status).toBe(200);
  const buyer = async (countryCode: string, taxId: string) => {
    const r = await c.post(`${api}/buyers`, { name: `Test ${countryCode}`, countryCode, taxId, addressLine1: "Test 2" });
    expect(r.status).toBe(201);
    return r.body.id;
  };
  us = await buyer("US", "TEST1");
  eu = await buyer("DE", "DE123456789");
  pl = await buyer("PL", "7422265291");
});
afterAll(async () => {
  await pdf?.close();
  await ctx.close();
});

async function checkXml(id: string, expected: 1 | 2) {
  const path = `${invoices}/${id}/ksef`;
  const xml = await c.get(`${path}/xml`);
  expect(xml.status).toBe(200);
  expect(xml.body).toContain(`<P_18>${expected}</P_18>`);
  expect(await validateFa3(xml.body)).toMatchObject({ valid: true, method: "xmllint" });
  expect((await c.post(path)).status).toBe(202);
  expect(await submission(id)).toMatchObject({ xml: xml.body, xml_sha256_b64: sha256Base64(xml.body) });
  expect((await c.get(`${path}/xml`)).body).toBe(xml.body);
  return xml.body as string;
}

describe("np I buyer tax liability", () => {
  test("undecided is a draft, not an implicit tax declaration", async () => {
    const d = await c.post(invoices, draft());
    const url = `${invoices}/${d.body.id}`;
    const result = await c.post(`${url}/issue`);
    expect(result.status).toBe(400);
    expect(result.body.error.details.field).toBe("buyerAccountsForTax");
    expect((await c.get(url)).body).toMatchObject({ status: "draft", number: null, documentSha256: null, buyerAccountsForTax: null });
    const preview = (await c.get(`${url}/preview`)).body;
    expect(preview).toContain("np I");
    expect(preview).not.toContain("Reverse charge");
    expect((await c.get(`${url}/ksef/xml`)).status).toBe(400);
    expect((await c.post(`${url}/ksef`)).status).toBe(400);
    expect(await submission(d.body.id)).toBeUndefined();
    for (const bad of ["false", 1, 0, {}]) expect((await c.post(invoices, draft({ buyerAccountsForTax: bad }))).status).toBe(400);
  });

  for (const decision of [false, true]) {
    test(`same buyer and np I, decision ${decision}: preview, issued HTML, download and queued bytes agree`, async () => {
      const d = await c.post(invoices, draft({ buyerAccountsForTax: decision }));
      const url = `${invoices}/${d.body.id}`;
      expect((await c.get(`${url}/preview`)).body.includes("Reverse charge")).toBe(decision);
      const inv = (await c.post(`${url}/issue`)).body.invoice;
      expect((await c.get(`${url}/document`)).body.includes("Reverse charge")).toBe(decision);
      const xml = await checkXml(inv.id, decision ? 1 : 2);
      expect(xml).toContain("<P_13_8>100.00</P_13_8>");
      expect(xml).toContain("<P_12>np I</P_12>");
      expect(xml).toContain("<P_18A>2</P_18A>");
      expect(inv.buyerAccountsForTax).toBe(decision);
      expect((await c.post(`${url}/duplicate`)).body.buyerAccountsForTax).toBeNull();
    });
  }

  test("draft keeps false on omission, clears on null, buyer switch or removal of np I", async () => {
    const d = await c.post(invoices, draft({ buyerAccountsForTax: false }));
    const url = `${invoices}/${d.body.id}`;
    let version = d.body.version;
    const save = async (extra: object) => {
      const r = await c.put(url, draft({ version, ...extra }));
      expect(r.status).toBe(200);
      version = r.body.version;
      return r.body.buyerAccountsForTax;
    };
    expect(await save({ notes: "edited" })).toBe(false);
    expect(await save({ buyerAccountsForTax: null })).toBeNull();
    expect(await save({ buyerAccountsForTax: true })).toBe(true);
    expect(await save({ buyerId: eu })).toBeNull();
    expect(await save({ buyerAccountsForTax: false })).toBe(false);
    expect(await save({ lines: [line("23")] })).toBeNull();
    expect(await save({})).toBeNull();
  });

  test("np II and domestic rates do not take a decision from np I", async () => {
    for (const [buyerId, rate, charge] of [[eu, "np II", true], [pl, "23", false]] as const) {
      const inv = await issue(draft({ buyerId, language: "pl", lines: [line(rate)] }));
      expect((await c.get(`${invoices}/${inv.id}/document`)).body.includes("Odwrotne obciążenie")).toBe(charge);
      await checkXml(inv.id, charge ? 1 : 2);
    }
    const mixed = draft({ buyerId: eu, lines: [line(), line("np II")] });
    const d = await c.post(invoices, mixed);
    const preview = (await c.get(`${invoices}/${d.body.id}/preview`)).body;
    expect(preview).toContain("undecided");
    expect(preview).toContain("Reverse charge");
    expect((await c.post(`${invoices}/${d.body.id}/issue`)).status).toBe(400);
    const inv = await issue({ ...mixed, buyerAccountsForTax: false });
    expect((await c.get(`${invoices}/${inv.id}/document`)).body).toContain("Reverse charge");
    await checkXml(inv.id, 1);
  });

  test("correction accounts for np I even when only in StanPrzed, leaving the original frozen", async () => {
    const orig = await issue(draft({ buyerAccountsForTax: false, language: "pl" }));
    const originalXml = await checkXml(orig.id, 2);
    await ctx.db`update ksef_submissions set state = 'accepted', ksef_number = '9134338650-20261201-7D28BC400001-AE', accepted_at = now() where invoice_id = ${orig.id}`;
    const body = draft({ language: "pl", correctionReason: "Rate change", lines: [line("23", "1")] });
    const k = await c.post(`${invoices}/${orig.id}/corrections`, body);
    const url = `${invoices}/${k.body.id}`;
    expect(k.body.beforeHasNpI).toBe(true);
    expect((await c.post(`${url}/issue`)).status).toBe(400);
    const edit = await c.put(url, { ...body, version: k.body.version, buyerAccountsForTax: false });
    expect(edit.body.buyerAccountsForTax).toBe(false);
    expect((await c.post(`${url}/issue`)).status).toBe(200);
    expect((await c.get(`${url}/document`)).body).not.toContain("Odwrotne obciążenie");
    expect(await checkXml(k.body.id, 2)).toContain("<StanPrzed>1</StanPrzed>");
    expect((await submission(orig.id)).xml).toBe(originalXml);
    expect((await c.get(`${invoices}/${orig.id}`)).body.correctionBaseHasNpI).toBe(false);
    const second = await issue(draft({ language: "pl", correctionReason: "Return to np I", buyerAccountsForTax: true }), `${invoices}/${orig.id}/corrections`);
    expect(second.beforeHasNpI).toBe(false);
    expect((await c.get(`${invoices}/${orig.id}`)).body.correctionBaseHasNpI).toBe(true);
    expect((await c.get(`${invoices}/${k.body.id}`)).body.beforeHasNpI).toBe(true);
    expect((await c.get(`${invoices}/${second.id}/document`)).body).toContain("Odwrotne obciążenie");
  });
});

test("a P_18-only correction changes the annotation without changing money, not twice", async () => {
  const orig = await issue(draft({ buyerAccountsForTax: true }));
  const xml = await checkXml(orig.id, 1);
  await ctx.db`update ksef_submissions set state = 'accepted', ksef_number = '9134338650-20261201-7D28BC400002-AE', accepted_at = now() where invoice_id = ${orig.id}`;
  const correct = async (choice: boolean) => {
    const d = await c.post(`${invoices}/${orig.id}/corrections`, draft({ correctionReason: "Tax liability", buyerAccountsForTax: choice }));
    return c.post(`${invoices}/${d.body.id}/issue`);
  };
  expect((await correct(true)).status).toBe(400);
  const changed = await correct(false);
  expect(changed.status).toBe(200);
  const inv = changed.body.invoice;
  expect(inv.totals.delta.grossMinor).toBe(0);
  expect((await c.get(`${invoices}/${inv.id}/document`)).body).not.toContain("Reverse charge");
  expect(await checkXml(inv.id, 2)).toContain("<P_15>0.00</P_15>");
  expect((await correct(false)).status).toBe(400);
  expect((await submission(orig.id)).xml).toBe(xml);
});

function gateway() {
  const sent: string[] = [], lookups: string[] = [];
  const local: KsefGateway = {
    environment: "test", nip,
    async openSession() { return { sessionRef: "local" }; },
    async send(_, xml) { sent.push(xml); return { invoiceRef: "fake", hashB64: sha256Base64(xml) }; },
    async findByHash(_, hash) { lookups.push(hash); return null; },
    async close() {},
    async status() { throw new Error("unexpected status"); },
    async upo() { throw new Error("unexpected UPO"); },
  };
  return { local, sent, lookups };
}

test("issued edit rolls back an undecided change, then atomically replaces unclaimed HTML and queued XML", async () => {
  const inv = await issue(draft({ buyerAccountsForTax: true }));
  const url = `${invoices}/${inv.id}`;
  const original = await checkXml(inv.id, 1);
  const edit = (buyerAccountsForTax: boolean | null, version = inv.version) => c.put(`${url}/issued`, draft({ buyerAccountsForTax, version }));
  expect((await edit(null)).status).toBe(400);
  expect((await c.get(url)).body).toMatchObject({ version: inv.version, documentSha256: inv.documentSha256, buyerAccountsForTax: true });
  expect((await submission(inv.id)).xml).toBe(original);
  const edited = (await edit(false)).body;
  expect(edited).toMatchObject({ number: inv.number, buyerAccountsForTax: false });
  expect(edited.documentSha256).not.toBe(inv.documentSha256);
  expect((await c.get(`${url}/document`)).body).not.toContain("Reverse charge");
  const saved = await submission(inv.id);
  expect(saved.xml).toContain("<P_18>2</P_18>");
  expect(saved.xml_sha256_b64).toBe(sha256Base64(saved.xml));
  expect((await c.get(`${url}/ksef/xml`)).body).toBe(saved.xml);
  const gw = gateway();
  await processSubmission(ctx.db, gw.local, saved.id, 1);
  expect(gw.sent).toEqual([saved.xml]);
  expect((await edit(true, edited.version)).status).toBe(409);
  expect((await submission(inv.id)).xml).toBe(saved.xml);
});

test("a previously saved template cannot silently omit or force the annotation", async () => {
  for (const decision of [true, false]) {
    const [tpl] = await ctx.db`insert into invoice_templates (name, language) values (${"Legacy " + decision}, 'en') returning id`;
    const html = BUILTIN_TEMPLATE_EN.replace(/{{#reverseCharge}}.*?{{\/reverseCharge}}/, decision ? "" : "<p>Reverse charge</p>");
    await ctx.db`insert into invoice_template_versions (template_id, version, html) values (${tpl.id}, 1, ${html})`;
    const d = await c.post(invoices, draft({ templateId: tpl.id, buyerAccountsForTax: decision }));
    const url = `${invoices}/${d.body.id}`;
    expect((await c.get(`${url}/preview`)).status).toBe(400);
    expect((await c.post(`${url}/issue`)).body.error.details.field).toBe("templateId");
    expect((await c.get(url)).body.number).toBeNull();
  }
});

test.skipIf(!pdf)("a legacy template hiding the annotation in print cannot be issued", async () => {
  const [tpl] = await ctx.db`insert into invoice_templates (name, language) values ('Print check', 'en') returning id`;
  const html = BUILTIN_TEMPLATE_EN.replace("{{reverseCharge}}", '<span style="display:none">{{reverseCharge}}</span>');
  await ctx.db`insert into invoice_template_versions (template_id, version, html) values (${tpl.id}, 1, ${html})`;
  const d = await c.post(invoices, draft({ templateId: tpl.id, buyerAccountsForTax: true }));
  const url = `${invoices}/${d.body.id}`;
  expect((await c.post(`${url}/issue`)).status).toBe(400);
  expect((await c.get(url)).body.number).toBeNull();
  await ctx.db`insert into invoice_template_versions (template_id, version, html) values (${tpl.id}, 2, ${BUILTIN_TEMPLATE_EN})`;
  expect((await c.post(`${url}/issue`)).status).toBe(200);
  expect(await pdf!.visibleText((await c.get(`${url}/document`)).body)).toContain("Reverse charge");
});

test.skipIf(!pdf)("actual template layout and character references cannot contradict P_18", async () => {
  const [tpl] = await ctx.db`insert into invoice_templates (name, language) values ('Layout', 'en') returning id`;
  const layout = BUILTIN_TEMPLATE_EN.replace("<body>", '<body class="{{currency}}">').replace("</style>", ".PLN .charge {display:none}</style>").replace("{{reverseCharge}}", '<span class="charge">{{reverseCharge}}</span>');
  const fixed = BUILTIN_TEMPLATE_EN.replace("</body>", "<p>Reverse&#32;charge</p></body>");
  const results: number[] = [];
  for (const [i, html] of [layout, fixed].entries()) {
    await ctx.db`insert into invoice_template_versions (template_id, version, html) values (${tpl.id}, ${i + 1}, ${html})`;
    const d = await c.post(invoices, draft({ templateId: tpl.id, buyerAccountsForTax: i === 0, notes: "Reverse charge" }));
    results.push((await c.post(`${invoices}/${d.body.id}/issue`)).status);
  }
  expect(results).toEqual([400, 400]);
});

test("upgrade preserves frozen evidence; unresolved rows block new payloads and sends, not reconciliation", async () => {
  const old = await freshDb();
  const db = old.db;
  const dir = await mkdtemp(join(tmpdir(), "inout-pre-buyer-tax-"));
  try {
    const migrations = join(import.meta.dir, "../../db/migrations");
    for (const f of await readdir(migrations)) if (f < "030_") await symlink(join(migrations, f), join(dir, f));
    await migrate(db, dir);
    // Use real-shaped synthetic snapshots, but write only columns the old API knew.
    const inv = await issue(draft({ buyerAccountsForTax: true }));
    const [row] = await ctx.db`select * from invoices where id = ${inv.id}`;
    const frozen = (await checkXml(inv.id, 1)) + "\r\n";
    const hash = sha256Base64(frozen);
    const [buyer] = await db`insert into buyers (kind, name, country_code, address_line1) values ('foreign', 'Test', 'US', 'Test 2') returning id`;
    const [legacy] = await db`insert into invoices (status, kind, environment, series_id, buyer_id, number, number_format, number_reset, issue_date, sale_date, due_date,
        seller_snapshot, buyer_snapshot, totals_snapshot, document_html, document_sha256, amount_due_minor, issued_at)
      select 'issued', 'vat', 'test', id, ${buyer.id}, ${row.number}, format, reset, ${inv.issueDate}, ${inv.saleDate}, ${inv.dueDate},
        ${row.seller_snapshot}, ${row.buyer_snapshot}, ${row.totals_snapshot}, ${row.document_html}, ${row.document_sha256}, 10000, ${row.issued_at}
      from numbering_series where code = 'FV-TEST' returning id`;
    const [sub] = await db`insert into ksef_submissions (invoice_id, environment, schema_code, xml, xml_sha256_b64)
      values (${legacy.id}, 'test', 'FA (3) 1-0E', ${frozen}, ${hash}) returning id`;
    await migrate(db);
    expect((await migrate(db)).applied).toEqual([]);
    expect((await db`select buyer_accounts_for_tax, document_sha256 from invoices where id = ${legacy.id}`)[0]).toEqual({ buyer_accounts_for_tax: null, document_sha256: inv.documentSha256 });
    expect(await buildPreview(db, legacy.id)).toBe(row.document_html);
    expect((await invoiceXml(db, legacy.id)).xml).toBe(frozen);
    const gw = gateway();
    expect((await processSubmission(db, gw.local, sub.id, 1)).next).toBe("wait");
    await db`insert into jobs (queue, payload, dedupe_key) values ('ksef', ${{ submissionId: sub.id }}, ${"ksef:" + sub.id})`;
    await db`insert into ksef_attempts (submission_id, kind, outcome) values (${sub.id}, 'send', 'session_failed')`;
    await runOnce(db, gw.local);
    expect((await operationalSignals(db, new Date())).problems).toContain("ksef_buyer_tax_blocked");
    const confirm = (buyerAccountsForTax: boolean, xmlSha256 = hash) => operatorAction(db, legacy.id, "confirm_queued_tax", "Checked both documents", ctx.config, { buyerAccountsForTax, xmlSha256 });
    await expect(confirm(false)).rejects.toMatchObject({ status: 422 });
    await expect(confirm(true, "changed")).rejects.toMatchObject({ status: 409 });
    await db`update ksef_submissions set session_reference = 'open' where id = ${sub.id}`;
    await expect(confirm(true)).rejects.toMatchObject({ status: 409 });
    await processSubmission(db, gw.local, sub.id, 1);
    expect(gw.lookups).toEqual([hash]);
    expect(gw.sent).toEqual([]);
    await db`update ksef_submissions set state = 'needs_reconciliation' where id = ${sub.id}`;
    await expect(operatorAction(db, legacy.id, "mark_rejected_resend", "test", ctx.config)).rejects.toMatchObject({ status: 422 });
    expect((await invoiceXml(db, legacy.id)).xml).toBe(frozen);
    const review = { buyerAccountsForTax: true, xmlSha256: hash };
    await expect(operatorAction(db, legacy.id, "mark_rejected_resend", "Not received", ctx.config, review)).resolves.toEqual({ state: "queued" });
    await expect(confirm(true)).rejects.toMatchObject({ status: 409 });
    await runOnce(db, gw.local);
    expect(gw.sent).toEqual([frozen]);
    expect((await operationalSignals(db, new Date())).problems).not.toContain("ksef_buyer_tax_blocked");
    expect((await db`select buyer_accounts_for_tax from invoices where id = ${legacy.id}`)[0].buyer_accounts_for_tax).toBeNull();
    // A second historical invoice has never had an XML. Its old printed wording is not a decision.
    const [other] = await db`insert into invoices (status, kind, environment, series_id, buyer_id, number, number_format, number_reset, issue_date, sale_date, due_date,
        seller_snapshot, buyer_snapshot, totals_snapshot, document_html, document_sha256, amount_due_minor, issued_at)
      select status, kind, environment, series_id, buyer_id, 'OLD/2', number_format, number_reset, issue_date, sale_date, due_date,
        seller_snapshot, buyer_snapshot, totals_snapshot, document_html, document_sha256, amount_due_minor, issued_at from invoices where id = ${legacy.id} returning id`;
    await expect(invoiceXml(db, other.id)).rejects.toMatchObject({ status: 422, details: { field: "buyerAccountsForTax" } });
    await expect(enqueueKsef(db, other.id, "web", ctx.config)).rejects.toMatchObject({ status: 422 });
    expect(await db`select id from ksef_submissions where invoice_id = ${other.id}`).toHaveLength(0);
    const [queued] = await db`insert into ksef_submissions (invoice_id, environment, schema_code, xml, xml_sha256_b64)
      values (${other.id}, 'test', 'FA (3) 1-0E', ${frozen.replace(row.number, "OLD/2")}, ${sha256Base64(frozen.replace(row.number, "OLD/2"))}) returning *`;
    await db`insert into ksef_attempts (submission_id, kind, outcome) values (${queued.id}, 'send', 'session_failed')`;
    await db`insert into jobs (queue, payload, dedupe_key) values ('ksef', ${{ submissionId: queued.id }}, ${"ksef:" + queued.id})`;
    await operatorAction(db, other.id, "confirm_queued_tax", "Reviewed", ctx.config, { ...review, xmlSha256: queued.xml_sha256_b64 });
    await processSubmission(db, gw.local, queued.id, 1);
    expect(gw.sent).toEqual([frozen, queued.xml]);

    // Correct only the prior declaration, even when the original has no invoice-level answer.
    await db`insert into seller_profile (name, nip, address_line1, vat_status) values ('Test seller', ${nip}, 'Test 1', 'vat')`;
    await db`update ksef_submissions set state = 'accepted', ksef_number = '9134338650-20261201-7D28BC400003-AE', accepted_at = now() where id = ${sub.id}`;
    const correction = parseDraft(draft({ buyerId: buyer.id, language: "pl", correctionReason: "Tax liability", buyerAccountsForTax: false }), "correction");
    const kor = await createDraft(db, "test", correction, { correctedId: legacy.id, source: "web" });
    await issueInvoice(db, kor, { scope: ctx.config, source: "web" });
    expect((await invoiceXml(db, kor)).xml).toContain("<P_18>2</P_18>");
    expect((await invoiceXml(db, legacy.id)).xml).toBe(frozen);
  } finally {
    await old.drop();
    await rm(dir, { recursive: true, force: true });
  }
});
