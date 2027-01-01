import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { buildFa3Xml, sha256Base64 } from "../../integrations/ksef/fa3.ts";
import { fa3InputFromInvoice } from "../../apps/api/src/modules/ksef/service.ts";
import { Client, loggedIn, setup, type TestCtx } from "../helpers.ts";

const api = "/api/v1/invoicing";
const invoices = `${api}/invoices`;
const buyer = { name: "Frozen Buyer", addressLine1: "Test 2", countryCode: "DE", taxId: "DE123456789" };
const oldFx = { rate: "4.0123", tableNo: "TEST/A", date: "2026-11-27" };
const acceptedFx = { rate: "3.9876", tableNo: "231/A/NBP/2026", date: "2026-11-30" };
const hex = (html: string) => createHash("sha256").update(html).digest("hex");
let ctx: TestCtx, c: Client, serial = 0;

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  expect((await c.put(`${api}/seller`, { name: "Frozen Seller", nip: "9256116092", addressLine1: "Test 1", vatStatus: "vat" })).status).toBe(200);
});
afterAll(() => ctx.close());

async function issue(url: string, body: object, fx?: typeof oldFx) {
  const draft = await c.post(url, body);
  expect(draft.status).toBe(201);
  const issued = await c.post(`${invoices}/${draft.body.id}/issue`, { fx });
  expect(issued.status).toBe(200);
  return issued.body.invoice;
}

// Before the FX gate a hidden correction could outlive an edit to the original. Recreate that edit
// and the old, rate-less FA(3) queue entry locally. The real delete records the pre-claim cancellation.
async function legacy(change?: "buyer" | "base" | "delta" | "line" | "np I" | "matching" | "old rate" | "earlier") {
  const { db } = ctx;
  const buyerId = (await c.post(`${api}/buyers`, buyer)).body.id;
  const lines = (unitNetPrice: string) => [{ name: "Service", unit: "h", quantity: "1", unitNetPrice, vatRate: change === "np I" ? "np I" : "np II" }];
  const body = { buyerId, currency: "USD", issueDate: "2026-12-01", saleDate: "2026-11-30", dueDate: "2026-12-15", paymentMethod: "transfer", lines: lines("100.00"), buyerAccountsForTax: true };
  const original = await issue(invoices, body, oldFx);
  const parent = `${invoices}/${original.id}`;
  const correction = { ...body, lines: lines("75.00"), correctionReason: "Discount" };
  const earlier = change === "earlier" ? await issue(`${parent}/corrections`, { ...correction, lines: lines("90") }) : null;
  if (earlier) expect((await c.del(`${invoices}/${earlier.id}`)).status).toBe(200);
  const kor = await issue(`${parent}/corrections`, correction);
  const path = `${invoices}/${kor.id}`;
  expect(kor.fx).toEqual(oldFx);
  expect((await c.del(path)).status).toBe(200);
  if (change === "buyer") expect((await c.put(`${api}/buyers/${buyerId}`, { ...buyer, name: "Other buyer" })).status).toBe(200);
  if (change !== "matching") {
    const edit = await c.put(`${parent}/issued`, { ...body, version: original.version, saleDate: "2026-12-01", lines: lines(change === "base" ? "90" : "100") });
    expect(edit.body.fx).toEqual(acceptedFx);
  }
  const queued = await c.post(`${parent}/ksef`);
  expect(queued.status).toBe(202);
  const ksefNumber = `9256116092-20261201-${String(++serial).padStart(12, "0")}-AE`;
  await db`update ksef_submissions set state = 'accepted', ksef_number = ${ksefNumber}, accepted_at = now() where invoice_id = ${original.id}`;
  await db`update jobs set state = 'done' where dedupe_key = ${"ksef:" + queued.body.submissionId}`;
  expect((await c.post(`${path}/restore`)).status).toBe(200);
  const [inv] = await db`select * from invoices where id = ${kor.id}`;
  const input = fa3InputFromInvoice(inv, { number: original.number, issueDate: original.issueDate, ksefNumber });
  const xml = buildFa3Xml({ ...input, exchangeRate: change === "old rate" ? oldFx.rate : undefined });
  const xmlSha256 = sha256Base64(xml);
  if (change === "np I" || change === "delta" || change === "line") await db.begin(async (tx) => {
    await tx`select set_config('inout.invoice_reedit', ${kor.id}, true)`;
    if (change === "np I") await tx`update invoices set buyer_accounts_for_tax = null where id = ${kor.id}`;
    else if (change === "line") await tx`update invoice_lines set net_minor = net_minor - 1 where invoice_id = ${kor.id}`;
    else await tx`update invoices set totals_snapshot = jsonb_set(totals_snapshot, '{delta,grossMinor}', '-1') where id = ${kor.id}`;
  });
  const [sub] = await db`insert into ksef_submissions (invoice_id, environment, schema_code, xml, xml_sha256_b64)
    values (${kor.id}, 'test', 'FA (3) 1-0E', ${xml}, ${xmlSha256}) returning id`;
  await db`insert into jobs (queue, payload, dedupe_key) values ('ksef', ${{ submissionId: sub.id }}, ${"ksef:" + sub.id})`;
  await db`insert into ksef_attempts (submission_id, kind, outcome) values (${sub.id}, 'operator', 'queued')`;
  expect((await c.del(path)).status).toBe(200);
  const review = { version: kor.version, xmlSha256, originalRate: acceptedFx.rate, notSent: true };
  const repair = (overrides = {}) => c.post(`${path}/repair-fx`, { ...review, ...overrides });
  const read = async () => (await db`select to_jsonb(i) as invoice, to_jsonb(s) as sub, to_jsonb(j) as job,
    (select jsonb_agg(a order by a.id) from ksef_attempts a where a.submission_id = s.id) as attempts,
    (select jsonb_agg(e.kind order by e.id) from invoice_events e where e.invoice_id = i.id) as events
    from invoices i join ksef_submissions s on s.invoice_id = i.id join jobs j on j.dedupe_key = 'ksef:' || s.id where i.id = ${kor.id}`)[0];
  return { path, parent, original, kor, earlier, correction, subId: sub.id, xml, review, repair, read };
}

test("owner repairs a cancelled legacy USD correction once, locally, without reopening delivery", async () => {
  const { path, parent, kor, correction, subId, xml, review, repair, read } = await legacy();
  const before = await read();
  const restore = await c.post(`${path}/restore`);
  expect(restore.status).toBe(409);
  expect(restore.body.error.message).toContain("exchange rate differs");
  expect((await c.put(`${path}/issued`, { ...correction, version: kor.version })).body.error.code).toBe("invoice_deleted");
  expect(await read()).toEqual(before);
  expect((await c.put(`${api}/buyers/${kor.buyerId}`, { ...buyer, name: "Updated directory" })).status).toBe(200);
  const results = await Promise.all([repair(), repair()]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  const saved = results.find(r => r.status === 200)!.body;
  expect(saved).toMatchObject({ deletedAt: null, version: kor.version + 1, number: kor.number, issuedAt: kor.issuedAt, fx: acceptedFx,
    buyerSnapshot: kor.buyerSnapshot, sellerSnapshot: kor.sellerSnapshot, totals: kor.totals, lines: kor.lines, ksef: { state: "queued", cancelled: true } });
  const after = await read();
  expect(after.job).toEqual(before.job);
  expect(after.sub.cancelled_at).toBe(before.sub.cancelled_at);
  expect(after.events.slice(-2)).toEqual(["edited", "restored"]);
  expect(after.invoice.document_html).toContain("3.9876 PLN");
  expect(after.invoice.document_html).toContain("Frozen Buyer");
  expect(after.invoice.document_sha256).toBe(hex(after.invoice.document_html));
  const current = await c.get(`${path}/ksef/xml`);
  expect(current.status).toBe(200);
  expect(current.body.match(/<KursWaluty>3\.9876<\/KursWaluty>/g)).toHaveLength(2);
  expect(current.body.replaceAll("<KursWaluty>3.9876</KursWaluty>", "")).toBe(xml);
  expect(after.sub.xml_sha256_b64).toBe(sha256Base64(current.body));
  const history = await ctx.db`select * from correction_fx_repairs where submission_id = ${subId}`;
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ previous_xml: xml, previous_xml_sha256_b64: review.xmlSha256,
    previous_document_html: before.invoice.document_html, previous_document_sha256: kor.documentSha256,
    xml_sha256_b64: after.sub.xml_sha256_b64, document_sha256: saved.documentSha256 });
  const detail = (await c.get(`${path}/ksef`)).body;
  expect(detail.attempts.map((a: any) => a.detail)).toEqual([{}, {}]);
  expect((await c.get(parent)).body.settlement.amountDueMinor).toBe(7500);
  expect((await c.del(path)).status).toBe(200);
  // An older API's restore would clear the cancellation without the explicit-send marker.
  await expect(ctx.db`update ksef_submissions set cancelled_at = null where id = ${subId}`).rejects.toThrow(/explicit send/);
  expect((await c.post(`${path}/restore`)).body.ksef.cancelled).toBe(true);
  expect((await read()).job.state).toBe("done");
  // Only an explicit send is allowed to rearm delivery.
  expect((await c.post(`${path}/ksef`)).status).toBe(200);
  expect((await read()).job.state).toBe("pending");
});

test("a note, missing confirmation, stale review or unauthenticated caller cannot restore the correction", async () => {
  const { path, review, repair, read } = await legacy();
  const before = await read();
  expect((await new Client(ctx).post(`${path}/repair-fx`, review)).status).toBe(401);
  expect((await c.post(`${path}/repair-fx`, { note: "Not sent" })).status).toBe(400);
  expect((await repair({ notSent: false })).status).toBe(400);
  expect((await repair({ buyerAccountsForTax: true })).status).toBe(422);
  for (const change of [{ version: review.version - 1 }, { originalRate: "3.9999" }, { xmlSha256: sha256Base64("stale") }]) {
    expect((await repair(change)).status).toBe(409);
  }
  expect(await read()).toEqual(before);
});

test("missing np I decision is never inferred from the old XML, and the repair cannot change P_18", async () => {
  const { repair, read } = await legacy("np I");
  const before = await read();
  for (const choice of [{}, { buyerAccountsForTax: false }]) {
    const r = await repair(choice);
    expect(r.status).toBe(422);
    expect(r.body.error.details.field).toBe("buyerAccountsForTax");
  }
  expect(await read()).toEqual(before);
  const result = await repair({ buyerAccountsForTax: true });
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ buyerAccountsForTax: true, fx: acceptedFx, ksef: { cancelled: true } });
});

for (const change of ["buyer", "base", "delta", "line", "matching"] as const) test(`refuse a non-FX repair: ${change}`, async () => {
  const { path, repair, read } = await legacy(change);
  const before = await read();
  expect((await repair(change === "matching" ? { originalRate: oldFx.rate } : {})).status).toBe(409);
  expect(await read()).toEqual(before);
  if (change === "matching") {
    expect((await c.post(`${path}/restore`)).body.ksef.cancelled).toBe(false);
    expect((await read()).job.state).toBe("pending");
  }
});

test("a visible later sibling, even without any KSeF submission, keeps the local balance unchanged", async () => {
  const { parent, correction, repair, read } = await legacy();
  await issue(`${parent}/corrections`, correction);
  const before = await read();
  expect((await repair()).status).toBe(409);
  expect(await read()).toEqual(before);
  expect((await c.get(parent)).body.settlement.amountDueMinor).toBe(7500);
});

test("a missing original acceptance, an invalid queue or any evidence of an attempt refuses repair", async () => {
  const { db } = ctx;
  const { original, repair, read, subId } = await legacy();
  const refuse = async () => {
    const before = await read();
    expect((await repair()).status).toBe(409);
    expect(await read()).toEqual(before);
  };
  await db`update ksef_submissions set state = 'rejected' where invoice_id = ${original.id}`;
  await refuse();
  await db`update ksef_submissions set state = 'accepted' where invoice_id = ${original.id}`;
  const key = "ksef:" + subId;
  await db`update jobs set state = 'pending' where dedupe_key = ${key}`;
  await refuse();
  await db`update jobs set state = 'done', attempts = 1 where dedupe_key = ${key}`;
  await refuse();
  await db`update jobs set attempts = 0 where dedupe_key = ${key}`;
  await db`update ksef_submissions set manual_submitted_at = now() where id = ${subId}`;
  await refuse();
  await db`update ksef_submissions set manual_submitted_at = null, session_reference = 'ambiguous' where id = ${subId}`;
  await refuse();
  await db`update ksef_submissions set session_reference = null, status_code = 440 where id = ${subId}`;
  await refuse();
  await db`update ksef_submissions set status_code = null, environment = 'demo' where id = ${subId}`;
  await refuse();
  await db`update ksef_submissions set environment = 'test', xml = xml || ' ' where id = ${subId}`;
  await refuse();
  await db`update ksef_submissions set xml = rtrim(xml) where id = ${subId}`;
  await db`insert into ksef_attempts (submission_id, kind, outcome) values (${subId}, 'send', 'session_failed')`;
  await refuse();
});

test("the old rate on every line is also recoverable, but a different payload with a valid digest rolls back", async () => {
  const { db } = ctx;
  const { subId, xml, review, repair, read } = await legacy("old rate");
  const changed = xml.replace("Discount", "Something else");
  expect(changed).not.toBe(xml);
  const digest = sha256Base64(changed);
  await db`update ksef_submissions set xml = ${changed}, xml_sha256_b64 = ${digest} where id = ${subId}`;
  const before = await read();
  const mismatch = await repair({ xmlSha256: digest });
  expect(mismatch.status).toBe(409);
  expect(mismatch.body.error.details.field).toBe("xmlSha256");
  expect(await read()).toEqual(before);
  expect(await db`select 1 from correction_fx_repairs where submission_id = ${subId}`).toHaveLength(0);
  await db`update ksef_submissions set xml = ${xml}, xml_sha256_b64 = ${review.xmlSha256} where id = ${subId}`;
  expect((await repair()).status).toBe(200);
  expect((await read()).sub.xml).toBe(xml.replaceAll("<KursWaluty>4.0123</KursWaluty>", "<KursWaluty>3.9876</KursWaluty>"));
});

test("a competing delivery blocks strict XML regeneration and rolls back visibility, FX and audit", async () => {
  const { db } = ctx;
  const { parent, correction, subId, read, repair } = await legacy();
  const sibling = await issue(`${parent}/corrections`, correction);
  const path = `${invoices}/${sibling.id}`;
  expect((await c.post(`${path}/ksef`)).status).toBe(202);
  expect((await c.del(path)).status).toBe(200);
  // Legacy anomaly: a hidden correction with an unresolved claim still counts remotely.
  await db`update ksef_submissions set cancelled_at = null, state = 'needs_reconciliation', session_reference = 'unknown' where invoice_id = ${sibling.id}`;
  const before = await read();
  const refused = await repair();
  expect(refused.status).toBe(409);
  expect(refused.body.error.details.field).toBe("correctionBase");
  expect(await read()).toEqual(before);
  expect(await db`select 1 from correction_fx_repairs where submission_id = ${subId}`).toHaveLength(0);
});

test("restoring an older local-only correction cannot double-count the repaired reduction", async () => {
  const { parent, earlier, repair } = await legacy("earlier");
  expect((await repair()).status).toBe(200);
  expect((await c.post(`${invoices}/${earlier.id}/restore`)).status).toBe(409);
  expect((await c.get(parent)).body.settlement.amountDueMinor).toBe(7500);
});
