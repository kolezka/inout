// The edit of a queued, unsent invoice against the worker picking up the same submission.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { sha256Base64 } from "../../integrations/ksef/fa3.ts";
import { runOnce, type KsefGateway } from "../../apps/worker/src/ksef-process.ts";

let ctx: TestCtx;
let c: Client;
let buyerId: string;
const sellerNip = generateSyntheticNip();

const line = (price: string) => ({ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: price, vatRate: "23" });
const body = (price: string) => ({ buyerId, issueDate: "2026-06-01", saleDate: "2026-06-01", dueDate: "2026-06-15", paymentMethod: "transfer", lines: [line(price)] });

/** Records what reached KSeF; hooks run inside the worker step, between its reads and writes. */
class HookedKsef implements KsefGateway {
  readonly environment = "test";
  readonly nip = sellerNip;
  sent: string[] = [];
  onOpen: () => Promise<void> = async () => {};
  onSend: () => Promise<void> = async () => {};
  async openSession() {
    await this.onOpen();
    return { sessionRef: `S-${this.sent.length + 1}` };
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
async function queued(price = "100.00") {
  const d = await c.post("/api/v1/invoicing/invoices", body(price));
  await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
  expect((await c.post(`/api/v1/invoicing/invoices/${d.body.id}/ksef`)).status).toBe(202);
  const [sub] = await ctx.db`select id from ksef_submissions where invoice_id = ${d.body.id}`;
  await ctx.db`update jobs set state = 'done' where dedupe_key <> ${"ksef:" + sub.id}`;
  return (await c.get(`/api/v1/invoicing/invoices/${d.body.id}`)).body;
}
const edit = (inv: any, price: string) => c.put(`/api/v1/invoicing/invoices/${inv.id}/issued`, { ...body(price), version: inv.version });
const subOf = async (id: string) => (await ctx.db`select state, xml, xml_sha256_b64, session_reference from ksef_submissions where invoice_id = ${id}`)[0];

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca", nip: sellerNip, addressLine1: "ul. Testowa 1", vatStatus: "vat" });
  buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Inna 2" })).body.id;
});
afterAll(() => ctx.close());

describe("issued edit against the KSeF worker", () => {
  test("an edit committed after the worker read the submission still reaches KSeF, not the old XML", async () => {
    const inv = await queued();
    const old = await subOf(inv.id);
    const gw = new HookedKsef();
    // The worker has loaded the submission and is opening a session when the owner saves the edit.
    gw.onOpen = async () => {
      expect((await edit(inv, "400.00")).status).toBe(200);
    };
    expect(await runOnce(ctx.db, gw, "w-race")).toBe(true);
    const now = await subOf(inv.id);
    expect(now.xml).not.toBe(old.xml);
    expect(gw.sent).toEqual([now.xml]);
    expect(now.xml).toContain("<P_15>492.00</P_15>");
    expect(now.state).toBe("submitted");
  });

  test("the worker waits for an edit holding the submission lock and sends what it committed", async () => {
    const inv = await queued();
    const gw = new HookedKsef();
    let worker!: Promise<boolean>;
    const newXml = await ctx.db.begin(async (tx) => {
      await tx`select id from ksef_submissions where invoice_id = ${inv.id} for update`;
      worker = runOnce(ctx.db, gw, "w-lock");
      await Bun.sleep(300);
      // Still blocked on the row lock: nothing has gone out.
      expect(gw.sent).toEqual([]);
      const xml = "<edited-while-locked/>";
      await tx`update ksef_submissions set xml = ${xml}, xml_sha256_b64 = ${sha256Base64(xml)} where invoice_id = ${inv.id}`;
      return xml;
    });
    expect(await worker).toBe(true);
    expect(gw.sent).toEqual([newXml]);
  });

  test("once the worker has claimed the submission, the edit is refused and the sent XML is the stored one", async () => {
    const inv = await queued();
    const gw = new HookedKsef();
    let during: { status: number; body: any } | null = null;
    gw.onSend = async () => {
      during = await edit(inv, "999.00");
    };
    expect(await runOnce(ctx.db, gw, "w-claimed")).toBe(true);
    expect({ status: during!.status, code: during!.body.error?.code }).toEqual({ status: 409, code: "invoice_frozen" });
    const now = await subOf(inv.id);
    expect(gw.sent).toEqual([now.xml]);
    expect(now.xml).toContain("<P_15>123.00</P_15>");
    const d = (await c.get(`/api/v1/invoicing/invoices/${inv.id}`)).body;
    expect(d.editable).toBe(false);
    expect(d.totals.grossMinor).toBe(12300);
  });
});
