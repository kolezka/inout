import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loggedIn, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { isoDate } from "../../apps/api/src/modules/invoices/service.ts";

let ctx: TestCtx;
let c: Client;
let buyerId: string;
const today = isoDate(new Date());
const year = today.slice(0, 4);

const draftBody = (over: Record<string, unknown> = {}) => ({
  buyerId,
  issueDate: today,
  saleDate: today,
  dueDate: today,
  paymentMethod: "transfer",
  lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }],
  ...over,
});

async function issued(over: Record<string, unknown> = {}) {
  const d = await c.post("/api/v1/invoicing/invoices", draftBody(over));
  expect(d.status).toBe(201);
  const i = await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
  expect(i.status).toBe(200);
  return i.body.invoice;
}

const stored = async (id: string) => (await ctx.db`select number, document_html, document_sha256 from invoices where id = ${id}`)[0];
const vat = async () => (await c.get("/api/v1/invoicing/numbering")).body.series.find((s: any) => s.kind === "vat");

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  expect((await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca", nip: generateSyntheticNip(), addressLine1: "ul. Testowa 1", vatStatus: "vat" })).status).toBe(200);
  const b = await c.post("/api/v1/invoicing/buyers", { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Inna 2" });
  buyerId = b.body.id;
});
afterAll(() => ctx.close());

describe("invoice numbering settings", () => {
  test("migrated series reproduce the old numbers", async () => {
    const r = await c.get("/api/v1/invoicing/numbering");
    expect(r.status).toBe(200);
    expect(r.body.environment).toBe("test");
    expect(r.body.series).toEqual([
      { kind: "vat", code: "FV-TEST", format: "TEST-FV/{NR}/{RRRR}", reset: "yearly", period: year, nextNumber: 1, preview: `TEST-FV/1/${year}`, previewError: null },
      { kind: "correction", code: "KOR-TEST", format: "TEST-KOR/{NR}/{RRRR}", reset: "yearly", period: year, nextNumber: 1, preview: `TEST-KOR/1/${year}`, previewError: null },
    ]);
    const inv = await issued();
    expect(inv.number).toBe(`TEST-FV/1/${year}`);
    expect((await vat()).nextNumber).toBe(2);
    // Production series migrate the same way.
    const prod = await ctx.db`select code, format from numbering_series where environment = 'prod' order by code`;
    expect(prod.map((s: any) => [s.code, s.format])).toEqual([["FV", "FV/{NR}/{RRRR}"], ["KOR", "KOR/{NR}/{RRRR}"]]);
  });

  test("a new format applies to the next number only; issued invoices keep number, HTML and hash", async () => {
    const before = await issued();
    const old = await stored(before.id);
    const r = await c.put("/api/v1/invoicing/numbering/vat", { format: "FV/{NR:4}/{MM}/{RR}", reset: "monthly" });
    expect(r.status).toBe(200);
    const s = r.body.series.find((x: any) => x.kind === "vat");
    expect(s).toMatchObject({ format: "FV/{NR:4}/{MM}/{RR}", reset: "monthly", period: today.slice(0, 7), nextNumber: 1 });
    expect(s.preview).toBe(`FV/0001/${today.slice(5, 7)}/${year.slice(2)}`);

    const after = await issued();
    expect(after.number).toBe(s.preview);
    const now = await stored(before.id);
    expect(now.number).toBe(old.number);
    expect(now.document_html).toBe(old.document_html);
    expect(now.document_sha256).toBe(old.document_sha256);
  });

  test("the next number setting is respected, and a lower value skips numbers already taken", async () => {
    let r = await c.put("/api/v1/invoicing/numbering/vat", { format: "FV/{NR}/{RRRR}", reset: "yearly", nextNumber: 500 });
    expect(r.status).toBe(200);
    expect(r.body.series[0]).toMatchObject({ nextNumber: 500, preview: `FV/500/${year}` });
    expect((await issued()).number).toBe(`FV/500/${year}`);
    expect((await issued()).number).toBe(`FV/501/${year}`);

    r = await c.put("/api/v1/invoicing/numbering/vat", { format: "FV/{NR}/{RRRR}", reset: "yearly", nextNumber: 500 });
    expect(r.body.series[0]).toMatchObject({ nextNumber: 500, preview: `FV/502/${year}` });
    expect((await issued()).number).toBe(`FV/502/${year}`);
  });

  test("reset never keeps one counter across years", async () => {
    const r = await c.put("/api/v1/invoicing/numbering/vat", { format: "N-{NR}", reset: "never", nextNumber: 1 });
    expect(r.status).toBe(200);
    expect(r.body.series[0]).toMatchObject({ reset: "never", period: "all", nextNumber: 1, preview: "N-1" });
    expect((await issued()).number).toBe("N-1");
    const next = `${Number(year) + 1}-01-15`;
    expect((await issued({ issueDate: next, saleDate: next, dueDate: next })).number).toBe("N-2");
    const ctr = await ctx.db`select c.period, c.last_value from numbering_counters c join numbering_series s on s.id = c.series_id where s.code = 'FV-TEST' and c.period = 'all'`;
    expect(ctr.map((x: any) => [x.period, x.last_value])).toEqual([["all", 2]]);
  });

  test("the correction series is set on its own", async () => {
    const r = await c.put("/api/v1/invoicing/numbering/correction", { format: "KOR/{NR:2}/{RRRR}", reset: "yearly", nextNumber: 7 });
    expect(r.status).toBe(200);
    expect(r.body.series.find((x: any) => x.kind === "correction")).toMatchObject({ format: "KOR/{NR:2}/{RRRR}", preview: `KOR/07/${year}` });
    expect(r.body.series.find((x: any) => x.kind === "vat").format).toBe("N-{NR}");
    const orig = await issued();
    const d = await c.post(`/api/v1/invoicing/invoices/${orig.id}/corrections`, { ...draftBody(), correctionReason: "Rabat", lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "50.00", vatRate: "23" }] });
    expect(d.status).toBe(201);
    const i = await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
    expect(i.body.number).toBe(`KOR/07/${year}`);
  });

  test("invalid templates and inputs are rejected with the field", async () => {
    const bad = async (kind: string, body: Record<string, unknown>, field: string) => {
      const r = await c.put(`/api/v1/invoicing/numbering/${kind}`, body);
      expect({ status: r.status, code: r.body.error?.code, field: r.body.error?.details?.field }).toEqual({ status: 400, code: "validation_failed", field });
    };
    await bad("vat", { format: "FV/{NR}/{DD}/{RRRR}", reset: "yearly" }, "format");
    await bad("vat", { format: "FV/{NR}/{RRRR}", reset: "monthly" }, "format");
    await bad("vat", { format: "FV/{NR}", reset: "yearly" }, "format");
    await bad("vat", { format: "FV/{RRRR}", reset: "never" }, "format");
    await bad("vat", { format: "FV {NR}", reset: "never" }, "format");
    await bad("vat", { format: "FV/{NR}", reset: "weekly" }, "reset");
    await bad("vat", { format: "FV/{NR}", reset: "never", nextNumber: 0 }, "nextNumber");
    await bad("vat", { format: "FV/{NR}", reset: "never", nextNumber: 1.5 }, "nextNumber");
    await bad("other", { format: "FV/{NR}", reset: "never" }, "kind");
    // Nothing above changed the series.
    expect((await vat()).format).toBe("N-{NR}");
  });
});

describe("numbering under concurrency", () => {
  // The lock a numbering change or an issue holds while it allocates numbers of the test environment.
  const holdNumbering = (tx: any) => tx`select pg_advisory_xact_lock(74626002, hashtext('test'))`;
  const reserve = (tx: any, number: string) => tx`insert into invoices (kind, status, origin, environment, series_id, number, buyer_id, issue_date, sale_date, due_date,
    seller_snapshot, buyer_snapshot, totals_snapshot, amount_due_minor, document_sha256)
    values ('vat', 'issued', 'imported', 'test', null, ${number}, ${buyerId}, ${today}, ${today}, ${today}, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 0, 'x')`;
  const draft = async () => (await c.post("/api/v1/invoicing/invoices", draftBody())).body.id as string;

  test("an issue during a numbering change uses the new format with the new counter, never a mix", async () => {
    const id = await draft();
    let issuing!: Promise<{ status: number; body: any }>;
    // Stands in for PUT /numbering/vat with format NEW/{NR}/{RRRR} and nextNumber 500.
    await ctx.db.begin(async (tx) => {
      await holdNumbering(tx);
      await tx`update numbering_series set format = 'NEW/{NR}/{RRRR}', reset = 'yearly' where code = 'FV-TEST'`;
      await tx`insert into numbering_counters (series_id, period, last_value) select id, ${year}, 499 from numbering_series where code = 'FV-TEST'
        on conflict (series_id, period) do update set last_value = excluded.last_value`;
      issuing = c.post(`/api/v1/invoicing/invoices/${id}/issue`, {});
      await Bun.sleep(300);
    });
    const r = await issuing;
    expect(r.status).toBe(200);
    expect(r.body.number).toBe(`NEW/500/${year}`);
  });

  test("a number taken while the issue waits is skipped", async () => {
    for (const kind of ["vat", "correction"]) expect((await c.put(`/api/v1/invoicing/numbering/${kind}`, { format: "S-{NR}", reset: "never", nextNumber: 1 })).status).toBe(200);
    const id = await draft();
    let issuing!: Promise<{ status: number; body: any }>;
    await ctx.db.begin(async (tx) => {
      await holdNumbering(tx);
      await reserve(tx, "S-1");
      issuing = c.post(`/api/v1/invoicing/invoices/${id}/issue`, {});
      await Bun.sleep(300);
    });
    const r = await issuing;
    expect(r.status).toBe(200);
    expect(r.body.number).toBe("S-2");
  });

  test("a unique clash on the number from outside the lock is a 409, not a 500", async () => {
    const id = await draft();
    let issuing!: Promise<{ status: number; body: any }>;
    await ctx.db.begin(async (tx) => {
      await reserve(tx, "S-3");
      issuing = c.post(`/api/v1/invoicing/invoices/${id}/issue`, {});
      await Bun.sleep(300);
    });
    const r = await issuing;
    expect({ status: r.status, code: r.body.error?.code }).toEqual({ status: 409, code: "conflict" });
    expect((await c.post(`/api/v1/invoicing/invoices/${id}/issue`, {})).body.number).toBe("S-4");
  });

  test("VAT invoices and corrections sharing one template never collide", async () => {
    const orig = (await c.post(`/api/v1/invoicing/invoices/${await draft()}/issue`, {})).body.invoice;
    for (let round = 0; round < 5; round++) {
      const vat = await draft();
      const kor = (await c.post(`/api/v1/invoicing/invoices/${orig.id}/corrections`, { ...draftBody(), correctionReason: "Rabat", lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: `${50 + round}.00`, vatRate: "23" }] })).body.id;
      const res = await Promise.all([vat, kor].map((x) => c.post(`/api/v1/invoicing/invoices/${x}/issue`, {})));
      expect(res.map((r) => r.status)).toEqual([200, 200]);
      expect(res[0]!.body.number).not.toBe(res[1]!.body.number);
    }
  });
});

describe("numbering when the next numbers are all taken", () => {
  const reserveRange = (prefix: string) => ctx.db`insert into invoices (kind, status, origin, environment, series_id, number, buyer_id, issue_date, sale_date, due_date,
    seller_snapshot, buyer_snapshot, totals_snapshot, amount_due_minor, document_sha256)
    select 'vat', 'issued', 'imported', 'test', null, ${prefix} || n, ${buyerId}, ${today}, ${today}, ${today}, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 0, 'x'
    from generate_series(1, 1000) n`;

  test("a change with no free number in reach is refused before it is saved", async () => {
    const before = await vat();
    await reserveRange("Z-");
    const r = await c.put("/api/v1/invoicing/numbering/vat", { format: "Z-{NR}", reset: "never", nextNumber: 1 });
    expect({ status: r.status, code: r.body.error?.code }).toEqual({ status: 409, code: "conflict" });
    const g = await c.get("/api/v1/invoicing/numbering");
    expect(g.status).toBe(200);
    expect(g.body.series[0]).toMatchObject({ format: before.format, reset: before.reset, nextNumber: before.nextNumber });
    // Past the reserved block it is accepted.
    expect((await c.put("/api/v1/invoicing/numbering/vat", { format: "Z-{NR}", reset: "never", nextNumber: 1001 })).body.series[0].preview).toBe("Z-1001");
  });

  test("reading the settings never fails on the scan: no preview, with the reason", async () => {
    expect((await c.put("/api/v1/invoicing/numbering/vat", { format: "Y-{NR}", reset: "never", nextNumber: 1 })).status).toBe(200);
    await reserveRange("Y-");
    const g = await c.get("/api/v1/invoicing/numbering");
    expect(g.status).toBe(200);
    expect(g.body.series[0]).toMatchObject({ format: "Y-{NR}", nextNumber: 1, preview: null });
    expect(g.body.series[0].previewError).toMatch(/1000/);
    expect(g.body.series[1].previewError).toBeNull();
  });
});
