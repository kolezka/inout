// bun test ./tests/e2e/ksef-environments.ts (optional E2E_ARTIFACTS directory). Loopback API, disposable DB, no worker.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { buildWeb } from "../../scripts/build-web.ts";
import { warsawDay } from "../../apps/web/src/lib/route.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { loggedIn, OWNER, setup, type TestCtx } from "../helpers.ts";
import { launch, type Browser, type Page } from "./cdp.ts";

let ctx: TestCtx, server: Bun.Server<undefined>, browser: Browser, page: Page;
const invoices = "/api/v1/invoicing/invoices";
const ids = new Map<string, string>();
const writes: string[] = [];
let offline = false;
let nextPage: "fail" | "pay" | null = null;
const switches = ["test", "prod", "demo", "test"] as const;

beforeAll(async () => {
  await buildWeb();
  ctx = await setup({ staticDir: join(import.meta.dir, "../../dist/web"), allowKsefProduction: true });
  const c = await loggedIn(ctx);
  const seller = "/api/v1/invoicing/seller";
  expect((await c.put(seller, { name: "Firma Przykładowa", nip: generateSyntheticNip(), addressLine1: "Testowa 1", vatStatus: "vat" })).status).toBe(200);
  const buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Studio Przykład", nip: generateSyntheticNip(), addressLine1: "Testowa 2" })).body.id;
  const today = warsawDay(new Date());
  for (const [environment, state] of [["prod", "accepted"], ["prod", "queued"], ["demo", "accepted"], ["test", "accepted"], ["test", "queued"], ["demo", "not_sent"]] as const) {
    ctx.config.ksefEnvironment = environment;
    if (environment === "prod" && state === "accepted") {
      const { revision } = (await c.get(seller)).body;
      expect((await c.post(`${seller}/confirm`, { revision, environment, confirmed: true })).status).toBe(200);
    }
    const draft = await c.post(invoices, { buyerId, issueDate: today, saleDate: today, dueDate: today,
      lines: [{ name: "Projekt", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }] });
    const id = draft.body.id;
    expect((await c.post(`${invoices}/${id}/issue`)).status).toBe(200);
    ids.set(`${environment}-${state}`, id);
    if (state === "not_sent") continue;
    const manual = environment === "test" && state === "accepted";
    const at = state === "accepted" ? new Date().toISOString() : null;
    await ctx.db`insert into ksef_submissions (invoice_id, environment, state, delivery_method, schema_code, xml, xml_sha256_b64,
        ksef_number, session_reference, upo_xml, upo_sha256, accepted_at, manual_submitted_at, cancelled_at)
      values (${id}, ${environment}, ${state}, ${manual ? "manual" : "automatic"}, 'FA (3)', '<fixture/>', 'fixture',
        ${at ? '1234567890-20260101-123456789ABC-01' : null}, ${at ? 'fixture' : null}, ${at ? '<upo/>' : null}, ${at ? 'fixture' : null},
        ${at}, ${manual ? at : null}, ${at ? null : new Date().toISOString()})`;
  }
  await ctx.db`insert into jobs (queue, payload, dedupe_key, state)
    select 'ksef', jsonb_build_object('submissionId', id), 'ksef:' || id, 'done' from ksef_submissions where cancelled_at is not null`;
  expect((await c.del(`${invoices}/${ids.get("prod-queued")}`)).status).toBe(200);
  ctx.config.ksefEnvironment = "test";
  const correction = await c.post(`${invoices}/${ids.get("test-accepted")}/corrections`, {
    buyerId, issueDate: today, saleDate: today, dueDate: today, correctionReason: "Rabat",
    lines: [{ name: "Projekt", unit: "szt.", quantity: "1", unitNetPrice: "90.00", vatRate: "23" }],
  });
  expect(correction.status).toBe(201);
  const held = correction.body.id;
  expect((await c.post(`${invoices}/${held}/issue`)).status).toBe(200);
  ids.set("test-held", held);
  await ctx.db`with submission as (
    insert into ksef_submissions (invoice_id, environment, state, schema_code, xml, xml_sha256_b64)
    values (${held}, 'test', 'queued', 'FA (3)', '<fixture/>', 'fixture') returning id)
    insert into jobs (queue, payload, dedupe_key, state)
    select 'ksef', jsonb_build_object('submissionId', id), 'ksef:' || id, 'held' from submission`;
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === invoices && url.searchParams.has("before")) {
      if (nextPage === "fail") return new Response("Offline page", { status: 503 });
      if (nextPage === "pay") {
        nextPage = null;
        const payment = await c.post(`${invoices}/${ids.get("prod-accepted")}/payments`, {
          newTransaction: { amountMinor: 12300, occurredAt: new Date().toISOString() },
        });
        if (payment.status !== 201) throw new Error(`Synthetic payment failed: ${payment.status}`);
      }
    }
    if (req.method !== "GET" && new URL(req.url).pathname.startsWith("/api/v1/invoicing/")) writes.push(req.url);
    if (offline && ["/api/v1/invoicing/seller", `${invoices}/${ids.get("prod-queued")}/ksef`, `${invoices}/${ids.get("test-accepted")}/ksef`, `${invoices}/${ids.get("demo-not_sent")}/ksef`].includes(new URL(req.url).pathname))
      return new Response("Offline fixture", { status: 503 });
    return ctx.app.fetch(req);
  } });
  ctx.config.extraOrigins = [server.url.origin];
  browser = await launch();
  page = browser.page;
  await page.goto(`${server.url}#invoices`);
  await page.fill("#u", OWNER.username);
  await page.fill("#p", OWNER.password);
  await page.click("button[type=submit]");
  await page.waitFor("!!document.querySelector('[data-testid=invoice-list] .row')");
}, 30_000);
afterAll(async () => {
  await browser?.close();
  server?.stop(true);
  await ctx?.close();
});

async function open(active: typeof switches[number], key?: string) {
  ctx.config.ksefEnvironment = active;
  await page.goto("about:blank");
  await page.goto(`${server.url}#invoices${key ? `/${ids.get(key)}` : ""}`);
  await page.waitFor(key ? "!!document.querySelector('[data-testid=ksef]:not([aria-busy=true])')" : "document.querySelectorAll('[data-testid=invoice-list] .row').length === 6");
}

async function render(name: string) {
  for (const [width, height] of [[1440, 1080], [390, 844]] as const) {
    await page.viewport(width, height, width === 390);
    for (const value of ["light", "dark"]) {
      await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
      await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
      await page.eval(name === "list" && width === 390 ? "document.querySelector('[data-testid=invoice-list]').scrollIntoView({block:'center'})" : "scrollTo(0,0)");
      expect(await page.eval("document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('[data-testid=ksef-status],.step .lbl')].every(e => e.getBoundingClientRect().right <= innerWidth)")).toBe(true);
      if (process.env.E2E_ARTIFACTS) await page.screenshot(join(process.env.E2E_ARTIFACTS, `${name}-${width}-${value}.png`));
    }
  }
  expect(page.consoleErrors).toEqual([]);
}

test("mixed list keeps acceptance in its original environment; scope and state filters intersect", async () => {
  for (const active of switches) {
    await open(active);
    const list = await page.text("[data-testid=invoice-list]");
    for (const label of ["TEST · przyjęta", "DEMO · przyjęta", "PROD · przyjęta", "TEST · wstrzymana", "DEMO · niewysłana"])
      expect(list).toContain(`KSeF ${label}`);
    expect(await page.text("[data-testid=active-ksef]")).toContain(active.toUpperCase());
    if (active === "prod") await render("list");
    await page.fill("[data-testid=invoice-environment]", active);
    await page.fill("[data-testid=invoice-ksef]", "accepted");
    expect(await page.eval("[...document.querySelectorAll('[data-testid=ksef-status]')].map(e => e.textContent)")).toEqual([`KSeF ${active.toUpperCase()} · przyjęta`]);
    expect((await page.text("[data-testid=receivables-total]")).replace(/\s/g, "")).toBe("602,70zł");
  }
  expect(writes).toEqual([]);
}, 30_000);

test("direct links keep progress, receipt and manual confirmation attached to the recorded environment", async () => {
  for (const active of switches) {
    for (const env of ["test", "demo", "prod"]) {
      await open(active, `${env}-accepted`);
      const label = `KSeF ${env.toUpperCase()}`;
      expect(await page.text("[data-testid=steps]")).toContain(label);
      expect(await page.text("[data-testid=ksef]")).toContain(`${label} · Przyjęta`);
      expect(await page.text("[data-testid=ksef] a")).toContain(`UPO (${env.toUpperCase()})`);
      if (env === "test") expect(await page.text("[data-testid=manual-accepted]")).toContain("KSeF TEST przyjął");
      if (active !== env) expect(await page.text("[data-testid=next]")).toContain(`Aktywne środowisko: ${active.toUpperCase()}`);
      if (active === "prod" && env === "test") await render("detail");
    }
  }
  expect(writes).toEqual([]);
}, 30_000);

test("switching away hides resume, send and manual confirmation; switching back restores them without writing", async () => {
  for (const [env, state, action] of [["test", "queued", "resume-ksef"], ["demo", "not_sent", "send-ksef"]] as const) {
    for (const active of [env, "prod", env] as const) {
      await open(active, `${env}-${state}`);
      for (const button of [action, "manual-ksef", "duplicate"])
        expect(await page.eval(`!!document.querySelector('[data-testid=${button}]')`)).toBe(active === env);
    }
  }
  expect(writes).toEqual([]);
}, 30_000);

test("a held correction is paused even in another environment, not on its way or resumable", async () => {
  await open("prod");
  expect(await page.eval("[...document.querySelectorAll('[data-testid=invoice-list] .row')].find(row => row.textContent.includes('(korekta)')).textContent")).toContain("wstrzymana");
  await page.fill("[data-testid=invoice-ksef]", "paused");
  expect(await page.text("[data-testid=invoice-list]")).toContain("(korekta)");
  await page.fill("[data-testid=invoice-ksef]", "pending");
  expect(await page.text("[data-testid=invoice-list]")).not.toContain("(korekta)");
  for (const active of ["prod", "test"] as const) {
    await open(active, "test-held");
    expect(await page.text("[data-testid=ksef]")).toContain("KSeF TEST · Wysyłka wstrzymana");
    expect(await page.eval("!!document.querySelector('[data-testid=resume-ksef]')")).toBe(false);
  }
  expect(writes).toEqual([]);
}, 30_000);

test("failed secondary reads leave the invoice and stored UPO visible without enabling delivery", async () => {
  offline = true;
  try {
    for (const key of ["test-accepted", "demo-not_sent"]) {
      ctx.config.ksefEnvironment = key === "test-accepted" ? "prod" : "demo";
      await page.goto("about:blank");
      await page.goto(`${server.url}#invoices/${ids.get(key)}`);
      await page.waitFor("!!document.querySelector('.error[role=alert]')");
      expect(await page.eval("!!document.querySelector('[data-testid=download-pdf]')")).toBe(true);
      if (key === "test-accepted") expect(await page.text("[data-testid=ksef] a")).toContain("UPO (TEST)");
      expect(await page.eval("!!document.querySelector('[data-testid=send-ksef], [data-testid=manual-ksef]')")).toBe(false);
    }
  } finally { offline = false; }
  expect(writes).toEqual([]);
}, 30_000);

test("a failed delivery read must not leave a restore action that can requeue PROD", async () => {
  offline = true;
  try {
    ctx.config.ksefEnvironment = "prod";
    await page.goto("about:blank");
    await page.goto(`${server.url}#invoices/${ids.get("prod-queued")}`);
    await page.waitFor("!!document.querySelector('.error[role=alert]')");
    expect(await page.text("[data-testid=deleted-banner]")).toContain("Faktura usunięta");
    expect(await page.eval("!!document.querySelector('[data-testid=restore]:enabled')")).toBe(false);
  } finally { offline = false; }
  expect(writes).toEqual([]);
}, 30_000);

test("accepted with receipt retrieval held stays accepted and calls out the missing UPO", async () => {
  const id = ids.get("demo-accepted");
  await ctx.db`with stopped as (update ksef_submissions set upo_xml = null, upo_sha256 = null where invoice_id = ${id} returning id)
    insert into jobs (queue, payload, dedupe_key, state)
    select 'ksef', jsonb_build_object('submissionId', id), 'ksef:' || id, 'held' from stopped`;
  try {
    await open("prod");
    expect(await page.text("[data-testid=invoice-list]")).toContain("Brak UPO");
    await page.fill("[data-testid=invoice-ksef]", "problem");
    expect(await page.text("[data-testid=invoice-list]")).toContain("KSeF DEMO · przyjęta");
    for (const active of ["prod", "demo"] as const) {
      await open(active, "demo-accepted");
      expect(await page.text("[data-testid=ksef]")).toContain("KSeF DEMO · Przyjęta");
      expect(await page.text("[data-testid=upo-held]")).toContain("Brak UPO");
      expect(await page.eval("!!document.querySelector('[data-testid=send-ksef], [data-testid=resume-ksef]')")).toBe(false);
    }
  } finally {
    await ctx.db`delete from jobs where dedupe_key = (select 'ksef:' || id from ksef_submissions where invoice_id = ${id})`;
    await ctx.db`update ksef_submissions set upo_xml = '<upo/>', upo_sha256 = 'fixture' where invoice_id = ${id}`;
  }
  expect(writes).toEqual([]);
}, 30_000);

async function extraDrafts(newer: boolean) {
  await ctx.db`insert into invoices (kind, environment, series_id, buyer_id, issue_date, sale_date, due_date, created_at, notes)
    select 'vat', environment, series_id, buyer_id, issue_date, sale_date, due_date,
      now() + case when ${newer} then interval '1 day' else interval '-1 day' end, 'page fixture'
    from invoices cross join generate_series(1,501) where id = ${ids.get("test-accepted")}`;
}

async function loadPages(mode: typeof nextPage) {
  nextPage = mode;
  await page.goto("about:blank");
  await page.goto(`${server.url}#invoices`);
  await page.waitFor("document.querySelectorAll('[data-testid=invoice-list] .row').length === 10 || !!document.querySelector('[role=alert]')");
}

test("a failed later page keeps known receipts visible without reporting partial totals", async () => {
  await extraDrafts(false);
  try {
    await loadPages("fail");
    expect(await page.text("[data-testid=invoice-list]")).toContain("KSeF PROD · przyjęta");
    expect(await page.text("[role=alert]")).toContain("Lista niepełna");
    expect(await page.eval("!!document.querySelector('[data-testid=receivables-total]')")).toBe(false);
  } finally {
    nextPage = null;
    await ctx.db`delete from invoices where status = 'draft' and notes = 'page fixture'`;
  }
  expect(writes).toEqual([]);
}, 30_000);

test("PROD acceptance stays searchable past 501 newer drafts and a payment between pages", async () => {
  await extraDrafts(true);
  await loadPages("pay");
  expect(await page.text("[data-testid=invoice-tabs] .cnt")).toBe("507");
  await page.fill("[data-testid=invoice-environment]", "prod");
  await page.fill("[data-testid=invoice-ksef]", "accepted");
  expect(await page.text("[data-testid=invoice-list]")).toContain("KSeF PROD · przyjęta");
  expect(await page.text(".active-f")).toContain("1 z 507");
  expect(await page.text("[data-testid=invoice-list]")).toContain("Opłacona");
  expect((await page.text("[data-testid=receivables-total]")).replace(/\s/g, "")).toBe("479,70zł");
  expect(writes).toEqual([]);
}, 30_000);
