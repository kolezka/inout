// Real-browser acceptance: builds the SPA, starts the API on a throwaway PostgreSQL, drives Chromium at 390px and desktop width.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import { startDevPg } from "../../scripts/dev-db.ts";
import { migrate } from "../../scripts/migrate.ts";
import { createDb } from "../../apps/api/src/db.ts";
import { createApp } from "../../apps/api/src/app.ts";
import { setQuiet } from "../../apps/api/src/log.ts";
import { hashPassword } from "../../apps/api/src/modules/auth/tokens.ts";
import { buildWeb } from "../../scripts/build-web.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { launch, type Page } from "./cdp.ts";

setQuiet(true);
const ROOT = join(import.meta.dir, "../..");
const ART = process.env.E2E_ARTIFACTS ?? join(tmpdir(), "inout-e2e");
mkdirSync(ART, { recursive: true });
const USER = "owner";
const PASS = "e2e correct horse battery";

const results: { name: string; ok: boolean; error?: string }[] = [];
async function step(name: string, f: () => Promise<void>) {
  const t = Date.now();
  try {
    await f();
    results.push({ name, ok: true });
    console.log(`ok   ${name} (${Date.now() - t}ms)`);
  } catch (e) {
    results.push({ name, ok: false, error: String((e as Error).message) });
    console.log(`FAIL ${name}: ${(e as Error).message}`);
    throw e;
  }
}

async function layoutCheck(page: Page, width: number) {
  const r = await page.eval<{ sw: number; iw: number; small: string[] }>(`(() => {
    const small = [...document.querySelectorAll('button, a.btn, input, select')]
      .filter(e => e.offsetParent !== null)
      .map(e => [e, e.getBoundingClientRect()])
      .filter(([e, b]) => b.height < 32 && !(e.closest('.seg')))
      .map(([e, b]) => (e.textContent || e.id || e.tagName).trim().slice(0, 30) + ':' + Math.round(b.height));
    return { sw: document.documentElement.scrollWidth, iw: window.innerWidth, small };
  })()`);
  if (r.sw > r.iw) throw new Error(`horizontal overflow at ${width}px: scrollWidth ${r.sw} > ${r.iw}`);
  if (r.small.length) throw new Error(`touch targets under 32px: ${r.small.join(", ")}`);
}

const pgDir = join(tmpdir(), `inout-e2e-pg-${process.pid}`);
const pg = await startDevPg({ dir: pgDir, port: 57000 + (process.pid % 1000), password: "e2e-only", persistent: false });
const admin = createDb(pg.url("postgres"), { max: 1 });
await admin.unsafe("create database inout_e2e");
await admin.close();
const db = createDb(pg.url("inout_e2e"));
await migrate(db);
await db`insert into owner (id, username, password_hash) values (1, ${USER}, ${await hashPassword(PASS)})`;

await buildWeb();
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r, s) => app.fetch(r, s) });
const ORIGIN = `http://127.0.0.1:${server.port}`;
const app = createApp({ db, config: { publicOrigin: ORIGIN, sessionTtlHours: 24, trustProxy: false, ksefEnvironment: "test", ai: null, staticDir: join(ROOT, "dist/web") } });

const browser = await launch();
const page = browser.page;
let failed = false;
try {
  await step("phone 390px: login", async () => {
    await page.viewport(390, 844, true);
    await page.goto(ORIGIN);
    await page.fill("#u", USER);
    await page.fill("#p", PASS);
    await page.click("button[type=submit]");
    await page.waitFor("!!document.querySelector('[data-testid=add]')");
  });

  await step("phone 390px: add expense 12,34 → refresh → visible in month summary", async () => {
    await page.click("[data-testid=add]");
    await page.fill("[data-testid=amount]", "12,34");
    await page.selectByText("[data-testid=category]", "Jedzenie");
    await page.fill("[data-testid=description]", "Bułki e2e");
    await page.click("[data-testid=save]");
    await page.waitFor("document.querySelector('[data-testid=txns]')?.textContent.includes('Bułki e2e')");
    await page.reload();
    await page.waitFor("document.querySelector('[data-testid=expense]')?.textContent.replace(/\\s/g,'').includes('12,34')");
    const net = (await page.text("[data-testid=net]")).replace(/\s/g, "");
    if (!net.includes("-12,34")) throw new Error(`net shows ${net}`);
    await layoutCheck(page, 390);
    await page.screenshot(join(ART, "phone-month.png"));
  });

  await step("phone 390px: income 1000,00 → net 987,66", async () => {
    await page.click("[data-testid=add]");
    await page.click(".seg button", "Wpływ");
    await page.fill("[data-testid=amount]", "1000,00");
    await page.fill("[data-testid=description]", "Wpływ e2e");
    await page.click("[data-testid=save]");
    await page.waitFor("document.querySelector('[data-testid=net]')?.textContent.replace(/\\s/g,'').includes('987,66')");
  });

  await step("phone 390px: every tab renders without overflow; tab bar visible", async () => {
    for (const t of ["Faktury", "Analiza", "Ustawienia", "Miesiąc"]) {
      await page.click(".tabbar .tab", t);
      await page.waitFor(`document.querySelector('h1')?.textContent.includes(${JSON.stringify(t)})`);
      await layoutCheck(page, 390);
    }
    const tabbar = await page.eval<boolean>("getComputedStyle(document.querySelector('.tabbar')).display !== 'none'");
    if (!tabbar) throw new Error("tab bar hidden on phone");
  });

  await step("phone 390px: add category, use it, rename, archive", async () => {
    await page.click(".tabbar .tab", "Ustawienia");
    await page.click("[data-testid=open-categories]");
    await page.waitFor("document.querySelector('h1')?.textContent.includes('Kategorie')");
    await layoutCheck(page, 390);
    await page.click("[data-testid=new-category]");
    await page.fill("[data-testid=category-name]", "Czynsz garaż");
    await page.click("[data-testid=save-category]");
    await page.waitFor("document.querySelector('[data-testid=category-list]')?.textContent.includes('Czynsz garaż')");
    await page.screenshot(join(ART, "phone-categories.png"));

    await page.click(".tabbar .tab", "Miesiąc");
    await page.click("[data-testid=add]");
    await page.fill("[data-testid=amount]", "50,00");
    await page.selectByText("[data-testid=category]", "Czynsz garaż");
    await page.click("[data-testid=save]");
    await page.waitFor("document.querySelector('[data-testid=txns]')?.textContent.includes('Czynsz garaż')");

    await page.click(".tabbar .tab", "Ustawienia");
    await page.click("[data-testid=open-categories]");
    await page.waitFor("document.querySelector('[data-testid=category-list]')?.textContent.includes('1 wpis')");
    await page.eval("[...document.querySelectorAll('[data-testid=category-list] .row')].find(r => r.textContent.includes('Czynsz garaż')).querySelector('[data-testid=edit-category]').click()");
    const locked = await page.eval<boolean>("[...document.querySelectorAll('.sheet .seg button')].every(b => b.disabled)");
    if (!locked) throw new Error("direction not locked for a used category");
    await page.fill("[data-testid=category-name]", "Garaż");
    await page.click("[data-testid=save-category]");
    await page.waitFor("document.querySelector('[data-testid=category-list]')?.textContent.includes('Garaż') && !document.querySelector('.sheet')");

    await page.eval("window.confirm = () => true");
    await page.eval("[...document.querySelectorAll('[data-testid=category-list] .row')].find(r => r.textContent.includes('Garaż')).querySelectorAll('button')[1].click()");
    await page.waitFor("!document.querySelector('[data-testid=category-list]')?.textContent.includes('Garaż')");
    await page.click(".seg button", "Archiwum");
    await page.waitFor("document.querySelector('[data-testid=category-list]')?.textContent.includes('Garaż')");

    await page.click(".tabbar .tab", "Miesiąc");
    await page.waitFor("document.querySelector('[data-testid=txns]')?.textContent.includes('Garaż')");
    await page.click("[data-testid=add]");
    const offered = await page.eval<boolean>("[...document.querySelectorAll('[data-testid=category] option')].some(o => o.textContent.includes('Garaż'))");
    if (offered) throw new Error("archived category still offered for new entries");
    await page.click(".sheet .textbtn", "Anuluj");

    // The old entry still offers its archived category; then remove it so later balance checks are unaffected.
    await page.eval("[...document.querySelectorAll('[data-testid=txns] button.row')].find(r => r.textContent.includes('Garaż')).click()");
    await page.waitFor("[...document.querySelectorAll('[data-testid=category] option')].some(o => o.selected && o.textContent.includes('Garaż'))");
    await page.click(".sheet .btn.danger", "Usuń wpis");
    await page.waitFor("!document.querySelector('.sheet') && document.querySelector('[data-testid=net]')?.textContent.replace(/\\s/g,'').includes('987,66')");
  });

  await step("desktop 1280px: sidebar replaces tab bar", async () => {
    await page.viewport(1280, 860, false);
    await page.reload();
    await page.waitFor("!!document.querySelector('[data-testid=add]')");
    const r = await page.eval<{ side: string; tab: string }>("({ side: getComputedStyle(document.querySelector('.sidebar')).display, tab: getComputedStyle(document.querySelector('.tabbar')).display })");
    if (r.side === "none" || r.tab !== "none") throw new Error(`sidebar ${r.side}, tabbar ${r.tab}`);
    await layoutCheck(page, 1280);
    await page.screenshot(join(ART, "desktop-month.png"));
  });

  await step("desktop: seller, invoice 2×100 @23% → 246,00; issue; pay → paid; cash +246", async () => {
    await page.click(".sidebar button", "Ustawienia");
    await page.fill("#sn", "Sprzedawca E2E");
    await page.fill("#snip", generateSyntheticNip());
    await page.fill("#sa1", "ul. Testowa 1, 00-001 Warszawa");
    await page.click("button[type=submit]", "Zapisz dane sprzedawcy");
    await page.waitFor("document.body.textContent.includes('Zapisano dane sprzedawcy')");

    await page.click(".sidebar button", "Faktury");
    await page.click("[data-testid=new-invoice]");
    await page.click("button", "Nowy nabywca");
    await page.fill("[data-testid=buyer-name]", "Nabywca E2E");
    await page.fill("[data-testid=buyer-nip]", generateSyntheticNip());
    await page.fill("[data-testid=buyer-address]", "ul. Przykładowa 2");
    await page.click("[data-testid=buyer-add]");
    await page.waitFor("document.querySelector('[data-testid=buyer]')?.selectedOptions[0]?.textContent.includes('Nabywca E2E')");
    await page.fill("[data-testid=line-name]", "Usługa");
    await page.fill("[data-testid=line-qty]", "2");
    await page.fill("[data-testid=line-price]", "100.00");
    await page.waitFor("document.querySelector('[data-testid=gross]')?.textContent.replace(/\\s/g,'').includes('246,00')");
    await page.click("[data-testid=save-invoice]");
    await page.click("[data-testid=issue]");
    await page.waitFor("document.querySelector('.navbar .headline')?.textContent.includes('TEST-FV/1/')");

    await page.click(".sidebar button", "Miesiąc");
    await page.waitFor("document.querySelector('[data-testid=net]')?.textContent.replace(/\\s/g,'').includes('987,66')");
    // Issued invoice shows as a receivable, not as income.
    await page.waitFor("document.querySelector('[data-testid=receivables]')?.textContent.replace(/\\s/g,'').includes('246,00')");
    await page.click(".seg button", "Firma");
    await page.waitFor("document.querySelector('.seg button[aria-pressed=true]')?.textContent === 'Firma' && document.querySelector('[data-testid=expense]')?.textContent.replace(/\\s/g,'').startsWith('0,00')");
    await page.click(".seg button", "Wszystko");
    await page.waitFor("document.querySelector('[data-testid=net]')?.textContent.replace(/\\s/g,'').includes('987,66')");

    await page.click(".sidebar button", "Faktury");
    await page.waitFor("document.querySelector('[data-testid=receivables-total]')?.textContent.replace(/\\s/g,'').includes('246,00')");
    await page.click(".seg button", "Do zapłaty");
    await page.waitFor("document.querySelector('[data-testid=invoice-list]')?.textContent.includes('TEST-FV/1/')");
    await page.click(".seg button", "Szkice");
    await page.waitFor("document.querySelector('[data-testid=invoice-list]')?.textContent.includes('Brak szkiców.')");
    await page.click(".seg button", "Wszystkie");
    await page.click(".row", "TEST-FV/1/");
    await page.click("[data-testid=pay-new]");
    await page.click("[data-testid=pay-save]");
    await page.waitFor("document.querySelector('[data-testid=settlement]')?.textContent.includes('Opłacona') && !document.querySelector('[data-testid=settlement]')?.textContent.includes('częściowo')");

    await page.click(".sidebar button", "Miesiąc");
    await page.waitFor("document.querySelector('[data-testid=net]')?.textContent.replace(/\\s/g,'').includes('1233,66')");
    if (await page.eval("!!document.querySelector('[data-testid=receivables]')")) throw new Error("paid invoice still shown as receivable");
    await page.click(".sidebar button", "Faktury");
    await page.waitFor("document.querySelector('[data-testid=receivables-total]')?.textContent.replace(/\\s/g,'').startsWith('0,00')");
    await page.click(".seg button", "Do zapłaty");
    await page.waitFor("document.querySelector('[data-testid=invoice-list]')?.textContent.includes('Nic do zapłaty.')");
    await page.click(".sidebar button", "Miesiąc");
    await page.waitFor("!!document.querySelector('[data-testid=net]')");
    await page.screenshot(join(ART, "desktop-after-invoice.png"));
  });

  await step("labels, empty state, validation and offline failure", async () => {
    // Every visible form control has an accessible name; icon buttons have aria-label.
    await page.click(".sidebar button", "Miesiąc");
    await page.click("[data-testid=add]");
    const unnamed = await page.eval<string[]>(`[...document.querySelectorAll('input, select, textarea, button')]
      .filter(e => e.offsetParent !== null)
      .filter(e => !(e.labels?.length || e.getAttribute('aria-label') || (e.textContent || '').trim()))
      .map(e => e.outerHTML.slice(0, 60))`);
    if (unnamed.length) throw new Error(`controls without a label: ${unnamed.join(" | ")}`);
    // Three decimals are refused in the browser with a readable message, nothing is sent.
    await page.fill("[data-testid=amount]", "12,345");
    await page.click("[data-testid=save]");
    await page.waitFor("document.querySelector('.sheet [role=alert]')?.textContent.includes('12,34')");
    // Server unreachable: the sheet stays open with an error and no entry is added.
    await page.send("Network.enable");
    await page.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await page.fill("[data-testid=amount]", "5,00");
    await page.fill("[data-testid=description]", "Offline e2e");
    await page.click("[data-testid=save]");
    await page.waitFor("!!document.querySelector('.sheet [role=alert]') && !document.querySelector('.sheet [role=alert]').textContent.includes('12,34')");
    await page.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await page.reload();
    await page.waitFor("!!document.querySelector('[data-testid=txns]')");
    if ((await page.text("[data-testid=txns]")).includes("Offline e2e")) throw new Error("offline entry was stored");
    // Empty month shows a clear empty state instead of zeros only.
    await page.click("button[aria-label='Następny miesiąc']");
    await page.waitFor("document.body.textContent.includes('Brak wpisów w tym miesiącu.')");
  });

  await step("no uncaught browser errors", async () => {
    const errs = page.consoleErrors.filter((e) => !/401|Unauthorized/.test(e));
    if (errs.length) throw new Error(errs.join(" | "));
  });
} catch {
  failed = true;
} finally {
  await browser.close();
  server.stop(true);
  await db.close();
  await pg.stop();
  rmSync(pgDir, { recursive: true, force: true });
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} e2e steps passed; screenshots in ${ART}`);
process.exit(failed ? 1 : 0);
