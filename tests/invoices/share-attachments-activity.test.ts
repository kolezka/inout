// Attachments, public link and activity. Design: docs/design/invoice-detail-parity.md, Phase 4.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { loggedIn, ORIGIN, setup, type Client, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import type { PdfRenderer } from "../../apps/api/src/modules/invoices/pdf.ts";
import { MAX_FILE } from "../../apps/api/src/uploads.ts";

const API = "/api/v1/invoicing";
const PUBLIC = "/api/v1/public/invoices";
const PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const fakePdf: PdfRenderer = {
  async render(html) {
    return new TextEncoder().encode(`%PDF-fake ${html.length}`);
  },
  visibleText: async (html) => html,
  async close() {},
};

let ctx: TestCtx;
let c: Client;
let buyerId: string;

const draftBody = () => ({
  buyerId,
  issueDate: "2026-12-01",
  saleDate: "2026-11-30",
  dueDate: "2026-12-15",
  paymentMethod: "transfer",
  lines: [{ name: "Usługa", unit: "szt.", quantity: "2", unitNetPrice: "100.00", vatRate: "23" }],
});
async function draft() {
  const d = await c.post(`${API}/invoices`, draftBody());
  expect(d.status).toBe(201);
  return d.body.id as string;
}
async function issued() {
  const id = await draft();
  expect((await c.post(`${API}/invoices/${id}/issue`, {})).status).toBe(200);
  return id;
}
/** No cookie and no Origin: what a stranger with the link sends. */
const anon = (path: string, init: RequestInit = {}) => ctx.app.fetch(new Request(`${ORIGIN}${path}`, init));
const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
async function attach(id: string, bytes: Uint8Array, name: string, headers: Record<string, string> = {}) {
  const res = await ctx.app.fetch(
    new Request(`${ORIGIN}${API}/invoices/${id}/attachments`, {
      method: "POST",
      headers: { cookie: c.cookie, origin: ORIGIN, "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(name), ...headers },
      body: bytes as Uint8Array<ArrayBuffer>,
    }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
async function events(id: string) {
  const ev = (await c.get(`${API}/invoices/${id}`)).body.events;
  expect(ev).toBeArray();
  return (ev as { kind: string; source: string; at: string }[]).map((e) => `${e.kind}:${e.source}`);
}
async function share(id: string) {
  const r = await c.post(`${API}/invoices/${id}/share`, {});
  expect(r.status).toBe(201);
  return tokenOf(r.body.url);
}

beforeAll(async () => {
  ctx = await setup({}, { pdf: fakePdf });
  c = await loggedIn(ctx);
  await c.put(`${API}/seller`, { name: "Sprzedawca", nip: generateSyntheticNip(), addressLine1: "ul. Testowa 1", vatStatus: "vat" });
  buyerId = (await c.post(`${API}/buyers`, { name: "Nabywca", nip: generateSyntheticNip(), addressLine1: "ul. Przykładowa 2" })).body.id;
});
afterAll(() => ctx.close());

describe("public link", () => {
  test("only an issued invoice can be shared", async () => {
    const id = await draft();
    const r = await c.post(`${API}/invoices/${id}/share`, {});
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("conflict");
  });

  test("enable gives a URL once; HTML and PDF open without a session, with no-store, noindex and a locked-down CSP", async () => {
    const id = await issued();
    const on = await c.post(`${API}/invoices/${id}/share`, {});
    expect(on.status).toBe(201);
    expect(on.body.url).toStartWith(`${ORIGIN}/api/v1/public/invoices/`);
    const token = tokenOf(on.body.url);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const html = await anon(`${PUBLIC}/${token}`);
    expect(html.status).toBe(200);
    const [inv] = await ctx.db`select document_html from invoices where id = ${id}`;
    expect(await html.text()).toBe(inv.document_html);
    expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(html.headers.get("cache-control")).toBe("no-store");
    expect(html.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(html.headers.get("referrer-policy")).toBe("no-referrer");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    const csp = html.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("sandbox");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("script-src");
    expect(html.headers.get("set-cookie")).toBeNull();

    const pdf = await anon(`${PUBLIC}/${token}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(new TextDecoder().decode(await pdf.arrayBuffer())).toStartWith("%PDF-fake");
    expect(pdf.headers.get("cache-control")).toBe("no-store");
    expect(pdf.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(pdf.headers.get("content-disposition")).toStartWith("inline;");

    // Only the hash is stored, and the detail never shows the token again.
    const rows = await ctx.db`select encode(token_hash, 'hex') as h, * from invoice_shares where invoice_id = ${id}`;
    expect(rows).toHaveLength(1);
    expect(rows[0].h).toBe(sha256(token));
    expect(JSON.stringify(rows)).not.toContain(token);
    const detail = (await c.get(`${API}/invoices/${id}`)).body;
    expect(detail.share).toEqual({ active: true, createdAt: expect.any(String) });
    expect(JSON.stringify(detail)).not.toContain(token);
  });

  test("regenerate invalidates the old token; disable clears it", async () => {
    const id = await issued();
    const first = await share(id);
    const second = await share(id);
    expect(second).not.toBe(first);
    expect((await anon(`${PUBLIC}/${first}`)).status).toBe(404);
    expect((await anon(`${PUBLIC}/${first}/pdf`)).status).toBe(404);
    expect((await anon(`${PUBLIC}/${second}`)).status).toBe(200);
    const off = await c.del(`${API}/invoices/${id}/share`);
    expect(off.status).toBe(200);
    expect((await anon(`${PUBLIC}/${second}`)).status).toBe(404);
    expect((await anon(`${PUBLIC}/${second}/pdf`)).status).toBe(404);
    expect((await c.get(`${API}/invoices/${id}`)).body.share).toEqual({ active: false, createdAt: null });
  });

  test("unknown, malformed and draft tokens are 404 with the same body; no session behaviour leaks", async () => {
    const unknown = await anon(`${PUBLIC}/${"A".repeat(43)}`);
    expect(unknown.status).toBe(404);
    const body = await unknown.text();
    expect(unknown.headers.get("cache-control")).toBe("no-store");
    expect(unknown.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    for (const p of [`${PUBLIC}/short`, `${PUBLIC}/${"A".repeat(43)}/pdf`, `${PUBLIC}/${"A".repeat(42)}%2F`, "/api/v1/public/other"]) {
      const r = await anon(p);
      expect(r.status).toBe(404);
    }
    // A share row for a draft (not reachable through the API) still does not publish it.
    const id = await draft();
    const token = "B".repeat(43);
    await ctx.db`insert into invoice_shares (invoice_id, token_hash) values (${id}, ${createHash("sha256").update(token).digest()})`;
    const d = await anon(`${PUBLIC}/${token}`);
    expect(d.status).toBe(404);
    expect(await d.text()).toBe(body);
    expect((await anon(`${PUBLIC}/${token}/pdf`)).status).toBe(404);
    // Writes are not routed at all, so no Origin check or session lookup is reachable.
    expect((await anon(`${PUBLIC}/${token}`, { method: "POST" })).status).toBe(404);
    // A logged-in cookie does not touch the session.
    const [before] = await ctx.db`select max(last_seen_at) as t from sessions`;
    await anon(`${PUBLIC}/${"A".repeat(43)}`, { headers: { cookie: c.cookie } });
    const [after] = await ctx.db`select max(last_seen_at) as t from sessions`;
    expect(after.t).toEqual(before.t);
  });

  test("share needs a session", async () => {
    const id = await issued();
    expect((await anon(`${API}/invoices/${id}/share`, { method: "POST", headers: { origin: ORIGIN } })).status).toBe(401);
  });
});

describe("attachments", () => {
  test("upload, list in detail, download with a safe filename and nosniff, delete", async () => {
    const id = await issued();
    const name = 'umowa "x"\r\n;ząb.pdf';
    const up = await attach(id, PDF, name);
    expect(up.status).toBe(201);
    expect(up.body.attachment).toMatchObject({ fileName: 'umowa "x"__;ząb.pdf', mime: "application/pdf", size: PDF.length });
    const png = await attach(id, PNG, "zdjęcie.png");
    expect(png.status).toBe(201);
    const list = (await c.get(`${API}/invoices/${id}`)).body.attachments;
    expect(list.map((a: any) => a.fileName)).toEqual(['umowa "x"__;ząb.pdf', "zdjęcie.png"]);

    const dl = await ctx.app.fetch(new Request(`${ORIGIN}${API}/invoices/${id}/attachments/${up.body.attachment.id}`, { headers: { cookie: c.cookie } }));
    expect(dl.status).toBe(200);
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(PDF);
    expect(dl.headers.get("content-type")).toBe("application/pdf");
    expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
    const cd = dl.headers.get("content-disposition")!;
    expect(cd).toBe(`attachment; filename="umowa _x____z_b.pdf"; filename*=UTF-8''${encodeURIComponent('umowa "x"__;ząb.pdf').replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`);
    expect(cd).not.toMatch(/[\r\n]/);

    expect((await c.del(`${API}/invoices/${id}/attachments/${up.body.attachment.id}`)).status).toBe(200);
    expect((await c.get(`${API}/invoices/${id}/attachments/${up.body.attachment.id}`)).status).toBe(404);
    expect((await c.get(`${API}/invoices/${id}`)).body.attachments.map((a: any) => a.fileName)).toEqual(["zdjęcie.png"]);
  });

  test("same limits and type sniffing as received uploads", async () => {
    const id = await draft();
    const txt = await attach(id, new TextEncoder().encode("hello"), "notes.pdf");
    expect(txt.status).toBe(400);
    expect(txt.body.error.details.field).toBe("file");
    const empty = await attach(id, new Uint8Array(), "empty.pdf");
    expect(empty.status).toBe(400);
    const big = new Uint8Array(MAX_FILE + 1);
    big.set(PDF);
    const tooBig = await attach(id, big, "big.pdf");
    expect(tooBig.status).toBe(413);
    // The raw-body limit is lifted for this route only, so a file over 256 KB but under the cap goes through.
    const mid = new Uint8Array(300 * 1024);
    mid.set(PDF);
    expect((await attach(id, mid, "mid.pdf")).status).toBe(201);
  });

  test("unknown invoice and unknown attachment are 404", async () => {
    expect((await attach("00000000-0000-4000-8000-000000000000", PDF, "a.pdf")).status).toBe(404);
    const id = await draft();
    expect((await c.del(`${API}/invoices/${id}/attachments/00000000-0000-4000-8000-000000000000`)).status).toBe(404);
    expect((await c.get(`${API}/invoices/${id}/attachments/00000000-0000-4000-8000-000000000000`)).status).toBe(404);
  });
});

describe("deleting a draft", () => {
  test("a draft is deleted and then 404; an issued invoice is only hidden and kept", async () => {
    const id = await draft();
    const del = await c.del(`${API}/invoices/${id}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ ok: true, mode: "draft" });
    expect((await c.get(`${API}/invoices/${id}`)).status).toBe(404);
    const issuedId = await issued();
    const hidden = await c.del(`${API}/invoices/${issuedId}`);
    expect(hidden.body).toEqual({ ok: true, mode: "issued" });
    const [row] = await ctx.db`select status, deleted_at from invoices where id = ${issuedId}`;
    expect(row.status).toBe("issued");
    expect(row.deleted_at).not.toBeNull();
  });

  test("a deleted draft takes its attachments and events with it", async () => {
    const id = await draft();
    expect((await attach(id, PDF, "a.pdf")).status).toBe(201);
    expect((await c.del(`${API}/invoices/${id}`)).status).toBe(200);
    expect((await ctx.db`select count(*)::int as n from invoice_attachments where invoice_id = ${id}`)[0].n).toBe(0);
    expect((await ctx.db`select count(*)::int as n from invoice_events where invoice_id = ${id}`)[0].n).toBe(0);
  });
});

describe("activity", () => {
  test("events with source, newest first", async () => {
    const id = await issued();
    expect((await c.get(`${API}/invoices/${id}/pdf`)).status).toBe(200);
    // The inline preview is not a download.
    expect((await c.get(`${API}/invoices/${id}/pdf?inline=1`)).status).toBe(200);
    expect((await c.get(`${API}/invoices/${id}/document`)).status).toBe(200);
    const pay = await c.post(`${API}/invoices/${id}/payments`, { newTransaction: { amountMinor: 1000, occurredAt: "2026-12-02T10:00:00Z", description: "Wpłata" } });
    expect(pay.status).toBe(201);
    expect((await c.del(`${API}/invoices/${id}/payments/${pay.body.paymentId}`)).status).toBe(200);
    await c.post(`${API}/invoices/${id}/share`, {});
    await c.del(`${API}/invoices/${id}/share`);
    const a = await attach(id, PDF, "a.pdf");
    expect(a.status).toBe(201);
    await c.del(`${API}/invoices/${id}/attachments/${a.body.attachment.id}`);
    const dup = await c.post(`${API}/invoices/${id}/duplicate`, {});
    expect(dup.status).toBe(201);
    expect(await events(id)).toEqual([
      "duplicated:web",
      "attachment_removed:web",
      "attachment_added:web",
      "share_disabled:web",
      "share_enabled:web",
      "payment_removed:web",
      "payment_added:web",
      "html_downloaded:web",
      "pdf_downloaded:web",
      "issued:web",
      "created:web",
    ]);
    expect(await events(dup.body.id)).toEqual(["created:web"]);
  });

  test("an event is written in the same transaction as its action", async () => {
    const id = await draft();
    // Make the issued event insert fail: the issue must roll back with it rather than succeed silently.
    const [t] = await ctx.db`select to_regclass('invoice_events') as t`;
    expect(t.t).toBe("invoice_events");
    await ctx.db`alter table invoice_events add constraint block_issue check (kind <> 'issued') not valid`;
    try {
      const r = await c.post(`${API}/invoices/${id}/issue`, {});
      expect(r.status).toBe(500);
      const [inv] = await ctx.db`select status from invoices where id = ${id}`;
      expect(inv.status).toBe("draft");
    } finally {
      await ctx.db`alter table invoice_events drop constraint block_issue`;
    }
  });
});
