import { invoiceDetail, issueInvoice } from "../../apps/api/src/modules/invoices/service.ts";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { loggedIn, setup, Client, type TestCtx } from "../helpers.ts";
import { fail } from "../../packages/contracts/src/index.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { submissionXml } from "../../apps/api/src/modules/ksef/service.ts";
import { validateFa3 } from "../../integrations/ksef/validate.ts";

const api = "/api/v1/invoicing";
const invoices = `${api}/invoices`;
const period = { from: "2025-03-01", to: "2025-03-31", incomeMethod: "accrual", vatMethod: "nbp" };
const documentFx = { rate: "4.1000", date: "2025-03-13", tableNo: "050/A/NBP/2025" };
const incomeFx = { rate: "3.9000", date: "2025-03-28", tableNo: "061/A/NBP/2025" };

describe("USD service periods", () => {
  let ctx: TestCtx;
  let c: Client;
  let buyerId: string;
  const calls: string[] = [];
  let endTable: typeof incomeFx | null;
  const body = (over = {}) => ({
    buyerId, buyerAccountsForTax: false, currency: "USD", issueDate: "2025-03-14", saleDate: period.to, dueDate: "2025-04-15", servicePeriod: period,
    lines: [{ name: "Service", unit: "h", quantity: "1", unitNetPrice: "1000.00", vatRate: "np I", lumpSumRate: "12" }], ...over,
  });
  async function draft(over = {}) {
    const r = await c.post(invoices, body(over));
    expect(r.status).toBe(201);
    return r.body;
  }
  async function issue(over = {}) {
    const d = await draft(over);
    const r = await c.post(`${invoices}/${d.id}/issue`);
    expect(r.status).toBe(200);
    return r.body.invoice;
  }
  beforeAll(async () => {
    ctx = await setup({}, { fx: async (currency, before) => {
      expect(currency).toBe("USD");
      calls.push(before);
      if (before === "2025-03-14") return documentFx;
      if (before === period.to && endTable) return endTable;
      throw fail("fx_unavailable", "Table not available", 503);
    } });
    c = await loggedIn(ctx);
    expect((await c.put(`${api}/seller`, { name: "Test", nip: generateSyntheticNip(), addressLine1: "Test 1", vatStatus: "vat", incomeTaxForm: "lump_sum" })).status).toBe(200);
    buyerId = (await c.post(`${api}/buyers`, { name: "Example", countryCode: "US", taxId: "12-3456789", addressLine1: "Test 2" })).body.id;
  });
  afterAll(() => ctx.close());
  beforeEach(() => { calls.length = 0; endTable = incomeFx; });

  test("early issue: only the income table drives PLN revenue and the per-line estimate; cash flow remains cash", async () => {
    const before = (await c.get("/api/v1/summary?month=2025-03")).body;
    const inv = await issue();
    expect(inv.lumpSumTaxMinor).toBe(46800);
    expect(inv.servicePeriod).toEqual(period);
    expect(inv.fx).toEqual(documentFx);
    expect(inv.pln.netMinor).toBe(410000);
    expect(inv.income).toEqual({ status: "ready", date: period.to, fx: incomeFx, netPlnMinor: 390000 });
    expect(calls).toEqual(["2025-03-14", period.to]);
    const summary = async () => (await c.get("/api/v1/summary?month=2025-03")).body;
    const after = await summary();
    expect(after.incomeMinor).toBe(before.incomeMinor);
    expect(after.openReceivables.byCurrency).toEqual([{ currency: "USD", count: 1, remainingMinor: 100000 }]);
    expect((await c.post(`${invoices}/${inv.id}/payments`, { settledMinor: 100000, newTransaction: { amountMinor: 401123, occurredAt: "2025-03-31T12:00:00Z" } })).status).toBe(201);
    expect((await summary()).incomeMinor - before.incomeMinor).toBe(401123);
    expect((await c.get(`${invoices}/${inv.id}`)).body.income).toEqual(inv.income);
  });

  test("missing income table: issue succeeds; explicit retry stores it once without touching HTML, XML, hash or jobs", async () => {
    endTable = null;
    const inv = await issue();
    expect(inv.lumpSumTaxMinor).toBeNull();
    expect(inv.income).toEqual({ status: "pending", date: period.to, fx: null, netPlnMinor: null });
    const path = `${invoices}/${inv.id}`;
    const retry = () => c.post(`${path}/income-fx`, { version: inv.version });
    const [row] = await ctx.db`select * from invoices where id = ${inv.id}`;
    const { xml, hash } = await submissionXml(ctx.db, row);
    expect(xml).toContain("<KursWaluty>4.1000</KursWaluty>");
    expect(xml).toContain("<P_18>2</P_18>");
    expect((await validateFa3(xml)).valid).toBe(true);
    // Synthetic frozen submission, no enqueue, no worker, no external service.
    await ctx.db`insert into ksef_submissions (invoice_id, environment, state, schema_code, xml, xml_sha256_b64, ksef_number)
      values (${inv.id}, 'test', 'accepted', 'FA (3)', ${xml}, ${hash}, 'SYNTHETIC')`;
    const snapshots = () => ctx.db`select to_jsonb(i) as invoice, to_jsonb(k) as submission, (select count(*)::int from jobs) as jobs
      from invoices i join ksef_submissions k on k.invoice_id = i.id where i.id = ${inv.id}`;
    const frozen = await snapshots();
    expect((await new Client(ctx).post(`${path}/income-fx`, { version: inv.version })).status).toBe(401);
    expect((await retry()).status).toBe(503);
    endTable = documentFx; // A range query can return an older table before publication.
    expect((await retry()).status).toBe(503);
    endTable = incomeFx;
    calls.length = 0;
    expect((await c.get(path)).body.income.status).toBe("pending");
    expect((await c.post(`${path}/issue`)).body.alreadyIssued).toBe(true);
    expect(calls).toEqual([]);
    const results = await Promise.all([retry(), retry()]);
    for (const r of results) {
      expect(r.status).toBe(200);
      expect(r.body.income).toEqual({ status: "ready", date: period.to, fx: incomeFx, netPlnMinor: 390000 });
    }
    endTable = null;
    expect((await retry()).body.lumpSumTaxMinor).toBe(46800);
    expect(calls).toEqual([period.to]);
    expect(await snapshots()).toEqual(frozen);
    expect((await c.get(`${path}/ksef/xml`)).body).toBe(xml);
    expect(await submissionXml(ctx.db, (await ctx.db`select * from invoices where id = ${inv.id}`)[0])).toEqual({ xml, hash });
  });

  test("equal numeric rates do not collapse different sources; matching references reuse one table", async () => {
    endTable = { ...incomeFx, rate: documentFx.rate };
    const inv = await issue();
    expect(inv.income.fx).toEqual(endTable);
    expect(inv.income.netPlnMinor).toBe(410000);
    expect(inv.lumpSumTaxMinor).toBe(49200);
    calls.length = 0;
    const late = await issue({ issueDate: "2025-04-01" });
    expect(late.fx).toEqual(endTable);
    expect(late.income.fx).toEqual(endTable);
    expect(calls).toEqual([period.to]);
  });

  test("an existing VAT income-method election uses the period end for preview and issue; no stale document rate", async () => {
    const election = { ...period, vatMethod: "income" };
    const preview = `${api}/fx-preview?currency=USD&saleDate=${period.to}&issueDate=2025-03-14&vatMethod=income`;
    expect((await c.get(preview)).body).toEqual(incomeFx);
    endTable = documentFx;
    expect((await c.get(preview)).status).toBe(503);
    const d = await draft({ servicePeriod: election });
    const path = `${invoices}/${d.id}/issue`;
    expect((await c.post(path)).status).toBe(503);
    expect((await c.post(path, { fx: documentFx })).status).toBe(400);
    endTable = incomeFx;
    const issued = (await c.post(path)).body.invoice;
    expect(issued.fx).toEqual(incomeFx);
    expect(issued.income.fx).toEqual(incomeFx);
    expect(issued.lumpSumTaxMinor).toBe(46800);
  });

  test("a typed document rate is not proof of the NBP income rate, even on the same day", async () => {
    endTable = null;
    const d = await draft({ issueDate: period.to });
    const path = `${invoices}/${d.id}`;
    const typed = { ...incomeFx, rate: "3.8999" };
    const invoice = (await c.post(`${path}/issue`, { fx: typed })).body.invoice;
    expect(invoice.fx).toEqual(typed);
    expect(invoice.lumpSumTaxMinor).toBeNull();
    expect(invoice.income.status).toBe("pending");
    endTable = incomeFx;
    const ready = (await c.post(`${path}/income-fx`, { version: invoice.version })).body;
    expect(ready.income.fx).toEqual(incomeFx);
    expect(ready.fx).toEqual(typed);
    const elected = await draft({ servicePeriod: { ...period, vatMethod: "income" } });
    expect((await c.post(`${invoices}/${elected.id}/issue`, { fx: typed })).status).toBe(400);
  });

  test("switching an issued invoice to a common rate reuses the saved income table without a network call", async () => {
    const inv = await issue();
    endTable = null;
    calls.length = 0;
    const r = await c.put(`${invoices}/${inv.id}/issued`, body({ version: inv.version, servicePeriod: { ...period, vatMethod: "income" } }));
    expect(r.status).toBe(200);
    expect(r.body.fx).toEqual(incomeFx);
    expect(r.body.income.fx).toEqual(incomeFx);
    expect(calls).toEqual([]);
  });

  test("adding an agreement to a legacy invoice replaces a stale table instead of treating it as manual input", async () => {
    const d = await draft({ servicePeriod: undefined });
    const path = `${invoices}/${d.id}`;
    const stale = { ...documentFx, date: "2025-03-12", rate: "4.0500" };
    const inv = (await c.post(`${path}/issue`, { fx: stale })).body.invoice;
    expect(inv.fx).toEqual(stale);
    const edited = await c.put(`${path}/issued`, body({ version: inv.version }));
    expect(edited.status).toBe(200);
    expect(edited.body.fx).toEqual(documentFx);
    expect(edited.body.income.fx).toEqual(incomeFx);
  });

  test("a period is visible in the preview, frozen document and FA(3), even more than 60 days before its end", async () => {
    for (const language of ["pl", "en"]) {
      const d = await draft({ language, servicePeriod: { ...period, to: "2025-05-31" }, saleDate: "2025-05-31" });
      const path = `${invoices}/${d.id}`;
      expect((await c.get(`${path}/preview`)).body).toContain("2025-03-01");
      expect((await c.post(`${path}/issue`)).status).toBe(200);
      const [row] = await ctx.db`select * from invoices where id = ${d.id}`;
      expect(row.document_html).toContain("2025-03-01");
      expect(row.document_html).toContain("2025-05-31");
      const { xml } = await submissionXml(ctx.db, row);
      expect(xml).toContain("<OkresFa><P_6_Od>2025-03-01</P_6_Od><P_6_Do>2025-05-31</P_6_Do></OkresFa>");
      expect(xml).not.toContain("<P_6>");
      expect((await validateFa3(xml)).valid).toBe(true);
    }
  });

  test("a read spanning a committed edit uses the lines frozen with its income and totals", async () => {
    const inv = await issue();
    let edited = false;
    const interleave = async (sql: TemplateStringsArray, ...values: any[]) => {
      const rows = await ctx.db(sql, ...values);
      if (!edited) {
        edited = true;
        const changed = await c.put(`${invoices}/${inv.id}/issued`, body({ version: inv.version, lines: [{ ...body().lines[0], quantity: "2" }] }));
        expect(changed.body.lumpSumTaxMinor).toBe(93600);
      }
      return rows;
    };
    const detail = await invoiceDetail(interleave as unknown as typeof ctx.db, inv.id);
    expect(edited).toBe(true);
    expect(detail.income?.netPlnMinor).toBe(390000);
    expect(detail.lumpSumTaxMinor).toBe(46800);
    expect(detail.lines[0]?.quantity).toBe("1");
  });

  test("a rolled-back writer cannot issue or change a periodic document; a current writer can resume", async () => {
    const d = await draft({ servicePeriod: { ...period, vatMethod: "income" } });
    // Older writers set status and the document rate, without checking the income election.
    const staleIssue = ctx.db`update invoices set status = 'issued', number = 'SYNTHETIC', number_format = 'FV/{NR}', number_reset = 'yearly',
      seller_snapshot = '{}'::jsonb, buyer_snapshot = '{}'::jsonb, totals_snapshot = '{}'::jsonb, amount_due_minor = 100000,
      document_html = '<p>Old writer</p>', document_sha256 = 'fixture', issued_at = now(),
      fx_rate = 4.1, fx_table_no = '050/A/NBP/2025', fx_date = '2025-03-13' where id = ${d.id}`;
    expect(await staleIssue.then(() => "issued", e => e.message)).toContain("period-aware");
    const path = `${invoices}/${d.id}`;
    const inv = (await c.post(`${path}/issue`)).body.invoice;
    expect(inv.fx).toEqual(incomeFx);
    const staleEdit = ctx.db.begin(async tx => {
      await tx`select set_config('inout.invoice_reedit', ${inv.id}, true)`;
      await tx`update invoices set sale_date = '2025-03-30' where id = ${inv.id}`;
    });
    expect(await staleEdit.then(() => "edited", e => e.message)).toContain("period-aware");
    expect((await c.get(path)).body.income).toEqual(inv.income);
    expect((await c.put(`${path}/issued`, body({ version: inv.version }))).body.fx).toEqual(documentFx);
  });

  test("a stale income row for another date does not turn a retry into a false success", async () => {
    const inv = await issue();
    await ctx.db`update invoice_income_fx set income_date = '2025-03-30' where invoice_id = ${inv.id}`;
    const path = `${invoices}/${inv.id}`;
    expect((await c.get(path)).body.income.status).toBe("pending");
    const retried = await c.post(`${path}/income-fx`, { version: inv.version });
    expect(retried.status).toBe(200);
    expect(retried.body.income).toEqual(inv.income);
  });

  test("independent document and income lookups do not stack two request timeouts", async () => {
    const d = await draft();
    let started = false;
    let overlapped = false;
    await issueInvoice(ctx.db, d.id, { scope: ctx.config, source: "web", fx: async (_, date) => {
      if (date === period.to) {
        started = true;
        throw fail("fx_unavailable", "Timed out", 503);
      }
      await Promise.resolve();
      overlapped = started;
      return documentFx;
    } });
    expect(overlapped).toBe(true);
    expect((await c.get(`${invoices}/${d.id}`)).body.income.status).toBe("pending");
  });

  test("a future table cannot be replaced with today's latest available quote", async () => {
    const future = { ...period, from: "2099-03-01", to: "2099-03-31" };
    const inv = await issue({ saleDate: future.to, servicePeriod: future });
    expect(inv.income.status).toBe("pending");
    expect(inv.lumpSumTaxMinor).toBeNull();
    expect((await c.post(`${invoices}/${inv.id}/income-fx`, { version: inv.version })).status).toBe(503);
    expect(calls).toEqual(["2025-03-14"]);
  });

  test("no text inference: historical shape keeps document, old estimate and no confirmed income; no mutation on retry", async () => {
    const inv = await issue({ servicePeriod: undefined, notes: "Rozliczenie okresowe od 01.03.2025 do 31.03.2025", lines: [{ ...body().lines[0], name: "March monthly services 2025-03-01 to 2025-03-31" }] });
    expect(inv.fx).toEqual(documentFx);
    expect(inv.pln.netMinor).toBe(410000);
    expect(inv.lumpSumTaxMinor).toBe(49200);
    expect(inv.income).toBeNull();
    expect(inv.servicePeriod).toBeNull();
    expect((await c.post(`${invoices}/${inv.id}/income-fx`, { version: inv.version })).status).toBe(409);
    expect(calls).toEqual(["2025-03-14"]);
  });

  test("cash and unknown recognition cannot silently use accrual or the invoice rate", async () => {
    for (const incomeMethod of ["cash", "unknown"]) {
      const inv = await issue({ servicePeriod: { ...period, incomeMethod } });
      expect(inv.lumpSumTaxMinor).toBeNull();
      expect(inv.income).toEqual({ status: "review", date: null, fx: null, netPlnMinor: null });
      expect((await c.post(`${invoices}/${inv.id}/income-fx`, { version: inv.version })).status).toBe(409);
    }
  });

  test("requires an explicit, consistent USD service period and methods", async () => {
    for (const invalid of [{ saleKind: "goods" }, { currency: "PLN" }, ...[
      {}, { ...period, to: "2025-03-30" }, { ...period, from: "2025-02-30" }, { ...period, from: "2025-04-01" },
      { ...period, from: "2024-01-01" }, { ...period, vatMethod: "other" }, { ...period, incomeMethod: "other" },
      { ...period, incomeMethod: "cash", vatMethod: "income" },
    ].map(servicePeriod => ({ servicePeriod }))]) {
      expect((await c.post(invoices, body(invalid))).status).toBe(400);
    }
  });

  test("drafts, edits, stale retries, deletion, duplication and corrections do not leak the wrong period", async () => {
    const d = await draft();
    const path = `${invoices}/${d.id}`;
    expect(d.income.status).toBe("draft");
    expect((await c.post(`${path}/income-fx`, { version: d.version })).status).toBe(409);
    expect((await c.put(path, body({ version: d.version, servicePeriod: undefined }))).body.servicePeriod).toEqual(period);
    const inv = (await c.post(`${path}/issue`)).body.invoice;
    endTable = null;
    const edit = async (version: number, over = {}) => c.put(`${path}/issued`, body({ version, ...over }));
    const kept = (await edit(inv.version, { notes: "Same dates" })).body;
    expect(kept.income.fx).toEqual(incomeFx);
    const changed = (await edit(kept.version, { saleDate: "2025-04-02", servicePeriod: { ...period, to: "2025-04-02" } })).body;
    expect(changed.income.status).toBe("pending");
    expect(changed.fx).toEqual(documentFx);
    expect((await c.post(`${path}/income-fx`, { version: kept.version })).status).toBe(409);
    expect((await c.post(`${path}/duplicate`)).body.servicePeriod).toBeNull();
    expect((await c.post(`${path}/corrections`, body({ correctionReason: "Test" }))).status).toBe(400);
    expect((await c.del(path)).status).toBe(200);
    expect((await c.post(`${path}/income-fx`, { version: changed.version })).status).toBe(409);
    expect((await c.post(`${path}/restore`)).body.income.status).toBe("pending");
    const cleared = await edit(changed.version, { servicePeriod: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.income).toBeNull();
  });
});
