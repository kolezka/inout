// Real-browser acceptance: builds the SPA, starts the API on a throwaway PostgreSQL, drives Chromium at 390px and desktop width.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { startDevPg } from "../../scripts/dev-db.ts";
import { migrate } from "../../scripts/migrate.ts";
import { createDb } from "../../apps/api/src/db.ts";
import { createApp } from "../../apps/api/src/app.ts";
import { fail } from "../../packages/contracts/src/index.ts";
import type { AppConfig, Deps } from "../../apps/api/src/context.ts";
import { setQuiet } from "../../apps/api/src/log.ts";
import { hashPassword } from "../../apps/api/src/modules/auth/tokens.ts";
import { buildWeb } from "../../scripts/build-web.ts";
import { syntheticUpo } from "../ksef/synthetic-upo.ts";
import { generateSyntheticNip, generateTestSealCertificate } from "../../integrations/ksef/selfsigned.ts";
import { validateFa3 } from "../../integrations/ksef/validate.ts";
import { launch, type Page } from "./cdp.ts";
import { chromiumPdf } from "../../apps/api/src/modules/invoices/pdf.ts";
import type { EnableBankingApi } from "../../apps/api/src/modules/bank/enable-banking.ts";
import type { ChatRequest, ExtractRequest, InsightsProvider, RawExtraction } from "../../integrations/ai/provider.ts";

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

// Reads the preview frame. Chromium runs sandboxed frames in their own process, so it is a separate target.
async function previewFrameStyle(page: Page, marker: string, timeoutMs = 8000): Promise<{ maxWidth: string }> {
  const end = Date.now() + timeoutMs;
  let last = "no preview frame";
  while (Date.now() < end) {
    const { targetInfos } = await page.send("Target.getTargets");
    for (const t of targetInfos.filter((t: any) => t.type === "iframe" && t.url.includes("/templates/preview/"))) {
      const { sessionId } = await page.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
      try {
        const r = await page.send("Runtime.evaluate", { returnByValue: true, expression: `({ text: document.body?.textContent ?? "", maxWidth: document.body ? getComputedStyle(document.body).maxWidth : "" })` }, sessionId);
        const v = r.result?.value;
        if (v?.text.includes(marker)) return { maxWidth: v.maxWidth };
        last = `frame ${t.url} without marker: ${String(v?.text).replace(/\s+/g, " ").slice(0, 200)}`;
      } finally {
        await page.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    }
    await Bun.sleep(150);
  }
  throw new Error(`preview frame: ${last}`);
}

// Stand-in for looking at screenshots: text contrast (WCAG AA 4.5:1), clipped text and overlapping siblings.
async function visualCheck(page: Page, where: string) {
  const r = await page.eval<{ contrast: string[]; clipped: string[]; overlap: string[]; unknown: string[] }>(`(() => {
    const rgb = (s) => { const m = s.match(/[\\d.]+/g); return m ? m.map(Number) : null; };
    const lum = ([r, g, b]) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const bgOf = (el) => { let stack = []; for (let e = el; e; e = e.parentElement) { const c = rgb(getComputedStyle(e).backgroundColor); if (c && (c[3] ?? 1) > 0) { stack.push(c); if ((c[3] ?? 1) >= 1) break; } } let out = stack.pop() ?? [255, 255, 255]; while (stack.length) { const c = stack.pop(); const a = c[3] ?? 1; out = [0, 1, 2].map(i => c[i] * a + out[i] * (1 - a)); } return out; };
    const contrast = [], clipped = [], overlap = [], unknown = [];
    const visible = (e) => e.offsetParent !== null || getComputedStyle(e).position === 'fixed';
    // Effective opacity multiplies up the tree; filter: opacity() counts too.
    const alphaOf = (el) => { let a = 1; for (let e = el; e; e = e.parentElement) { const cs = getComputedStyle(e); a *= Number(cs.opacity); const f = cs.filter.match(/opacity\\(([\\d.]+)\\)/); if (f) a *= Number(f[1]); } return a; };
    const imageBehind = (el) => { for (let e = el; e; e = e.parentElement) { const cs = getComputedStyle(e); if (cs.backgroundImage !== 'none') return true; const c = rgb(cs.backgroundColor); if (c && (c[3] ?? 1) >= 1) return false; } return false; };
    for (const el of document.querySelectorAll('body *')) {
      if (!visible(el) || el.closest('[aria-hidden=true]')) continue;
      const own = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());
      if (own) {
        const cs = getComputedStyle(el); const fg = rgb(cs.color); const bg = bgOf(el);
        const label = el.textContent.trim().slice(0, 24);
        if (imageBehind(el)) unknown.push(label);
        else {
          // Disabled controls are exempt from AA but must stay legible: 3:1 instead of 4.5:1.
          const disabled = !!el.closest(':disabled');
          const a = (fg[3] ?? 1) * alphaOf(el); const mix = [0, 1, 2].map(i => fg[i] * a + bg[i] * (1 - a));
          const L1 = lum(mix), L2 = lum(bg); const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
          if (ratio < (disabled ? 3 : 4.5)) contrast.push(label + ' ' + ratio.toFixed(2));
        }
        const srOnly = el.clientWidth <= 1 && cs.clipPath !== 'none';
        if (!srOnly && cs.textOverflow !== 'ellipsis' && el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== 'visible') clipped.push(label);
      }
      if (el.matches('.kpis, .cols, .actions, .row, .navbar, .topbar, .ph, .g2, .todo, .toolbar, .chips, .steps')) {
        const kids = [...el.children].filter(visible).map(k => [k, k.getBoundingClientRect()]).filter(([, b]) => b.width && b.height);
        for (let i = 0; i < kids.length; i++) for (let j = i + 1; j < kids.length; j++) {
          const a = kids[i][1], b = kids[j][1];
          if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlap.push((kids[i][0].textContent || '').trim().slice(0, 16) + ' x ' + (kids[j][0].textContent || '').trim().slice(0, 16));
        }
      }
    }
    return { contrast: [...new Set(contrast)].slice(0, 8), clipped: [...new Set(clipped)].slice(0, 8), overlap: [...new Set(overlap)].slice(0, 8), unknown: [...new Set(unknown)].slice(0, 8) };
  })()`);
  const bad = [r.contrast.length && `low contrast: ${r.contrast.join(", ")}`, r.clipped.length && `clipped: ${r.clipped.join(", ")}`, r.overlap.length && `overlap: ${r.overlap.join(", ")}`, r.unknown.length && `text over a background image, contrast not measurable: ${r.unknown.join(", ")}`].filter(Boolean);
  if (bad.length) throw new Error(`${where}: ${bad.join("; ")}`);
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
const pdf = chromiumPdf();
// Fake provider: records what would leave the app and answers with a placeholder plus a number of its own.
const sentToAi: ChatRequest[] = [];
const fakeAi: InsightsProvider = {
  name: "e2e-fake",
  explain: async () => ({ summary: "Wydatki wzrosły.", observations: [] }),
  chat: async (req) => {
    sentToAi.push(req);
    return { answer: "Wydatki razem wyniosły {{total.expense:current}}, czyli 999 zł ponad plan.", metricIds: ["total.expense"] };
  },
  // Received invoices: a PDF arrives as its text, a photo as an image. The due date comes back unsure.
  extract: async (req): Promise<RawExtraction> => {
    extractSeen.push(req);
    const scan = req.kind === "image";
    const f = (value: string, confidence = 0.97, reason = "") => ({ value, confidence, reason });
    if (req.direction === "issued") {
      return {
        fields: {
          buyerName: f("Klient Zewnętrzny E2E"), buyerTaxId: f(IMPORTED_BUYER_NIP), buyerAddress: f("ul. Zewnętrzna 3, 00-950 Warszawa"), sellerTaxId: f(""),
          number: f("ZEW/1/2026"), issueDate: f("2026-12-02"), saleDate: f("2026-12-02"), dueDate: f("2026-12-16"), currency: f("PLN"),
          net: f("500,00"), vat: f("115,00"), gross: f("615,00"),
        },
        lines: [{ name: "Wdrożenie E2E", net: "500,00", vatRate: "23", gross: "615,00" }],
      };
    }
    return {
      fields: {
        supplierName: f(scan ? "Skan Dostawca E2E" : "Dostawca E2E sp. z o.o."),
        supplierTaxId: f("1234567802"),
        number: f(scan ? "S/3/2026" : "FV/7/2026"),
        issueDate: f("2026-12-01"),
        dueDate: f("2026-12-15", 0.4, "Słabo czytelna cyfra w dokumencie: 1?.12.2026"),
        currency: f("PLN"),
        net: f("100,00"),
        vat: f("23,00"),
        gross: f("123,00"),
        bankAccount: f("PL61 1090 1014 0000 0712 1981 28", 0.5, "Brak 2 ostatnich cyfr w skanie. Uzupełnij z dokumentu."),
      },
      lines: [{ name: "Usługa E2E", net: "100,00", vatRate: "23", gross: "123,00" }],
    };
  },
};
const extractSeen: ExtractRequest[] = [];
const IMPORTED_BUYER_NIP = generateSyntheticNip();
// Stands in for Enable Banking: the consent URL is our own /bank/callback, as if the bank had sent the browser back.
const bankApi: EnableBankingApi = {
  async aspsps(country) {
    return [{ name: "Mock Bank e2e", country, psu_types: ["personal", "business"], maximum_consent_validity: 90 * 86400 }];
  },
  async startAuth(b) {
    return { url: `${b.redirect_url}?code=e2e-code&state=${encodeURIComponent(b.state)}` };
  },
  async createSession() {
    return {
      session_id: "e2e-session",
      accounts: [{ uid: "e2e-uid", identification_hash: "e2e-hash", name: "Konto e2e", currency: "PLN" }],
      aspsp: { name: "Mock Bank e2e", country: "PL" },
      access: { valid_until: new Date(Date.now() + 90 * 86400_000).toISOString() },
    };
  },
  async transactions(_uid, q) {
    const t = { entry_reference: "e2e-sync-1", transaction_amount: { currency: "PLN", amount: "21.37" }, credit_debit_indicator: "DBIT" as const, status: "BOOK", booking_date: q.dateTo, creditor: { name: "Sklep sync e2e" } };
    return { transactions: [t], continuation_key: null };
  },
};
const receiptSigner = generateTestSealCertificate({ nip: "9256116092", organizationName: "E2E test signer" });
const config: AppConfig = { ksefUpoSignerSha256: receiptSigner.sha256Fingerprint, publicOrigin: ORIGIN, sessionTtlHours: 24, trustProxy: false, ksefEnvironment: "test", ai: { provider: fakeAi, monthlyLimit: 50, timeoutMs: 5000 }, staticDir: join(ROOT, "dist/web") };
const deps: Deps = { db, pdf, bankApi, config };
const app = createApp(deps);

const browser = await launch();
const page = browser.page;
let failed = false;
try {
  await step("phone 390px: login", async () => {
    await page.viewport(390, 844, true);
    await page.goto(ORIGIN);
    await page.waitFor("!!document.querySelector('#u')");
    await layoutCheck(page, 390);
    await visualCheck(page, "login 390px");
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
    await page.click(".sheet .seg button", "Wpływ");
    await page.fill("[data-testid=amount]", "1000,00");
    await page.fill("[data-testid=description]", "Wpływ e2e");
    await page.click("[data-testid=save]");
    await page.waitFor("document.querySelector('[data-testid=net]')?.textContent.replace(/\\s/g,'').includes('987,66')");
  });

  await step("phone 390px: Pulpit queue → Wpisy bez kategorii → inline category → queue clears; back returns", async () => {
    // "Wpływ e2e" has no category, so the queue lists it.
    await page.waitFor("document.querySelector('[data-testid=todo]')?.textContent.includes('Wpis bez kategorii')");
    await page.click("[data-testid=todo-uncategorized]");
    await page.waitFor("location.hash === '#entries?f=uncategorized' && document.querySelector('[data-testid=txns]')?.textContent.includes('Wpływ e2e')");
    if ((await page.text("[data-testid=txns]")).includes("Bułki e2e")) throw new Error("categorised entry shown under Bez kategorii");
    await layoutCheck(page, 390);
    await visualCheck(page, "entries uncategorized 390px");
    await page.screenshot(join(ART, "phone-entries-uncategorized.png"));
    await page.selectByText("[data-testid=inline-category]", "Wynagrodzenie");
    await page.waitFor("document.querySelector('[data-testid=txns]')?.textContent.includes('Każdy wpis ma kategorię.')");
    // Search narrows the full list client-side.
    await page.click(".chip", "Wszystkie");
    await page.fill("[data-testid=search]", "bułki");
    await page.waitFor("(() => { const t = document.querySelector('[data-testid=txns]')?.textContent ?? ''; return t.includes('Bułki e2e') && !t.includes('Wpływ e2e'); })()");
    await page.eval("history.back()");
    await page.eval("history.back()");
    await page.waitFor("(location.hash === '' || location.hash === '#home') && !!document.querySelector('[data-testid=todo]')");
    await page.waitFor("document.querySelector('[data-testid=todo]')?.textContent.includes('Wszystko zrobione')");
    const net = (await page.text("[data-testid=net]")).replace(/\s/g, "");
    if (!net.includes("987,66")) throw new Error(`category change moved the balance: ${net}`);
  });

  await step("phone 390px: every tab renders without overflow; tab bar visible", async () => {
    for (const t of ["Wpisy", "Faktury", "Analiza", "Ustawienia", "Pulpit"]) {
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

    await page.click(".tabbar .tab", "Pulpit");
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

    // The in-app dialog replaces window.confirm: Anuluj keeps the category, the confirm button archives it.
    const archiveBtn = "[...document.querySelectorAll('[data-testid=category-list] .row')].find(r => r.textContent.includes('Garaż')).querySelector('[data-testid=archive-category]').click()";
    await page.eval(archiveBtn);
    await page.waitFor("!!document.querySelector('[data-testid=confirm]')");
    await visualCheck(page, "confirm dialog 390px");
    await page.click("[data-testid=confirm] .btn.secondary", "Anuluj");
    await page.waitFor("!document.querySelector('[data-testid=confirm]')");
    // Leaving the screen with the dialog open cancels it, so a later OK cannot act on a screen that is gone.
    await page.eval("[...document.querySelectorAll('[data-testid=category-list] .row')].find(r => r.textContent.includes('Garaż')).querySelector('[data-testid=archive-category]').click()");
    await page.waitFor("!!document.querySelector('[data-testid=confirm]')");
    await page.eval("history.back()");
    await page.waitFor("location.hash === '#settings' && !document.querySelector('[data-testid=confirm]')");
    await page.click("[data-testid=open-categories]");
    await page.waitFor("document.querySelector('[data-testid=category-list]')?.textContent.includes('Garaż')");
    await page.waitFor("!document.querySelector('[data-testid=confirm]') && document.querySelector('[data-testid=category-list]')?.textContent.includes('Garaż')");
    await page.eval(archiveBtn);
    await page.click("[data-testid=confirm-ok]");
    await page.waitFor("!document.querySelector('[data-testid=category-list]')?.textContent.includes('Garaż')");
    await page.click("[data-testid=category-tabs] button", "Archiwum");
    await page.waitFor("document.querySelector('[data-testid=category-list]')?.textContent.includes('Garaż')");

    await page.click(".tabbar .tab", "Pulpit");
    await page.waitFor("document.querySelector('[data-testid=txns]')?.textContent.includes('Garaż')");
    await page.click("[data-testid=add]");
    const offered = await page.eval<boolean>("[...document.querySelectorAll('[data-testid=category] option')].some(o => o.textContent.includes('Garaż'))");
    if (offered) throw new Error("archived category still offered for new entries");
    await page.click(".sheet .textbtn", "Anuluj");

    // The old entry still offers its archived category; then remove it so later balance checks are unaffected.
    await page.eval("[...document.querySelectorAll('[data-testid=txns] .entry-open')].find(r => r.textContent.includes('Garaż')).click()");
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

  await step("seller: review only the saved profile, not unsaved edits, at desktop and phone widths", async () => {
    await page.click(".sidebar button", "Ustawienia");
    await page.fill("#sn", "Sprzedawca E2E");
    // Synthetic NIPs from the FA(3) fixtures: the schema also restricts their prefixes.
    await page.fill("#snip", "925-611-60-92");
    await page.fill("#sa1", "ul. Testowa 1, 00-001 Warszawa");
    if (await page.eval("!!document.querySelector('[data-testid=seller-confirm]')")) throw new Error("new seller can be confirmed before saving");
    await page.click("button[type=submit]", "Zapisz dane sprzedawcy");
    await page.waitFor("document.body.textContent.includes('Zapisano dane sprzedawcy')");
    const review = await page.text("[data-testid=seller-review]");
    for (const value of ["Sprzedawca E2E", "9256116092", "ul. Testowa 1, 00-001 Warszawa", "Czynny podatnik VAT"]) {
      if (!review.includes(value)) throw new Error(`saved seller review missing ${value}`);
    }
    if (!(await page.eval("document.querySelector('[data-testid=seller-confirm]')?.disabled"))) throw new Error("saving bypassed explicit review");
    await page.click("[data-testid=seller-reviewed]");
    await page.click("[data-testid=seller-edit]");
    await page.fill("#sn", "Niezapisana zmiana");
    if (await page.eval("!!document.querySelector('[data-testid=seller-confirm]')")) throw new Error("unsaved edits can be confirmed");
    await page.click("#s-firma button", "Anuluj");
    await page.waitFor("document.querySelector('[data-testid=seller-review]')?.textContent.includes('Sprzedawca E2E') && document.querySelector('[data-testid=seller-confirm]')?.disabled");
    for (const [w, h, mobile] of [[390, 844, true], [1280, 860, false]] as const) {
      await page.viewport(w, h, mobile);
      await page.eval("window.scrollTo(0, 0)");
      await layoutCheck(page, w);
      await visualCheck(page, `seller review ${w}px`);
      await page.screenshot(join(ART, `${mobile ? "phone" : "desktop"}-seller-review.png`));
    }
  });

  await step("seller: a stale review needs a fresh read and a new confirmation", async () => {
    await page.click("[data-testid=seller-reviewed]");
    // Another editor replaces the saved profile while this review is open.
    const status = await page.eval<number>(`fetch('/api/v1/invoicing/seller', { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Zmieniony sprzedawca E2E', nip: '9256116092', addressLine1: 'ul. Testowa 1, 00-001 Warszawa', vatStatus: 'vat' }) }).then(r => r.status)`);
    if (status !== 200) throw new Error(`second seller edit: ${status}`);
    await page.click("[data-testid=seller-confirm]");
    await page.waitFor("document.querySelector('[data-testid=seller-error]')?.textContent.includes('Wczytaj dane ponownie') && !document.querySelector('[data-testid=seller-confirm]')");
    await page.click("[data-testid=seller-reload]");
    await page.waitFor("document.querySelector('[data-testid=seller-review]')?.textContent.includes('Zmieniony sprzedawca E2E') && document.querySelector('[data-testid=seller-confirm]')?.disabled");
    await page.click("[data-testid=seller-reviewed]");
    await page.click("[data-testid=seller-confirm]", "Potwierdź dane dla TEST");
    await page.waitFor("document.querySelector('[data-testid=seller-status]')?.textContent === 'Potwierdzone'");
  });

  await step("seller: TEST confirmation is local to that environment and saving a change clears it", async () => {
    // Only read Settings in the other environments. No KSeF client or worker runs in this local app.
    try {
      for (const env of ["demo", "prod", "test"] as const) {
        config.ksefEnvironment = env;
        await page.reload();
        await page.waitFor("!!document.querySelector('[data-testid=seller-review]')");
        const label = await page.text("[data-testid=seller-environment]");
        if (label !== `KSeF ${env.toUpperCase()}`) throw new Error(`seller environment ${env}: got ${label}`);
        if (env === "prod" && !(await page.text("#s-firma")).includes("mogą zostać wysłane automatycznie")) throw new Error("missing PROD queue warning");
        const status = await page.text("[data-testid=seller-status]");
        if (status !== (env === "test" ? "Potwierdzone" : "Do sprawdzenia")) throw new Error(`seller status in ${env}: ${status}`);
      }
    } finally {
      config.ksefEnvironment = "test";
    }
    await page.click("[data-testid=seller-edit]");
    await page.fill("#sn", "Sprzedawca E2E");
    await page.click("button[type=submit]", "Zapisz dane sprzedawcy");
    await page.waitFor("document.querySelector('[data-testid=seller-status]')?.textContent === 'Do sprawdzenia' && document.querySelector('[data-testid=seller-confirm]')?.disabled");
  });

  await step("invoice 2×100 @23% → 246,00; download, verify and confirm manual UPO on phone; pay → paid; cash +246", async () => {
    await page.click(".sidebar button", "Faktury");
    await page.click("[data-testid=new-invoice]");
    await page.click("button", "Nowy nabywca");
    await page.fill("[data-testid=buyer-name]", "Nabywca E2E");
    await page.fill("[data-testid=buyer-nip]", "5265877635");
    await page.fill("[data-testid=buyer-address]", "ul. Przykładowa 2");
    await page.click("[data-testid=buyer-add]");
    await page.waitFor("document.querySelector('[data-testid=buyer]')?.selectedOptions[0]?.textContent.includes('Nabywca E2E')");
    await page.fill("[data-testid=line-name]", "Usługa");
    await page.fill("[data-testid=line-qty]", "2");
    await page.fill("[data-testid=line-price]", "100.00");
    await page.waitFor("document.querySelector('[data-testid=gross]')?.textContent.replace(/\\s/g,'').includes('246,00')");
    await page.click("[data-testid=save-invoice]");
    await page.waitFor("!!document.querySelector('[data-testid=issue]')");
    if (await page.eval("!!document.querySelector('[data-testid=download-xml]')")) throw new Error("XML offered on a draft");
    await page.click("[data-testid=issue]");
    await page.waitFor("document.querySelector('[data-testid=invoice-number]')?.textContent.includes('TEST-FV/1/')");
    // Issued but unsent: the next action is KSeF, the lifecycle shows two steps done.
    await page.waitFor("document.querySelector('[data-testid=next]')?.textContent.includes('Wyślij fakturę do KSeF') && document.querySelectorAll('[data-testid=steps] .step.done').length === 2");
    const dir = mkdtempSync(join(ART, "invoice-xml-"));
    await page.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir });
    const number = (await page.text("[data-testid=invoice-number]")).trim();
    const path = join(dir, `faktura-${number.replaceAll("/", "_")}.xml`);
    await page.click("[data-testid=download-xml]");
    const deadline = Date.now() + 5000;
    // Chromium can reserve an empty file under the final name while writing the download.
    while (!Bun.file(path).size && Date.now() < deadline) await Bun.sleep(50);
    const xml = await Bun.file(path).text();
    if (!xml.includes(`<P_2>${number}</P_2>`) || !xml.includes("<P_15>246.00</P_15>")) throw new Error(`Wrong invoice number or gross amount in ${xml.length} characters of XML`);
    const validation = await validateFa3(xml);
    if (!validation.valid) throw new Error(`Downloaded XML failed FA(3) validation: ${validation.errors.join("; ")}`);
    await page.send("Browser.setDownloadBehavior", { behavior: "default" });
    // Check an invalid file, preview the synthetic UPO, cancel, then confirm on the phone.
    const issueDate = xml.match(/<P_1>([^<]+)<\/P_1>/)![1]!;
    const proof = syntheticUpo(receiptSigner, { number, issueDate, nip: "9256116092", xml }, { now: new Date() });
    const receiptPath = join(dir, "UPO.xml");
    await Bun.write(receiptPath, proof.upoXml);
    async function selectFile(file: string) {
      const { root } = await page.send("DOM.getDocument");
      const { nodeId } = await page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "[data-testid=upo-file]" });
      await page.send("DOM.setFileInputFiles", { nodeId, files: [file] });
      await page.click("[data-testid=verify-upo]");
    }
    for (const [width, height] of [[1280, 860], [390, 844]] as const) {
      await page.viewport(width, height, width === 390);
      await page.click("[data-testid=manual-ksef]");
      await page.waitFor("!!document.querySelector('dialog[open] [data-testid=upo-file]')");
      if (width === 1280) {
        await selectFile(path);
        await page.waitFor("!!document.querySelector('dialog [role=alert]')");
      }
      await selectFile(receiptPath);
      await page.waitFor(`document.querySelector('dialog')?.textContent.includes('${proof.ksefNumber}') && !!document.querySelector('[data-testid=confirm-upo]')`);
      await layoutCheck(page, width);
      if (await page.eval("Math.abs(document.querySelector('dialog').getBoundingClientRect().x + document.querySelector('dialog').offsetWidth / 2 - innerWidth / 2) > 10")) throw new Error("UPO dialog is off center");
      await page.screenshot(join(ART, `ksef-preview-${width}.png`));
      if (width === 1280) {
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await page.waitFor("!document.querySelector('dialog[open]') && !!document.querySelector('[data-testid=edit-issued]:enabled')");
        if ((await db`select id from ksef_submissions`).length) throw new Error("Download or preview created a submission");
      }
    }
    // A native dialog can close while the response is in transit. Delay only the response after commit.
    await page.eval(`(() => {
      const original = window.fetch;
      window.fetch = async (...args) => {
        const response = await original(...args);
        if (String(args[0]).endsWith('/ksef/manual/confirm')) {
          window.fetch = original;
          await new Promise(resolve => window.resumeConfirmation = resolve);
        }
        return response;
      };
    })()`);
    await page.click("[data-testid=confirm-upo]");
    await page.waitFor("!!window.resumeConfirmation");
    await page.eval("document.querySelector('dialog[open]').close()");
    await page.eval("window.resumeConfirmation()");
    await page.waitFor(`document.querySelector('[data-testid=manual-accepted]')?.textContent.includes('${proof.ksefNumber}')`);
    await page.viewport(1280, 860, false);
    // The detail lives in the URL: refresh keeps it, back returns to the list.
    await page.reload();
    await page.waitFor("/^#invoices\\/[0-9a-f-]{36}$/.test(location.hash) && document.querySelector('[data-testid=invoice-number]')?.textContent.includes('TEST-FV/1/')");

    await page.waitFor("!!document.querySelector('[data-testid=manual-accepted] a[download]')");
    if (await page.eval("!!document.querySelector('[data-testid=send-ksef], [data-testid=edit-issued], [data-testid=manual-ksef], [data-testid=ksef-offline], [data-testid=ksef-mode]')")) throw new Error("Confirmed invoice still offers edit or delivery");
    await page.click(".sidebar button", "Pulpit");
    await page.waitFor("document.querySelector('[data-testid=net]')?.textContent.replace(/\\s/g,'').includes('987,66')");
    // Issued invoice shows as a receivable, not as income.
    await page.waitFor("document.querySelector('[data-testid=receivables]')?.textContent.replace(/\\s/g,'').includes('246,00')");
    await page.click(".ph .seg button", "Firma");
    await page.waitFor("document.querySelector('.ph .seg button[aria-pressed=true]')?.textContent === 'Firma' && document.querySelector('[data-testid=expense]')?.textContent.replace(/\\s/g,'').startsWith('0,00')");
    await page.click(".ph .seg button", "Wszystko");
    await page.waitFor("document.querySelector('[data-testid=net]')?.textContent.replace(/\\s/g,'').includes('987,66')");

    await page.click(".sidebar button", "Faktury");
    await page.waitFor("document.querySelector('[data-testid=receivables-total]')?.textContent.replace(/\\s/g,'').includes('246,00')");
    await page.click(".chip", "Do zapłaty");
    await page.waitFor("location.hash === '#invoices?f=open' && document.querySelector('[data-testid=invoice-list]')?.textContent.includes('TEST-FV/1/')");
    await page.click(".chip", "Szkice");
    await page.waitFor("document.querySelector('[data-testid=invoice-list]')?.textContent.includes('Brak szkiców.')");
    await page.eval("history.back()");
    await page.waitFor("location.hash === '#invoices?f=open'");
    await page.click(".chip", "Wszystkie");
    await page.click(".row", "TEST-FV/1/");
    await page.click("[data-testid=pay-new]");
    await page.click("[data-testid=pay-save]");
    await page.waitFor("document.querySelector('[data-testid=settlement]')?.textContent.includes('Opłacona') && !document.querySelector('[data-testid=settlement]')?.textContent.includes('częściowo')");

    await page.click(".sidebar button", "Pulpit");
    await page.waitFor("document.querySelector('[data-testid=net]')?.textContent.replace(/\\s/g,'').includes('1233,66')");
    if (await page.eval("!!document.querySelector('[data-testid=receivables]')")) throw new Error("paid invoice still shown as receivable");
    await page.click(".sidebar button", "Faktury");
    await page.waitFor("document.querySelector('[data-testid=receivables-total]')?.textContent.replace(/\\s/g,'').startsWith('0,00')");
    await page.click(".chip", "Do zapłaty");
    await page.waitFor("document.querySelector('[data-testid=invoice-list]')?.textContent.includes('Nic do zapłaty.')");
    await page.click(".sidebar button", "Pulpit");
    await page.waitFor("!!document.querySelector('[data-testid=net]')");
    await page.screenshot(join(ART, "desktop-after-invoice.png"));
  });

  await step("desktop: copy the template, break and fix it, make it default; issued invoice downloads as a PDF with it", async () => {
    await page.click(".sidebar button", "Ustawienia");
    await page.click("[data-testid=open-templates]");
    await page.click("[data-testid=new-template]");
    await page.waitFor("document.querySelector('[data-testid=template-source]')?.value.includes('{{{tables.lines}}}')");
    await page.waitFor("!!document.querySelector('[data-testid=template-ok]')");
    // Dropping the buyer block makes the editor list the missing fields and blocks saving.
    await page.eval(`(() => { const t = document.querySelector('[data-testid=template-source]'); const v = t.value.replace(/\\{\\{#buyer\\}\\}[\\s\\S]*?\\{\\{\\/buyer\\}\\}/, ''); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, v); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await page.waitFor("document.querySelector('[data-testid=template-missing]')?.textContent.includes('NIP nabywcy')");
    if (!(await page.eval<boolean>("document.querySelector('[data-testid=save-template]').disabled"))) throw new Error("save enabled while required fields are missing");
    await page.eval(`(() => { const t = document.querySelector('[data-testid=template-source]'); const v = t.value.replace('<body>', '<body><p>Szablon E2E Zażółć</p>').replace('<div class="parties">', '<div class="parties">{{#buyer}}<section><h2>Nabywca</h2><p>{{name}} NIP: {{nip}} {{addressLine1}}</p></section>{{/buyer}}'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, v); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await page.waitFor("!!document.querySelector('[data-testid=template-ok]')");
    // The template's <style> must apply in the frame (it did not when the frame was a srcdoc under the app's CSP).
    const framed = await previewFrameStyle(page, "Szablon E2E");
    if (framed.maxWidth !== "800px") throw new Error(`template CSS not applied in preview frame: body max-width ${framed.maxWidth}`);
    await page.fill("[data-testid=template-name]", "Szablon E2E");
    await page.click("[data-testid=save-template]");
    await page.waitFor("document.body.textContent.includes('Zapisano wersję 1.')");
    await layoutCheck(page, 1280);
    await page.screenshot(join(ART, "desktop-template-editor.png"));
    await page.click(".navbar .textbtn", "Szablony");
    await page.eval("[...document.querySelectorAll('[data-testid=template-list] .row')].find(r => r.textContent.includes('Szablon E2E')).querySelector('button').click()");
    await page.waitFor("[...document.querySelectorAll('[data-testid=template-list] .row')].find(r => r.textContent.includes('Szablon E2E'))?.textContent.includes('Domyślny')");

    // Issue an invoice through the API (UI flow is covered above) and download its PDF in the browser session.
    const res = await page.eval<{ number: string; status: number; type: string; head: string; size: number }>(`(async () => {
      const j = (r) => r.json();
      const buyers = await fetch('/api/v1/invoicing/buyers').then(j);
      const body = { buyerId: buyers.buyers[0].id, issueDate: '2026-11-29', saleDate: '2026-11-29', dueDate: '2026-12-13', paymentMethod: 'transfer', lines: [{ name: 'Usługa PDF', unit: 'szt.', quantity: '1', unitNetPrice: '10.00', vatRate: '23' }] };
      const d = await fetch('/api/v1/invoicing/invoices', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(j);
      const i = await fetch('/api/v1/invoicing/invoices/' + d.id + '/issue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(j);
      const p = await fetch('/api/v1/invoicing/invoices/' + d.id + '/pdf');
      const buf = new Uint8Array(await p.arrayBuffer());
      window.__pdf = btoa(String.fromCharCode(...buf));
      return { number: i.invoice.number, status: p.status, type: p.headers.get('content-type'), head: String.fromCharCode(...buf.slice(0, 5)), size: buf.length };
    })()`);
    if (res.status !== 200 || res.type !== "application/pdf" || res.head !== "%PDF-") throw new Error(`pdf download: ${JSON.stringify(res)}`);
    const pdfPath = join(ART, "invoice.pdf");
    await Bun.write(pdfPath, Buffer.from(await page.eval<string>("window.__pdf"), "base64"));
    const text = Bun.spawnSync(["pdftotext", pdfPath, "-"]).stdout.toString();
    if (text && (!text.includes("Szablon E2E Zażółć") || !text.includes(res.number) || !text.includes("Usługa PDF"))) throw new Error(`PDF text misses template or invoice data: ${text.slice(0, 300)}`);
    // Back to the built-in default so later steps see the stock document.
    await page.eval("fetch('/api/v1/invoicing/templates/builtin/default', { method: 'POST' })");
  });

  await step("US buyer, USD np I: require an explicit tax answer; manual NBP rate; receivables per currency", async () => {
    await page.click(".sidebar button", "Faktury");
    await page.click("[data-testid=new-invoice]");
    await page.click("button", "Nowy nabywca");
    await page.fill("[data-testid=buyer-name]", "Acme Inc.");
    await page.fill("[data-testid=buyer-nip]", "12-3456789");
    await page.waitFor("document.querySelector('[data-testid=buyer-taxid-kind]')?.textContent.includes('Wybierz kraj')");
    await page.fill("[data-testid=buyer-country]", "US");
    await page.waitFor("document.querySelector('[data-testid=buyer-taxid-kind]')?.textContent.includes('Identyfikator zagraniczny (US)')");
    await page.fill("[data-testid=buyer-address]", "1 Main St, Springfield");
    await page.click("[data-testid=buyer-add]");
    await page.waitFor("document.querySelector('[data-testid=buyer]')?.selectedOptions[0]?.textContent.includes('Acme Inc. (US)')");
    await page.waitFor("document.querySelector('[data-testid=invoice-language]')?.selectedOptions[0]?.textContent.includes('angielski')");
    await page.fill("[data-testid=invoice-currency]", "USD");
    await page.waitFor("document.querySelector('[data-testid=line-rate]')?.value === 'np I' && ![...document.querySelector('[data-testid=line-rate]').options].some(o => o.value === '23')");
    await page.fill("[data-testid=line-name]", "Consulting");
    await page.fill("[data-testid=line-price]", "1000.00");
    await page.waitFor("document.querySelector('[data-testid=gross]')?.textContent.replace(/\\s/g,'') === '1000,00USD'");
    const undecided = "document.querySelectorAll('[data-testid=buyer-tax] input[type=radio]').length === 2 && !document.querySelector('[data-testid=buyer-tax] input:checked')";
    await page.waitFor(undecided);
    for (const [w, h, mobile] of [[390, 844, true], [1280, 860, false]] as const) {
      await page.viewport(w, h, mobile);
      await page.eval("document.querySelector('[data-testid=buyer-tax]').scrollIntoView({block:'center'})");
      await layoutCheck(page, w);
      await page.screenshot(join(ART, `${mobile ? "phone" : "desktop"}-buyer-tax.png`));
    }
    await page.click("[data-testid=save-invoice]");
    await page.waitFor("document.querySelector('[data-testid=issue]')?.disabled && document.querySelector('[data-testid=next]')?.textContent.includes('np I') && document.querySelector('[data-testid=buyer-tax-answer]')?.textContent.includes('Brak odpowiedzi')");
    await page.click("[data-testid=edit-draft]");
    await page.waitFor(undecided);
    await page.click("[data-testid=buyer-tax-yes]");
    await page.click("[data-testid=buyer-tax-reset]");
    await page.waitFor(undecided);
    await page.click("[data-testid=buyer-tax-yes]");
    await page.selectByText("[data-testid=buyer]", "Nabywca E2E");
    await page.waitFor(undecided);
    await page.selectByText("[data-testid=buyer]", "Acme Inc.");
    await page.click("[data-testid=buyer-tax-no]");
    await page.fill("[data-testid=line-rate]", "np II");
    await page.waitFor("!document.querySelector('[data-testid=buyer-tax]')");
    await page.fill("[data-testid=line-rate]", "np I");
    await page.waitFor(undecided);
    await page.click("[data-testid=buyer-tax-no]");
    await page.click("[data-testid=save-invoice]");
    await page.waitFor("document.querySelector('[data-testid=issue]')?.disabled === false && document.querySelector('[data-testid=buyer-tax-answer]')?.textContent.trim() === 'Nie'");
    await page.click("[data-testid=issue]");
    // The e2e server has no NBP lookup, so issuing asks for the rate by hand.
    await page.waitFor("!!document.querySelector('[data-testid=fx-form]')");
    await page.fill("[data-testid=fx-rate]", "3,9876");
    await page.fill("[data-testid=fx-table]", "231/A/NBP/2026");
    await page.fill("[data-testid=fx-date]", "2026-11-27");
    await page.click("[data-testid=fx-issue]");
    await page.waitFor("document.querySelector('[data-testid=invoice-number]')?.textContent.includes('TEST-FV/') && document.querySelector('[data-testid=invoice-fx]')?.textContent.includes('3,9876')");
    await page.waitFor("document.querySelector('[data-testid=invoice-gross]')?.textContent.replace(/\\s/g,'') === '1000,00USD'");

    await page.waitFor("!!document.querySelector('[data-testid=income-unconfirmed]') && !document.querySelector('[data-testid=invoice-pit-pln]')");
    await page.click("[data-testid=edit-issued]");
    await page.waitFor("document.querySelector('[data-testid=buyer-tax-no]')?.checked");
    await page.click("[data-testid=buyer-tax-reset]");
    await page.waitFor("document.querySelector('[data-testid=save-invoice]')?.disabled");
    await page.click("[data-testid=cancel-invoice]");
    await page.click("button", "Wystaw korektę");
    await page.waitFor(undecided);
    await page.fill("[data-testid=line-rate]", "np II");
    await page.waitFor(`document.querySelector('[data-testid=line-rate]')?.value === 'np II' && ${undecided}`);
    await page.click("[data-testid=cancel-invoice]");

    await page.click("[data-testid=pay-new]");
    await page.waitFor("!!document.querySelector('[data-testid=pay-settled]')");
    await page.fill("[data-testid=pay-amount]", "1600,00");
    await page.fill("[data-testid=pay-settled]", "400,00");
    await page.click("[data-testid=pay-save]");
    await page.waitFor("document.querySelector('[data-testid=remaining]')?.textContent.replace(/\\s/g,'') === '600,00USD' && document.querySelector('[data-testid=payments]')?.textContent.replace(/\\s/g,'').includes('400,00USD·1600,00zł')");

    await page.click(".sidebar button", "Faktury");
    // PLN and USD receivables are shown side by side, never summed.
    await page.waitFor("(() => { const t = document.querySelector('[data-testid=receivables-total]')?.textContent.replace(/\\s/g,''); return t && t.includes('600,00USD') && !t.includes('600,00zł'); })()");
    await page.click(".sidebar button", "Pulpit");
    await page.waitFor("document.querySelector('[data-testid=receivables]')?.textContent.replace(/\\s/g,'').includes('600,00USD')");
  });

  await step("desktop: invoice list search and buyer filter narrow the list; clearing restores it", async () => {
    await page.click(".sidebar button", "Faktury");
    const rows = "document.querySelectorAll('[data-testid=invoice-list] > button.row').length";
    await page.waitFor(`${rows} >= 2`);
    const all = await page.eval<number>(rows);
    await page.fill("[data-testid=invoice-search]", "acme");
    await page.waitFor(`${rows} === 1 && document.querySelector('[data-testid=invoice-list]').textContent.includes('Acme Inc.')`);
    await page.fill("[data-testid=invoice-search]", "nie ma takiej");
    await page.waitFor("document.querySelector('[data-testid=invoice-list]').textContent.includes('Brak faktur dla tych filtrów.')");
    await page.click("button", "Wyczyść filtry");
    await page.waitFor(`${rows} === ${all}`);
    await page.fill("[data-testid=invoice-buyer]", "Acme Inc.");
    await page.waitFor(`${rows} === 1 && !!document.querySelector('.tagx')`);
    await page.click(".tagx button");
    await page.waitFor(`${rows} === ${all} && !document.querySelector('.tagx')`);
  });

  await step("desktop: delete a draft, hide an issued invoice with its title, find it under Usunięte and restore it", async () => {
    await page.click(".sidebar button", "Faktury");
    await page.click("[data-testid=new-invoice]");
    await page.waitFor("[...(document.querySelector('[data-testid=buyer]')?.options ?? [])].some((o) => o.textContent.includes('Nabywca E2E'))");
    await page.eval("(() => { const s = document.querySelector('[data-testid=buyer]'); s.value = [...s.options].find((o) => o.textContent.includes('Nabywca E2E')).value; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
    await page.waitFor("document.querySelector('[data-testid=invoice-document-title]')?.placeholder === 'Faktura VAT'");
    await page.fill("[data-testid=invoice-document-title]", "Rachunek E2E");
    await page.fill("[data-testid=line-name]", "Usługa do usunięcia");
    await page.fill("[data-testid=line-price]", "10.00");
    await page.click("[data-testid=save-invoice]");
    await page.waitFor("!!document.querySelector('[data-testid=delete-invoice]') && !!document.querySelector('[data-testid=issue]')");
    const draftHash = await page.eval<string>("location.hash");

    // A draft: the dialog says it is final, and it is gone afterwards.
    await page.click("[data-testid=delete-invoice]");
    await page.waitFor("document.body.textContent.includes('Usunąć szkic?') && document.body.textContent.includes('Tego nie można cofnąć.')");
    await page.click("[data-testid=confirm-ok]");
    await page.waitFor("location.hash === '#invoices'");
    const gone = await page.eval<number>(`fetch('/api/v1/invoicing/invoices/${draftHash.split('/')[1]}').then(r => r.status)`);
    if (gone !== 404) throw new Error(`deleted draft still answers ${gone}`);

    // An issued, unsent invoice with a custom title: the dialog warns about the numbering gap.
    await page.click("[data-testid=new-invoice]");
    await page.waitFor("[...(document.querySelector('[data-testid=buyer]')?.options ?? [])].some((o) => o.textContent.includes('Nabywca E2E'))");
    await page.eval("(() => { const s = document.querySelector('[data-testid=buyer]'); s.value = [...s.options].find((o) => o.textContent.includes('Nabywca E2E')).value; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
    await page.fill("[data-testid=invoice-document-title]", "Rachunek E2E");
    await page.fill("[data-testid=line-name]", "Usługa ukryta");
    await page.fill("[data-testid=line-price]", "10.00");
    await page.click("[data-testid=save-invoice]");
    await page.click("[data-testid=issue]");
    await page.waitFor("/^TEST-FV\\//.test(document.querySelector('[data-testid=invoice-number]')?.textContent ?? '')");
    const number = (await page.eval<string>("document.querySelector('[data-testid=invoice-number]').textContent")).trim();
    const id = (await page.eval<string>("location.hash")).split("/")[1];
    const doc = await page.eval<string>(`fetch('/api/v1/invoicing/invoices/${id}/document').then(r => r.text())`);
    if (!doc.includes(`<title>Rachunek E2E ${number}</title>`)) throw new Error("custom document title missing from the issued document");
    // Exercise the real queue boundary locally. This E2E app runs neither a gateway nor a worker.
    await page.waitFor("!!document.querySelector('[data-testid=ksef-offline]:enabled')");
    if (await page.eval("document.querySelector('[data-testid=ksef-offline]').checked")) throw new Error("Offline must be opt-in");
    await page.click("#offline-label");
    await page.waitFor("document.querySelector('[data-testid=ksef-offline]').checked && document.querySelector('[data-testid=send-ksef]').textContent.includes('offline')");
    for (const [w, h, mobile] of [[390, 844, true], [1280, 860, false]] as const) {
      await page.viewport(w, h, mobile);
      await page.eval("window.scrollTo(0, 0)");
      await layoutCheck(page, w);
      await visualCheck(page, `offline choice ${w}px`);
      await page.screenshot(join(ART, `ksef-offline-${w}.png`));
    }
    if ((await db`select id from ksef_submissions where invoice_id = ${id}`).length) throw new Error("Checkbox alone queued an invoice");
    // Roll back the API under an open tab: old versions ignore POST bodies and reject PUT.
    await page.eval(`(() => {
      const original = window.fetch;
      window.fetch = (url, init) => {
        if (String(url).endsWith('/ksef') && init?.method === 'PUT')
          return Promise.resolve(Response.json({ error: { code: 'not_found' } }, { status: 404 }));
        if (String(url).endsWith('/ksef') && init?.method === 'POST')
          return original(url, { ...init, body: '{}' });
        return original(url, init);
      };
      window.restoreApi = () => { window.fetch = original; };
    })()`);
    await page.click("[data-testid=send-ksef]");
    await page.waitFor("!!document.querySelector('[role=alert], [data-testid=ksef-mode]')");
    const wrongMode = await db`select offline_mode from ksef_submissions where invoice_id = ${id}`;
    if (wrongMode.length) throw new Error(`Expected no submission on rollback, received offlineMode=${wrongMode[0].offline_mode}`);
    if (!await page.eval("document.querySelector('[data-testid=ksef-offline]:enabled')?.checked && document.querySelector('[role=alert]').textContent.includes('trybu wysyłki')"))
      throw new Error("API rollback must show an error and retain the offline choice");
    await page.eval("window.restoreApi()");
    // The PUT succeeds but the subsequent GET fails. Do not offer a second choice.
    await page.eval(`(() => {
      const original = window.fetch;
      window.fetch = (url, init) => {
        if (String(url).endsWith('/ksef') && init?.method === 'GET') {
          window.fetch = original;
          return Promise.resolve(Response.json({ error: { code: 'internal' } }, { status: 503 }));
        }
        return original(url, init);
      };
    })()`);
    await page.click("[data-testid=send-ksef]");
    await page.waitFor("!!document.querySelector('[role=alert]') && !document.querySelector('[data-testid=send-ksef]:disabled')");
    const frozen = await page.eval("document.querySelector('[data-testid=ksef-mode]')?.textContent ?? 'missing'");
    if (frozen !== "Offline" || await page.eval("!!document.querySelector('[data-testid=ksef-offline], [data-testid=send-ksef]')"))
      throw new Error(`Expected frozen Offline after failed refresh, received ${frozen}`);
    await page.reload();
    await page.waitFor("document.querySelector('[data-testid=ksef-mode]')?.textContent === 'Offline' && !document.querySelector('[data-testid=ksef-offline]')");
    const [submission] = await db`select id, offline_mode from ksef_submissions where invoice_id = ${id}`;
    if (submission?.offline_mode !== true) throw new Error("Offline choice was not persisted");
    await db`update jobs set seller_blocked_at = now() where dedupe_key = ${"ksef:" + submission.id}`;
    await page.reload();
    await page.waitFor("document.querySelector('[data-testid=next]')?.textContent.includes('KSeF czeka na potwierdzenie danych')");
    for (const [w, h, mobile] of [[390, 844, true], [1280, 860, false]] as const) {
      await page.viewport(w, h, mobile);
      await page.eval("window.scrollTo(0, 0)");
      await layoutCheck(page, w);
      await page.screenshot(join(ART, `${mobile ? "phone" : "desktop"}-seller-hold.png`));
    }
    if (await page.eval("!!document.querySelector('[data-testid=manual-ksef]')")) throw new Error("Active queue offers manual confirmation");
    // The local record can return before the seller is cleared for automatic delivery.
    await db`update ksef_submissions set cancelled_at = now() where id = ${submission.id}`;
    await db`update jobs set state = 'done' where dedupe_key = ${"ksef:" + submission.id}`;
    await page.reload();
    await page.waitFor("!!document.querySelector('[data-testid=resume-ksef]')");
    if (!await page.eval("!!document.querySelector('[data-testid=manual-ksef]')")) throw new Error("Paused invoice cannot confirm a manual upload");
    if (!(await page.text("[data-testid=resume-ksef]")).includes("offline") || await page.eval("!!document.querySelector('[data-testid=ksef-offline]')"))
      throw new Error("Paused invoice must retain its declared mode");
    for (const [w, h, mobile] of [[390, 844, true], [1280, 860, false]] as const) {
      await page.viewport(w, h, mobile);
      await layoutCheck(page, w);
      await page.screenshot(join(ART, `ksef-paused-${w}.png`));
    }
    await page.click("[data-testid=manual-ksef]");
    await page.waitFor("!!document.querySelector('dialog[open] [data-testid=upo-file]') && !!document.querySelector('[data-testid=resume-ksef]:disabled')");
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.waitFor("!!document.querySelector('[data-testid=resume-ksef]:enabled')");
    await page.click("[data-testid=delete-invoice]");
    await page.waitFor(`document.body.textContent.includes('Numer ${number} zostanie luką w numeracji')`);
    await page.click("[data-testid=confirm-ok]");
    await page.waitFor("document.querySelector('[data-testid=deleted-banner]')?.textContent.includes('Faktura usunięta') && !!document.querySelector('[data-testid=restore]') && !document.querySelector('[data-testid=delete-invoice]') && !document.querySelector('[data-testid=pay-new]')");
    await layoutCheck(page, 1280);

    await page.click(".sidebar button", "Faktury");
    await page.waitFor("!!document.querySelector('[data-testid=invoice-list]')");
    if (await page.eval<boolean>(`document.querySelector('[data-testid=invoice-list]').textContent.includes('${number}')`)) throw new Error("deleted invoice still in the default list");
    await page.click(".chip", "Usunięte");
    await page.waitFor(`location.hash === '#invoices?f=deleted' && document.querySelector('[data-testid=deleted-row]')?.textContent.includes('${number}')`);
    await page.click("[data-testid=restore-row]");
    await page.waitFor("document.querySelector('[data-testid=invoice-list]')?.textContent.includes('Brak usuniętych faktur.')");
    await page.click(".chip", "Wszystkie");
    await page.waitFor(`document.querySelector('[data-testid=invoice-list]')?.textContent.includes('${number}')`);
  });

  await step("labels, empty state, validation and offline failure", async () => {
    // Every visible form control has an accessible name; icon buttons have aria-label.
    await page.click(".sidebar button", "Pulpit");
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
    // The current month cannot step into the future.
    await page.waitFor("document.querySelector(\"button[aria-label='Następny okres']\")?.disabled === true");
  });

  await step("date range picker: Od/Do, shared across screens, steps by length, calendar, presets", async () => {
    const label = () => page.text("[data-testid=range-label]");
    const want = async (text: string) => page.waitFor(`document.querySelector('[data-testid=range-label]')?.textContent.includes(${JSON.stringify(text)})`);
    const esc = () => page.eval("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true");
    const month = await label();
    await page.click(".sidebar button", "Pulpit");
    // A reversed range is refused in the popover and nothing changes.
    await page.click("[data-testid=range-label]");
    await page.fill("[data-testid=range-from]", "2001-01-03");
    await page.fill("[data-testid=range-to]", "2001-01-01");
    await page.click("[data-testid=range-apply]");
    await page.waitFor("document.querySelector('.drp-pop [role=alert]')?.textContent.includes('Koniec jest przed początkiem.')");
    if ((await label()) !== month) throw new Error("reversed range was applied");
    // An empty week: empty state in period wording, both on Pulpit and Wpisy.
    await page.fill("[data-testid=range-to]", "2001-01-09");
    await page.click("[data-testid=range-apply]");
    await want("3–9 sty 2001");
    await want("7 dni");
    await page.waitFor("!document.querySelector('.drp-pop')");
    await page.waitFor("document.body.textContent.includes('Brak wydatków w tym okresie.')");
    await page.click(".sidebar button", "Wpisy");
    await page.waitFor("document.body.textContent.includes('Brak wpisów w tym okresie.')");
    await want("3–9 sty 2001");
    // A 7-day range steps back by 7 days; Analiza compares it with the 7 days before.
    await page.click("button[aria-label='Poprzedni okres']");
    await want("27 gru 2000 – 2 sty 2001");
    await page.click(".sidebar button", "Analiza");
    await page.waitFor("document.querySelector('.hero')?.textContent.includes('vs 20–26 gru 2000')");
    // Calendar: clicking the end before the start swaps them.
    await page.click("[data-testid=range-label]");
    await page.click("button.day[aria-label='10 styczeń']");
    await page.click("button.day[aria-label='5 styczeń']");
    await page.click("[data-testid=range-apply]");
    await want("5–10 sty 2001");
    await want("6 dni");
    // Escape closes without applying.
    await page.click("[data-testid=range-label]");
    await page.waitFor("!!document.querySelector('.drp-pop')");
    await esc();
    await page.waitFor("!document.querySelector('.drp-pop')");
    // The invoice list counts only invoices issued in the range.
    await page.click(".sidebar button", "Faktury");
    await page.waitFor("document.querySelector('[data-testid=invoice-range-note]')?.textContent.startsWith('0 z ')");
    // Screens without a date (Ustawienia) have no range picker.
    await page.click(".sidebar button", "Ustawienia");
    await page.waitFor("!document.querySelector('.drp')");
    // Preset back to this month for the rest of the run.
    await page.click(".sidebar button", "Pulpit");
    await page.click("[data-testid=range-label]");
    await page.click(".drp-presets button", "Ten miesiąc");
    await want(month);
  });

  await step("AI chat: ask on Pulpit, expand to the full view, history, collapse to Analiza; only codes and amounts leave", async () => {
    await page.click(".sidebar button", "Pulpit");
    // The run already spent 12,34 this month; wait for the summary instead of reading a loading 0,00.
    await page.waitFor("/[1-9]/.test(document.querySelector('[data-testid=expense]')?.textContent ?? '')");
    const expense = (await page.text("[data-testid=expense]")).trim();
    await page.waitFor("!!document.querySelector('[data-testid=assistant-panel] [data-testid=assistant-input]')");
    await page.fill("[data-testid=assistant-panel] [data-testid=assistant-input]", "Ile wydałem? Mój NIP 1234567890, mail jan@example.com");
    await page.click("[data-testid=assistant-panel] [data-testid=assistant-send]");
    await page.waitFor("!!document.querySelector('[data-testid=assistant-panel] [data-testid=assistant-answer] .val')");
    const answer = await page.text("[data-testid=assistant-panel] [data-testid=assistant-answer]");
    // The amount is the app's own Wydatki figure; the 999 the fake model wrote is dropped.
    if (!answer.includes(expense)) throw new Error(`answer "${answer}" lacks the app's expense ${expense}`);
    if (answer.includes("999")) throw new Error(`model-written number shown: ${answer}`);
    const sent = JSON.stringify(sentToAi);
    for (const leak of ["Bułki e2e", "Wpływ e2e", "Nabywca E2E", "1234567890", "jan@example.com"]) if (sent.includes(leak)) throw new Error(`sent to AI: ${leak}`);
    // Rozszerz opens the same conversation in the full view.
    await page.click("[data-testid=assistant-expand]");
    await page.waitFor("location.hash.startsWith('#assistant/') && !!document.querySelector('[data-testid=assistant-full] [data-testid=assistant-answer]')");
    await page.waitFor("document.querySelector('[data-testid=assistant-history]')?.textContent.includes('Ile wydałem')");
    // A follow-up sends the first answer back as its template, never the rendered amount.
    await page.fill("[data-testid=assistant-full] [data-testid=assistant-input]", "A w porównaniu?");
    await page.click("[data-testid=assistant-full] [data-testid=assistant-send]");
    await page.waitFor("document.querySelectorAll('[data-testid=assistant-full] [data-testid=assistant-answer]').length === 2");
    const last = sentToAi[sentToAi.length - 1]!;
    if (!last.history.some((t) => t.role === "assistant" && t.content.includes("{{total.expense:current}}"))) throw new Error("history lost the template");
    // Zwiń returns to Pulpit, where the panel shows the latest exchange.
    await page.click("[data-testid=assistant-collapse]");
    await page.waitFor("location.hash === '#home' && document.querySelector('[data-testid=assistant-panel]')?.textContent.includes('A w porównaniu')");
    // Analiza shares the conversation for the same range.
    await page.click(".sidebar button", "Analiza");
    await page.waitFor("document.querySelector('[data-testid=assistant-panel]')?.textContent.includes('A w porównaniu')");
    await page.waitFor("document.getAnimations().every((a) => a.playState !== 'running')");
    await page.screenshot(join(ART, "desktop-assistant-panel.png"));
  });

  await step("received invoices: drop a PDF, review unsure fields, accept; a photo waits in the queue; only the document goes to AI", async () => {
    await page.click(".sidebar button", "Faktury");
    await page.click("[data-testid=tab-received]");
    await page.waitFor("location.hash === '#invoices/received' && !!document.querySelector('[data-testid=received-dropzone]')");
    const bytes = await pdf.render("<html><body><h1>Faktura VAT FV/7/2026</h1><p>Sprzedawca: Dostawca E2E sp. z o.o., NIP 1234567802</p><p>Usługa E2E 100,00 + 23% = 123,00 zł. Termin 15.12.2026</p></body></html>");
    const b64 = Buffer.from(bytes).toString("base64");
    await page.waitFor(`(() => {
      const raw = Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([raw], "faktura-e2e.pdf", { type: "application/pdf" }));
      document.querySelector("[data-testid=received-dropzone]").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
      return true;
    })()`);
    // One file opens its review screen once the fields are read.
    await page.waitFor("location.hash.startsWith('#invoices/received/') && document.querySelector('[data-testid=rs-supplierName]')?.value === 'Dostawca E2E sp. z o.o.'", 15000);
    if (!(await page.text("[data-testid=received-low-note]")).includes("2 pola")) throw new Error("low-confidence note missing");
    if (!(await page.text("[data-testid=rs-dueDate-why]")).includes("1?.12.2026")) throw new Error("due date reason missing");
    await page.waitFor("!!document.querySelector('[data-testid=received-lines-ok]') && !!document.querySelector('iframe[data-testid=received-preview]')");
    const sent = JSON.stringify(extractSeen);
    if (!sent.includes("FV/7/2026")) throw new Error("the PDF text did not reach the extractor");
    for (const leak of ["Bułki e2e", "Wpływ e2e", "Nabywca E2E"]) if (sent.includes(leak)) throw new Error(`sent to AI: ${leak}`);
    await page.screenshot(join(ART, "desktop-received-review.png"));
    // The account came back two digits short; the owner types it from the document.
    await page.fill("[data-testid=rs-bankAccount]", "PL61109010140000071219812874");
    await page.selectByText("[data-testid=rs-category]", "Inne");
    await page.click("[data-testid=received-accept]");
    await page.waitFor("location.hash === '#invoices/received' && document.querySelector('[data-testid=received-list]')?.textContent.includes('Dostawca E2E')");
    await page.waitFor("document.querySelector('[data-testid=payables-total]')?.textContent.includes('123,00')");
    // A photo goes through the image path and stays in the review queue for the visual pass.
    await page.waitFor(`(() => {
      const c = document.createElement("canvas"); c.width = 120; c.height = 160;
      const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, 120, 160); x.fillStyle = "#000"; x.fillText("S/3/2026", 10, 20);
      c.toBlob((b) => {
        const dt = new DataTransfer();
        dt.items.add(new File([b], "skan-e2e.png", { type: "image/png" }));
        document.querySelector("[data-testid=received-dropzone]").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
      }, "image/png");
      return true;
    })()`);
    await page.waitFor("document.querySelector('[data-testid=rs-supplierName]')?.value === 'Skan Dostawca E2E' && !!document.querySelector('img[data-testid=received-preview]')?.complete", 15000);
    if (!extractSeen.some((r) => r.kind === "image" && r.mime === "image/png")) throw new Error("the photo did not go to the extractor as an image");
    await page.goto(`${ORIGIN}/#invoices/received`);
    await page.waitFor("document.querySelector('[data-testid=received-review-kpi]')?.textContent.includes('1')");
    await page.screenshot(join(ART, "desktop-received-list.png"));
  });

  await step("imported issued invoice: upload a PDF on Wystawione, review the buyer, accept; it lists as Wczytana and opens without KSeF", async () => {
    await page.goto(`${ORIGIN}/#invoices`);
    await page.waitFor("!!document.querySelector('[data-testid=add-imported]') && !!document.querySelector('[data-testid=imported-file]')");
    const bytes = await pdf.render("<html><body><h1>Faktura VAT ZEW/1/2026</h1><p>Nabywca: Klient Zewnętrzny E2E</p><p>Wdrożenie E2E 500,00 + 23% = 615,00 zł</p></body></html>");
    const b64 = Buffer.from(bytes).toString("base64");
    await page.waitFor(`(() => {
      const raw = Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([raw], "wystawiona-e2e.pdf", { type: "application/pdf" }));
      const input = document.querySelector("[data-testid=imported-file]");
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    await page.waitFor("location.hash.startsWith('#invoices/imported/') && document.querySelector('[data-testid=rs-supplierName]')?.value === 'Klient Zewnętrzny E2E'", 15000);
    if (!extractSeen.some((r) => r.direction === "issued" && r.kind === "text" && r.text.includes("ZEW/1/2026"))) throw new Error("the issued PDF did not reach the extractor as a sales invoice");
    if ((await page.text(".ph h1")) !== "Sprawdź fakturę wystawioną") throw new Error("issued review heading missing");
    if (await page.eval("!!document.querySelector('[data-testid=rs-bankAccount]') || !!document.querySelector('[data-testid=rs-category]')")) throw new Error("cost-only fields shown on an issued invoice");
    await page.waitFor("document.querySelector('[data-testid=rs-saleDate]')?.value === '2026-12-02'");
    await page.screenshot(join(ART, "desktop-imported-review.png"));
    await page.click("[data-testid=received-accept]");
    await page.waitFor("/^#invoices\\/[0-9a-f-]{36}$/.test(location.hash) && document.querySelector('[data-testid=invoice-number]')?.textContent === 'ZEW/1/2026'", 15000);
    await page.waitFor("!!document.querySelector('[data-testid=imported-badge]') && !!document.querySelector('[data-testid=imported-original]') && !!document.querySelector('[data-testid=pay-new]')");
    if (await page.eval("!!document.querySelector('[data-testid=send-ksef], [data-testid=download-pdf], [data-testid=download-xml], [data-testid=ksef]')")) throw new Error("KSeF or document actions shown on an imported invoice");
    await page.screenshot(join(ART, "desktop-imported-detail.png"));
    await page.goto(`${ORIGIN}/#invoices`);
    await page.waitFor("[...document.querySelectorAll('[data-testid=invoice-list] .row')].some((r) => r.textContent.includes('ZEW/1/2026') && r.textContent.includes('Wczytana'))");
  });

  await step("bank import: upload a synthetic Revolut CSV, accept a match, create an entry, mark a transfer", async () => {
    // One manual entry the card payment should match: same direction and PLN amount, within 3 days.
    const made = await page.eval(`fetch('/api/v1/transactions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ direction: 'expense', amountMinor: 3713, currency: 'PLN', occurredAt: '2026-11-19T12:00:00.000Z', description: 'Sklep e2e ręcznie' }) }).then((r) => r.status)`);
    if (made !== 201) throw new Error(`manual entry not created: ${made}`);
    const csv = [
      "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance",
      "CARD_PAYMENT,Current,2026-11-20 10:00:00,2026-11-20 10:00:05,Sklep e2e karta,-37.13,0.00,PLN,COMPLETED,962.87",
      "CARD_PAYMENT,Current,2026-11-21 10:00:00,2026-11-21 10:00:05,Kawiarnia e2e,-12.00,0.00,PLN,COMPLETED,950.87",
      "TRANSFER,Current,2026-11-22 10:00:00,2026-11-22 10:00:05,Na konto firmowe e2e,-500.00,0.00,PLN,COMPLETED,450.87",
    ].join("\n");
    await page.goto(`${ORIGIN}/#entries`);
    await page.click("[data-testid=bank-import]");
    await page.waitFor("location.hash === '#entries/import' && !!document.querySelector('[data-testid=bank-new-name]')");
    await page.fill("[data-testid=bank-new-name]", "Revolut e2e");
    await page.click("[data-testid=bank-new-create]");
    await page.waitFor("document.querySelector('[data-testid=bank-account]')?.selectedOptions[0]?.textContent.includes('Revolut e2e')");
    await page.waitFor(`(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([${JSON.stringify(csv)}], "revolut-e2e.csv", { type: "text/csv" }));
      document.querySelector("[data-testid=bank-drop]").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await page.waitFor("document.querySelector('[data-testid=bank-preview-summary]')?.textContent.includes('Nowe: 3')");
    if (!(await page.text("[data-testid=bank-preview-summary]")).includes("Możliwe duplikaty istniejących wpisów: 1")) throw new Error("likely duplicate not flagged");
    await page.screenshot(join(ART, "desktop-bank-preview.png"));
    await page.click("[data-testid=bank-confirm]");
    await page.waitFor("document.querySelector('[data-testid=bank-result]')?.textContent.includes('Zaimportowano 3')");
    await page.click("[data-testid=bank-go-review]");
    await page.waitFor("location.hash === '#entries/bank' && document.querySelectorAll('[data-testid=bank-row]').length === 3");
    const row = (title: string) => `[data-testid=bank-row][data-title='${title}']`;
    if (!(await page.text(`${row("Sklep e2e karta")} [data-testid=bank-proposal]`)).includes("Sklep e2e ręcznie")) throw new Error("match not proposed");
    await page.screenshot(join(ART, "desktop-bank-review.png"));
    await page.click(`${row("Sklep e2e karta")} [data-testid=bank-accept]`);
    await page.waitFor("document.querySelectorAll('[data-testid=bank-row]').length === 2");
    await page.click(`${row("Kawiarnia e2e")} [data-testid=bank-create]`);
    await page.waitFor("document.querySelectorAll('[data-testid=bank-row]').length === 1");
    await page.click(`${row("Na konto firmowe e2e")} [data-testid=bank-transfer-manual]`);
    await page.waitFor("!!document.querySelector('[data-testid=bank-empty]')");
    // The match links the existing entry, the create adds one bank entry, the transfer adds nothing.
    const bank = await page.eval(`fetch('/api/v1/transactions?month=2026-11').then((r) => r.json()).then((b) => b.transactions.filter((t) => t.source === 'bank').map((t) => t.amountMinor + ':' + t.direction))`);
    if (JSON.stringify(bank) !== JSON.stringify(["1200:expense"])) throw new Error(`bank entries: ${JSON.stringify(bank)}`);
    const states = (await db`select b.title, b.status, t.description from bank_transactions b left join transactions t on t.id = b.transaction_id where b.title like '%e2e%' order by b.booked_on`).map((r: any) => `${r.title}:${r.status}:${r.description ?? ""}`);
    if (JSON.stringify(states) !== JSON.stringify(["Sklep e2e karta:matched:Sklep e2e ręcznie", "Kawiarnia e2e:created:Kawiarnia e2e", "Na konto firmowe e2e:transfer:"])) throw new Error(`bank rows: ${JSON.stringify(states)}`);
    await page.goto(`${ORIGIN}/#home`);
    await page.waitFor("!!document.querySelector('[data-testid=todo]')");
    if (await page.eval("!!document.querySelector('[data-testid=bank-review]')")) throw new Error("Pulpit card shown with an empty queue");
    // One row left waiting so the visual pass sees the Pulpit card and a review row at both widths.
    const extra = "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance\\nCARD_PAYMENT,Current,2026-11-23 10:00:00,2026-11-23 10:00:05,Długa nazwa sprzedawcy e2e do sprawdzenia zawijania,-8.50,0.00,PLN,COMPLETED,442.37";
    const accountId = (await db`select id from bank_accounts where name = 'Revolut e2e'`)[0].id;
    const up = await page.eval(`fetch('/api/v1/bank/accounts/${accountId}/imports', { method: 'POST', headers: { 'content-type': 'text/csv' }, body: "${extra}" }).then((r) => r.status)`);
    if (up !== 201) throw new Error(`second import: ${up}`);
    await page.reload();
    await page.waitFor("document.querySelector('[data-testid=bank-review-count]')?.textContent === '1'");
  });

  await step("settings: AI connection test, turn AI off and back on, system values save and reset", async () => {
    await page.click(".sidebar button", "Ustawienia");
    await page.waitFor("document.querySelector('[data-testid=ai-status]')?.textContent.trim() === 'Włączone'");
    await page.click("[data-testid=ai-test]");
    await page.waitFor("document.querySelector('[data-testid=ai-test-result]')?.textContent.includes('Połączenie działa')");
    await page.click("[data-testid=ai-mode-off]");
    await page.click("[data-testid=ai-save]");
    await page.waitFor("document.querySelector('[data-testid=ai-status]')?.textContent.trim() === 'Wyłączone'");
    // Turning AI off applies at once: the assistant panel hides its input without a restart.
    await page.click(".sidebar button", "Analiza");
    await page.waitFor("!!document.querySelector('[data-testid=assistant-panel] [data-testid=assistant-disabled]')");
    await page.click(".sidebar button", "Ustawienia");
    await page.waitFor("!!document.querySelector('[data-testid=ai-mode-server]')");
    await page.click("[data-testid=ai-mode-server]");
    await page.click("[data-testid=ai-save]");
    await page.waitFor("document.querySelector('[data-testid=ai-status]')?.textContent.trim() === 'Włączone'");
    // A bad shortcut link is refused with a Polish message; a value saves and an empty field restores the default.
    await page.fill("[data-testid=sys-ios]", "https://example.com/x");
    await page.click("[data-testid=sys-save]");
    await page.waitFor("document.querySelector('.error')?.textContent.includes('iCloud')");
    await page.fill("[data-testid=sys-ios]", "");
    await page.fill("[data-testid=sys-retention]", "7");
    await page.click("[data-testid=sys-save]");
    await page.waitFor("document.querySelector('.notice')?.textContent.includes('Zapisano ustawienia systemu')");
    const s = await page.eval<any>("fetch('/api/v1/settings').then((r) => r.json())");
    if (s.app.assistantRetentionDays !== 7 || s.ai.mode !== "server") throw new Error(`stored ${JSON.stringify(s.app)} mode ${s.ai.mode}`);
    await page.fill("[data-testid=sys-retention]", "");
    await page.click("[data-testid=sys-save]");
    await page.waitFor("document.querySelector('[data-testid=sys-retention]')?.value === '30'");
  });

  await step("settings: create an agent token, call MCP with it, revoke it", async () => {
    await page.viewport(390, 844, true);
    await page.click(".tabbar .tab", "Ustawienia");
    await page.waitFor("!!document.querySelector('[data-testid=add-agent]')");
    await page.click("[data-testid=add-agent]");
    await page.waitFor("/agt_[A-Za-z0-9_-]{40,}/.test(document.querySelector('[data-testid=agent-token]')?.textContent ?? '')");
    await page.eval("document.querySelector('[data-testid=agent-token]').scrollIntoView({ block: 'start' })");
    await layoutCheck(page, 390);
    await page.screenshot(join(ART, "agent-token-390.png"));
    const token = await page.eval<string>("document.querySelector('[data-testid=agent-token] .token').textContent.trim()");
    const call = (t: string) =>
      page.eval<any>(
        `fetch('/api/v1/mcp', { method: 'POST', headers: { authorization: 'Bearer ${t}', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }).then(async (r) => ({ status: r.status, body: await r.json() }))`,
      );
    const ok = await call(token);
    if (ok.status !== 200 || !ok.body.result?.tools?.length) throw new Error(`mcp call ${JSON.stringify(ok)}`);
    await page.eval("[...document.querySelectorAll('[data-testid=agent-row]')][0].querySelector('button').click()");
    await page.click("[data-testid=confirm-ok]");
    await page.waitFor("document.querySelector('[data-testid=agent-row]')?.textContent.includes('Odwołany')");
    const gone = await call(token);
    if (gone.status !== 401) throw new Error(`revoked token answered ${gone.status}`);
    await page.click("[data-testid=agent-token] .textbtn", "Gotowe");
    await page.viewport(1280, 860, false);
  });

  await step("bank sync: connect through the consent redirect, sync, and the row waits for review", async () => {
    await page.goto(`${ORIGIN}/#entries/import`);
    await page.waitFor("document.querySelector('[data-testid=bank-connect-aspsp]')?.value === 'Mock Bank e2e'");
    await page.click("[data-testid=bank-connect-start]");
    await page.waitFor("location.pathname === '/' && location.hash === '#entries/import' && !!document.querySelector('[data-testid=bank-connect-note]')?.textContent.includes('Połączono Mock Bank e2e: konta 1')");
    await page.waitFor("document.querySelector('[data-testid=bank-connection-status]')?.textContent.trim() === 'Aktywne'");
    await page.click("[data-testid=bank-sync]");
    await page.waitFor("!!document.querySelector('[data-testid=bank-connect-note]')?.textContent.includes('nowe transakcje 1')");
    await page.waitFor("!!document.querySelector('[data-testid=bank-connection]')?.textContent.includes('Ostatnia synchronizacja') && !document.querySelector('[data-testid=bank-connection]').textContent.includes('jeszcze nie')");
    const rows = await db`select b.external_id, b.status, b.amount_minor from bank_transactions b join bank_accounts a on a.id = b.bank_account_id where a.connection_id is not null`;
    const got = JSON.stringify(rows.map((r: any) => [r.external_id, r.status, Number(r.amount_minor)]));
    if (got !== '[["e2e-sync-1","new",-2137]]') throw new Error(`synced rows: ${got}`);
    // Leaving and reopening the screen must not replay the already used callback.
    await page.eval("(location.hash = '#entries', 1)");
    await page.waitFor("!!document.querySelector('[data-testid=bank-import]')");
    await page.eval("(location.hash = '#entries/import', 1)");
    await page.waitFor("document.querySelector('[data-testid=bank-connection-status]')?.textContent.trim() === 'Aktywne'");
    await Bun.sleep(300);
    const err = await page.eval<string | null>("document.querySelector('[data-testid=bank-connect-error]')?.textContent ?? null");
    if (err !== null) throw new Error(`callback replayed on reopen: ${err}`);
  });

  await step("visual pass: every screen at 390 and 1280, light and dark, readable and unclipped", async () => {
    const screens: [string, string][] = [["Pulpit", "home"], ["Wpisy", "entries"], ["Faktury", "invoices"], ["Analiza", "insights"], ["Ustawienia", "settings"]];
    for (const dark of [false, true]) {
      await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }] });
      for (const [w, h, mobile] of [[390, 844, true], [1280, 860, false]] as const) {
        await page.viewport(w, h, mobile);
        for (const [label, id] of screens) {
          await page.click(mobile ? ".tabbar .tab" : ".sidebar button", label);
          await page.waitFor(`location.hash === '#${id}' && !!document.querySelector('main .wrap')`);
          // Settings loads its system sections separately; check them only once they are on the page.
          if (id === "settings") await page.waitFor("!!document.querySelector('[data-testid=ai-settings]') && !!document.querySelector('#s-serwer')");
          await Bun.sleep(150);
          await layoutCheck(page, w);
          await visualCheck(page, `${id} ${w}px ${dark ? "dark" : "light"}`);
          // One h1 naming the screen, in the accessibility tree (not display:none or visibility:hidden).
          const h1 = await page.eval<string>("[...document.querySelectorAll('h1')].filter(h => getComputedStyle(h).display !== 'none' && getComputedStyle(h).visibility !== 'hidden').map(h => h.textContent.trim()).join('|')");
          const want = label;
          if (h1 !== want) throw new Error(`${id} ${w}px: h1 is "${h1}", want "${want}"`);
          await page.screenshot(join(ART, `visual-${id}-${w}-${dark ? "dark" : "light"}.png`));
          if (id === "settings") {
            await page.eval("document.getElementById('s-ai').scrollIntoView({ block: 'start' })");
            await page.screenshot(join(ART, `visual-system-${w}-${dark ? "dark" : "light"}.png`));
            await page.eval("window.scrollTo(0, 0)");
          }
        }
        const tag = `${w}-${dark ? "dark" : "light"}`;
        const nav = (label: string) => page.click(mobile ? ".tabbar .tab" : ".sidebar button", label);
        // Range picker popover, open on Wpisy.
        await nav("Wpisy");
        await page.click("[data-testid=range-label]");
        await page.waitFor("!!document.querySelector('.drp-pop .day')");
        await layoutCheck(page, w);
        await visualCheck(page, `range picker ${tag}`);
        await page.screenshot(join(ART, `visual-range-${tag}.png`));
        await page.eval("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true");
        await page.waitFor("!document.querySelector('.drp-pop')");
        // Full assistant view with a stored conversation.
        await page.eval("location.hash = 'assistant', true");
        await page.waitFor("!!document.querySelector('[data-testid=assistant-full] [data-testid=assistant-answer]')");
        await page.waitFor("/\\d vs \\S/.test(document.querySelector('[data-testid=assistant-context]')?.textContent ?? '')");
        await Bun.sleep(150);
        await layoutCheck(page, w);
        await visualCheck(page, `assistant ${tag}`);
        await page.screenshot(join(ART, `visual-assistant-${tag}.png`));
        // Bank import and the full review list (one row waits since the bank step).
        for (const [hash, ready] of [["entries/import", "[data-testid=bank-drop]"], ["entries/bank", "[data-testid=bank-row] [data-testid=bank-create]"]] as const) {
          await page.eval(`location.hash = '${hash}', true`);
          await page.waitFor(`!!document.querySelector('${ready}')`);
          await Bun.sleep(150);
          await layoutCheck(page, w);
          await visualCheck(page, `${hash} ${tag}`);
          await page.screenshot(join(ART, `visual-${hash.replace("/", "-")}-${tag}.png`));
        }
        // Sub-screens: entry sheet, invoice detail, invoice editor, categories.
        await nav("Pulpit");
        await page.click("[data-testid=add]");
        await page.waitFor("!!document.querySelector('.sheet [data-testid=amount]')");
        await layoutCheck(page, w);
        await visualCheck(page, `entry sheet ${tag}`);
        await page.screenshot(join(ART, `visual-entry-${tag}.png`));
        await page.click(".sheet .textbtn", "Anuluj");
        await nav("Faktury");
        await page.click(".row", "TEST-FV/1/");
        await page.waitFor("!!document.querySelector('[data-testid=settlement]')");
        await layoutCheck(page, w);
        await visualCheck(page, `invoice detail ${tag}`);
        await page.screenshot(join(ART, `visual-invoice-detail-${tag}.png`));
        await nav("Faktury");
        await page.click("[data-testid=new-invoice]");
        await page.waitFor("!!document.querySelector('[data-testid=line-name]')");
        await layoutCheck(page, w);
        await visualCheck(page, `invoice editor ${tag}`);
        await page.screenshot(join(ART, `visual-invoice-editor-${tag}.png`));
        await page.click("[data-testid=cancel-invoice]");
        await page.waitFor("location.hash === '#invoices'");
        await page.click("[data-testid=tab-received]");
        await page.waitFor("!!document.querySelector('[data-testid=received-list]')");
        await layoutCheck(page, w);
        await visualCheck(page, `received list ${tag}`);
        await page.screenshot(join(ART, `visual-received-${tag}.png`));
        await page.click("[data-testid=received-list] button", "Skan Dostawca E2E");
        await page.waitFor("!!document.querySelector('[data-testid=rs-supplierName]') && !!document.querySelector('[data-testid=received-low-note]')");
        await Bun.sleep(150);
        await layoutCheck(page, w);
        await visualCheck(page, `received review ${tag}`);
        await page.screenshot(join(ART, `visual-received-review-${tag}.png`));
        await nav("Ustawienia");
        await page.click("[data-testid=open-categories]");
        await page.waitFor("!!document.querySelector('[data-testid=category-list]')");
        await layoutCheck(page, w);
        await visualCheck(page, `categories ${tag}`);
        await page.screenshot(join(ART, `visual-categories-${tag}.png`));
        // A built-in category has its direction locked: the sheet shows disabled buttons.
        await page.click("[data-testid=edit-category]");
        await page.waitFor("[...document.querySelectorAll('.sheet .seg button')].every(b => b.disabled)");
        await visualCheck(page, `category sheet (disabled) ${tag}`);
        await page.click(".sheet .textbtn", "Anuluj");
        await page.click(".back", "Ustawienia");
      }
    }
    await page.send("Emulation.setEmulatedMedia", { features: [] });
    await page.viewport(1280, 860, false);
  });

  await step("USD service: choose methods, issue before period end, retry income FX and reload on phone and desktop", async () => {
    let published = false;
    deps.fx = async (_, before) => {
      if (before === "2025-03-14") return { rate: "4.1000", date: "2025-03-13", tableNo: "050/A/NBP/2025" };
      if (published && before === "2025-03-31") return { rate: "3.9000", date: "2025-03-28", tableNo: "061/A/NBP/2025" };
      throw fail("fx_unavailable", "Not published", 503);
    };
    const inspect = async (selector: string, name: string) => {
      for (const [w, h, mobile] of [[390, 844, true], [1280, 860, false]] as const) {
        await page.viewport(w, h, mobile);
        await page.eval(`document.querySelector('[data-testid=${selector}]').scrollIntoView({block:'center', behavior:'instant'})`);
        await layoutCheck(page, w);
        await visualCheck(page, `${name} ${w}`);
        await page.screenshot(join(ART, `${name}-${w}.png`));
      }
    };
    await page.goto(`${ORIGIN}/#invoices`);
    await page.click("[data-testid=new-invoice]");
    await page.selectByText("[data-testid=buyer]", "Acme Inc.");
    await page.fill("[data-testid=invoice-currency]", "USD");
    await page.fill("[data-testid=invoice-issue-date]", "2025-03-14");
    await page.click("[data-testid=service-period]");
    await page.fill("[data-testid=service-period-from]", "2025-03-01");
    await page.fill("[data-testid=invoice-sale-date]", "2025-03-31");
    await page.fill("[data-testid=invoice-due-date]", "2025-04-15");
    await page.fill("[data-testid=income-method]", "cash");
    await page.waitFor("!!document.querySelector('[data-testid=income-review]')");
    const methodWarning = (await page.text("[data-testid=income-review]")).includes("KSeF");
    await inspect("income-review", "period-review");
    await page.fill("[data-testid=income-method]", "accrual");
    await page.fill("[data-testid=vat-method]", "nbp");
    await page.fill("[data-testid=line-name]", "Monthly consulting");
    await page.fill("[data-testid=line-price]", "1000.00");
    await page.waitFor("document.querySelector('[data-testid=fx-preview]')?.textContent.includes('050/A/NBP/2025')");
    await page.click("[data-testid=buyer-tax-yes]");
    await inspect("income-method", "period-editor");
    await page.click("[data-testid=save-invoice]");
    await page.waitFor("!!document.querySelector('[data-testid=income-draft]')");
    await page.click("[data-testid=issue]");
    await page.waitFor("!!document.querySelector('[data-testid=income-pending]') && !document.querySelector('[data-testid=invoice-pit-pln], [data-testid=income-fx], [data-testid=summary-lump-sum]')");
    await page.click("[data-testid=income-fx-retry]");
    await page.waitFor("!!document.querySelector('[data-testid=income-fx-error]')");
    await inspect("fx-card", "period-pending");
    published = true;
    await page.click("[data-testid=income-fx-retry]");
    await page.waitFor("!!document.querySelector('[data-testid=invoice-pit-pln]')");
    await page.reload();
    await page.waitFor("document.querySelector('[data-testid=invoice-pit-pln]')?.textContent.replace(/\\s/g,'') === '3900,00zł' && !document.querySelector('[data-testid=income-fx-retry]')");
    await page.waitFor("document.querySelector('[data-testid=invoice-fx]')?.textContent.includes('050/A/NBP/2025') && document.querySelector('[data-testid=income-fx]')?.textContent.includes('061/A/NBP/2025')");
    await inspect("fx-card", "period-ready");

    const original = await page.eval<string>("location.hash");
    await page.eval(`location.hash = '${original}/correct', true`);
    await page.waitFor("document.querySelector('[data-testid=line-name]')?.value === 'Monthly consulting'");
    await page.fill('input[placeholder="np. rabat"]', "Test");
    await page.fill("[data-testid=line-price]", "800.00");
    await page.waitFor("!document.querySelector('[data-testid=buyer-tax] input:checked')");
    await page.click("[data-testid=buyer-tax-yes]");
    await page.click("[data-testid=save-invoice]");
    await page.waitFor("!!document.querySelector('[data-testid=issue], [role=alert].error')");
    const saveError = await page.eval<string>("document.querySelector('[role=alert].error')?.textContent ?? ''");
    if (saveError) throw new Error(saveError);
    await page.click("[data-testid=issue]");
    await page.waitFor("!!document.querySelector('[data-testid=invoice-fx]')");
    const correctionWarning = await page.eval<boolean>("!!document.querySelector('[data-testid=correction-income-review]')");
    await inspect("fx-card", "period-correction");
    await page.eval(`location.hash = '${original}', true`);
    await page.waitFor("!!document.querySelector('[data-testid=invoice-pit-pln]')");
    const originalWarning = await page.eval<boolean>("!!document.querySelector('[data-testid=original-income-review]')");
    await inspect("fx-card", "period-corrected");
    if (!methodWarning || !correctionWarning || !originalWarning)
      throw new Error(`Missing PIT limits: method=${methodWarning}, correction=${correctionWarning}, original=${originalWarning}`);
  });

  await step("no uncaught browser errors", async () => {
    const errs = page.consoleErrors.filter((e) => !/401|Unauthorized/.test(e));
    if (errs.length) throw new Error(errs.join(" | "));
  });
} catch {
  failed = true;
} finally {
  await browser.close();
  await pdf.close();
  server.stop(true);
  await db.close();
  await pg.stop();
  rmSync(pgDir, { recursive: true, force: true });
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} e2e steps passed; screenshots in ${ART}`);
process.exit(failed ? 1 : 0);
