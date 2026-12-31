import { afterAll, beforeAll, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { runOnce, finishJob, type KsefGateway } from "../../apps/worker/src/ksef-process.ts";
import { fa3InputFromInvoice } from "../../apps/api/src/modules/ksef/service.ts";
import { generateTestSealCertificate } from "../../integrations/ksef/selfsigned.ts";
import { buildFa3Xml, sha256Base64 } from "../../integrations/ksef/fa3.ts";
import { syntheticUpo } from "./synthetic-upo.ts";

const nip = "9256116092";
const seal = generateTestSealCertificate({ nip, organizationName: "Offline recovery" });
const api = "/api/v1/invoicing";
const issueDate = "2026-06-01";
let ctx: TestCtx, c: Client;
let forbiddenCalls = 0;
const forbidden = async (): Promise<never> => { forbiddenCalls++; throw new Error("unexpected gateway action"); };
const gw: KsefGateway = { environment: "test", nip, openSession: forbidden, send: forbidden, close: forbidden, upo: forbidden, status: forbidden, findByHash: async () => null };

beforeAll(async () => {
  ctx = await setup({ ksefUpoSignerSha256: seal.sha256Fingerprint });
  c = await loggedIn(ctx);
  expect((await c.put(`${api}/seller`, { name: "Synthetic", nip, addressLine1: "Test 1", vatStatus: "vat" })).status).toBe(200);
});
afterAll(async () => { await ctx.close(); expect(forbiddenCalls).toBe(0); });

async function chain(vatRate: "23" | "np I" | "np II" = "23") {
  const party = vatRate === "23" ? { nip: "5265877635" } : vatRate === "np I" ? { countryCode: "US", taxId: "TEST1" } : { countryCode: "DE", taxId: "DE123456789" };
  const buyerId = (await c.post(`${api}/buyers`, { name: "Buyer", addressLine1: "Test 2", ...party })).body.id;
  async function issue(price: string, original?: string) {
    const draft = await c.post(original ? `${original}/corrections` : `${api}/invoices`, {
      issueDate, dueDate: "2026-06-15", saleDate: issueDate, buyerId, paymentMethod: "transfer", currency: vatRate === "23" ? "PLN" : "USD",
      buyerAccountsForTax: vatRate === "np I" ? true : undefined, correctionReason: original ? "Discount" : undefined,
      lines: [{ name: "Service", unit: "h", quantity: "1", unitNetPrice: price, vatRate }],
    });
    expect(draft.status).toBe(201);
    const url = `${api}/invoices/${draft.body.id}`;
    const issued = await c.post(`${url}/issue`);
    expect(issued.status).toBe(200);
    const { id, number, version, environment } = issued.body.invoice;
    const proof = (xml: string, ksefNumber?: string) => ({ version, environment, ...syntheticUpo(seal, { nip, number, issueDate, xml }, { ksefNumber }) });
    return { id, url, number, proof, verify: `${url}/ksef/manual/verify`, confirm: `${url}/ksef/manual/confirm` };
  }
  const orig = await issue("100.00");
  const originalProof = orig.proof((await c.get(`${orig.url}/ksef/xml`)).body);
  expect((await c.post(orig.confirm, originalProof)).status).toBe(200);
  const ref = { number: orig.number, issueDate, ksefNumber: originalProof.ksefNumber };
  const first = await issue("75.00", orig.url);
  const current = (await c.get(`${first.url}/ksef/xml`)).body as string;
  const request = first.proof(current);
  return { first, current, request, ref, second: () => issue("60.00", orig.url) };
}

// The current enqueue gate correctly refuses this second delta. Seed the pre-027 queue, then use
// the actual worker with an offline lookup stub until it stops. No send method is permitted.
async function held(vatRate: "23" | "np II" = "23") {
  const { db } = ctx;
  const { first, current, request, ref, second } = await chain(vatRate);
  const later = await second();
  const [inv] = await db`select * from invoices where id = ${later.id}`;
  const xml = buildFa3Xml(fa3InputFromInvoice(inv, ref));
  expect(xml).toContain(vatRate === "23" ? "<P_13_1>-15.00</P_13_1>" : "<P_13_9>-15.00</P_13_9>");
  const [sub] = await db`insert into ksef_submissions (invoice_id, environment, schema_code, xml, xml_sha256_b64, session_reference)
    values (${later.id}, 'test', 'FA (3) 1-0E', ${xml}, ${sha256Base64(xml)}, 'session-2') returning id`;
  const [job] = await db`insert into jobs (queue, payload, dedupe_key) values ('ksef', ${{ submissionId: sub.id }}, ${"ksef:" + sub.id}) returning id`;
  // An old writer could still queue work after 027, before the next binary replaced it.
  await db`update schema_migrations set applied_at = clock_timestamp() where version = '032_close_unaccepted_correction.sql'`;
  const status = async () => (await c.get(`${later.url}/ksef`)).body;
  async function misses() {
    for (let n = 0; n < 6; n++) {
      await db`update jobs set run_at = now() where id = ${job.id}`;
      expect(await runOnce(db, gw)).toBe(true);
    }
    expect(await status()).toMatchObject({ state: "needs_reconciliation", job: { state: "held" }, invoiceReference: null, statusCode: null });
  }
  await misses();
  const preview = await c.post(first.verify, request);
  expect(preview.status).toBe(200);
  expect(preview.body.laterCorrection).toMatchObject({ number: later.number, sessionReference: "session-2", xmlSha256: sha256Base64(xml) });
  const laterReview = { reviewToken: preview.body.laterCorrection.reviewToken, nonAcceptanceConfirmed: true, evidenceReference: "Synthetic decision 42" };
  const confirm = (overrides = {}) => c.post(first.confirm, { ...request, laterReview, ...overrides });
  return { first, later, current, request, ref, status, misses, confirm, laterReview, second, subId: sub.id, jobId: job.id };
}

test("only documented owner review can close K2 alongside a verified K1; retries and late workers cannot re-open K2", async () => {
  const { first, later, request, status, confirm, laterReview, jobId, second } = await held();
  const before = await status();
  expect((await c.get(`${first.url}/ksef/xml`)).status).toBe(409);
  expect((await c.post(`${first.url}/ksef`)).status).toBe(409);
  expect((await c.post(first.confirm, request)).status).toBe(409);
  for (const bad of [{ reviewToken: "stale" }, { nonAcceptanceConfirmed: false }, { evidenceReference: "  " }, { evidenceReference: "<xml>payload" }]) {
    expect([400, 409, 422]).toContain((await confirm({ laterReview: { ...laterReview, ...bad } })).status);
  }
  expect(await status()).toEqual(before);
  expect((await c.get(`${first.url}/ksef`)).body.state).toBe("not_sent");
  const results = await Promise.all([confirm(), confirm()]);
  expect(results.map(r => r.status)).toEqual([200, 200]);
  expect(results[0]!.body).toEqual(results[1]!.body);
  expect((await c.get(`${first.url}/ksef/upo`)).body).toBe(request.upoXml);
  await finishJob(ctx.db, jobId, { next: "retry", reason: "stale", delayMs: 0 });
  await expect(ctx.db`update ksef_submissions set state = 'submitted' where invoice_id = ${later.id}`).rejects.toThrow(/cannot be resumed/);
  const done = await status();
  expect(done).toMatchObject({ state: "closed_unaccepted", sessionReference: "session-2", xmlSha256: before.xmlSha256, statusCode: null, job: { state: "done" } });
  expect(done.attempts.slice(0, -1)).toEqual(before.attempts);
  expect(done.attempts.at(-1)).toMatchObject({ kind: "operator", outcome: "closed_unaccepted", detail: { ...laterReview, earlierId: first.id } });
  for (const action of ["retry_reconcile", "mark_rejected_resend"]) expect((await c.post(`${later.url}/ksef/operator`, { action, note: "blocked" })).status).toBe(409);
  expect((await c.post(`${later.url}/ksef`)).status).toBe(409);
  expect((await c.get(`${later.url}/ksef/xml`)).status).toBe(409);
  const invoice = (await c.get(first.url)).body;
  const draft = await c.post(`${api}/invoices/${invoice.correctedInvoiceId}/corrections`, {
    issueDate, dueDate: "2026-06-15", saleDate: issueDate, buyerId: invoice.buyerId, paymentMethod: "transfer", correctionReason: "Replacement",
    lines: [{ name: "Service", unit: "h", quantity: "1", unitNetPrice: "50.00", vatRate: "23" }],
  });
  expect(draft.status).toBe(201);
  expect((await c.post(`${api}/invoices/${draft.body.id}/issue`)).status).toBe(409);
  expect((await c.del(later.url)).status).toBe(200);
  expect((await c.post(`${later.url}/restore`)).status).toBe(200);
  expect((await c.del(later.url)).status).toBe(200);
  await second(); // The replacement delta starts from K1. Do not count both reductions.
  expect((await c.post(`${later.url}/restore`)).status).toBe(409);
  expect(await runOnce(ctx.db, gw)).toBe(false);
  expect(await ctx.db`select 1 from jobs where queue = 'ksef' and state in ('pending','running')`).toHaveLength(0);
});

test("a later USD submission with a different rate cannot be closed against the reviewed chain", async () => {
  const { first, later, request, status, confirm } = await held("np II");
  await ctx.db.begin(async tx => {
    await tx`select set_config('inout.invoice_reedit', ${later.id}, true)`;
    await tx`update invoices set fx_rate = 4.0123 where id = ${later.id}`;
  });
  expect((await c.post(first.verify, request)).status).toBe(409);
  expect((await confirm()).status).toBe(409);
  expect(await status()).toMatchObject({ state: "needs_reconciliation", job: { state: "held" } });
});

test("a fresh retry invalidates a prior review even after six more misses; previous 440 evidence survives status reset", async () => {
  const { first, request, later, status, misses, confirm, subId } = await held();
  expect((await c.post(`${later.url}/ksef/operator`, { action: "retry_reconcile", note: "lookup only" })).status).toBe(200);
  expect((await confirm()).status).toBe(409);
  await misses();
  expect((await confirm()).status).toBe(409);
  expect((await c.post(first.verify, request)).status).toBe(200);
  await ctx.db`insert into ksef_attempts (submission_id, kind, outcome, detail) values (${subId}, 'status', 'needs_reconciliation', '{"code":440}'), (${subId}, 'reconcile', 'not_found', '{}')`;
  expect((await c.post(first.verify, request)).status).toBe(409);
  expect((await status()).state).toBe("needs_reconciliation");
});

test("changed proof, active jobs and late evidence block closure; a failed write cannot commit half the decision", async () => {
  const { first, request, current, confirm, subId, jobId, status } = await held();
  const { db } = ctx;
  expect((await confirm(first.proof(current))).status).toBe(409);
  expect((await c.post(first.verify, first.proof(current + " "))).status).toBe(422);
  await db`update jobs set state = 'running', locked_at = now() where id = ${jobId}`;
  expect((await c.post(first.verify, request)).status).toBe(409);
  expect((await confirm()).status).toBe(409);
  await db`update jobs set state = 'held', locked_at = null where id = ${jobId}`;
  await db`update ksef_submissions set status_code = 440 where id = ${subId}`;
  expect((await confirm()).status).toBe(409);
  await db`update ksef_submissions set status_code = null where id = ${subId}`;
  const before = await status();
  const unrelated = await chain();
  const [other] = await db`select id from ksef_submissions where ksef_number = ${unrelated.ref.ksefNumber}`;
  await db`update ksef_submissions set ksef_number = ${request.ksefNumber} where id = ${other.id}`;
  expect((await confirm()).body.error.details.field).toBe("ksefNumber");
  expect(await status()).toEqual(before);
  expect((await c.get(`${first.url}/ksef`)).body.state).toBe("not_sent");
});

test("historical USD correction requires exact signed no-rate bytes and explicit review, never a conflicting frozen XML", async () => {
  const { first, current } = await chain("np II");
  expect(current.match(/<KursWaluty>3\.9876<\/KursWaluty>/g)).toHaveLength(2);
  const old = current.replaceAll("<KursWaluty>3.9876</KursWaluty>", "");
  const proof = first.proof(old);
  expect((await c.post(first.verify, proof)).status).toBe(422);
  // Model an unchanged issue by an old writer during an earlier rollout.
  await ctx.db`update schema_migrations set applied_at = clock_timestamp() where version = '032_close_unaccepted_correction.sql'`;
  const preview = await c.post(first.verify, proof);
  expect(preview.status).toBe(200);
  expect(preview.body).toMatchObject({ legacyUsd: true, xmlSha256: sha256Base64(old) });
  expect((await c.get(`${first.url}/ksef/xml`)).body).toBe(current);
  expect((await c.post(first.confirm, proof)).status).toBe(409);
  expect((await c.post(first.verify, { ...proof, buyerAccountsForTax: true })).status).toBe(422);
  expect((await c.post(first.confirm, { ...first.proof(old + " "), legacyUsd: true })).status).toBe(422);
  expect((await c.post(first.confirm, { ...proof, legacyUsd: true })).status).toBe(200);
  expect((await c.get(`${first.url}/ksef/xml`)).body).toBe(old);
  expect((await c.get(`${first.url}/ksef`)).body.job).toBeNull();

  const frozen = await chain("np II");
  const path = `${frozen.first.url}/ksef`;
  const sub = (await c.post(path)).body.submissionId;
  await ctx.db`update schema_migrations set applied_at = clock_timestamp() where version = '032_close_unaccepted_correction.sql'`;
  await ctx.db`update ksef_submissions set state = 'rejected' where id = ${sub}`;
  await ctx.db`update jobs set state = 'done' where dedupe_key = ${"ksef:" + sub}`;
  expect((await c.post(frozen.first.verify, frozen.first.proof(frozen.current.replaceAll("<KursWaluty>3.9876</KursWaluty>", "")))).status).toBe(422);
  expect((await c.post(frozen.first.confirm, frozen.request)).status).toBe(200);
});

test("historical proof does not supply a missing np I decision", async () => {
  const { first, current } = await chain("np I");
  await ctx.db.begin(async tx => {
    await tx`select set_config('inout.invoice_reedit', ${first.id}, true)`;
    await tx`update invoices set buyer_accounts_for_tax = null where id = ${first.id}`;
    await tx`update schema_migrations set applied_at = clock_timestamp() where version = '032_close_unaccepted_correction.sql'`;
  });
  const proof = first.proof(current.replaceAll("<KursWaluty>3.9876</KursWaluty>", ""));
  const attempt = await c.post(first.verify, proof);
  expect(attempt.status).toBe(422);
  expect(attempt.body.error.details.field).toBe("buyerAccountsForTax");
  const prior = (await c.get(first.url)).body;
  expect(prior.legacyTaxReview).toBe(true);
  expect((await c.post(first.verify, { ...proof, buyerAccountsForTax: false })).status).toBe(422);
  const reviewed = { ...proof, buyerAccountsForTax: true };
  const preview = await c.post(first.verify, reviewed);
  expect(preview.status).toBe(200);
  expect(preview.body.legacyUsd).toBe(true);
  expect((await c.get(first.url)).body.buyerAccountsForTax).toBeNull();
  expect((await c.get(`${first.url}/ksef/xml`)).status).toBe(422);
  expect((await c.post(first.confirm, { ...proof, legacyUsd: true })).status).toBe(422);
  expect((await c.post(first.confirm, { ...reviewed, legacyUsd: true })).status).toBe(200);
  expect((await c.get(first.url)).body).toMatchObject({ buyerAccountsForTax: true, documentSha256: prior.documentSha256, version: prior.version });
  expect((await c.get(`${first.url}/ksef`)).body.attempts[0].detail.buyerAccountsForTax).toBe(true);
  const [row] = await ctx.db`select buyer_accounts_for_tax from invoices where id = ${first.id}`;
  expect(row.buyer_accounts_for_tax).toBeNull();
});

test("closing K2 and retrying reconciliation cannot both win", async () => {
  const { later, first, confirm, status, misses } = await held();
  const [closure, retry] = await Promise.all([confirm(), c.post(`${later.url}/ksef/operator`, { action: "retry_reconcile", note: "Check again" })]);
  expect([closure.status, retry.status].sort()).toEqual([200, 409]);
  const closed = closure.status === 200;
  expect((await status()).state).toBe(closed ? "closed_unaccepted" : "submitted");
  expect((await c.get(`${first.url}/ksef`)).body.state).toBe(closed ? "accepted" : "not_sent");
  if (!closed) await misses();
});
