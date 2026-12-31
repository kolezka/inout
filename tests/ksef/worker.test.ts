// KSeF delivery through the worker against a scripted fake gateway. Live TEST evidence is in docs/ksef/README.md.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import type { InvoiceStatus, KsefClient, OnlineSession } from "../../integrations/ksef/client.ts";
import { KsefError } from "../../integrations/ksef/client.ts";
import { generateTestSealCertificate } from "../../integrations/ksef/selfsigned.ts";
import { workerCredentials } from "../../apps/worker/src/ksef-credentials.ts";
import { createGateway } from "../../apps/worker/src/ksef.ts";
import { runOnce, type KsefGateway } from "../../apps/worker/src/ksef-process.ts";

const UPO_TEMPLATE = readFileSync(new URL("../../integrations/ksef/fixtures/upo-invoice-test.xml", import.meta.url), "utf8");
const FIXTURE_KSEF = "9134338650-20261128-7D28BC400001-AE";
const FIXTURE_HASH = "XqlOOjkOYowZZJTmK5qGz9eZXjPa0tkHzlmRdW+LctM=";

const fakeKsefNumber = (n: number) => `9134338650-20260601-${n.toString(16).toUpperCase().padStart(12, "0")}-AB`;
const ke = (kind: any, message: string, status?: number) => new KsefError({ kind, operation: "fake", message, status });

let ctx: TestCtx;
let c: Client;
let buyerId: string;

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca Testowy", nip: "9256116092", addressLine1: "ul. Testowa 1, 00-001 Warszawa", vatStatus: "vat" });
  buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Nabywca Testowy", nip: "5265877635", addressLine1: "ul. Przykładowa 2" })).body.id;
});
afterAll(() => ctx.close());

const service = { name: "Usługa", unit: "szt.", quantity: "2", unitNetPrice: "100.00", vatRate: "23" };

async function issuedInvoice(lines = [service]) {
  const d = await c.post("/api/v1/invoicing/invoices", {
    buyerId,
    issueDate: "2026-06-01",
    saleDate: "2026-06-01",
    dueDate: "2026-06-15",
    lines,
  });
  await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
  return d.body.id as string;
}

/** Scripted remote KSeF. It records what actually reached it. */
let remoteNumber = 0;
class FakeKsef implements KsefGateway {
  environment: "test" | "demo" = "test";
  readonly nip = "9256116092";
  received: { sessionRef: string; invoiceRef: string; xml: string; offlineMode?: boolean; hash: string; ksefNumber: string; code: number }[] = [];
  sessions = 0;
  opts: { failOpen?: number; sendMode?: "ok" | "reject" | "timeout_after_accept" | "timeout_before_accept"; statusCode?: number; pending?: number; upoFails?: number; findFails?: number } = {};
  private n = 0;

  async openSession() {
    if (this.opts.failOpen && this.opts.failOpen-- > 0) throw ke("server", "unavailable", 503);
    return { sessionRef: `S-${++this.sessions}` };
  }
  async send(session: { sessionRef: string }, xml: string, offlineMode?: boolean) {
    const { sha256Base64 } = await import("../../integrations/ksef/fa3.ts");
    const hash = sha256Base64(xml);
    const mode = this.opts.sendMode ?? "ok";
    if (mode === "reject") throw ke("rejected", "Invalid XML", 400);
    if (mode === "timeout_before_accept") throw ke("timeout", "timeout");
    const entry = { sessionRef: session.sessionRef, invoiceRef: `I-${++this.n}`, xml, offlineMode, hash, ksefNumber: fakeKsefNumber(++remoteNumber), code: this.opts.statusCode ?? 200 };
    if (this.received.some((r) => r.hash === hash && r.code === 200)) entry.code = 440;
    this.received.push(entry);
    if (mode === "timeout_after_accept") throw ke("timeout", "timeout");
    return { invoiceRef: entry.invoiceRef, hashB64: hash };
  }
  private st(e: (typeof this.received)[number]): InvoiceStatus {
    if (this.opts.pending && this.opts.pending-- > 0) return { ordinalNumber: 1, referenceNumber: e.invoiceRef, invoiceHash: e.hash, invoicingDate: "", status: { code: 150, description: "processing" } };
    return {
      ordinalNumber: 1,
      referenceNumber: e.invoiceRef,
      invoiceHash: e.hash,
      invoicingDate: "",
      ksefNumber: e.code === 200 ? e.ksefNumber : undefined,
      acquisitionDate: "2026-06-01T10:00:00Z",
      status: { code: e.code, description: e.code === 200 ? "Sukces" : e.code === 440 ? "Duplikat faktury" : "Błąd weryfikacji semantyki", details: e.code === 450 ? ["Nieprawidłowy NIP"] : undefined },
    } as InvoiceStatus;
  }
  async status(_s: string, invoiceRef: string) {
    return this.st(this.received.find((r) => r.invoiceRef === invoiceRef)!);
  }
  async findByHash(sessionRef: string, hash: string) {
    if (this.opts.findFails && this.opts.findFails-- > 0) throw ke("timeout", "timeout");
    const e = this.received.find((r) => r.sessionRef === sessionRef && r.hash === hash);
    return e ? this.st(e) : null;
  }
  async close() {}
  async upo(_s: string, ksefNumber: string) {
    if (this.opts.upoFails && this.opts.upoFails-- > 0) throw ke("server", "UPO not ready", 404);
    const e = this.received.find((r) => r.ksefNumber === ksefNumber)!;
    return UPO_TEMPLATE.replaceAll(FIXTURE_KSEF, e.ksefNumber).replaceAll(FIXTURE_HASH, e.hash);
  }
}

/** Run the worker until no job is due; scheduled delays are collapsed so tests stay fast. */
async function drain(gw: KsefGateway, max = 60) {
  for (let i = 0; i < max; i++) {
    await ctx.db`update jobs set run_at = now() where state = 'pending'`;
    if (!(await runOnce(ctx.db, gw, "test"))) return i;
  }
  return max;
}
const detail = async (id: string) => (await c.get(`/api/v1/invoicing/invoices/${id}/ksef`)).body;
const send = (id: string) => c.post(`/api/v1/invoicing/invoices/${id}/ksef`, {});
async function ksefEvents(id: string) {
  const ev = (await c.get(`/api/v1/invoicing/invoices/${id}`)).body.events;
  expect(ev).toBeArray();
  return (ev as { kind: string; source: string }[]).filter((e) => e.kind.startsWith("ksef_")).map((e) => `${e.kind}:${e.source}`);
}

describe("KSeF delivery", () => {
  test("happy path: accepted with KSeF number and a matching UPO; stored XML is what was sent", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    expect((await send(id)).status).toBe(202);
    await drain(gw);
    const d = await detail(id);
    expect(d.state).toBe("accepted");
    expect(d.ksefNumber).toBe(fakeKsefNumber(1));
    expect(d.upoAvailable).toBe(true);
    const [sub] = await ctx.db`select xml, xml_sha256_b64 from ksef_submissions where invoice_id = ${id}`;
    expect(gw.received[0]!.xml).toBe(sub.xml);
    expect(gw.received[0]!.hash).toBe(sub.xml_sha256_b64);
    const upo = await c.get(`/api/v1/invoicing/invoices/${id}/ksef/upo`);
    expect(upo.status).toBe(200);
    expect(String(upo.body)).toContain(fakeKsefNumber(1));
    expect(await ksefEvents(id)).toEqual(["ksef_accepted:worker", "ksef_sent:web"]);
  });

  test("a number already linked elsewhere stops automatic acceptance immediately", async () => {
    const previous = await issuedInvoice();
    await send(previous);
    await drain(new FakeKsef());
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    await send(id);
    await runOnce(ctx.db, gw);
    gw.received[0]!.ksefNumber = (await detail(previous)).ksefNumber;
    await ctx.db`update jobs set run_at = now() where state = 'pending'`;
    await runOnce(ctx.db, gw);
    const result = await detail(id);
    expect(result).toMatchObject({ state: "needs_reconciliation", job: { state: "held" } });
    expect(await ksefEvents(id)).toEqual(["ksef_sent:web"]);
  });

  test("a worker configured for another environment never opens a session", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    gw.environment = "demo";
    await send(id);
    await runOnce(ctx.db, gw);
    expect(gw.sessions).toBe(0);
    expect(await detail(id)).toMatchObject({ state: "queued", job: { state: "pending", attempts: 0 } });
    gw.environment = "test";
    await drain(gw);
    expect((await detail(id)).state).toBe("accepted");
  });

  test("a success status for different XML is held, not accepted", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    await send(id);
    await runOnce(ctx.db, gw);
    gw.received[0]!.hash = "different";
    await drain(gw);
    expect((await detail(id)).state).toBe("needs_reconciliation");
    expect(await ksefEvents(id)).toEqual(["ksef_sent:web"]);
  });

  test("repeated presses create one submission and one remote send", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    const res = await Promise.all([send(id), send(id), send(id), send(id)]);
    expect(res.filter((r) => r.status === 202)).toHaveLength(1);
    expect(new Set(res.map((r) => r.body.submissionId)).size).toBe(1);
    await drain(gw);
    expect(gw.received).toHaveLength(1);
    expect((await send(id)).status).toBe(200);
    await drain(gw);
    expect(gw.received).toHaveLength(1);
  });

  test("invalid XML / definite rejection ends as rejected without retry loops", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    gw.opts.sendMode = "reject";
    await send(id);
    await drain(gw);
    const d = await detail(id);
    expect(d.state).toBe("rejected");
    expect(d.job.state).toBe("done");
    expect(await ksefEvents(id)).toEqual(["ksef_rejected:worker", "ksef_sent:web"]);
  });

  test("semantic rejection after acceptance of the request is stored with its reason", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    gw.opts.statusCode = 450;
    await send(id);
    await drain(gw);
    const d = await detail(id);
    expect(d.state).toBe("rejected");
    expect(d.statusCode).toBe(450);
    expect(d.statusDescription).toContain("Nieprawidłowy NIP");
    expect(await ksefEvents(id)).toEqual(["ksef_rejected:worker", "ksef_sent:web"]);
  });

  test("timeout after the remote accepted: reconciled by hash, never sent twice", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    gw.opts.sendMode = "timeout_after_accept";
    await send(id);
    await drain(gw);
    const d = await detail(id);
    expect(gw.received).toHaveLength(1);
    expect(d.state).toBe("accepted");
    expect(d.attempts.some((a: any) => a.kind === "reconcile" && a.outcome === "found_by_hash")).toBe(true);
  });

  test("timeout when nothing arrived: held for the operator, no blind resend", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    gw.opts.sendMode = "timeout_before_accept";
    await send(id);
    await drain(gw);
    const d = await detail(id);
    expect(gw.received).toHaveLength(0);
    expect(d.state).toBe("needs_reconciliation");
    expect(d.job.state).toBe("held");

    // Operator confirms nothing reached KSeF and allows one resend.
    gw.opts.sendMode = "ok";
    const op = await c.post(`/api/v1/invoicing/invoices/${id}/ksef/operator`, { action: "mark_rejected_resend", note: "Sprawdzone w KSeF, brak faktury" });
    expect(op.status).toBe(200);
    await drain(gw);
    expect(gw.received).toHaveLength(1);
    expect((await detail(id)).state).toBe("accepted");
  });

  test("worker crash between session open and send: restart reconciles instead of resending", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    await send(id);
    // Simulate: session persisted, invoice actually sent, then the process died before saving the invoice reference.
    const [sub] = await ctx.db`select id, xml from ksef_submissions where invoice_id = ${id}`;
    const s = await gw.openSession();
    await gw.send(s, sub.xml);
    await ctx.db`update ksef_submissions set session_reference = ${s.sessionRef} where id = ${sub.id}`;
    await ctx.db`update jobs set state = 'running', locked_at = now() - interval '10 minutes', locked_by = 'dead' where dedupe_key = ${"ksef:" + sub.id}`;
    await drain(gw);
    expect(gw.received).toHaveLength(1);
    expect((await detail(id)).state).toBe("accepted");
  });

  test("a submitted invoice survives restarts from seal to token and back without another send", async () => {
    const remote = new FakeKsef();
    remote.opts.pending = 1;
    const { nip } = remote;
    const seal = { nip, ...generateTestSealCertificate({ nip, organizationName: "Synthetic" }) };
    const token = workerCredentials({ KSEF_CREDENTIALS_ENV: "test", KSEF_NIP: nip, KSEF_TOKEN: "synthetic-token" })!;
    const auth: string[] = [];
    const client = {
      environment: "test",
      authenticateXades: async () => { auth.push("xades"); },
      authenticateWithKsefToken: async (value: string, context: string) => { auth.push(`${value}:${context}`); },
      waitForAuth: async () => {},
      redeemToken: async () => ({ accessToken: { token: "local", validUntil: new Date(Date.now() + 3600000).toISOString() } }),
      getPublicKeys: async () => [],
      openOnlineSession: async () => ({ referenceNumber: (await remote.openSession()).sessionRef }),
      sendInvoice: async (_access: string, session: OnlineSession, xml: string) => {
        const sent = await remote.send({ sessionRef: session.referenceNumber }, xml);
        return { invoiceReferenceNumber: sent.invoiceRef, invoiceHashB64: sent.hashB64 };
      },
      getInvoiceStatus: (_access: string, session: string, ref: string) => remote.status(session, ref),
      closeSession: async () => {},
      getUpo: (_access: string, session: string, number: string) => remote.upo(session, number),
    } as unknown as KsefClient;

    const id = await issuedInvoice();
    await send(id);
    expect(await runOnce(ctx.db, createGateway(client, seal))).toBe(true);
    expect((await detail(id)).state).toBe("submitted");
    await ctx.db`update jobs set run_at = now() where state = 'pending'`;
    expect(await runOnce(ctx.db, createGateway({ ...client, environment: "demo" }, { ...token, environment: "demo" }))).toBe(false);
    expect(await runOnce(ctx.db, createGateway(client, { ...token, nip: "5265877635" }))).toBe(false);
    expect(await runOnce(ctx.db, createGateway(client, token))).toBe(true);
    expect((await detail(id)).attempts.at(-1)).toMatchObject({ kind: "status", outcome: "pending" });

    await drain(createGateway(client, seal));
    expect(await detail(id)).toMatchObject({ state: "accepted", upoAvailable: true, job: { state: "done" } });
    expect(auth).toEqual(["xades", `synthetic-token:${nip}`, "xades"]);
    expect(remote.received).toHaveLength(1);
  });

  test("expired or unavailable session on open is retried safely", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    gw.opts.failOpen = 2;
    await send(id);
    await drain(gw);
    expect(gw.received).toHaveLength(1);
    expect((await detail(id)).state).toBe("accepted");
  });

  for (const phase of ["queued", "reconcile", "submitted", "accepted"] as const) {
    test(`a failed token login while ${phase} preserves the delivery budget and resumes without resending`, async () => {
      const id = await issuedInvoice();
      const remote = new FakeKsef();
      if (phase === "reconcile") remote.opts.sendMode = "timeout_after_accept";
      await send(id);
      if (phase !== "queued") await drain(remote, phase === "accepted" ? 2 : 1);
      const before = await detail(id);
      const attempts = phase === "queued" ? 0 : phase === "reconcile" ? 5 : 39;
      await ctx.db`update jobs set attempts = ${attempts} where dedupe_key = ${"ksef:" + before.submissionId}`;
      const broken = createGateway({
        environment: "test",
        authenticateWithKsefToken: async () => { throw ke("unauthorized", "do-not-store", 401); },
      } as unknown as KsefClient, { nip: remote.nip, environment: "test", ksefToken: "synthetic" });
      await drain(broken, 1);
      const paused = await detail(id);
      await drain(remote);
      expect(paused.job).toMatchObject({ state: "pending", attempts, sellerBlockedAt: null, lastError: "KSeF authentication failed" });
      expect(paused.state).toBe(before.state);
      expect(JSON.stringify(paused)).not.toContain("do-not-store");
      expect(await detail(id)).toMatchObject({ state: "accepted", upoAvailable: true, job: { state: "done" } });
      expect(remote.received).toHaveLength(1);
    });
  }

  test("a token login rate limit delays all jobs on this gateway, not just the first one", async () => {
    const remote = new FakeKsef();
    const ids = [await issuedInvoice(), await issuedInvoice()];
    for (const id of ids) await send(id);
    let logins = 0;
    const limited = createGateway({
      environment: "test",
      authenticateWithKsefToken: async () => {
        logins++;
        throw new KsefError({ kind: "rate_limited", status: 429, retryAfterSec: 600, operation: "auth", message: "synthetic" });
      },
    } as unknown as KsefClient, { nip: remote.nip, environment: "test", ksefToken: "synthetic" });
    const start = Date.now();
    await runOnce(ctx.db, limited);
    await runOnce(ctx.db, limited);
    const jobs = await Promise.all(ids.map(detail));
    await drain(remote);
    expect(logins).toBe(1);
    for (const { job } of jobs) expect(Date.parse(job.runAt) - start).toBeGreaterThanOrEqual(599_000);
    expect(remote.received).toHaveLength(2);
  });

  test("slow processing and late UPO are waited for", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    gw.opts.pending = 3;
    gw.opts.upoFails = 2;
    await send(id);
    await drain(gw);
    const d = await detail(id);
    expect(d.state).toBe("accepted");
    expect(d.upoAvailable).toBe(true);
  });

  test("duplicate reported by KSeF goes to the operator, not to rejected", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    await send(id);
    const [sub] = await ctx.db`select xml from ksef_submissions where invoice_id = ${id}`;
    // Someone already delivered this exact XML.
    gw.received.push({ sessionRef: "S-x", invoiceRef: "I-x", xml: sub.xml, hash: (await import("../../integrations/ksef/fa3.ts")).sha256Base64(sub.xml), ksefNumber: "KSEF-x", code: 200 });
    await drain(gw);
    expect((await detail(id)).state).toBe("needs_reconciliation");
  });

  test("a later correction cannot export a delta based on an unaccepted correction", async () => {
    const id = await issuedInvoice();
    const gw = new FakeKsef();
    await send(id);
    await drain(gw);
    const invoices = "/api/v1/invoicing/invoices";
    async function correct(price: string) {
      const k = await c.post(`${invoices}/${id}/corrections`, {
        buyerId, issueDate: "2026-06-02", saleDate: "2026-06-01", dueDate: "2026-06-15", correctionReason: "Rabat",
        lines: [{ ...service, quantity: "1", unitNetPrice: price }],
      });
      expect((await c.post(`${invoices}/${k.body.id}/issue`, {})).status).toBe(200);
      return k.body.id;
    }
    const first = await correct("100.00");
    const second = await correct("75.00");
    const download = `${invoices}/${second}/ksef/xml`;
    expect((await c.get(download)).status).toBe(409);
    expect((await send(second)).status).toBe(409);
    await send(first);
    expect((await c.get(download)).status).toBe(409);
    await drain(gw);
    const xml = await c.get(download);
    expect(xml.status).toBe(200);
    expect(xml.body).toContain("<P_13_1>-25.00</P_13_1>");
  });

  test("a legacy queued KOR with an unsettled base never reaches a session", async () => {
    const gw = new FakeKsef();
    const id = await issuedInvoice();
    await send(id);
    await drain(gw);
    const previous = gw.sessions;
    const api = "/api/v1/invoicing/invoices";
    let last;
    for (const price of ["75.00", "60.00"]) {
      const k = await c.post(`${api}/${id}/corrections`, {
        buyerId, issueDate: "2026-06-02", saleDate: "2026-06-01", dueDate: "2026-06-15", correctionReason: "Rabat",
        lines: [{ ...service, quantity: "1", unitNetPrice: price }],
      });
      last = k.body.id;
      expect((await c.post(`${api}/${last}/issue`)).status).toBe(200);
    }
    const [sub] = await ctx.db`insert into ksef_submissions (invoice_id, environment, schema_code, xml, xml_sha256_b64)
      values (${last}, 'test', 'FA (3) 1-0E', '<legacy/>', 'old') returning id`;
    await ctx.db`insert into jobs (queue, payload, dedupe_key, seller_blocked_at) values ('ksef', ${{ submissionId: sub.id }}, ${"ksef:" + sub.id}, now())`;
    expect(await runOnce(ctx.db, gw)).toBe(true);
    const opened = gw.sessions - previous;
    const status = await detail(last);
    await ctx.db`update jobs set state = 'done' where dedupe_key = ${"ksef:" + sub.id}`;
    expect(opened).toBe(0);
    expect(status.job.lastError).toContain("correction");
    expect(status.job.sellerBlockedAt).toBeNull();
  });

  test("correction waits for the original, then goes out as KOR referencing its KSeF number", async () => {
    const unchanged = { ...service, name: "Druga usługa", vatRate: "8" };
    const id = await issuedInvoice([service, unchanged]);
    const k = await c.post(`/api/v1/invoicing/invoices/${id}/corrections`, {
      buyerId,
      issueDate: "2026-06-02",
      saleDate: "2026-06-01",
      dueDate: "2026-06-15",
      correctionReason: "Rabat",
      lines: [{ ...service, quantity: "1" }, unchanged],
    });
    await c.post(`/api/v1/invoicing/invoices/${k.body.id}/issue`, {});
    const download = `/api/v1/invoicing/invoices/${k.body.id}/ksef/xml`;
    expect((await c.get(download)).body.error.code).toBe("ksef_original_not_accepted");
    const early = await send(k.body.id);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe("ksef_original_not_accepted");

    const gw = new FakeKsef();
    await send(id);
    await drain(gw);
    const orig = await detail(id);
    expect(orig.state).toBe("accepted");

    const exported = await c.get(download);
    expect(exported.status).toBe(200);
    expect((await send(k.body.id)).status).toBe(202);
    await drain(gw);
    expect((await detail(k.body.id)).state).toBe("accepted");
    const xml = gw.received.at(-1)!.xml;
    expect(exported.body).toBe(xml);
    expect(xml).toContain("<RodzajFaktury>KOR</RodzajFaktury><PrzyczynaKorekty>Rabat</PrzyczynaKorekty>");
    expect(xml).toContain(`<NrKSeFFaKorygowanej>${orig.ksefNumber}</NrKSeFFaKorygowanej>`);
    expect(xml).toContain("<P_13_1>-100.00</P_13_1><P_14_1>-23.00</P_14_1><P_13_2>0.00</P_13_2><P_14_2>0.00</P_14_2><P_15>-123.00</P_15>");
    const { validateFa3 } = await import("../../integrations/ksef/validate.ts");
    const v = await validateFa3(xml);
    expect(v.errors).toEqual([]);
  });
});

describe("KSeF offline mode", () => {
  for (const [label, body, offlineMode] of [
    ["no body", undefined, false],
    ["empty object", {}, false],
    ["explicit online", { offlineMode: false }, false],
    ["explicit offline", { offlineMode: true }, true],
  ] as const) {
    test(`${label}: the first mode and original XML survive replays and a worker retry`, async () => {
      const id = await issuedInvoice();
      const path = `/api/v1/invoicing/invoices/${id}/ksef`;
      const xml = await c.get(`${path}/xml`);
      expect(xml.status).toBe(200);
      // Client.post substitutes {} for a missing body.
      const first = await c.req(body && "offlineMode" in body ? "PUT" : "POST", path, body);
      expect(first.status).toBe(202);
      const queued = await detail(id);
      // A worker from before the upgrade must not claim an offline request as online.
      const legacy = await ctx.db`select id from jobs where queue = 'ksef' and dedupe_key = ${"ksef:" + first.body.submissionId}`;
      expect(legacy).toHaveLength(offlineMode ? 0 : 1);
      for (const replay of [{ offlineMode }, {}, undefined]) {
        expect(await c.req("POST", path, replay)).toMatchObject({ status: 200, body: { submissionId: first.body.submissionId } });
      }
      expect(await c.put(path, { offlineMode })).toMatchObject({ status: 200, body: { submissionId: first.body.submissionId } });
      const conflict = await c.put(path, { offlineMode: !offlineMode });
      const unavailable = new FakeKsef();
      unavailable.opts.failOpen = 1;
      await runOnce(ctx.db, unavailable);
      const retry = await detail(id);
      const restarted = new FakeKsef();
      await drain(restarted);

      expect(queued).toMatchObject({ state: "queued", offlineMode });
      expect(conflict.status).toBe(409);
      expect(retry.attempts.at(-1)).toMatchObject({ outcome: "session_failed" });
      expect(restarted.received).toHaveLength(1);
      expect(restarted.received[0]).toMatchObject({ offlineMode, xml: xml.body });
      expect(await detail(id)).toMatchObject({ state: "accepted", offlineMode, submissionId: first.body.submissionId });
      const [saved] = await ctx.db`select offline_mode, xml from ksef_submissions where invoice_id = ${id}`;
      expect(saved).toMatchObject({ offline_mode: offlineMode, xml: xml.body });
    });
  }

  test("concurrent contradictory modes send only the winning request", async () => {
    const id = await issuedInvoice();
    const path = `/api/v1/invoicing/invoices/${id}/ksef`;
    const [online, offline] = await Promise.all([c.put(path, { offlineMode: false }), c.put(path, { offlineMode: true })]);
    const gw = new FakeKsef();
    await drain(gw);
    expect([online.status, offline.status].sort()).toEqual([202, 409]);
    const offlineMode = offline.status === 202;
    expect(gw.received).toHaveLength(1);
    expect(gw.received[0]!.offlineMode).toBe(offlineMode);
    expect(await detail(id)).toMatchObject({ offlineMode, submissionId: (offlineMode ? offline : online).body.submissionId });
  });

  test("invalid modes and unknown fields do not enqueue a submission", async () => {
    const id = await issuedInvoice();
    const path = `/api/v1/invoicing/invoices/${id}/ksef`;
    for (const body of ['{"offlineMode":', new Uint8Array([0xef, 0xbb, 0xbf])]) {
      const malformed = await ctx.app.fetch(new Request(`${c.origin}${path}`, {
        method: "POST", headers: { origin: c.origin!, cookie: c.cookie, "content-type": "application/json" }, body,
      }));
      expect(malformed.status).toBe(400);
    }
    expect((await c.put(path)).status).toBe(400);
    expect((await c.put(path, {})).status).toBe(400);
    for (const body of [{ offlineMode: "false" }, { offlineMode: 1 }, { offlineMode: null }, { offlineMode: true, extra: true }]) {
      expect((await c.post(path, body)).status).toBe(400);
      expect((await c.put(path, body)).status).toBe(400);
    }
    expect((await detail(id)).state).toBe("not_sent");
    expect(await ksefEvents(id)).toEqual([]);
  });
});
