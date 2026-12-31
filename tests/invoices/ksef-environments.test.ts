import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";

const api = "/api/v1/invoicing";
const invoices = `${api}/invoices`;
let ctx: TestCtx;
let c: Client;
let buyerId: string;

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  const seller = { name: "Synthetic seller", nip: generateSyntheticNip(), addressLine1: "Test 1", vatStatus: "vat" };
  expect((await c.put(`${api}/seller`, seller)).status).toBe(200);
  const buyer = await c.post(`${api}/buyers`, { name: "Synthetic buyer", nip: generateSyntheticNip(), addressLine1: "Test 2" });
  expect(buyer.status).toBe(201);
  buyerId = buyer.body.id;
});
afterAll(() => ctx.close());

const draftInput = () => ({
  buyerId, issueDate: "2026-06-01", saleDate: "2026-06-01", dueDate: "2026-06-15",
  lines: [{ name: "Service", unit: "h", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }],
});

async function issue() {
  const draft = await c.post(invoices, draftInput());
  expect(draft.status).toBe(201);
  expect((await c.post(`${invoices}/${draft.body.id}/issue`)).status).toBe(200);
  return draft.body.id as string;
}

async function get(path: string) {
  const response = await c.get(path);
  expect(response.status).toBe(200);
  return response.body;
}

test("switching TEST to PROD to DEMO and back preserves delivery evidence, jobs and one receivable per invoice", async () => {
  const accepted = await issue(), inFlight = await issue(), paused = await issue(), unsent = await issue();
  const upo = "<UPO>synthetic TEST receipt</UPO>";
  const acceptedAt = "2026-06-01T08:01:00.000Z";
  // The paused row deliberately disagrees with its invoice: the submission owns its environment.
  await ctx.db`insert into ksef_submissions (invoice_id, environment, state, schema_code, xml, xml_sha256_b64,
      session_reference, invoice_reference, ksef_number, accepted_at, upo_xml, cancelled_at) values
    (${accepted}, 'test', 'accepted', 'FA (3)', '<A/>', 'a', 'S1', 'I1', 'K-1', ${acceptedAt}, ${upo}, null),
    (${inFlight}, 'test', 'submitted', 'FA (3)', '<B/>', 'b', 'S2', 'I2', null, null, null, null),
    (${paused}, 'demo', 'queued', 'FA (3)', '<C/>', 'c', null, null, null, null, null, now())`;
  await ctx.db`insert into jobs (queue, payload, dedupe_key, state)
    select 'ksef', jsonb_build_object('submissionId', id), 'ksef:' || id,
      case when state = 'submitted' then 'pending' else 'done' end from ksef_submissions`;
  const snapshot = () => ctx.db`select
    (select jsonb_agg(s order by s.id) from ksef_submissions s) as submissions,
    (select jsonb_agg(j order by j.id) from jobs j) as jobs,
    (select count(*) from ksef_attempts) as attempts`;
  const before = await snapshot();
  const cases = [
    [accepted, "accepted", "test", false], [inFlight, "submitted", "test", false],
    [paused, "queued", "demo", true], [unsent, "not_sent", null, false],
  ] as const;
  for (const active of ["test", "prod", "demo", "test"] as const) {
    ctx.config.ksefEnvironment = active;
    expect((await get(`${api}/seller`)).environment).toBe(active);
    const list = await get(invoices);
    expect(list.invoices).toHaveLength(cases.length);
    expect(list.openReceivables).toMatchObject({ count: cases.length, remainingMinor: cases.length * 12_300 });
    for (const [id, state, environment, cancelled] of cases) {
      const row = list.invoices.find((i: { id: string }) => i.id === id);
      expect(row).toMatchObject({ environment: "test", ksefState: state, ksefEnvironment: environment, ksefCancelled: cancelled, remainingMinor: 12_300 });
      const url = `${invoices}/${id}`;
      const detail = await get(url);
      expect(detail).toMatchObject({ activeKsefEnvironment: active, environment: "test", ksef: { state, environment, cancelled, held: false } });
      const delivery = await get(`${url}/ksef`);
      if (id === unsent) expect(delivery).toEqual({ state: "not_sent" });
      else expect(delivery).toMatchObject({ state, environment });
      if (id === accepted) {
        const evidence = { ksefNumber: "K-1", acceptedAt, upoAvailable: true };
        expect(detail.ksef).toMatchObject(evidence);
        expect(delivery).toMatchObject(evidence);
        expect(await get(`${url}/ksef/upo`)).toBe(upo);
      }
      if (id === inFlight) expect(delivery).toMatchObject({ sessionReference: "S2", invoiceReference: "I2", job: { state: "pending" } });
      if (id === paused) expect(delivery).toMatchObject({ cancelledAt: expect.any(String), job: { state: "done" } });
    }
    if (active !== "test") {
      expect((await c.post(`${invoices}/${accepted}/duplicate`)).status).toBe(403);
      expect((await c.post(`${invoices}/${accepted}/ksef`)).status).toBe(403);
    }
    expect(list.activeKsefEnvironment).toBe(active);
    expect(await snapshot()).toEqual(before);
  }

  // Manual preparation stops at a fresh draft. This is not a promotion or a second issue.
  ctx.config.ksefEnvironment = "prod";
  const draft = await c.post(invoices, draftInput());
  expect(draft.status).toBe(201);
  expect(draft.body).toMatchObject({ status: "draft", environment: "prod", number: null, settlement: null,
    ksef: { state: "not_sent", environment: null, ksefNumber: null, upoAvailable: false } });
  expect(await get(`${invoices}/${draft.body.id}`)).toMatchObject({ status: "draft", environment: "prod", activeKsefEnvironment: "prod" });
  expect((await get(invoices)).openReceivables).toMatchObject({ count: 4, remainingMinor: 49_200 });
  expect(await snapshot()).toEqual(before);
});

test("the invoice cursor is exclusive and fails visibly if the draft disappears", async () => {
  const older = await c.post(invoices, draftInput());
  const cursor = await c.post(invoices, draftInput());
  const newer = await c.post(invoices, draftInput());
  const url = `${invoices}?before=${cursor.body.id}`;
  const page = await get(url);
  expect(page.invoices[0].id).toBe(older.body.id);
  expect(page.invoices.map((i: { id: string }) => i.id)).not.toContain(newer.body.id);
  expect(page.nextBefore).toBeNull();
  expect(page).not.toHaveProperty("openReceivables");
  expect((await c.get(`${invoices}?before=invalid`)).status).toBe(400);
  expect((await c.del(`${invoices}/${cursor.body.id}`)).status).toBe(200);
  expect((await c.get(url)).status).toBe(400);
  for (const draft of [older, newer]) expect((await c.del(`${invoices}/${draft.body.id}`)).status).toBe(200);
});
