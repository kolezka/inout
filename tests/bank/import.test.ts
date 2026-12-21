// Bank file import, review queue and confirm actions. Design: docs/design/bank-import.md, Phase A.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client, loggedIn, ORIGIN, setup, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { MAX_FILE } from "../../apps/api/src/uploads.ts";
import type { FxLookup } from "../../apps/api/src/modules/invoices/nbp.ts";
import { fail } from "../../packages/contracts/src/index.ts";

const BANK = "/api/v1/bank";
const fixture = (name: string) => new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", name)));
const enc = (s: string) => new TextEncoder().encode(s);

/** Revolut personal CSV from [completed date, description, amount] rows. */
function revolut(rows: [string, string, string][]): Uint8Array {
  const head = "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance";
  return enc([head, ...rows.map(([d, desc, a]) => `TRANSFER,Current,${d} 09:00:00,${d} 09:00:00,${desc},${a},0.00,PLN,COMPLETED,0`)].join("\n") + "\n");
}

let fxMode: "ok" | "down" = "ok";
const fxCalls: [string, string][] = [];
const fx: FxLookup = async (currency, beforeDate) => {
  fxCalls.push([currency, beforeDate]);
  if (fxMode === "down") throw fail("fx_unavailable", "NBP is down", 503);
  return { rate: "4.2500", tableNo: "215/A/NBP/2026", date: "2026-11-06" };
};

let ctx: TestCtx;
let c: Client;

async function upload(accountId: string, bytes: Uint8Array, opts: { dryRun?: boolean; client?: Client; name?: string } = {}) {
  const cl = opts.client ?? c;
  const headers: Record<string, string> = { origin: ORIGIN, "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(opts.name ?? "wyciag.csv") };
  if (cl.cookie) headers.cookie = cl.cookie;
  const res = await ctx.app.fetch(new Request(`${ORIGIN}${BANK}/accounts/${accountId}/imports${opts.dryRun ? "?dryRun=1" : ""}`, { method: "POST", headers, body: bytes as Uint8Array<ArrayBuffer> }));
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
async function account(name: string, currency = "PLN", provider = "revolut", scope = "personal") {
  const r = await c.post(`${BANK}/accounts`, { name, provider, currency, scope });
  expect(r.status).toBe(201);
  return r.body.id as string;
}
async function entry(direction: "income" | "expense", amountMinor: number, day: string, description = "ręcznie") {
  const r = await c.post("/api/v1/transactions", { direction, amountMinor, currency: "PLN", occurredAt: `${day}T10:00:00.000Z`, scope: "personal", description });
  expect(r.status).toBe(201);
  return r.body as { id: string; version: number };
}
async function rowsOf(accountId: string) {
  return ctx.db`select * from bank_transactions where bank_account_id = ${accountId} order by booked_on, title, id`;
}
async function review() {
  const r = await c.get(`${BANK}/review`);
  expect(r.status).toBe(200);
  return r.body.rows as any[];
}

beforeAll(async () => {
  ctx = await setup({}, { fx });
  c = await loggedIn(ctx);
});
afterAll(() => ctx.close());

describe("accounts", () => {
  test("create and list; bad provider, currency or scope is refused", async () => {
    const id = await account("Revolut PLN");
    const list = await c.get(`${BANK}/accounts`);
    expect(list.status).toBe(200);
    expect(list.body.accounts.find((a: any) => a.id === id)).toMatchObject({ name: "Revolut PLN", provider: "revolut", currency: "PLN", scope: "personal", iban: null });
    expect((await c.post(`${BANK}/accounts`, { name: "X", provider: "mbank", currency: "PLN" })).status).toBe(400);
    expect((await c.post(`${BANK}/accounts`, { name: "X", provider: "wise", currency: "eur1" })).status).toBe(400);
    expect((await c.post(`${BANK}/accounts`, { name: "X", provider: "wise", currency: "EUR", scope: "family" })).status).toBe(400);
  });

  test("every bank route needs a session", async () => {
    const anon = new Client(ctx);
    expect((await anon.get(`${BANK}/accounts`)).status).toBe(401);
    expect((await anon.get(`${BANK}/review`)).status).toBe(401);
    expect((await upload("00000000-0000-4000-8000-000000000000", revolut([]), { client: anon })).status).toBe(401);
  });
});

describe("import", () => {
  test("preview lists new rows and likely duplicates and writes nothing", async () => {
    const id = await account("Podgląd");
    await entry("expense", 2000, "2026-11-03", "kawa ze skrótu");
    const p = await upload(id, fixture("revolut-personal.csv"), { dryRun: true });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ format: "revolut_personal", encoding: "utf-8", newCount: 5, alreadyImported: 0 });
    expect(p.body.rows.map((r: any) => [r.bookedOn, r.amountMinor, r.state, r.likelyDuplicate])).toEqual([
      ["2026-11-02", 100000, "new", false],
      ["2026-11-04", -2000, "new", true],
      ["2026-11-05", -500, "new", false],
      ["2026-11-05", -500, "new", false],
      ["2026-11-06", -30100, "new", false],
    ]);
    expect((await rowsOf(id)).length).toBe(0);
  });

  test("import keeps identical same-day rows; re-import and an overlapping file add nothing old", async () => {
    const id = await account("Dedup");
    const first = await upload(id, fixture("revolut-personal.csv"));
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ imported: 5, alreadyImported: 0 });
    const rows = await rowsOf(id);
    expect(rows.filter((r: any) => r.title === "Example Parking").length).toBe(2);
    expect(rows.every((r: any) => r.status === "new" && Number(r.pln_minor) === Number(r.amount_minor))).toBe(true);
    expect(rows.find((r: any) => r.title === "Example Coffee").raw.Description).toBe("Example Coffee");

    const again = await upload(id, fixture("revolut-personal.csv"));
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ imported: 0, alreadyImported: 5 });

    // The same tail of the history plus one later row.
    const lines = new TextDecoder().decode(fixture("revolut-personal.csv")).trim().split("\n");
    const overlap = enc([lines[0], ...lines.slice(3), "TRANSFER,Current,2026-11-08 10:00:00,2026-11-08 10:00:00,Example New,-7.00,0.00,PLN,COMPLETED,0"].join("\n") + "\n");
    const o = await upload(id, overlap);
    expect(o.body).toMatchObject({ imported: 1, alreadyImported: 3 });
    expect((await rowsOf(id)).length).toBe(6);
  });

  test("an unknown layout, a bad line or another currency is refused with the line", async () => {
    const id = await account("Błędy");
    const bad = await upload(id, enc("Date,Amount,Memo\n2026-11-01,10.00,x\n"));
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatchObject({ code: "bank_file_invalid", details: { line: 1 } });
    const badLine = await upload(id, revolut([["2026-11-01", "ok", "1.00"], ["2026-11-02", "zła kwota", "1.234"]]));
    expect(badLine.status).toBe(400);
    expect(badLine.body.error.details.line).toBe(3);
    const eur = await upload(id, fixture("wise.csv"));
    expect(eur.status).toBe(400);
    expect(eur.body.error).toMatchObject({ code: "currency_mismatch", details: { line: 2, currency: "EUR" } });
    expect((await rowsOf(id)).length).toBe(0);
  });

  test("MT940 in windows-1250 imports with Polish letters intact", async () => {
    const id = await account("Millennium", "PLN", "millennium");
    const r = await upload(id, fixture("mt940-cp1250.sta"), { name: "wyciag.sta" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ format: "mt940", encoding: "windows-1250", imported: 5 });
    expect((await rowsOf(id)).map((x: any) => x.counterparty)).toContain("JAN ŻÓŁTY");
  });

  test("a file over the upload limit is refused; a larger-than-JSON file is accepted", async () => {
    const id = await account("Rozmiar");
    const big = await upload(id, new Uint8Array(MAX_FILE + 1));
    expect(big.status).toBe(413);
    const many: [string, string, string][] = [];
    for (let i = 0; i < 4000; i++) many.push(["2026-10-01", `Wiersz numer ${i} z dość długim opisem transakcji`, "-1.00"]);
    const bytes = revolut(many);
    expect(bytes.length).toBeGreaterThan(300 * 1024);
    const ok = await upload(id, bytes, { dryRun: true });
    expect(ok.status).toBe(200);
    expect(ok.body.newCount).toBe(4000);
  });
});

describe("foreign currency", () => {
  test("rows get PLN at the NBP rate before the booking date", async () => {
    const id = await account("Revolut EUR", "EUR");
    fxCalls.length = 0;
    const r = await upload(id, fixture("revolut-business.csv"));
    expect(r.status).toBe(201);
    expect(fxCalls).toContainEqual(["EUR", "2026-11-10"]);
    const rows = await rowsOf(id);
    expect(rows.map((x: any) => [Number(x.amount_minor), Number(x.pln_minor), x.fx_rate, x.fx_table, x.status_reason])).toEqual([
      [50000, 212500, "4.2500", "215/A/NBP/2026", null],
      [-2550, -10838, "4.2500", "215/A/NBP/2026", null],
    ]);
  });

  test("when NBP is down the row stays new with a reason and cannot be booked until a rate arrives", async () => {
    const id = await account("Wise EUR", "EUR", "wise");
    fxMode = "down";
    try {
      const r = await upload(id, fixture("wise.csv"));
      expect(r.status).toBe(201);
      expect(r.body.fxMissing).toBe(3);
      const rows = await rowsOf(id);
      expect(rows.every((x: any) => x.status === "new" && x.pln_minor === null && /NBP/.test(x.status_reason))).toBe(true);
      const q = (await review()).find((x) => x.id === rows[0].id);
      expect(q.plnMinor).toBeNull();
      expect(q.reason).toMatch(/NBP/);
      const create = await c.post(`${BANK}/transactions/${rows[0].id}/create`, { version: rows[0].version });
      expect(create.status).toBe(503);
      expect(create.body.error.code).toBe("fx_unavailable");
      const after = (await ctx.db`select status, pln_minor, transaction_id from bank_transactions where id = ${rows[0].id}`)[0];
      expect(after).toEqual({ status: "new", pln_minor: null, transaction_id: null });
    } finally {
      fxMode = "ok";
    }
    const rows = await rowsOf(id);
    const create = await c.post(`${BANK}/transactions/${rows[0].id}/create`, { version: rows[0].version });
    expect(create.status).toBe(200);
    const t = (await ctx.db`select amount_minor, direction, source from transactions where id = ${create.body.transactionId}`)[0];
    expect(t).toEqual({ amount_minor: "85000", direction: "income", source: "bank" });
  });
});

describe("review and confirm", () => {
  test("proposes a match, a transfer pair and an invoice; creates with the counterparty's earlier category", async () => {
    await c.put("/api/v1/invoicing/seller", { name: "Sprzedawca", nip: generateSyntheticNip(), addressLine1: "ul. Testowa 1", vatStatus: "vat" });
    const buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Przykładowa 2" })).body.id;
    const d = await c.post("/api/v1/invoicing/invoices", {
      buyerId,
      issueDate: "2026-11-01",
      saleDate: "2026-11-01",
      dueDate: "2026-11-15",
      paymentMethod: "transfer",
      lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }],
    });
    expect(d.status).toBe(201);
    const iss = await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {});
    expect(iss.status).toBe(200);
    const number = iss.body.invoice.number as string;

    const manual = await entry("expense", 4321, "2026-11-12", "obiad");
    const a = await account("Konto A");
    const b = await account("Konto B", "PLN", "millennium");
    await upload(a, revolut([["2026-11-13", "Example Lunch", "-43.21"], ["2026-11-14", "Do konta B", "-777.00"], ["2026-11-15", `Zapłata ${number}`, "123.00"], ["2026-11-16", "Example Grocer", "-12.00"]]));
    await upload(b, revolut([["2026-11-16", "Z konta A", "777.00"]]));
    const q = await review();
    const by = (title: string) => q.find((x) => x.title === title);
    expect(by("Example Lunch").proposal).toMatchObject({ kind: "match", transactionId: manual.id });
    expect(by("Do konta B").proposal).toMatchObject({ kind: "transfer", peerId: by("Z konta A").id });
    expect(by("Z konta A").proposal).toMatchObject({ kind: "transfer", peerId: by("Do konta B").id });
    expect(by(`Zapłata ${number}`).proposal).toMatchObject({ kind: "invoice", invoiceId: d.body.id, number, remainingMinor: 12300 });
    expect(by("Example Grocer").proposal).toBeNull();

    // match
    const lunch = by("Example Lunch");
    const m = await c.post(`${BANK}/transactions/${lunch.id}/match`, { version: lunch.version, transactionId: manual.id });
    expect(m.status).toBe(200);
    expect(m.body).toMatchObject({ status: "matched", transactionId: manual.id });
    // transfer: both sides close, no ledger entry
    const before = Number((await ctx.db`select count(*) as n from transactions`)[0].n);
    const tr = await c.post(`${BANK}/transactions/${by("Do konta B").id}/transfer`, { version: by("Do konta B").version, peerId: by("Z konta A").id });
    expect(tr.status).toBe(200);
    expect((await ctx.db`select status from bank_transactions where id in (${by("Do konta B").id}, ${by("Z konta A").id})`).map((x: any) => x.status)).toEqual(["transfer", "transfer"]);
    expect(Number((await ctx.db`select count(*) as n from transactions`)[0].n)).toBe(before);
    // settle the invoice through the payments path
    const inv = by(`Zapłata ${number}`);
    const s = await c.post(`${BANK}/transactions/${inv.id}/settle`, { version: inv.version, invoiceId: d.body.id });
    expect(s.status).toBe(200);
    const det = await c.get(`/api/v1/invoicing/invoices/${d.body.id}`);
    expect(det.body.settlement).toMatchObject({ status: "paid", remainingMinor: 0 });
    expect((await ctx.db`select source from transactions where id = ${s.body.transactionId}`)[0].source).toBe("bank");
    // create, then the same counterparty's next row defaults to that category
    const cats = (await c.get("/api/v1/categories")).body.categories as any[];
    const food = cats.find((x) => x.direction === "expense")!;
    const g = by("Example Grocer");
    const cr = await c.post(`${BANK}/transactions/${g.id}/create`, { version: g.version, categoryId: food.id, scope: "business" });
    expect(cr.status).toBe(200);
    const t = (await ctx.db`select amount_minor, direction, source, category_id, scope, description from transactions where id = ${cr.body.transactionId}`)[0];
    expect(t).toEqual({ amount_minor: "1200", direction: "expense", source: "bank", category_id: food.id, scope: "business", description: "Example Grocer" });
    await upload(a, revolut([["2026-11-20", "Example Grocer", "-8.00"]]));
    const next = (await review()).find((x) => x.title === "Example Grocer");
    expect(next.defaults).toMatchObject({ categoryId: food.id });
    // ignore
    const ig = await c.post(`${BANK}/transactions/${next.id}/ignore`, { version: next.version });
    expect(ig.status).toBe(200);
    expect((await review()).some((x) => x.id === next.id)).toBe(false);
  });

  test("a double confirm creates one entry; the loser gets 409", async () => {
    const id = await account("Podwójne");
    await upload(id, revolut([["2026-11-21", "Example Double", "-55.00"]]));
    const row = (await review()).find((x) => x.title === "Example Double");
    const before = Number((await ctx.db`select count(*) as n from transactions where source = 'bank'`)[0].n);
    const res = await Promise.all([1, 2].map(() => c.post(`${BANK}/transactions/${row.id}/create`, { version: row.version })));
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(Number((await ctx.db`select count(*) as n from transactions where source = 'bank'`)[0].n)).toBe(before + 1);
    // A stale version is refused too, even for another action.
    expect((await c.post(`${BANK}/transactions/${row.id}/ignore`, { version: row.version })).status).toBe(409);
  });

  test("a double settle records one payment", async () => {
    const buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Nabywca 2", nip: generateSyntheticNip(), addressLine1: "ul. Druga 3" })).body.id;
    const d = await c.post("/api/v1/invoicing/invoices", {
      buyerId,
      issueDate: "2026-11-02",
      saleDate: "2026-11-02",
      dueDate: "2026-11-16",
      paymentMethod: "transfer",
      lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "10.00", vatRate: "23" }],
    });
    const number = (await c.post(`/api/v1/invoicing/invoices/${d.body.id}/issue`, {})).body.invoice.number as string;
    const id = await account("Podwójna wpłata");
    await upload(id, revolut([["2026-11-22", `Za ${number}`, "12.30"]]));
    const row = (await review()).find((x) => x.title === `Za ${number}`);
    const res = await Promise.all([1, 2].map(() => c.post(`${BANK}/transactions/${row.id}/settle`, { version: row.version, invoiceId: d.body.id })));
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(Number((await ctx.db`select count(*) as n from invoice_payments where invoice_id = ${d.body.id}`)[0].n)).toBe(1);
  });

  test("a match must fit direction, amount and the 3-day window", async () => {
    const e = await entry("expense", 1000, "2026-10-01");
    const id = await account("Okno");
    await upload(id, revolut([["2026-10-05", "Example Late", "-10.00"], ["2026-10-02", "Example Wrong", "-11.00"]]));
    const q = await review();
    for (const title of ["Example Late", "Example Wrong"]) {
      const row = q.find((x) => x.title === title);
      expect(row.proposal).toBeNull();
      const r = await c.post(`${BANK}/transactions/${row.id}/match`, { version: row.version, transactionId: e.id });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("match_mismatch");
    }
  });

  test("bulk accept of proposed matches and bulk create with one category", async () => {
    const e1 = await entry("expense", 1111, "2026-09-10");
    const e2 = await entry("expense", 2222, "2026-09-11");
    const id = await account("Hurt");
    await upload(id, revolut([["2026-09-10", "Example Bulk 1", "-11.11"], ["2026-09-12", "Example Bulk 2", "-22.22"], ["2026-09-13", "Example Bulk 3", "-3.33"], ["2026-09-14", "Example Bulk 4", "-4.44"]]));
    const q = (await review()).filter((x) => x.title.startsWith("Example Bulk"));
    const proposed = q.filter((x) => x.proposal?.kind === "match").map((x) => ({ id: x.id, version: x.version, transactionId: x.proposal.transactionId }));
    expect(proposed.length).toBe(2);
    const acc = await c.post(`${BANK}/review/accept-matches`, { items: proposed });
    expect(acc.status).toBe(200);
    expect(acc.body.results.map((r: any) => r.ok)).toEqual([true, true]);
    expect((await ctx.db`select transaction_id from bank_transactions where id in (${proposed[0]!.id}, ${proposed[1]!.id}) order by title`).map((x: any) => x.transaction_id)).toEqual([e1.id, e2.id]);
    const cats = (await c.get("/api/v1/categories")).body.categories as any[];
    const cat = cats.find((x) => x.direction === "expense")!;
    const rest = q.filter((x) => !x.proposal).map((x) => ({ id: x.id, version: x.version }));
    const all = await c.post(`${BANK}/review/create-all`, { items: [...rest, { id: proposed[0]!.id, version: proposed[0]!.version }], categoryId: cat.id });
    expect(all.status).toBe(200);
    expect(all.body.results.map((r: any) => r.ok)).toEqual([true, true, false]);
    expect(all.body.results[2].error).toBe("bank_row_closed");
    expect((await ctx.db`select count(*)::int as n from transactions where source = 'bank' and category_id = ${cat.id} and description like 'Example Bulk%'`)[0].n).toBe(2);
  });
});
