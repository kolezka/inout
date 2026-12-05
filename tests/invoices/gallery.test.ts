import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, loggedIn, setup, type TestCtx } from "../helpers.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { compileTemplate, renderTemplate } from "../../packages/domain/src/template.ts";
import { documentView, type DocumentInput } from "../../apps/api/src/modules/invoices/document.ts";
import { GALLERY } from "../../apps/api/src/modules/invoices/gallery.ts";
import { checkTemplate } from "../../apps/api/src/modules/invoices/templates.ts";
import { SAMPLES } from "./fixtures/document-samples.ts";

const T = "/api/v1/invoicing/templates";
// 1x1 PNG.
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG2 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const img = (src: string) => `<img class="logo" src="${src}" alt="">`;

let ctx: TestCtx;
let c: Client;
let buyerId: string;
const seller = (over: Record<string, unknown> = {}) => ({ name: "Sprzedawca Galerii", nip: "5260250274", addressLine1: "ul. Galeryjna 1", bankAccount: "PL61 1090 1014 0000 0712 1981 2874", vatStatus: "vat", ...over });
const draftBody = (over: Record<string, unknown> = {}) => ({
  buyerId, issueDate: "2026-06-10", saleDate: "2026-06-10", dueDate: "2026-06-24", placeOfIssue: "Kraków", paymentMethod: "transfer",
  lines: [{ name: "Usługa galeryjna", unit: "szt.", quantity: "1", unitNetPrice: "100.00", vatRate: "23" }], ...over,
});

beforeAll(async () => {
  ctx = await setup();
  c = await loggedIn(ctx);
  expect((await c.put("/api/v1/invoicing/seller", seller())).status).toBe(200);
  buyerId = (await c.post("/api/v1/invoicing/buyers", { name: "Nabywca Galerii", nip: generateSyntheticNip(), addressLine1: "ul. Kupiecka 2" })).body.id;
});
afterAll(async () => {
  await ctx.close();
});

describe("gallery presets", () => {
  test("there are five, each showing every required field in Polish and English", async () => {
    expect(GALLERY.map((p) => p.slug)).toEqual(["rejestr", "rachunek", "saldo", "wyciag", "kontrast"]);
    for (const p of GALLERY) {
      expect(p.html.startsWith("<!doctype html>")).toBe(true);
      for (const lang of ["pl", "en"] as const) expect({ slug: p.slug, lang, missing: (await checkTemplate(p.html, undefined, lang)).missing }).toEqual({ slug: p.slug, lang, missing: [] });
    }
  });

  test("a logo adds only the image to each preset, and its data URI survives escaping", () => {
    for (const p of GALLERY) {
      const tpl = compileTemplate(p.html);
      for (const d of Object.values(SAMPLES)) {
        const without = renderTemplate(tpl, documentView(d));
        const withLogo = renderTemplate(tpl, documentView({ ...d, seller: { ...d.seller, logo: PNG } }));
        expect(without).not.toContain('class="logo"');
        expect(withLogo).toContain(img(PNG));
        expect(withLogo.replace(img(PNG), "")).toBe(without);
      }
    }
  });
});

describe("transfer title", () => {
  const base = SAMPLES.issued!;
  test("is the invoice number for a transfer to a known account", () => {
    const v = documentView(base);
    expect(v.transferTitle).toBe("FV/2026/11/3");
    expect(v.labels.transferTitle).toBe("Tytuł przelewu");
    expect(documentView({ ...base, language: "en" }).labels.transferTitle).toBe("Payment reference");
  });

  test("is empty for cash or card, or with no bank account", () => {
    expect(documentView({ ...base, paymentMethod: "cash" }).transferTitle).toBe("");
    expect(documentView({ ...base, paymentMethod: "card" }).transferTitle).toBe("");
    expect(documentView({ ...base, seller: { ...base.seller, bankAccount: "" } }).transferTitle).toBe("");
    expect(documentView({ ...base, seller: { ...base.seller, bankAccount: undefined } } as DocumentInput).transferTitle).toBe("");
  });

  test("presets that show the bank account print it", () => {
    for (const p of GALLERY) {
      const tpl = compileTemplate(p.html);
      expect({ slug: p.slug, shown: renderTemplate(tpl, documentView(base)).includes("Tytuł przelewu") }).toEqual({ slug: p.slug, shown: true });
      expect({ slug: p.slug, shown: renderTemplate(tpl, documentView({ ...base, paymentMethod: "cash" })).includes("Tytuł przelewu") }).toEqual({ slug: p.slug, shown: false });
    }
  });
});

describe("gallery API", () => {
  test("lists the presets without their source", async () => {
    const r = await c.get(`${T}/gallery`);
    expect(r.status).toBe(200);
    expect(r.body.gallery.map((g: any) => g.name)).toEqual(["Rejestr", "Rachunek", "Saldo", "Wyciąg", "Kontrast"]);
    expect(Object.keys(r.body.gallery[0]).sort()).toEqual(["description", "name", "slug"]);
  });

  test("adds a preset as an owner template in Polish and English, numbering taken names", async () => {
    const pl = await c.post(`${T}/gallery/saldo`, { language: "pl" });
    expect(pl.status).toBe(201);
    expect(pl.body).toMatchObject({ name: "Saldo", language: "pl", builtin: false, version: 1, isDefault: false });
    expect(pl.body.html).toBe(GALLERY.find((p) => p.slug === "saldo")!.html);
    expect((await c.post(`${T}/gallery/saldo`, { language: "en" })).body).toMatchObject({ name: "Saldo (EN)", language: "en" });
    expect((await c.post(`${T}/gallery/saldo`, { language: "pl" })).body.name).toBe("Saldo 2");
    expect((await c.post(`${T}/gallery/saldo`, {})).body.name).toBe("Saldo 3");
    expect((await c.post(`${T}/gallery/saldo`, { language: "en" })).body.name).toBe("Saldo (EN) 2");
    const names = (await c.get(T)).body.templates.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["Saldo", "Saldo 2", "Saldo 3", "Saldo (EN)", "Saldo (EN) 2"]));
  });

  test("an unknown preset is 404 and a bad language 400", async () => {
    expect((await c.post(`${T}/gallery/kompakt`, { language: "pl" })).status).toBe(404);
    expect((await c.get(`${T}/gallery/kompakt`)).status).toBe(404);
    expect((await c.post(`${T}/gallery/saldo`, { language: "de" })).status).toBe(400);
  });

  test("an added preset can be the default and renders issued invoices", async () => {
    const t = (await c.post(`${T}/gallery/rejestr`, { language: "pl" })).body;
    expect((await c.post(`${T}/${t.id}/default`)).status).toBe(200);
    const d = (await c.post("/api/v1/invoicing/invoices", draftBody())).body;
    const inv = (await c.post(`/api/v1/invoicing/invoices/${d.id}/issue`, {})).body.invoice;
    expect(inv.templateVersionId).toBe(t.versionId);
    const doc = (await c.get(`/api/v1/invoicing/invoices/${d.id}/document`)).body as string;
    expect(doc).toContain('class="parties"');
    expect(doc).toContain("Usługa galeryjna");
    expect(doc).toContain(`Tytuł przelewu: ${inv.number}`);
    await c.post(`${T}/builtin/default`);
  });
});

describe("seller logo", () => {
  test("a PNG data URI is stored, returned and rendered in the document", async () => {
    expect((await c.put("/api/v1/invoicing/seller", seller({ logo: PNG }))).status).toBe(200);
    expect((await c.get("/api/v1/invoicing/seller")).body.seller.logo).toBe(PNG);
    const t = (await c.post(`${T}/gallery/kontrast`, { language: "pl" })).body;
    const d = (await c.post("/api/v1/invoicing/invoices", draftBody({ templateId: t.id }))).body;
    expect((await c.get(`/api/v1/invoicing/invoices/${d.id}/preview`)).body).toContain(img(PNG));
  });

  test("leaving it out clears it", async () => {
    await c.put("/api/v1/invoicing/seller", seller({ logo: PNG }));
    await c.put("/api/v1/invoicing/seller", seller());
    expect((await c.get("/api/v1/invoicing/seller")).body.seller.logo).toBe("");
  });

  test("SVG, remote URLs, other junk and oversize images are refused by the API", async () => {
    const bad = [
      "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      "https://example.test/logo.png",
      "data:image/png;base64,AAAA<script>",
      "data:text/html;base64,AAAA",
      `data:image/png;base64,${"A".repeat(200_000)}`,
      42,
    ];
    for (const logo of bad) {
      const r = await c.put("/api/v1/invoicing/seller", seller({ logo }));
      expect({ logo: String(logo).slice(0, 30), status: r.status }).toEqual({ logo: String(logo).slice(0, 30), status: 400 });
      expect(r.body.error.details).toMatchObject({ field: "logo" });
    }
  });

  test("the database refuses the same values on its own", async () => {
    for (const logo of ["data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "https://example.test/logo.png", `data:image/png;base64,${"A".repeat(200_000)}`]) {
      expect(ctx.db`update seller_profile set logo = ${logo} where id = 1`).rejects.toThrow();
    }
    await ctx.db`update seller_profile set logo = ${PNG} where id = 1`;
  });

  test("an issued invoice keeps the logo it was issued with", async () => {
    await c.put("/api/v1/invoicing/seller", seller({ logo: PNG }));
    const t = (await c.post(`${T}/gallery/wyciag`, { language: "pl" })).body;
    const d = (await c.post("/api/v1/invoicing/invoices", draftBody({ templateId: t.id }))).body;
    const inv = (await c.post(`/api/v1/invoicing/invoices/${d.id}/issue`, {})).body.invoice;
    expect(inv.sellerSnapshot.logo).toBe(PNG);
    await c.put("/api/v1/invoicing/seller", seller({ logo: PNG2 }));
    const doc = (await c.get(`/api/v1/invoicing/invoices/${d.id}/document`)).body as string;
    expect(doc).toContain(img(PNG));
    expect(doc).not.toContain(PNG2);
    // A redraw from the snapshot (as for an old invoice) uses it too; a snapshot without logo shows none.
    const v = documentView({ ...SAMPLES.issued!, seller: inv.sellerSnapshot });
    expect(v.seller.logo).toBe(PNG);
    expect(documentView(SAMPLES.issued!).seller.logo).toBe("");
  });

  test("no logo leaves the snapshot in its old shape", async () => {
    await c.put("/api/v1/invoicing/seller", seller());
    const d = (await c.post("/api/v1/invoicing/invoices", draftBody())).body;
    const inv = (await c.post(`/api/v1/invoicing/invoices/${d.id}/issue`, {})).body.invoice;
    expect("logo" in inv.sellerSnapshot).toBe(false);
  });
});
