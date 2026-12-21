import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";

let ctx: TestCtx;
let c: Client;
let buyerId: string;

const ENV_BANNER = "Środowisko TEST. Dokument testowy, bez skutków podatkowych.";
const DRAFT_BANNER = "PODGLĄD SZKICU. To nie jest wystawiona faktura.";

const draftBody = () => ({
  buyerId,
  issueDate: "2026-05-10",
  saleDate: "2026-05-10",
  dueDate: "2026-05-24",
  paymentMethod: "transfer",
  lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }],
});

async function issued() {
  const d = await c.post("/api/v1/invoicing/invoices", draftBody());
  expect(d.status).toBe(201);
  const i = await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
  expect(i.status).toBe(200);
  return i.body.invoice;
}
const stored = async (id: string) => (await ctx.db`select document_html, document_sha256 from invoices where id = ${id}`)[0];
const marking = async (v: boolean | null) => {
  const r = await c.put("/api/v1/settings/app", { invoiceTestMarking: v });
  expect(r.status).toBe(200);
  return r.body.app;
};

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  expect((await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca", nip: generateSyntheticNip(), addressLine1: "ul. Testowa 1", vatStatus: "vat" })).status).toBe(200);
  buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Inna 2" })).body.id;
});
afterAll(() => ctx.close());

describe("marking test invoices", () => {
  test("on by default: a test-environment invoice carries the banner", async () => {
    const s = await c.get("/api/v1/settings");
    expect(s.body.app).toMatchObject({ invoiceTestMarking: true, defaults: { invoiceTestMarking: true } });
    const inv = await issued();
    expect((await stored(inv.id)).document_html).toContain(ENV_BANNER);
  });

  test("off: newly issued test invoices have no banner; invoices issued before stay byte-identical", async () => {
    const before = await issued();
    const old = await stored(before.id);
    expect(old.document_html).toContain(ENV_BANNER);

    expect(await marking(false)).toMatchObject({ invoiceTestMarking: false });
    const after = await issued();
    const html = (await stored(after.id)).document_html as string;
    expect(html).not.toContain(ENV_BANNER);
    expect(html).not.toContain('class="banner"');
    // Still a test-environment invoice in the test series: only the banner is gone.
    expect(after.environment).toBe("test");
    expect(after.number).toMatch(/^TEST-FV\//);

    const now = await stored(before.id);
    expect(now.document_html).toBe(old.document_html);
    expect(now.document_sha256).toBe(old.document_sha256);
    // The issued document served to the owner is the stored one.
    expect((await c.get(`/api/v1/invoicing/invoices/${before.id}/preview`)).body).toBe(old.document_html);
  });

  test("off: a draft preview keeps the draft banner", async () => {
    const d = await c.post("/api/v1/invoicing/invoices", draftBody());
    const html = (await c.get(`/api/v1/invoicing/invoices/${d.body.id}/preview`)).body as string;
    expect(html).toContain(DRAFT_BANNER);
    expect(html).not.toContain(ENV_BANNER);
  });

  test("back to the default marks new invoices again and leaves the unmarked one unchanged", async () => {
    await marking(false);
    const unmarked = await issued();
    const old = await stored(unmarked.id);
    expect(await marking(null)).toMatchObject({ invoiceTestMarking: true });
    expect((await stored((await issued()).id)).document_html).toContain(ENV_BANNER);
    expect(await stored(unmarked.id)).toEqual(old);
  });

  test("rejects a value that is not a boolean", async () => {
    const r = await c.put("/api/v1/settings/app", { invoiceTestMarking: "no" });
    expect(r.status).toBe(400);
    expect(r.body.error.details.field).toBe("invoiceTestMarking");
  });
});
