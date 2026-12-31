// Deleting a queued, unsent invoice against the worker picking up the same submission.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { sha256Base64 } from "../../integrations/ksef/fa3.ts";
import { runOnce, type KsefGateway } from "../../apps/worker/src/ksef-process.ts";

let ctx: TestCtx;
let c: Client;
let buyerId: string;
const sellerNip = generateSyntheticNip();

const API = "/api/v1/invoicing/invoices";
const body = () => ({ buyerId, issueDate: "2026-06-01", saleDate: "2026-06-01", dueDate: "2026-06-15", paymentMethod: "transfer", lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }] });

/** Records what reached KSeF; hooks run inside the worker step, between its reads and writes. */
class HookedKsef implements KsefGateway {
  readonly environment = "test";
  readonly nip = sellerNip;
  opened = 0;
  sent: string[] = [];
  onOpen: () => Promise<void> = async () => {};
  onSend: () => Promise<void> = async () => {};
  async openSession() {
    this.opened++;
    await this.onOpen();
    return { sessionRef: `S-${this.opened}` };
  }
  async send(_s: { sessionRef: string }, xml: string) {
    await this.onSend();
    this.sent.push(xml);
    return { invoiceRef: `I-${this.sent.length}`, hashB64: sha256Base64(xml) };
  }
  async status(): Promise<any> {
    throw new Error("not used");
  }
  async findByHash() {
    return null;
  }
  async close() {}
  async upo(): Promise<string> {
    throw new Error("not used");
  }
}

/** An issued invoice queued for KSeF, with every other job out of the worker's way. */
async function queued() {
  const d = await c.post(API, body());
  await c.post(`${API}/${d.body.id}/issue`, {});
  expect((await c.post(`${API}/${d.body.id}/ksef`)).status).toBe(202);
  const [sub] = await ctx.db`select id from ksef_submissions where invoice_id = ${d.body.id}`;
  await ctx.db`update jobs set state = 'done' where dedupe_key <> ${"ksef:" + sub.id}`;
  return { id: d.body.id as string, subId: sub.id as string };
}
const subOf = async (id: string) => (await ctx.db`select state, xml, session_reference, cancelled_at from ksef_submissions where invoice_id = ${id}`)[0];
const jobOf = async (subId: string) => (await ctx.db`select state from jobs where dedupe_key = ${"ksef:" + subId}`)[0].state;
const del = (id: string) => c.del(`${API}/${id}`);

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca", nip: sellerNip, addressLine1: "ul. Testowa 1", vatStatus: "vat" });
  buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Inna 2" })).body.id;
});
afterAll(() => ctx.close());

describe("deleting a queued invoice against the KSeF worker", () => {
  test("delete first: the submission is cancelled and the worker opens no session", async () => {
    const inv = await queued();
    expect((await del(inv.id)).status).toBe(200);
    expect((await subOf(inv.id)).cancelled_at).not.toBeNull();
    expect(await jobOf(inv.subId)).toBe("done");
    // Re-arm the job as a stale retry would, so the worker really looks at the submission.
    await ctx.db`update jobs set state = 'pending', run_at = now() where dedupe_key = ${"ksef:" + inv.subId}`;
    const gw = new HookedKsef();
    expect(await runOnce(ctx.db, gw, "w-after-delete")).toBe(true);
    expect(gw.opened).toBe(0);
    expect(gw.sent).toEqual([]);
    expect(await jobOf(inv.subId)).toBe("done");
    expect((await subOf(inv.id)).session_reference).toBeNull();
  });

  test("delete committed after the worker read the submission: the claim fails and nothing is sent", async () => {
    const inv = await queued();
    const gw = new HookedKsef();
    let deleted: { status: number } | null = null;
    gw.onOpen = async () => {
      deleted = await del(inv.id);
    };
    expect(await runOnce(ctx.db, gw, "w-race")).toBe(true);
    expect(deleted!.status).toBe(200);
    expect(gw.sent).toEqual([]);
    expect((await subOf(inv.id)).session_reference).toBeNull();
    // The next pass ends the job without opening another session.
    expect(await runOnce(ctx.db, gw, "w-race")).toBe(true);
    expect(gw.opened).toBe(1);
    expect(gw.sent).toEqual([]);
    expect(await jobOf(inv.subId)).toBe("done");
  });

  test("a claim blocked on the delete's row lock sees the cancel when the delete commits", async () => {
    const inv = await queued();
    const gw = new HookedKsef();
    let worker!: Promise<boolean>;
    // Stands in for the delete transaction between its lock and its commit.
    gw.onOpen = async () => {};
    await ctx.db.begin(async (tx) => {
      await tx`select id from ksef_submissions where invoice_id = ${inv.id} for update`;
      worker = runOnce(ctx.db, gw, "w-lock");
      await Bun.sleep(300);
      expect(gw.opened).toBe(1);
      expect(gw.sent).toEqual([]);
      await tx`update ksef_submissions set cancelled_at = now(), updated_at = now() where id = ${inv.subId}`;
      await tx`update invoices set deleted_at = now() where id = ${inv.id}`;
    });
    expect(await worker).toBe(true);
    expect(gw.sent).toEqual([]);
    expect((await subOf(inv.id)).session_reference).toBeNull();
  });

  test("worker claimed first: the delete is refused and the stored XML goes out", async () => {
    const inv = await queued();
    const gw = new HookedKsef();
    let during: { status: number; body: any } | null = null;
    gw.onSend = async () => {
      during = await del(inv.id);
    };
    expect(await runOnce(ctx.db, gw, "w-claimed")).toBe(true);
    expect({ status: during!.status, code: during!.body.error?.code }).toEqual({ status: 409, code: "ksef_in_flight" });
    const now = await subOf(inv.id);
    expect(gw.sent).toEqual([now.xml]);
    expect(now.state).toBe("submitted");
    expect(now.cancelled_at).toBeNull();
    expect((await ctx.db`select deleted_at from invoices where id = ${inv.id}`)[0].deleted_at).toBeNull();
    // Submitted and still in flight: refused again.
    expect((await del(inv.id)).status).toBe(409);
  });

  test("restore queues the cancelled submission again and the worker sends its frozen XML", async () => {
    const inv = await queued();
    const xml = (await subOf(inv.id)).xml;
    expect((await del(inv.id)).status).toBe(200);
    const r = await c.post(`${API}/${inv.id}/restore`);
    expect(r.status).toBe(200);
    expect(r.body.editable).toBe(true);
    expect(await jobOf(inv.subId)).toBe("pending");
    const gw = new HookedKsef();
    expect(await runOnce(ctx.db, gw, "w-restored")).toBe(true);
    expect(gw.sent).toEqual([xml]);
  });

  test("accepted in KSeF: deletable, the KSeF record stays", async () => {
    const inv = await queued();
    await ctx.db`update ksef_submissions set state = 'accepted', session_reference = 'S', invoice_reference = 'I', ksef_number = 'K-1', accepted_at = now() where id = ${inv.subId}`;
    expect((await del(inv.id)).status).toBe(200);
    expect(await subOf(inv.id)).toMatchObject({ state: "accepted", cancelled_at: null });
  });

  test("needs_reconciliation is refused, and operator actions refuse a deleted invoice", async () => {
    const inv = await queued();
    await ctx.db`update ksef_submissions set state = 'needs_reconciliation', session_reference = 'S' where id = ${inv.subId}`;
    expect((await del(inv.id)).status).toBe(409);
    const other = await queued();
    await ctx.db`update ksef_submissions set state = 'rejected' where id = ${other.subId}`;
    expect((await del(other.id)).status).toBe(200);
    const op = await c.post(`${API}/${other.id}/ksef/operator`, { action: "mark_rejected_resend", note: "checked" });
    expect({ status: op.status, code: op.body.error?.code }).toEqual({ status: 409, code: "invoice_deleted" });
  });
});
