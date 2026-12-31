import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { Client, loggedIn, setup, type TestCtx } from "../helpers.ts";
import { loadConfig } from "../../apps/api/src/config.ts";
import { createImportedInvoice } from "../../apps/api/src/modules/invoices/service.ts";
import { generateTestSealCertificate } from "../../integrations/ksef/selfsigned.ts";
import { sha256Base64 } from "../../integrations/ksef/crypto.ts";
import { verifyUpo } from "../../integrations/ksef/verify-upo.ts";
import { syntheticUpo } from "./synthetic-upo.ts";

const nip = "9256116092";
const seal = generateTestSealCertificate({ nip, organizationName: "Synthetic receipt signer" });
const api = "/api/v1/invoicing";
const invoices = `${api}/invoices`;
const dates = { issueDate: "2026-06-01", saleDate: "2026-06-01", dueDate: "2026-06-15" };
let ctx: TestCtx;
let c: Client;
let buyerId: string;
const fields = (price = "100.00") => ({ ...dates, buyerId, paymentMethod: "transfer", lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: price, vatRate: "23" }] });

beforeAll(async () => {
  ctx = await setup({ ksefUpoSignerSha256: seal.sha256Fingerprint });
  c = await loggedIn(ctx);
  expect((await c.put(`${api}/seller`, { name: "Firma", nip, addressLine1: "Testowa 1", vatStatus: "vat" })).status).toBe(200);
  buyerId = (await c.post(`${api}/buyers`, { name: "Nabywca", nip: "5265877635", addressLine1: "Inna 1" })).body.id;
});
afterAll(() => ctx.close());

async function issue(original?: string, price?: string) {
  const draft = original ? await c.post(`${original}/corrections`, { ...fields(price), correctionReason: "Rabat" }) : await c.post(invoices, fields());
  expect(draft.status).toBe(201);
  const url = `${invoices}/${draft.body.id}`;
  const issued = await c.post(`${url}/issue`);
  expect(issued.status).toBe(200);
  const { number, version, environment } = issued.body.invoice;
  return { url, number, version, environment, id: draft.body.id };
}

async function exported(inv: Awaited<ReturnType<typeof issue>>) {
  const xml = await c.get(`${inv.url}/ksef/xml`);
  expect(xml.status).toBe(200);
  const invoice = { number: inv.number, nip, issueDate: dates.issueDate, xml: xml.body as string };
  const proof = syntheticUpo(seal, invoice);
  const request = { version: inv.version, environment: inv.environment, ...proof };
  const path = `${inv.url}/ksef/manual`;
  return { ...inv, invoice, request, confirm: `${path}/confirm`, verify: `${path}/verify` };
}

const detail = async (url: string) => (await c.get(url)).body;
const assertUnsent = async (url: string) => {
  const inv = await detail(url);
  expect(inv.ksef.state).toBe("not_sent");
  expect(inv.editable).toBe(true);
  expect(inv.events.some((e: any) => e.kind.startsWith("ksef_"))).toBe(false);
};

test("the trust anchor is environment-specific; no implicit fallback to a test signer", () => {
  const env = { DATABASE_URL: "postgres://localhost/example", PUBLIC_ORIGIN: "http://localhost", KSEF_UPO_SIGNER_SHA256_TEST: seal.sha256Fingerprint };
  expect(loadConfig(env).ksefUpoSignerSha256).toBe(seal.sha256Fingerprint);
  expect(loadConfig({ ...env, KSEF_ENV: "prod", KSEF_ALLOW_PRODUCTION: "true" }).ksefUpoSignerSha256).toBeUndefined();
  expect(() => loadConfig({ ...env, KSEF_UPO_SIGNER_SHA256_TEST: "invalid" })).toThrow(/64 hex/);
});

test("interoperates with the stored synthetic TE receipt using its inclusive canonicalization profile", async () => {
  const xml = await Bun.file("integrations/ksef/fixtures/upo-invoice-test.xml").text();
  // Pin this fixture only in this test. Never discover trust from a file in the application.
  const cert = new X509Certificate(Buffer.from(xml.match(/<X509Certificate>([^<]+)</)![1]!, "base64"));
  const pin = cert.fingerprint256.replaceAll(":", "").toLowerCase();
  const proof = await verifyUpo(xml, "test", pin);
  expect(proof?.xmlSha256).toBe(sha256Base64(await Bun.file("integrations/ksef/fixtures/fa3-roundtrip-invoice.xml").bytes()));
  expect(await verifyUpo(xml, "prod", pin)).toBeNull();
});

test("download and preview are read-only; confirmed evidence freezes the invoice without any job or sent event", async () => {
  const { id, url, invoice, confirm, verify, request } = await exported(await issue());
  await assertUnsent(url);
  const { ksefNumber, ...input } = request;
  const preview = await c.post(verify, input);
  expect(preview.status).toBe(200);
  expect(preview.body).toMatchObject({ ksefNumber, environment: "test", xmlSha256: sha256Base64(invoice.xml) });
  await assertUnsent(url);
  expect((await c.post(confirm, input)).status).toBe(400);
  const results = await Promise.all([c.post(confirm, request), c.post(confirm, request)]);
  expect(results.map(r => r.status)).toEqual([200, 200]);
  expect(results[0]!.body).toEqual(results[1]!.body);
  const accepted = await detail(url);
  expect(accepted.editable).toBe(false);
  expect(accepted.ksef).toMatchObject({ state: "accepted", ksefNumber, sentAt: "2026-06-01T08:00:00.000Z", acceptedAt: "2026-06-01T08:01:00.000Z" });
  expect(accepted.events.filter((e: any) => e.kind.startsWith("ksef_")).map((e: any) => e.kind)).toEqual(["ksef_accepted"]);
  const k = await detail(`${url}/ksef`);
  expect(k).toMatchObject({ deliveryMethod: "manual", offlineMode: null, job: null, upoAvailable: true, upoSha256: createHash("sha256").update(input.upoXml).digest("hex") });
  expect(k.attempts.map((a: any) => a.outcome)).toEqual(["manual_confirmed"]);
  expect(await detail(`${url}/ksef/upo`)).toBe(input.upoXml);
  expect(await detail(`${url}/ksef/xml`)).toBe(invoice.xml);
  expect((await c.put(`${url}/issued`, { ...fields(), version: request.version })).body.error.code).toBe("invoice_frozen");
  expect((await c.post(`${url}/ksef`)).status).toBe(409);
  expect((await c.post(`${url}/ksef/operator`, { action: "mark_rejected_resend", note: "test" })).status).toBe(409);
  expect((await c.post(confirm, { ...request, ...syntheticUpo(seal, invoice) })).status).toBe(409);
  expect((await c.del(url)).status).toBe(200);
  expect((await c.post(confirm, request)).status).toBe(409);
  expect((await c.post(`${url}/restore`)).status).toBe(200);
  expect((await detail(url)).editable).toBe(false);
  expect(await ctx.db`select j.id from jobs j join ksef_submissions s on j.dedupe_key = 'ksef:' || s.id where s.invoice_id = ${id}`).toHaveLength(0);
});

test("requires the owner, same origin, trusted signature, correct environment, same document and exact bytes", async () => {
  const { request, confirm, invoice, url } = await exported(await issue());
  expect((await new Client(ctx).post(confirm, request)).status).toBe(401);
  expect((await c.req("POST", confirm, request, { origin: "https://elsewhere.test" })).status).toBe(403);
  expect((await c.post(confirm, { ...request, upoXml: undefined })).status).toBe(400);
  expect((await c.post(confirm, { ...request, upoXml: "x".repeat(131073) })).status).toBe(413);
  expect((await c.post(confirm, { ...request, environment: "prod" })).status).toBe(409);
  expect((await c.post(confirm, { ...request, ksefNumber: syntheticUpo(seal, invoice).ksefNumber })).status).toBe(409);
  ctx.config.ksefUpoSignerSha256 = undefined;
  try { expect((await c.post(confirm, request)).status).toBe(503); } finally { ctx.config.ksefUpoSignerSha256 = seal.sha256Fingerprint; }
  const other = generateTestSealCertificate({ nip, organizationName: "Not trusted" });
  for (const proof of [
    { upoXml: invoice.xml },
    { upoXml: request.upoXml.replace(/<ds:Signature [\s\S]*<\/ds:Signature>/, "") },
    { upoXml: request.upoXml.replace("10:01:00", "10:01:12") },
    { upoXml: "<!DOCTYPE Potwierdzenie>" + request.upoXml },
    syntheticUpo(other, invoice),
    syntheticUpo(seal, invoice, { receiver: "Ministerstwo Finansów" }),
    syntheticUpo(seal, invoice, { receiver: "Ministerstwo Finansów - środowisko przedprodukcyjne (TR)" }),
    syntheticUpo(seal, invoice, { duplicate: true }),
    syntheticUpo(seal, { ...invoice, nip: "5265877635" }),
    syntheticUpo(seal, { ...invoice, number: "OTHER" }),
    syntheticUpo(seal, { ...invoice, issueDate: "2026-06-02" }),
    syntheticUpo(seal, { ...invoice, xml: invoice.xml + "\n" }),
  ]) expect((await c.post(confirm, { ...request, ...proof })).status).toBe(422);
  await assertUnsent(url);
});

test("ineligible origins and lifecycle states cannot be confirmed", async () => {
  const { request } = await exported(await issue());
  const draft = await c.post(invoices, fields());
  const imported = await ctx.db.begin(tx => createImportedInvoice(tx, "test", { buyerId, ...dates, number: "IMPORT/1", currency: "PLN", buyerName: "Test", buyerAddress: "Test", netMinor: 100, vatMinor: 23, grossMinor: 123, lines: [], fileSha256: "0".repeat(64) }));
  for (const id of [draft.body.id, imported]) expect((await c.post(`${invoices}/${id}/ksef/manual/confirm`, request)).status).toBe(400);
  expect((await c.post(`${invoices}/${crypto.randomUUID()}/ksef/manual/verify`, request)).status).toBe(404);
});

test("edit between preview and confirmation rejects both the stale version and the old XML with a fresh version", async () => {
  const { request, verify, confirm, url } = await exported(await issue());
  expect((await c.post(verify, request)).status).toBe(200);
  expect((await c.put(`${url}/issued`, { ...fields("130.00"), version: request.version })).status).toBe(200);
  expect((await c.post(confirm, request)).status).toBe(409);
  const current = await detail(url);
  const mismatch = await c.post(confirm, { ...request, version: current.version });
  expect(mismatch.status).toBe(422);
  expect(mismatch.body.error.details.field).toBe("xmlSha256");
  await assertUnsent(url);
});

test("an edit racing confirmation cannot commit together with acceptance of the earlier version", async () => {
  const { url, request, confirm } = await exported(await issue());
  const [manual, edit] = await Promise.all([
    c.post(confirm, request),
    c.put(`${url}/issued`, { ...fields("150.00"), version: request.version }),
  ]);
  expect([[200, 409], [409, 200]]).toContainEqual([manual.status, edit.status]);
  const current = await detail(url);
  expect(current.ksef.state).toBe(edit.status === 200 ? "not_sent" : "accepted");
  expect(current.totals.grossMinor).toBe(edit.status === 200 ? 18450 : 12300);
});

test("concurrent enqueue and confirmation have one winner; a queued submission never becomes manual", async () => {
  const { id, url, request, verify, confirm } = await exported(await issue());
  expect((await c.post(verify, request)).status).toBe(200);
  const [send, manual] = await Promise.all([c.post(`${url}/ksef`), c.post(confirm, request)]);
  expect([[202, 409], [409, 200]]).toContainEqual([send.status, manual.status]);
  const k = await detail(`${url}/ksef`);
  expect(k.deliveryMethod).toBe(send.status === 202 ? "automatic" : "manual");
  expect(k.job?.state ?? null).toBe(send.status === 202 ? "pending" : null);
  expect(await ctx.db`select * from ksef_submissions where invoice_id = ${id}`).toHaveLength(1);
  const queued = await exported(await issue());
  expect((await c.post(`${queued.url}/ksef`)).status).toBe(202);
  expect((await c.post(queued.confirm, queued.request)).body.error.code).toBe("ksef_in_flight");
  expect((await detail(`${queued.url}/ksef`)).state).toBe("queued");
});

async function restorePaused(url: string) {
  // Restoring in another environment only brings back the local invoice. No active send remains.
  ctx.config.ksefEnvironment = "demo";
  try {
    const restored = await c.post(`${url}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.ksef.cancelled).toBe(true);
  } finally { ctx.config.ksefEnvironment = "test"; }
}

test("a restored pre-send cancellation can use the matching UPO without reactivating its job", async () => {
  const { url, invoice, verify, confirm, request } = await exported(await issue());
  const sub = (await c.post(`${url}/ksef`)).body.submissionId;
  expect((await c.del(url)).status).toBe(200);
  expect((await c.post(confirm, request)).status).toBe(409);
  await restorePaused(url);
  expect((await c.post(verify, request)).status).toBe(200);
  expect((await detail(`${url}/ksef`)).cancelledAt).toBeString();
  expect((await c.post(confirm, { ...request, ...syntheticUpo(seal, { ...invoice, xml: invoice.xml + " " }) })).status).toBe(422);
  await ctx.db`update jobs set state = 'running' where dedupe_key = ${"ksef:" + sub}`;
  expect((await c.post(confirm, request)).status).toBe(409);
  await ctx.db`update jobs set state = 'done' where dedupe_key = ${"ksef:" + sub}`;
  expect((await c.post(confirm, request)).status).toBe(200);
  expect(await detail(`${url}/ksef`)).toMatchObject({ submissionId: sub, state: "accepted", deliveryMethod: "manual", cancelledAt: null, job: { state: "done" } });
  expect((await c.post(`${url}/ksef`)).status).toBe(409);
  expect((await detail(url)).editable).toBe(false);
});

test("a visible paused correction blocks a competing delta, unlike a hidden cancellation", async () => {
  const orig = await exported(await issue());
  expect((await c.post(orig.confirm, orig.request)).status).toBe(200);
  const first = await issue(orig.url, "75.00");
  expect((await c.post(`${first.url}/ksef`)).status).toBe(202);
  expect((await c.del(first.url)).status).toBe(200);
  const next = await exported(await issue(orig.url, "60.00"));
  await restorePaused(first.url);
  expect((await c.post(next.confirm, next.request)).status).toBe(409);
  expect((await c.post(`${next.url}/ksef`)).status).toBe(409);
  expect((await c.del(next.url)).status).toBe(200);
  expect((await c.post(`${first.url}/ksef`)).status).toBe(200);
});

test("manual acceptance preserves the explicit np I decision and rejects a different P_18", async () => {
  const buyer = await c.post(`${api}/buyers`, { name: "Test US", countryCode: "US", taxId: "TEST1", addressLine1: "Test 2" });
  const draft = await c.post(invoices, { ...fields(), buyerId: buyer.body.id, buyerAccountsForTax: false,
    lines: [{ ...fields().lines[0], vatRate: "np I" }] });
  expect(draft.status).toBe(201);
  const id = draft.body.id;
  const url = `${invoices}/${id}`;
  const issued = await c.post(`${url}/issue`);
  expect(issued.status).toBe(200);
  const { number, version, environment } = issued.body.invoice;
  const { invoice, confirm, request } = await exported({ id, url, number, version, environment });
  expect(invoice.xml).toContain("<P_18>2</P_18>");
  const other = syntheticUpo(seal, { ...invoice, xml: invoice.xml.replace("<P_18>2", "<P_18>1") });
  expect((await c.post(confirm, { ...request, ...other })).status).toBe(422);
  expect((await c.post(confirm, request)).status).toBe(200);
  expect(await detail(url)).toMatchObject({ buyerAccountsForTax: false, ksef: { state: "accepted", deliveryMethod: "manual" } });
  expect((await c.get(`${url}/ksef/xml`)).body).toBe(invoice.xml);
});

test("the same number cannot be bound to two invoices in one environment", async () => {
  const first = await exported(await issue());
  const second = await exported(await issue());
  const reused = syntheticUpo(seal, second.invoice, { ksefNumber: first.request.ksefNumber });
  const res = await Promise.all([c.post(first.confirm, first.request), c.post(second.confirm, { ...second.request, ...reused })]);
  expect(res.map(r => r.status).sort()).toEqual([200, 409]);
  const retry = res[0]!.status === 409 ? c.post(first.verify, first.request) : c.post(second.verify, { ...second.request, ...reused });
  expect((await retry).status).toBe(409);
});

test("manual confirmation unlocks KOR with the accepted original number, and only the correct next delta", async () => {
  const orig = await exported(await issue());
  const first = await issue(orig.url, "75.00");
  expect((await c.get(`${first.url}/ksef/xml`)).body.error.code).toBe("ksef_original_not_accepted");
  expect((await c.post(orig.confirm, orig.request)).status).toBe(200);
  const kor = await exported(first);
  expect(kor.invoice.xml).toContain(`<NrKSeFFaKorygowanej>${orig.request.ksefNumber}</NrKSeFFaKorygowanej>`);
  const next = await issue(orig.url, "60.00");
  expect((await c.get(`${next.url}/ksef/xml`)).status).toBe(409);
  expect((await c.post(`${next.url}/ksef`)).status).toBe(409);
  const badBase = syntheticUpo(seal, { ...kor.invoice, number: next.number });
  expect((await c.post(`${next.url}/ksef/manual/confirm`, { ...kor.request, ...badBase, version: next.version })).status).toBe(409);
  expect((await c.post(kor.confirm, kor.request)).status).toBe(200);
  expect((await detail(kor.url)).editable).toBe(false);
  const second = await exported(next);
  expect(second.invoice.xml).toContain("<P_13_1>-15.00</P_13_1>");
  expect(second.invoice.xml).toContain(`<NrKSeFFaKorygowanej>${orig.request.ksefNumber}</NrKSeFFaKorygowanej>`);
  expect((await c.post(`${next.url}/ksef`)).status).toBe(202);
});

test("the UPO schema's optional separator is normalized for review, uniqueness and KOR", async () => {
  const first = await exported(await issue());
  const number = first.request.ksefNumber;
  const grouped = number.slice(0, 26) + "-" + number.slice(26);
  const { upoXml } = syntheticUpo(seal, first.invoice, { ksefNumber: grouped });
  const body = { ...first.request, upoXml };
  expect((await c.post(first.verify, body)).body.ksefNumber).toBe(number);
  expect((await c.post(first.confirm, body)).status).toBe(200);
  expect(await detail(`${first.url}/ksef/upo`)).toBe(upoXml);
  const kor = await exported(await issue(first.url, "85.00"));
  expect(kor.invoice.xml).toContain(`<NrKSeFFaKorygowanej>${number}</NrKSeFFaKorygowanej>`);
  const second = await exported(await issue());
  expect((await c.post(second.confirm, { ...second.request, ...syntheticUpo(seal, second.invoice, { ksefNumber: number }) })).status).toBe(409);
});

test("an exact confirmation retry after pin removal only reads already accepted evidence", async () => {
  const { request, confirm } = await exported(await issue());
  const first = await c.post(confirm, request);
  expect(first.status).toBe(200);
  ctx.config.ksefUpoSignerSha256 = undefined;
  try {
    expect((await c.post(confirm, request)).body).toEqual(first.body);
    expect((await c.post(confirm, { ...request, upoXml: request.upoXml + "\n" })).status).toBe(503);
  } finally { ctx.config.ksefUpoSignerSha256 = seal.sha256Fingerprint; }
});

for (const state of ["rejected", "needs_reconciliation"]) {
  test(`only a stopped ${state} job with conclusive failure can be resolved with matching evidence`, async () => {
    const { id, url, confirm, verify, request } = await exported(await issue());
    const sent = await c.post(`${url}/ksef`);
    const sub = sent.body.submissionId;
    await ctx.db`update ksef_submissions set state = ${state}, session_reference = 'old-session', invoice_reference = 'old-ref' where invoice_id = ${id}`;
    await ctx.db`update jobs set state = 'running', locked_at = now() where dedupe_key = ${"ksef:" + sub}`;
    expect((await c.post(confirm, request)).status).toBe(409);
    await ctx.db`update jobs set state = ${state === "rejected" ? "done" : "held"}, locked_at = null where dedupe_key = ${"ksef:" + sub}`;
    if (state === "needs_reconciliation") {
      expect((await c.post(confirm, request)).status).toBe(409);
      await ctx.db`update ksef_submissions set status_code = 440 where id = ${sub}`;
    }
    expect((await c.post(verify, request)).status).toBe(200);
    expect((await detail(`${url}/ksef`)).state).toBe(state);
    expect((await c.post(confirm, request)).status).toBe(200);
    const saved = await detail(`${url}/ksef`);
    expect(saved).toMatchObject({ state: "accepted", submissionId: sub, deliveryMethod: "manual", job: { state: "done" }, invoiceReference: null });
    expect(saved.attempts.at(-1).detail.previous).toMatchObject({ state, sessionReference: "old-session", invoiceReference: "old-ref" });
    expect((await c.post(`${url}/ksef/operator`, { action: "mark_rejected_resend", note: "retry" })).status).toBe(409);
  });
}

test("a hidden accepted correction must be restored before issuing a new delta", async () => {
  const orig = await exported(await issue());
  expect((await c.post(orig.confirm, orig.request)).status).toBe(200);
  const first = await exported(await issue(orig.url, "75.00"));
  expect((await c.post(first.confirm, first.request)).status).toBe(200);
  expect((await c.del(first.url)).status).toBe(200);
  const draft = await c.post(`${orig.url}/corrections`, { ...fields("60.00"), correctionReason: "Rabat" });
  const url = `${invoices}/${draft.body.id}`;
  expect((await c.post(`${url}/issue`)).status).toBe(409);
  expect((await c.post(`${first.url}/restore`)).status).toBe(200);
  expect((await c.post(`${url}/issue`)).status).toBe(200);
  expect((await c.get(`${url}/ksef/xml`)).body).toContain("<P_13_1>-15.00</P_13_1>");
  expect((await c.del(first.url)).status).toBe(409);
});

test("the issue time orders corrections by the locked snapshot, not transaction start", async () => {
  const orig = await exported(await issue());
  expect((await c.post(orig.confirm, orig.request)).status).toBe(200);
  const draft = await c.post(`${orig.url}/corrections`, { ...fields("60.00"), correctionReason: "Rabat" });
  const url = `${invoices}/${draft.body.id}`;
  let pending!: ReturnType<Client["post"]>;
  await ctx.db.begin(async tx => {
    await tx`select id from invoices where id = ${draft.body.id} for update`;
    pending = c.post(`${url}/issue`);
    const until = Date.now() + 3000;
    while (true) {
      const [row] = await ctx.db`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
      if (row) break;
      if (Date.now() > until) throw new Error("issue did not wait for the draft lock");
      await Bun.sleep(10);
    }
    const first = await exported(await issue(orig.url, "75.00"));
    expect((await c.post(first.confirm, first.request)).status).toBe(200);
  });
  expect((await pending).status).toBe(200);
  expect((await c.get(`${url}/ksef/xml`)).status).toBe(200);
});


test("the signed receiver distinguishes demo and production even with the same test key", async () => {
  const { invoice } = await exported(await issue());
  for (const [environment, receiver] of [["demo", "Ministerstwo Finansów - środowisko przedprodukcyjne (TR)"], ["prod", "Ministerstwo Finansów"]] as const) {
    const proof = syntheticUpo(seal, invoice, { receiver });
    expect((await verifyUpo(proof.upoXml, environment, seal.sha256Fingerprint))?.ksefNumber).toBe(proof.ksefNumber);
    expect(await verifyUpo(proof.upoXml, environment === "demo" ? "prod" : "demo", seal.sha256Fingerprint)).toBeNull();
  }
});

test("manual confirmation and requeue after rejection cannot both win", async () => {
  const { id, url, confirm, request } = await exported(await issue());
  const sub = (await c.post(`${url}/ksef`)).body.submissionId;
  await ctx.db`update ksef_submissions set state = 'rejected' where invoice_id = ${id}`;
  await ctx.db`update jobs set state = 'done' where dedupe_key = ${"ksef:" + sub}`;
  const [manual, resend] = await Promise.all([
    c.post(confirm, request),
    c.post(`${url}/ksef/operator`, { action: "mark_rejected_resend", note: "Synthetic retry" }),
  ]);
  expect([manual.status, resend.status].sort()).toEqual([200, 409]);
  const k = await detail(`${url}/ksef`);
  expect([k.state, k.job.state, k.deliveryMethod]).toEqual(manual.status === 200 ? ["accepted", "done", "manual"] : ["queued", "pending", "automatic"]);
});
