import type { Db } from "../../db.ts";
import { fail } from "../../../../../packages/contracts/src/index.ts";
import { compileTemplate, renderTemplate, TemplateError, type Compiled } from "../../../../../packages/domain/src/template.ts";
import { BUILTIN_TEMPLATE, BUILTIN_TEMPLATE_EN, documentView, LABELS, type DocumentInput, type DocumentView } from "./document.ts";
import type { DocLanguage } from "../../../../../packages/domain/src/parties.ts";
import type { PdfRenderer } from "./pdf.ts";
import { galleryPreset } from "./gallery.ts";

type Tx = any;

export const BUILTIN_ID = "builtin";
export const BUILTIN_EN_ID = "builtin-en";
export const isBuiltinId = (id: string) => id === BUILTIN_ID || id === BUILTIN_EN_ID;
const builtinLanguage = (id: string): DocLanguage => (id === BUILTIN_EN_ID ? "en" : "pl");

// Values with distinctive text so their presence in the rendered output can be checked.
const SAMPLE: DocumentInput = {
  kind: "vat",
  number: "WZOR/2026/11/7",
  issueDate: "2026-11-29",
  saleDate: "2026-11-27",
  dueDate: "2026-12-13",
  placeOfIssue: "Warszawa",
  paymentMethod: "transfer",
  notes: "Dziękujemy za współpracę",
  seller: { name: "Sprzedawca Wzorcowy", nip: "5260250274", addressLine1: "ul. Przykładowa 1", addressLine2: "00-001 Warszawa", countryCode: "PL", bankAccount: "PL61 1090 1014 0000 0712 1981 2874", email: "faktury@example.test", vatStatus: "vat", exemptionBasis: "" },
  buyer: { name: "Nabywca Testowy sp. z o.o.", nip: "7792512345", addressLine1: "ul. Kupiecka 9", addressLine2: "61-888 Poznań", countryCode: "PL" },
  totals: {
    lines: [
      { name: "Usługa projektowa", unit: "szt.", quantity: "1", unitNetPrice: "1500.00", vatRate: "23", netMinor: 150000 },
      { name: "Konsultacja godzinowa", unit: "godz.", quantity: "4", unitNetPrice: "120.00", vatRate: "8", netMinor: 48000 },
    ],
    byRate: [
      { vatRate: "23", netMinor: 150000, vatMinor: 34500, grossMinor: 184500 },
      { vatRate: "8", netMinor: 48000, vatMinor: 3840, grossMinor: 51840 },
    ],
    netMinor: 198000,
    vatMinor: 38340,
    grossMinor: 236340,
  },
  environment: "prod",
};

// A correction of the sample, with an amount due different from its gross total, so a template that
// drops the correction block or prints the gross where the amount due belongs is caught.
const CORRECTION_SAMPLE: DocumentInput = {
  ...SAMPLE,
  kind: "correction",
  number: "WZOR-KOR/2026/11/2",
  totals: { ...SAMPLE.totals, lines: [{ ...SAMPLE.totals.lines[0]!, unitNetPrice: "1000.00", netMinor: 100000 }, SAMPLE.totals.lines[1]!], byRate: [{ vatRate: "23", netMinor: 100000, vatMinor: 23000, grossMinor: 123000 }, SAMPLE.totals.byRate[1]!], netMinor: 148000, vatMinor: 26840, grossMinor: 174840 },
  correction: {
    originalNumber: "WZOR/2026/10/31",
    originalIssueDate: "2026-10-31",
    reason: "Rabat posprzedażowy",
    before: SAMPLE.totals,
    delta: { byRate: [{ vatRate: "23", netMinor: -50000, vatMinor: -11500, grossMinor: -61500 }], netMinor: -50000, vatMinor: -11500, grossMinor: -61500 },
  },
};

// English sample: a USD service to a US company, outside the scope of Polish VAT, with the NBP rate line.
const SAMPLE_EN: DocumentInput = {
  ...SAMPLE,
  number: "WZOR/2026/11/8",
  notes: "Thank you for your business",
  language: "en",
  currency: "USD",
  buyerAccountsForTax: true,
  fx: { rate: "3.9876", tableNo: "231/A/NBP/2026", date: "2026-11-26" },
  buyer: { name: "Sample Buyer Inc.", nip: null, kind: "foreign", taxId: "12-3456789", addressLine1: "100 Market Street", addressLine2: "San Francisco, CA 94105", countryCode: "US" },
  totals: {
    lines: [{ name: "Software development services", unit: "h", quantity: "40", unitNetPrice: "85.00", vatRate: "np I", netMinor: 340000 }],
    byRate: [{ vatRate: "np I", netMinor: 340000, vatMinor: 0, grossMinor: 340000 }],
    netMinor: 340000,
    vatMinor: 0,
    grossMinor: 340000,
  },
};

const CORRECTION_SAMPLE_EN: DocumentInput = {
  ...SAMPLE_EN,
  kind: "correction",
  number: "WZOR-KOR/2026/11/3",
  totals: { ...SAMPLE_EN.totals, lines: [{ ...SAMPLE_EN.totals.lines[0]!, quantity: "30", netMinor: 255000 }], byRate: [{ vatRate: "np I", netMinor: 255000, vatMinor: 0, grossMinor: 255000 }], netMinor: 255000, grossMinor: 255000 },
  correction: {
    originalNumber: "WZOR/2026/10/30",
    originalIssueDate: "2026-10-30",
    reason: "Hours billed twice",
    before: SAMPLE_EN.totals,
    delta: { byRate: [{ vatRate: "np I", netMinor: -85000, vatMinor: 0, grossMinor: -85000 }], netMinor: -85000, vatMinor: 0, grossMinor: -85000 },
  },
};

const SAMPLES: Record<DocLanguage, { vat: DocumentInput; correction: DocumentInput }> = {
  pl: { vat: SAMPLE, correction: CORRECTION_SAMPLE },
  en: { vat: SAMPLE_EN, correction: CORRECTION_SAMPLE_EN },
};

export const sampleView = (language: DocLanguage = "pl") => documentView(SAMPLES[language].vat);

type Field = { label: string; text: string };

/** Fields a VAT invoice must show (art. 106e ustawy o VAT, simplified). */
function vatFields(d: DocumentInput): Field[] {
  const v = documentView(d);
  return [
    { label: "numer faktury", text: v.number },
    { label: "data wystawienia", text: v.issueDate },
    { label: "data sprzedaży", text: v.saleDate },
    { label: "nazwa sprzedawcy", text: v.seller.name },
    { label: "NIP sprzedawcy", text: v.seller.nip },
    { label: "adres sprzedawcy", text: v.seller.addressLine1 },
    { label: "nazwa nabywcy", text: v.buyer.name },
    { label: "NIP nabywcy", text: v.buyer.nip },
    { label: "adres nabywcy", text: v.buyer.addressLine1 },
    ...v.lines.map((l, i) => ({ label: `nazwa pozycji ${i + 1}`, text: l.name })),
    ...v.rates.map((r) => ({ label: `netto dla stawki ${r.rate}`, text: r.net })),
    // A rate outside Polish VAT has no VAT amount to show.
    ...v.rates.filter((r) => r.rate !== v.labels.np).map((r) => ({ label: `VAT dla stawki ${r.rate}`, text: r.vat })),
    ...(v.fx ? [{ label: "kurs NBP", text: v.fx.text }] : []),
    { label: "suma brutto", text: v.totals.gross },
    { label: "kwota do zapłaty", text: v.amountDue.value },
  ];
}

/** A correction must also name the corrected invoice, its date, the reason and the difference. */
function correctionFields(d: DocumentInput): Field[] {
  const v = documentView(d);
  const c = v.correction!;
  return [
    { label: "korekta: numer korygowanej faktury", text: c.originalNumber },
    { label: "korekta: data korygowanej faktury", text: c.originalIssueDate },
    { label: "korekta: przyczyna", text: c.reason },
    { label: "korekta: kwota różnicy", text: c.delta.totals.gross },
    { label: "korekta: kwota do zwrotu", text: v.amountDue.value },
  ];
}

// Fallback when no browser is available: strips markup only, so it cannot see CSS hiding.
export function visibleTextApprox(html: string): string {
  return html
    .replace(/<head[\s\S]*?<\/head>/gi, " ")
    .replace(/<(script|style|template|noscript|textarea|title)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<("[^"]*"|'[^']*'|[^'">])*>/g, " ")
    .replace(/&#(x[0-9a-f]+|[0-9]+);/gi, (_, code: string) => {
      const point = /^x/i.test(code) ? parseInt(code.slice(1), 16) : Number(code);
      return point <= 0x10ffff ? String.fromCodePoint(point) : "�";
    })
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, "\u00a0").replace(/&amp;/g, "&");
}

const norm = (s: string) => s.replace(/[\s\u00a0]+/g, " ");
const chargeLabel = "adnotacja odwrotne obciążenie";

function correctCharge(text: string, expected: string) {
  const lower = norm(text).toLowerCase();
  return expected ? lower.includes(expected.toLowerCase()) : !Object.values(LABELS).some((l) => lower.includes(l.reverseCharge.toLowerCase()));
}

// Keep layout inputs such as currency, classes and tables. A note or line name that quotes
// the annotation must not pass for the template's own declaration (or invalidate a negative).
function maskIncidentalCharge(path: string, value: string) {
  return path === "reverseCharge" || path === "labels.reverseCharge" ? value : value.replace(/reverse\s+charge|odwrotne\s+obciążenie/gi, (s) => "_".repeat(s.length));
}

// The renderer's own deadline starts after its queue. Bound the total wait as issuance
// holds the numbering lock, and roll back rather than freezing an unchecked document.
async function printText(pdf: PdfRenderer, html: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pdf.visibleText(html), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("print check deadline")), 3000);
    })]);
  } catch {
    throw fail("internal", "Cannot verify invoice print visibility. Retry or use the built-in template.", 503, { field: "templateId" });
  } finally {
    clearTimeout(timer);
  }
}

/** Guard persisted custom templates predating the np I decision, for the actual invoice being rendered. */
export async function assertReverseChargeTemplate(template: Compiled, view: DocumentView, pdf?: PdfRenderer) {
  const html = renderTemplate(template, view, maskIncidentalCharge);
  const markup = visibleTextApprox(html);
  const text = pdf ? await printText(pdf, html) : markup;
  if (!correctCharge(text, view.reverseCharge) || (!view.reverseCharge && !correctCharge(markup, "")))
    throw fail("validation_failed", "The invoice template does not match the reverse charge decision. Use {{reverseCharge}} or select another template.", 400, { field: "templateId" });
}

export interface CheckResult {
  compiled: Compiled;
  html: string;
  missing: string[];
}

function renderSamples(src: string, language: DocLanguage) {
  try {
    const compiled = compileTemplate(src);
    const render = (d: DocumentInput) => {
      const view = documentView(d);
      // Exercise both branches without replacing the Polish sample's two taxable rates.
      const on = renderTemplate(compiled, { ...view, reverseCharge: view.labels.reverseCharge });
      const off = renderTemplate(compiled, { ...view, reverseCharge: "" });
      return { on, off, html: view.reverseCharge ? on : off };
    };
    return { compiled, vat: render(SAMPLES[language].vat), corr: render(SAMPLES[language].correction) };
  } catch (e) {
    if (e instanceof TemplateError) throw fail("validation_failed", e.message, 400, { field: "html", line: e.line });
    throw e;
  }
}

/**
 * Renders the VAT and correction samples and reports required fields a reader would not see.
 * With a renderer, "see" means laid out on the printed page, legible and not hidden by CSS.
 */
export async function checkTemplate(src: string, pdf?: PdfRenderer, language: DocLanguage = "pl"): Promise<CheckResult> {
  const { vat: SAMPLE, correction: CORRECTION_SAMPLE } = SAMPLES[language];
  const { compiled, vat, corr } = renderSamples(src, language);
  const miss = async (sample: typeof vat, fields: Field[]) => {
    // Required fields must print in both branches. A fixed annotation must be absent
    // from the negative branch, not merely hidden by print CSS.
    const on = norm(pdf ? await pdf.visibleText(sample.on) : visibleTextApprox(sample.on));
    const offMarkup = visibleTextApprox(sample.off);
    const off = norm(pdf ? await pdf.visibleText(sample.off) : offMarkup);
    const missing = fields.filter((f) => !on.includes(norm(f.text)) || !off.includes(norm(f.text))).map((f) => f.label);
    if (!correctCharge(on, LABELS[language].reverseCharge) || !correctCharge(off, "") || !correctCharge(offMarkup, "")) missing.push(chargeLabel);
    return missing;
  };
  const [invoice, correction] = await Promise.all([miss(vat, vatFields(SAMPLE)), miss(corr, [...vatFields(CORRECTION_SAMPLE), ...correctionFields(CORRECTION_SAMPLE)])]);
  const missing = [...new Set([...invoice, ...correction.map((l) => (l.startsWith("korekta:") ? l : `korekta: ${l}`))])];
  return { compiled, html: vat.html, missing };
}

const toApi = (r: any) => ({
  id: r.id as string,
  name: r.name as string,
  isDefault: !!r.is_default,
  language: r.language as DocLanguage,
  builtin: false,
  version: Number(r.version),
  versionId: r.version_id as string,
  updatedAt: new Date(r.updated_at).toISOString(),
});

const BUILTIN = (isDefault: boolean, language: DocLanguage = "pl") =>
  language === "en"
    ? { id: BUILTIN_EN_ID, name: "Standard English (built-in)", isDefault, language, builtin: true, version: 1, versionId: null, updatedAt: "2026-11-30T00:00:00.000Z" }
    : { id: BUILTIN_ID, name: "Standardowy (wbudowany)", isDefault, language, builtin: true, version: 1, versionId: null, updatedAt: "2026-11-29T00:00:00.000Z" };

export async function listTemplates(db: Db) {
  const rows = await db`
    select t.*, v.version, v.id as version_id from invoice_templates t
    join lateral (select id, version from invoice_template_versions where template_id = t.id order by version desc limit 1) v on true
    order by lower(t.name)`;
  const list = rows.map(toApi);
  const noDefault = (l: DocLanguage) => !list.some((t: any) => t.isDefault && t.language === l);
  return [BUILTIN(noDefault("pl"), "pl"), BUILTIN(noDefault("en"), "en"), ...list];
}

export async function getTemplate(db: Db, id: string) {
  if (isBuiltinId(id)) {
    const l = builtinLanguage(id);
    return { ...BUILTIN(!(await db`select 1 from invoice_templates where is_default and language = ${l}`).length, l), html: l === "en" ? BUILTIN_TEMPLATE_EN : BUILTIN_TEMPLATE };
  }
  const [r] = await db`
    select t.*, v.version, v.id as version_id, v.html from invoice_templates t
    join lateral (select id, version, html from invoice_template_versions where template_id = t.id order by version desc limit 1) v on true
    where t.id = ${id}`;
  if (!r) throw fail("not_found", "Template not found", 404);
  return { ...toApi(r), html: r.html as string };
}

function refuseMissing(c: CheckResult) {
  if (c.missing.length) throw fail("validation_failed", `Template does not show required fields: ${c.missing.join(", ")}`, 400, { field: "html", missing: c.missing });
}

const nameTaken = () => fail("conflict", "A template with this name already exists", 409, { field: "name" });
const isUnique = (e: any) => e?.errno === "23505";

export async function createTemplate(db: Db, name: string, html: string, pdf?: PdfRenderer, language: DocLanguage = "pl") {
  refuseMissing(await checkTemplate(html, pdf, language));
  try {
    return await db.begin(async (tx: Tx) => {
      const [t] = await tx`insert into invoice_templates (name, language) values (${name}, ${language}) returning id`;
      await tx`insert into invoice_template_versions (template_id, version, html) values (${t.id}, 1, ${html})`;
      return getTemplate(tx, t.id);
    });
  } catch (e) {
    if (isUnique(e)) throw nameTaken();
    throw e;
  }
}

export async function saveTemplate(db: Db, id: string, name: string, html: string, pdf?: PdfRenderer) {
  if (isBuiltinId(id)) throw fail("conflict", "The built-in template cannot be edited; copy it first", 409);
  // The language is fixed at creation, so the check uses the samples the template is meant for.
  const [lang] = await db`select language from invoice_templates where id = ${id}`;
  if (!lang) throw fail("not_found", "Template not found", 404);
  refuseMissing(await checkTemplate(html, pdf, lang.language));
  try {
    return await db.begin(async (tx: Tx) => {
      const [t] = await tx`select id from invoice_templates where id = ${id} for update`;
      if (!t) throw fail("not_found", "Template not found", 404);
      const [last] = await tx`select version, html from invoice_template_versions where template_id = ${id} order by version desc limit 1`;
      await tx`update invoice_templates set name = ${name}, updated_at = now() where id = ${id}`;
      // Saving the same source again keeps the version number; only real changes are new versions.
      if (last.html !== html) await tx`insert into invoice_template_versions (template_id, version, html) values (${id}, ${last.version + 1}, ${html})`;
      return getTemplate(tx, id);
    });
  } catch (e) {
    if (isUnique(e)) throw nameTaken();
    throw e;
  }
}

export async function setDefaultTemplate(db: Db, id: string) {
  return db.begin(async (tx: Tx) => {
    // Serializes concurrent default changes; otherwise two can race on the one-default index.
    await tx`lock table invoice_templates in share row exclusive mode`;
    let language: DocLanguage = builtinLanguage(id);
    if (!isBuiltinId(id)) {
      const [t] = await tx`select id, language from invoice_templates where id = ${id} for update`;
      if (!t) throw fail("not_found", "Template not found", 404);
      language = t.language;
    }
    // Each language has its own default.
    await tx`update invoice_templates set is_default = false where is_default and language = ${language}`;
    if (!isBuiltinId(id)) await tx`update invoice_templates set is_default = true where id = ${id}`;
    return listTemplates(tx);
  });
}

/** The template to render a draft with: its own choice, else the default for its language, else that language's built-in. */
export async function resolveTemplate(tx: Tx, templateId: string | null, language: DocLanguage = "pl"): Promise<{ versionId: string | null; compiled: Compiled | undefined }> {
  const [r] = templateId
    ? await tx`select v.id, v.html from invoice_template_versions v where v.template_id = ${templateId} order by v.version desc limit 1`
    : await tx`select v.id, v.html from invoice_templates t join invoice_template_versions v on v.template_id = t.id where t.is_default and t.language = ${language} order by v.version desc limit 1`;
  if (!r) return { versionId: null, compiled: undefined };
  return { versionId: r.id, compiled: compileTemplate(r.html) };
}

/** Copies a gallery design into the owner's templates; a taken name gets " 2", " 3"... */
export async function installGalleryTemplate(db: Db, slug: string, language: DocLanguage, pdf?: PdfRenderer) {
  const p = galleryPreset(slug);
  const base = language === "en" ? `${p.name} (EN)` : p.name;
  const taken = new Set((await db`select lower(name) as n from invoice_templates`).map((r: any) => r.n as string));
  let name = base;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base} ${i}`;
  return createTemplate(db, name, p.html, pdf, language);
}
