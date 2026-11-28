// Live KSeF TEST round trip through the real API + worker. Opt-in: KSEF_LIVE=1 KSEF_SECRETS_DIR=<dir with nip, seal-cert.pem, seal-key.pem>.
// Uses synthetic data only. Never points at production.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { createKsefClient } from "../../integrations/ksef/client.ts";
import { parseUpo } from "../../integrations/ksef/upo.ts";
import { createGateway, loadCredentials } from "../../apps/worker/src/ksef.ts";
import { runOnce } from "../../apps/worker/src/ksef-process.ts";

const live = process.env.KSEF_LIVE === "1" && !!process.env.KSEF_SECRETS_DIR;

describe.skipIf(!live)("KSeF TEST live", () => {
  let ctx: TestCtx;
  let c: Client;
  beforeAll(async () => {
    ctx = await setup({ ksefEnvironment: "test" });
    c = await loggedIn(ctx);
  });
  afterAll(() => ctx?.close());

  test(
    "issue → send → KSeF number → UPO matching the stored XML",
    async () => {
      const creds = loadCredentials(process.env.KSEF_SECRETS_DIR!);
      await c.put("/api/v1/invoicing/seller", { name: "Syntetyczny Sprzedawca Testowy sp. z o.o.", nip: creds.nip, addressLine1: "ul. Fikcyjna 1, 00-001 Warszawa", vatStatus: "vat" });
      const buyer = (await c.post("/api/v1/invoicing/buyers", { name: "Syntetyczny Nabywca Testowy S.A.", nip: generateSyntheticNip(), addressLine1: "ul. Wymyślona 2, 00-002 Warszawa" })).body.id;
      const today = new Date().toISOString().slice(0, 10);
      const d = await c.post("/api/v1/invoicing/invoices", {
        buyerId: buyer,
        issueDate: today,
        saleDate: today,
        dueDate: today,
        lines: [{ name: "Usługa testowa (dane syntetyczne)", unit: "szt.", quantity: "2", unitNetPrice: "100.00", vatRate: "23" }],
      });
      // KSeF rejects a repeated (seller NIP, number) as a duplicate (440). Each run uses a fresh DB, so start the
      // TEST counter at a random value instead of reusing TEST-FV/1/<year>.
      const start = 1000 + Math.floor(Math.random() * 1_000_000);
      await ctx.db`insert into numbering_counters (series_id, period, last_value)
        select id, ${today.slice(0, 4)}, ${start} from numbering_series where code = 'FV-TEST'`;
      const inv = (await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {})).body.invoice;
      expect(inv.number).toBe(`TEST-FV/${start + 1}/${today.slice(0, 4)}`);
      expect(inv.totals.grossMinor).toBe(24600);
      expect((await c.post(`/api/v1/invoicing/invoices/${inv.id}/ksef`, {})).status).toBe(202);

      const gw = createGateway(createKsefClient({ environment: "test" }), creds);
      const deadline = Date.now() + 240_000;
      let k: any;
      while (Date.now() < deadline) {
        await ctx.db`update jobs set run_at = now() where state = 'pending'`;
        await runOnce(ctx.db, gw, "live");
        k = (await c.get(`/api/v1/invoicing/invoices/${inv.id}/ksef`)).body;
        if (k.upoAvailable || k.state === "rejected" || k.job?.state === "held") break;
        await Bun.sleep(2000);
      }
      console.log(JSON.stringify({ invoice: inv.number, state: k.state, ksefNumber: k.ksefNumber, statusCode: k.statusCode, upo: k.upoAvailable, xmlSha256: k.xmlSha256, lastError: k.lastError }));
      expect(k.state).toBe("accepted");
      expect(k.ksefNumber).toMatch(/^\d{10}-\d{8}-[0-9A-F]{12}-[0-9A-F]{2}$/);
      const upo = await c.get(`/api/v1/invoicing/invoices/${inv.id}/ksef/upo`);
      const doc = parseUpo(String(upo.body)).documents[0]!;
      expect(doc.ksefNumber).toBe(k.ksefNumber);
      expect(doc.invoiceHash).toBe(k.xmlSha256);
      expect(doc.invoiceNumber).toBe(inv.number);
    },
    300_000,
  );
});
