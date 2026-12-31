// Run explicitly with `bun test ./tests/e2e/recovery.ts`. Only synthetic, loopback responses, no database or KSeF.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { sveltePlugin } from "../../scripts/build-web.ts";
import { launch, type Browser, type Page } from "./cdp.ts";

const now = "2026-12-01T10:00:00Z";
const receipt = { ksefNumber: "1234567890-20261201-123456789ABC-01", environment: "test", acceptedAt: now };
const later = { number: "TEST-KOR/2/2026", sessionReference: "20261201-EE-1234567890-ABCDEF0123-01", xmlSha256: "b".repeat(43) + "=", reviewToken: "review-2" };
const base = {
  origin: "app", status: "issued", kind: "correction", currency: "USD", environment: "test", version: 7, correctedInvoiceId: "original",
  issueDate: now.slice(0, 10), saleDate: "2026-11-30", dueDate: "2026-12-15", paymentMethod: "transfer", buyerName: "Przykładowy nabywca", buyerSnapshot: { name: "Przykładowy nabywca" }, sellerSnapshot: {},
  lines: [{ name: "Usługa", quantity: "1", unit: "szt.", unitNetPrice: "100", vatRate: "np I", grossMinor: 10000, netMinor: 10000 }], buyerAccountsForTax: false,
  totals: { grossMinor: -1000, before: { grossMinor: 11000 } }, fx: { rate: "3.9876", tableNo: "230/A/NBP/2026", date: "2026-11-30" },
};
const cancelled = { state: "queued", environment: "test", deliveryMethod: "automatic", cancelledAt: now, job: { state: "done", attempts: 0 }, attempts: [{ kind: "operator", outcome: "queued" }, { kind: "operator", outcome: "cancelled" }], xmlSha256: "a".repeat(43) + "=" };
const path = "/api/v1/invoicing/invoices";
const upoXml = "<synthetic/>";
const proof = { version: 7, environment: "test", upoXml };
let browser: Browser, page: Page, server: Bun.Server<undefined>;
let preview: Record<string, unknown>, original: any, correction: any, submission: any, stale: boolean;
const writes: { url: string; body: any }[] = [];

beforeAll(async () => {
  const src = "apps/web/src";
  const app = await Bun.build({ entrypoints: [`${src}/main.ts`], target: "browser", plugins: [sveltePlugin], conditions: ["browser"], define: { "process.env.NODE_ENV": '"production"' } });
  const html = (await Bun.file(`${src}/index.html`).text()).replace("%CSS%", "/app.css").replace("%JS%", "/main.js");
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const { pathname: url, search } = new URL(req.url);
    if (req.method === "POST") {
      writes.push({ url, body: await req.json() });
      if (url === `${path}/k1/ksef/manual/verify`) return Response.json(preview);
      if (url === `${path}/k1/ksef/manual/confirm`) {
        submission = { ...receipt, state: "accepted", deliveryMethod: "manual" };
        return Response.json(submission);
      }
      if (url === `${path}/k3/repair-fx`) {
        if (stale) return Response.json({ error: { code: "version_conflict" } }, { status: 409 });
        correction = { ...correction, deletedAt: null, version: correction.version + 1, fx: original.fx, buyerAccountsForTax: writes.at(-1)!.body.buyerAccountsForTax ?? correction.buyerAccountsForTax };
        return Response.json(correction);
      }
      return new Response("Unexpected mutation", { status: 400 });
    }
    if (url === "/") return new Response(html, { headers: { "content-type": "text/html" } });
    if (url === "/main.js") return new Response(app.outputs[0]);
    if (url === "/app.css") return new Response(Bun.file(`${src}/app.css`));
    if (url === "/api/v1/auth/me") return Response.json({});
    if (url === `${path}/original`) return Response.json(original);
    if (url === `${path}/${correction.id}`) return Response.json(correction);
    if (url === `${path}/${correction.id}/ksef`) return Response.json(submission);
    if (url === path) return Response.json({ invoices: !!search === !!correction.deletedAt ? [{ ...correction, issueDate: null, ksefState: submission.state }] : [] });
    if (url.startsWith("/api/v1/invoicing/")) return Response.json({ environment: "test", invoices: [] });
    return new Response(null, { status: 404 });
  } });
  browser = await launch();
  page = browser.page;
});
afterAll(async () => { await browser?.close(); server?.stop(true); });
const $ = (name: string) => `[data-testid=${name}]`;
const has = (selector: string) => page.eval<boolean>(`!!document.querySelector('${selector}')`);
const wait = (selector: string) => page.waitFor(`!!document.querySelector('${selector}')`);
const click = (name: string) => page.click($(name));
async function open(route = `invoices/${correction.id}`) {
  await page.goto("about:blank");
  await page.goto(`${server.url}#${route}`);
  await wait(route.includes("/") ? $("ksef") : `${$("invoice-list")} button.row,${$("deleted-row")}`);
}
async function previewUpo() {
  await click("manual-ksef");
  await wait("dialog[open]");
  await page.eval(`(() => { const input = document.querySelector('#upo-file'), data = new DataTransfer(); data.items.add(new File(['${upoXml}'], 'UPO.xml')); input.files = data.files; input.dispatchEvent(new Event('change')); })()`);
  await click("verify-upo");
  await wait($("confirm-upo"));
}
async function render(name: string) {
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.viewport(width, height, width === 390);
    for (const value of ["light", "dark"]) {
      await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
      expect(await page.eval("[document.documentElement, ...document.querySelectorAll('dialog[open]')].every(e => e.scrollWidth <= e.clientWidth + 1)")).toBe(true);
      if (process.env.RECOVERY_SHOTS) await page.screenshot(`tmp/recovery-${name}-${width}-${value}.png`);
    }
  }
  expect(page.consoleErrors).toEqual([]);
}
beforeEach(async () => {
  writes.length = 0;
  stale = false;
  preview = receipt;
  submission = { state: "not_sent" };
  correction = { ...base, id: "k1", number: "TEST-KOR/1/2026", ksef: submission };
  original = { ...base, kind: "vat", id: "original", settlement: { amountDueMinor: 11000 }, number: "TEST-FV/1/2026", ksef: { state: "accepted", ...receipt } };
});
function deleted() {
  submission = { ...cancelled };
  correction = { ...base, id: "k3", number: "TEST-KOR/3/2026", deletedAt: now, buyerAccountsForTax: null, fx: { ...base.fx, rate: "4.0234" }, ksef: { state: "queued", cancelled: true } };
}

test("historical USD review echoes only the detected flag; regular proof is unchanged", async () => {
  for (const flags of [{ legacyUsd: true }, {}]) {
    preview = { ...receipt, ...flags };
    submission = { state: "not_sent" };
    await open();
    await previewUpo();
    expect((await page.text("dialog")).includes("KursWaluty")).toBe(!!flags.legacyUsd);
    expect(await has($("later-confirm"))).toBe(false);
    await click("confirm-upo");
    await wait($("manual-accepted"));
    expect(writes.splice(0)).toEqual([{ url: `${path}/k1/ksef/manual/verify`, body: proof }, { url: `${path}/k1/ksef/manual/confirm`, body: { ...proof, ksefNumber: receipt.ksefNumber, ...flags } }]);
  }
  correction.buyerAccountsForTax = null;
  submission = { state: "not_sent" };
  await open();
  expect(await has(`${$("manual-ksef")},${$("send-ksef")}:enabled`)).toBe(false);
});

test("historical np I review needs a fresh explicit answer and binds it to both UPO calls", async () => {
  correction.buyerAccountsForTax = null;
  correction.legacyTaxReview = true;
  preview = { ...receipt, legacyUsd: true };
  await open();
  expect(await has($("manual-ksef"))).toBe(true);
  await click("manual-ksef");
  await wait("dialog[open]");
  expect(await has(`${$("verify-upo")}:disabled`)).toBe(true);
  expect(await has("dialog input[type=radio]:checked")).toBe(false);
  await render("tax-choice");
  await click("manual-tax-yes");
  await page.eval(`(() => { const input = document.querySelector('#upo-file'), data = new DataTransfer(); data.items.add(new File(['${upoXml}'], 'UPO.xml')); input.files = data.files; input.dispatchEvent(new Event('change')); })()`);
  await click("verify-upo");
  await wait($("confirm-upo"));
  await render("legacy-tax");
  await click("confirm-upo");
  await wait($("manual-accepted"));
  expect(writes.map(w => w.body.buyerAccountsForTax)).toEqual([true, true]);
});

test("held correction: cancel is read-only, confirmed non-acceptance and evidence are both mandatory", async () => {
  preview = { ...receipt, legacyUsd: true, laterCorrection: later };
  await open();
  await previewUpo();
  expect(await has(`${$("confirm-upo")}:disabled`)).toBe(true);
  expect(await page.text("dialog")).toContain(later.number);
  expect(await page.text("dialog")).toContain(later.sessionReference);
  await render("review");
  for (const [key, code, windowsVirtualKeyCode] of [["Tab", "Tab", 9], [" ", "Space", 32]] as const) {
    for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode });
  }
  expect(await has(`${$("later-confirm")}:checked:focus`)).toBe(true);
  for (const bad of ["   ", "1234567", "<xml>12345678</xml>", "x".repeat(301)]) {
    await page.fill($("later-evidence"), bad);
    expect(await has(`${$("confirm-upo")}:disabled`)).toBe(true);
  }
  await click("cancel-upo");
  await page.waitFor("!document.querySelector('dialog')");
  expect(writes.splice(0)).toEqual([{ url: `${path}/k1/ksef/manual/verify`, body: proof }]);
  await previewUpo();
  expect(await has(`${$("later-confirm")}:checked`)).toBe(false);
  const evidenceReference = "Pismo TEST/77 z 10.12.2026";
  await page.fill($("later-evidence"), ` ${evidenceReference} `);
  expect(await has(`${$("confirm-upo")}:disabled`)).toBe(true);
  if (process.env.RECOVERY_SHOTS) {
    await page.eval("document.querySelector('dialog').scrollTop = document.querySelector('dialog').scrollHeight");
    await page.screenshot("tmp/recovery-review-390-evidence.png");
  }
  await click("later-confirm");
  await click("confirm-upo");
  await wait($("manual-accepted"));
  expect(writes).toEqual([{ url: `${path}/k1/ksef/manual/verify`, body: proof }, { url: `${path}/k1/ksef/manual/confirm`, body: { ...proof, ksefNumber: receipt.ksefNumber, legacyUsd: true, laterReview: { reviewToken: later.reviewToken, nonAcceptanceConfirmed: true, evidenceReference } } }]);
});

test("closed correction is not pending, rejected, unsent, or available for delivery", async () => {
  submission = { state: "closed_unaccepted", sessionReference: later.sessionReference, job: { state: "done" } };
  correction = { ...base, id: "k2", number: later.number, ksef: submission };
  await open();
  expect(await page.text($("ksef"))).toContain("bez przyjęcia");
  expect(await page.text($("next"))).toContain("saldo");
  await render("closed");
  expect(await has(`${$("send-ksef")},${$("resume-ksef")},${$("manual-ksef")},${$("download-xml")},.step.now,.step.err`)).toBe(false);
  await open("invoices");
  expect(await page.text($("invoice-list"))).toContain("bez przyjęcia");
  for (const group of ["pending", "not_sent", "problem", "closed_unaccepted"]) {
    await page.fill(".filters label:nth-child(3) select", group);
    expect((await page.text($("invoice-list"))).includes(later.number)).toBe(group === "closed_unaccepted");
  }
});

test("deleted correction: review both rates, no automatic restore and no implicit tax choice", async () => {
  deleted();
  await open("invoices?f=deleted");
  expect(await has($("restore-row"))).toBe(false);
  await click("review-restore");
  await wait($("ksef"));
  expect(await has($("restore"))).toBe(false);
  await click("repair-fx");
  await wait("dialog[open]");
  expect(await page.text("dialog")).toContain("3,9876");
  expect(await page.text("dialog")).toContain("4,0234");
  await render("repair");
  await click("repair-not-sent");
  expect(await has(`${$("repair-confirm")}:disabled`)).toBe(true);
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.waitFor("!document.querySelector('dialog')");
  expect(writes).toEqual([]);
  await click("repair-fx");
  await click("repair-tax-no");
  expect(await has(`${$("repair-confirm")}:disabled`)).toBe(true);
  await click("repair-not-sent");
  await click("repair-confirm");
  await wait($("resume-ksef"));
  expect(await page.text($("invoice-fx"))).toContain("3,9876");
  expect(writes).toEqual([{ url: `${path}/k3/repair-fx`, body: { version: 7, xmlSha256: cancelled.xmlSha256, originalRate: base.fx.rate, notSent: true, buyerAccountsForTax: false } }]);
});

test("repair never overwrites an existing answer; stale review cannot be retried", async () => {
  deleted();
  stale = true;
  correction.buyerAccountsForTax = true;
  await open();
  expect(await has($("repair-fx"))).toBe(true);
  await click("repair-fx");
  await wait("dialog[open]");
  expect(await has($("repair-tax-yes"))).toBe(false);
  await click("repair-not-sent");
  await click("repair-confirm");
  await wait("dialog [role=alert]");
  expect(await has(`${$("repair-confirm")}:enabled`)).toBe(false);
  expect(writes).toEqual([{ url: `${path}/k3/repair-fx`, body: { version: 7, xmlSha256: cancelled.xmlSha256, originalRate: base.fx.rate, notSent: true } }]);
  submission.sessionReference = later.sessionReference;
  await click("repair-cancel");
  await page.waitFor("!document.querySelector('dialog')");
  await wait($("ksef"));
  expect(await has($("repair-fx"))).toBe(false);
});

test("no repair for the same rate, wrong environment, unaccepted original, or evidence of prior delivery", async () => {
  deleted();
  for (const override of [{ buyerSnapshot: { name: "Other buyer" } }, { buyerId: "changed" }, { settlement: { amountDueMinor: 10999 } }, { environment: "demo" }, { ksef: { state: "not_sent" } }, { fx: correction.fx }]) {
    const saved = original;
    original = { ...saved, ...override };
    await open();
    expect(await has($("repair-fx"))).toBe(false);
    if (override.fx) expect(await has($("restore"))).toBe(true);
    original = saved;
  }
  for (const override of [{ sessionReference: "ses" }, { invoiceReference: "inv" }, { job: { state: "held" } }, { job: { state: "done", attempts: 1 } }, { statusCode: 440 }, { attempts: [{ kind: "send", outcome: "submitted" }] }]) {
    submission = { ...cancelled, ...override };
    await open();
    expect(await has($("repair-fx"))).toBe(false);
  }
  expect(writes).toEqual([]);
});
