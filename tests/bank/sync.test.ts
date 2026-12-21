// Enable Banking sync: JWT, client, connect flow, sync into the review queue. Design: docs/design/bank-import.md, Phase B.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, loggedIn, ORIGIN, setup, type TestCtx } from "../helpers.ts";
import {
  createEnableBankingClient,
  enableBankingFromEnv,
  EnableBankingError,
  signJwt,
  type EbAccount,
  type EnableBankingApi,
} from "../../apps/api/src/modules/bank/enable-banking.ts";
import { mapEbTransactions, type EbTransaction } from "../../packages/domain/src/bank/enable-banking.ts";
import { syncDue } from "../../apps/api/src/modules/bank/sync.ts";

const BANK = "/api/v1/bank";
const NOW = new Date("2026-11-20T12:00:00Z");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const CFG = { appId: "11111111-2222-4333-8444-555555555555", privateKeyPem: PEM };

const b64url = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
function verifyJwt(token: string) {
  const [h, p, s] = token.split(".");
  const v = createVerify("RSA-SHA256");
  v.update(`${h}.${p}`);
  return { valid: v.verify(publicKey, Buffer.from(s ?? "", "base64url")), header: b64url(h!), claims: b64url(p!) };
}

function tx(o: Partial<EbTransaction> & { amount: string; ind?: "CRDT" | "DBIT"; day?: string; cur?: string }): EbTransaction {
  const { amount, ind = "DBIT", day = "2026-11-18", cur = "PLN", ...rest } = o;
  return { transaction_amount: { currency: cur, amount }, credit_debit_indicator: ind, status: "BOOK", booking_date: day, ...rest };
}

describe("mapping Enable Banking transactions", () => {
  test("signs by credit_debit_indicator, keeps entry_reference, skips anything not booked", () => {
    const rows = mapEbTransactions([
      tx({ amount: "12.34", ind: "DBIT", entry_reference: "E1", creditor: { name: "Sklep" }, debtor: { name: "Ja" }, remittance_information: ["Zakupy", "karta"] }),
      tx({ amount: "1500.00", ind: "CRDT", debtor: { name: "Klient Sp. z o.o." }, remittance_information: ["FV 1/11/2026"] }),
      tx({ amount: "9.99", status: "PDNG", entry_reference: "P1" }),
      tx({ amount: "-7.00", ind: "DBIT", entry_reference: "E3", booking_date: null, value_date: "2026-11-17" }),
    ]);
    expect(rows.map((r) => [r.externalId, r.bookedOn, r.amountMinor, r.counterparty, r.title])).toEqual([
      ["E1", "2026-11-18", -1234, "Sklep", "Zakupy karta"],
      [null, "2026-11-18", 150000, "Klient Sp. z o.o.", "FV 1/11/2026"],
      ["E3", "2026-11-17", -700, "", ""],
    ]);
  });
});

describe("Enable Banking auth and client", () => {
  test("JWT is RS256 with kid = app id and the documented claims, verifiable with the public key", () => {
    const t = verifyJwt(signJwt(CFG, NOW));
    expect(t.valid).toBe(true);
    expect(t.header).toEqual({ typ: "JWT", alg: "RS256", kid: CFG.appId });
    const iat = Math.floor(NOW.getTime() / 1000);
    expect(t.claims).toEqual({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat, exp: iat + 3600 });
  });

  test("client sends a valid bearer JWT, passes paging and maps errors", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
      if (url.includes("/accounts/bad/")) return new Response(JSON.stringify({ message: "Session is expired", code: 401, error: "EXPIRED_SESSION" }), { status: 401 });
      return Response.json({ transactions: [], continuation_key: null });
    }) as typeof fetch;
    const client = createEnableBankingClient(CFG, { fetch: fakeFetch, baseUrl: "https://eb.test" });
    await client.transactions("acc-1", { dateFrom: "2026-11-01", dateTo: "2026-11-20", continuationKey: "k 1" });
    const u = new URL(seen[0]!.url);
    expect(u.origin + u.pathname).toBe("https://eb.test/accounts/acc-1/transactions");
    expect(Object.fromEntries(u.searchParams)).toEqual({ date_from: "2026-11-01", date_to: "2026-11-20", continuation_key: "k 1", transaction_status: "BOOK" });
    expect(seen[0]!.auth?.startsWith("Bearer ")).toBe(true);
    expect(verifyJwt(seen[0]!.auth!.slice(7)).valid).toBe(true);
    const err = await client.transactions("bad", { dateFrom: "2026-11-01", dateTo: "2026-11-20" }).catch((e) => e);
    expect(err).toBeInstanceOf(EnableBankingError);
    expect([err.status, err.code]).toEqual([401, "EXPIRED_SESSION"]);
    expect(String(err.message)).not.toContain(seen[1]!.auth!.slice(7));
  });

  test("config from env: none, half, inline PEM, PEM path", () => {
    expect(enableBankingFromEnv({})).toBeNull();
    expect(() => enableBankingFromEnv({ ENABLE_BANKING_APP_ID: CFG.appId })).toThrow(/ENABLE_BANKING_PRIVATE_KEY/);
    expect(() => enableBankingFromEnv({ ENABLE_BANKING_PRIVATE_KEY: PEM })).toThrow(/ENABLE_BANKING_APP_ID/);
    expect(() => enableBankingFromEnv({ ENABLE_BANKING_APP_ID: CFG.appId, ENABLE_BANKING_PRIVATE_KEY: "not a key" })).toThrow(/private key/);
    expect(enableBankingFromEnv({ ENABLE_BANKING_APP_ID: CFG.appId, ENABLE_BANKING_PRIVATE_KEY: PEM })?.appId).toBe(CFG.appId);
    const dir = mkdtempSync(join(tmpdir(), "eb-"));
    writeFileSync(join(dir, "key.pem"), PEM);
    expect(enableBankingFromEnv({ ENABLE_BANKING_APP_ID: CFG.appId, ENABLE_BANKING_PRIVATE_KEY_PATH: join(dir, "key.pem") })?.privateKeyPem).toBe(PEM);
  });
});

describe("bank sync not configured", () => {
  let ctx: TestCtx;
  let c: Client;
  beforeAll(async () => {
    ctx = await setup({ now: () => NOW });
    c = await loggedIn(ctx);
  });
  afterAll(() => ctx.close());

  test("reports not configured; the rest of the bank API works", async () => {
    const r = await c.get(`${BANK}/connections`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ configured: false, connections: [] });
    const s = await c.post(`${BANK}/connections`, { aspspName: "Revolut", aspspCountry: "LT" });
    expect([s.status, s.body?.error?.code]).toEqual([503, "bank_sync_not_configured"]);
    expect((await c.get(`${BANK}/accounts`)).status).toBe(200);
  });
});

// ---- configured, with a stubbed API ----

interface Fake extends EnableBankingApi {
  starts: any[];
  codes: string[];
  calls: { uid: string; dateFrom: string; dateTo: string; continuationKey?: string }[];
  pages: Map<string, { transactions: EbTransaction[]; continuation_key?: string | null }[]>;
  accounts: EbAccount[];
  failWith: EnableBankingError | null;
}

function fakeApi(): Fake {
  const f: Fake = {
    starts: [],
    codes: [],
    calls: [],
    pages: new Map(),
    accounts: [],
    failWith: null,
    async aspsps(country) {
      return [{ name: "Revolut", country, psu_types: ["personal", "business"], maximum_consent_validity: 90 * 86400 }];
    },
    async startAuth(body) {
      f.starts.push(body);
      return { url: `https://auth.eb.test/start?n=${f.starts.length}` };
    },
    async createSession(code) {
      f.codes.push(code);
      return { session_id: `sess-${f.codes.length}`, accounts: f.accounts, aspsp: { name: "Revolut", country: "LT" }, access: { valid_until: "2027-02-18T12:00:00Z" } };
    },
    async transactions(uid, q) {
      f.calls.push({ uid, ...q });
      if (f.failWith) throw f.failWith;
      const list = f.pages.get(uid) ?? [{ transactions: [] }];
      const i = q.continuationKey ? Number(q.continuationKey.slice(1)) : 0;
      return list[i]!;
    },
  };
  return f;
}

describe("bank sync with Enable Banking", () => {
  let ctx: TestCtx;
  let c: Client;
  const fake = fakeApi();

  beforeAll(async () => {
    ctx = await setup({ now: () => NOW }, { bankApi: fake });
    c = await loggedIn(ctx);
  });
  afterAll(() => ctx.close());

  async function connect(accounts: EbAccount[]) {
    fake.accounts = accounts;
    const r = await c.post(`${BANK}/connections`, { aspspName: "Revolut", aspspCountry: "LT" });
    expect(r.status).toBe(201);
    const state = fake.starts.at(-1).state as string;
    const cb = await c.post(`${BANK}/connections/callback`, { code: `code-${fake.starts.length}`, state });
    expect(cb.status).toBe(200);
    return { id: r.body.id as string, state, body: cb.body };
  }
  const accountsOf = async (connectionId: string) => ctx.db`select * from bank_accounts where connection_id = ${connectionId} order by name`;
  const sync = (id: string) => c.post(`${BANK}/connections/${id}/sync`, {});

  test("connect: redirects with a hashed state and our callback; reports status", async () => {
    const r = await c.post(`${BANK}/connections`, { aspspName: "Revolut", aspspCountry: "LT" });
    expect(r.status).toBe(201);
    expect(r.body.url).toBe("https://auth.eb.test/start?n=1");
    const s = fake.starts[0];
    expect(s.redirect_url).toBe(`${ORIGIN}/bank/callback`);
    expect(s.aspsp).toEqual({ name: "Revolut", country: "LT" });
    expect(s.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(s.access.valid_until)).toBeLessThanOrEqual(NOW.getTime() + 90 * 86400_000);
    const [row] = await ctx.db`select * from bank_connections where id = ${r.body.id}`;
    expect(JSON.stringify(row)).not.toContain(s.state);
    const list = await c.get(`${BANK}/connections`);
    expect(list.body.configured).toBe(true);
    expect(list.body.connections.find((x: any) => x.id === r.body.id).status).toBe("pending");
  });

  test("callback with an unknown, expired or reused state is rejected without creating a session", async () => {
    const before = fake.codes.length;
    const bad = await c.post(`${BANK}/connections/callback`, { code: "x", state: "A".repeat(43) });
    expect([bad.status, bad.body?.error?.code]).toEqual([400, "bank_state_invalid"]);

    await c.post(`${BANK}/connections`, { aspspName: "Revolut", aspspCountry: "LT" });
    const old = fake.starts.at(-1).state;
    await ctx.db`update bank_connections set state_expires_at = ${new Date(NOW.getTime() - 60_000)} where status = 'pending'`;
    const expired = await c.post(`${BANK}/connections/callback`, { code: "x", state: old });
    expect([expired.status, expired.body?.error?.code]).toEqual([400, "bank_state_invalid"]);
    expect(fake.codes.length).toBe(before);

    const ok = await connect([]);
    const again = await c.post(`${BANK}/connections/callback`, { code: "y", state: ok.state });
    expect([again.status, again.body?.error?.code]).toEqual([400, "bank_state_invalid"]);
    expect(fake.codes.length).toBe(before + 1);
  });

  test("callback attaches an account by IBAN and currency, creates the rest", async () => {
    const own = await c.post(`${BANK}/accounts`, { name: "Revolut PLN", provider: "revolut", currency: "PLN", iban: "PL35111111110000000000000001" });
    const { id, body } = await connect([
      { uid: "uid-pln", identification_hash: "hash-pln", account_id: { iban: "PL35111111110000000000000001" }, name: "Main", currency: "PLN" },
      { uid: "uid-eur", identification_hash: "hash-eur", account_id: { iban: "LT601010012345678901" }, name: "Main", currency: "EUR" },
    ]);
    expect(body.status).toBe("active");
    expect(body.validUntil).toBe("2027-02-18T12:00:00.000Z");
    const accs = await accountsOf(id);
    expect(accs.map((a: any) => [a.currency, a.provider_account_uid, a.id === own.body.id])).toEqual([
      ["EUR", "uid-eur", false],
      ["PLN", "uid-pln", true],
    ].sort((a, b) => (a[0]! < b[0]! ? -1 : 1)) as any);
  });

  test("sync follows continuation_key, skips pending rows and feeds the review queue; overlap dedups", async () => {
    const { id } = await connect([{ uid: "uid-a", identification_hash: "hash-a", account_id: { iban: "PL66222222220000000000000002" }, name: "A", currency: "PLN" }]);
    fake.pages.set("uid-a", [
      { transactions: [tx({ amount: "10.00", entry_reference: "R1", creditor: { name: "Kawiarnia" } }), tx({ amount: "5.00", status: "PDNG", entry_reference: "P" })], continuation_key: "k1" },
      { transactions: [tx({ amount: "4.00", creditor: { name: "Parking" } }), tx({ amount: "4.00", creditor: { name: "Parking" } })], continuation_key: null },
    ]);
    fake.calls.length = 0;
    const r1 = await sync(id);
    expect(r1.status).toBe(200);
    expect(fake.calls.map((x) => [x.uid, x.dateFrom, x.dateTo, x.continuationKey])).toEqual([
      ["uid-a", "2026-08-22", "2026-11-20", undefined],
      ["uid-a", "2026-08-22", "2026-11-20", "k1"],
    ]);
    expect(r1.body.accounts.map((a: any) => [a.imported, a.alreadyImported])).toEqual([[3, 0]]);
    const [acc] = await accountsOf(id);
    const queue = (await c.get(`${BANK}/review`)).body.rows.filter((x: any) => x.accountId === acc.id);
    expect(queue.length).toBe(3);

    // Second sync overlaps: same rows again plus one new one.
    fake.pages.set("uid-a", [
      { transactions: [tx({ amount: "10.00", entry_reference: "R1", creditor: { name: "Kawiarnia" } }), tx({ amount: "4.00", creditor: { name: "Parking" } }), tx({ amount: "4.00", creditor: { name: "Parking" } }), tx({ amount: "99.00", entry_reference: "R2", day: "2026-11-19" })] },
    ]);
    fake.calls.length = 0;
    const r2 = await sync(id);
    expect(fake.calls.map((x) => x.dateFrom)).toEqual(["2026-11-15"]);
    expect(r2.body.accounts.map((a: any) => [a.imported, a.alreadyImported])).toEqual([[1, 3]]);
    const list = (await c.get(`${BANK}/connections`)).body.connections.find((x: any) => x.id === id);
    expect(list.lastSyncAt).toBe(NOW.toISOString());
  });

  test("a re-sync after a file import of the same period adds nothing when the ids match", async () => {
    const { id } = await connect([{ uid: "uid-biz", identification_hash: "hash-biz", account_id: { iban: "LT601010012345678902" }, name: "EUR Main", currency: "EUR" }]);
    const [acc] = await accountsOf(id);
    const headers = { origin: ORIGIN, cookie: c.cookie, "content-type": "application/octet-stream", "x-file-name": "rev.csv" };
    const file = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "revolut-business.csv")));
    const up = await ctx.app.fetch(new Request(`${ORIGIN}${BANK}/accounts/${acc.id}/imports`, { method: "POST", headers, body: file }));
    expect(up.status).toBe(201);
    fake.pages.set("uid-biz", [
      {
        transactions: [
          tx({ amount: "500.00", ind: "CRDT", cur: "EUR", day: "2026-11-10", entry_reference: "00000000-0000-4000-8000-000000000001", debtor: { name: "Acme Example Ltd" } }),
          tx({ amount: "25.50", cur: "EUR", day: "2026-11-11", entry_reference: "00000000-0000-4000-8000-000000000002" }),
        ],
      },
    ]);
    const r = await sync(id);
    expect(r.status).toBe(200);
    expect(r.body.accounts.map((a: any) => [a.imported, a.alreadyImported])).toEqual([[0, 2]]);
  });

  test("foreign rows get the NBP rate through the same pipeline", async () => {
    const { id } = await connect([{ uid: "uid-fx", identification_hash: "hash-fx", name: "EUR", currency: "EUR" }]);
    fake.pages.set("uid-fx", [{ transactions: [tx({ amount: "500.00", ind: "CRDT", cur: "EUR", entry_reference: "FX1" })] }]);
    expect((await sync(id)).status).toBe(200);
    const [acc] = await accountsOf(id);
    const [row] = await ctx.db`select pln_minor, fx_rate from bank_transactions where bank_account_id = ${acc.id}`;
    expect([Number(row.pln_minor), row.fx_rate]).toEqual([199380, "3.9876"]);
  });

  test("lapsed consent is an explicit reconnect state, not an empty success", async () => {
    const a = await connect([{ uid: "uid-x", identification_hash: "hash-x", name: "X", currency: "PLN" }]);
    await ctx.db`update bank_connections set valid_until = ${new Date(NOW.getTime() - 1000)} where id = ${a.id}`;
    fake.calls.length = 0;
    const r = await sync(a.id);
    expect([r.status, r.body?.error?.code]).toEqual([409, "bank_reconnect_needed"]);
    expect(fake.calls.length).toBe(0);

    const b = await connect([{ uid: "uid-y", identification_hash: "hash-y", name: "Y", currency: "PLN" }]);
    fake.failWith = new EnableBankingError(401, "EXPIRED_SESSION", "Session is expired");
    const r2 = await sync(b.id);
    fake.failWith = null;
    expect([r2.status, r2.body?.error?.code]).toEqual([409, "bank_reconnect_needed"]);
    const list = (await c.get(`${BANK}/connections`)).body.connections;
    expect([a.id, b.id].map((x) => list.find((y: any) => y.id === x).status)).toEqual(["reconnect_needed", "reconnect_needed"]);
    // A later sync of the same connection stays explicit too.
    const r3 = await sync(b.id);
    expect([r3.status, r3.body?.error?.code]).toEqual([409, "bank_reconnect_needed"]);
  });

  test("the periodic run syncs only active connections that are due", async () => {
    const { id } = await connect([{ uid: "uid-due", identification_hash: "hash-due", name: "Due", currency: "PLN" }]);
    fake.pages.set("uid-due", [{ transactions: [tx({ amount: "1.00", entry_reference: "D1" })] }]);
    fake.calls.length = 0;
    const res = await syncDue({ db: ctx.db, fx: undefined, bankApi: fake }, NOW);
    expect(fake.calls.map((x) => x.uid)).toContain("uid-due");
    expect(res.find((x) => x.connectionId === id)?.ok).toBe(true);
    fake.calls.length = 0;
    await syncDue({ db: ctx.db, fx: undefined, bankApi: fake }, new Date(NOW.getTime() + 60_000));
    expect(fake.calls.map((x) => x.uid)).not.toContain("uid-due");
  });
});
