import type { Db } from "../../db.ts";
import { fail } from "../../../../../packages/contracts/src/index.ts";
import { compileTemplate, renderTemplate, TemplateError, type Compiled } from "../../../../../packages/domain/src/template.ts";
import { BUILTIN_TEMPLATE, documentView, type DocumentInput } from "./document.ts";

type Tx = any;

export const BUILTIN_ID = "builtin";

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

export const sampleView = () => documentView(SAMPLE);

/** Fields a VAT invoice must show (art. 106e ustawy o VAT, simplified); checked on the rendered sample. */
function requiredFields(): { label: string; text: string }[] {
  const v = documentView(SAMPLE);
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
    ...v.rates.map((r) => ({ label: `VAT dla stawki ${r.rate}`, text: r.vat })),
    { label: "suma brutto", text: v.totals.gross },
    { label: "kwota do zapłaty", text: v.amountDue.value },
  ];
}

// Visible text only: drop head, scripts, styles, comments and tags, decode the entities escapeHtml produces.
export function visibleText(html: string): string {
  return html
    .replace(/<head[\s\S]*?<\/head>/gi, " ")
    .replace(/<(script|style|template)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, "\u00a0").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

export interface CheckResult {
  compiled: Compiled;
  html: string;
  missing: string[];
}

/** Compiles the source and renders the sample; throws a 400 with the line for syntax errors. */
export function checkTemplate(src: string): CheckResult {
  let compiled: Compiled;
  let html: string;
  try {
    compiled = compileTemplate(src);
    html = renderTemplate(compiled, documentView(SAMPLE));
  } catch (e) {
    if (e instanceof TemplateError) throw fail("validation_failed", e.message, 400, { field: "html", line: e.line });
    throw e;
  }
  const text = visibleText(html).replace(/\u00a0/g, " ");
  const missing = requiredFields().filter((f) => !text.includes(f.text.replace(/\u00a0/g, " "))).map((f) => f.label);
  return { compiled, html, missing };
}

const toApi = (r: any) => ({
  id: r.id as string,
  name: r.name as string,
  isDefault: !!r.is_default,
  builtin: false,
  version: Number(r.version),
  versionId: r.version_id as string,
  updatedAt: new Date(r.updated_at).toISOString(),
});

const BUILTIN = (isDefault: boolean) => ({ id: BUILTIN_ID, name: "Standardowy (wbudowany)", isDefault, builtin: true, version: 1, versionId: null, updatedAt: "2026-11-29T00:00:00.000Z" });

export async function listTemplates(db: Db) {
  const rows = await db`
    select t.*, v.version, v.id as version_id from invoice_templates t
    join lateral (select id, version from invoice_template_versions where template_id = t.id order by version desc limit 1) v on true
    order by lower(t.name)`;
  const list = rows.map(toApi);
  return [BUILTIN(!list.some((t: any) => t.isDefault)), ...list];
}

export async function getTemplate(db: Db, id: string) {
  if (id === BUILTIN_ID) return { ...BUILTIN(!(await db`select 1 from invoice_templates where is_default`).length), html: BUILTIN_TEMPLATE };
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

export async function createTemplate(db: Db, name: string, html: string) {
  refuseMissing(checkTemplate(html));
  try {
    return await db.begin(async (tx: Tx) => {
      const [t] = await tx`insert into invoice_templates (name) values (${name}) returning id`;
      await tx`insert into invoice_template_versions (template_id, version, html) values (${t.id}, 1, ${html})`;
      return getTemplate(tx, t.id);
    });
  } catch (e) {
    if (isUnique(e)) throw nameTaken();
    throw e;
  }
}

export async function saveTemplate(db: Db, id: string, name: string, html: string) {
  if (id === BUILTIN_ID) throw fail("conflict", "The built-in template cannot be edited; copy it first", 409);
  refuseMissing(checkTemplate(html));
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
    if (id !== BUILTIN_ID) {
      const [t] = await tx`select id from invoice_templates where id = ${id} for update`;
      if (!t) throw fail("not_found", "Template not found", 404);
    }
    await tx`update invoice_templates set is_default = false where is_default`;
    if (id !== BUILTIN_ID) await tx`update invoice_templates set is_default = true where id = ${id}`;
    return listTemplates(tx);
  });
}

/** The template to render a draft with: its own choice, else the default, else built-in. */
export async function resolveTemplate(tx: Tx, templateId: string | null): Promise<{ versionId: string | null; compiled: Compiled | undefined }> {
  const [r] = templateId
    ? await tx`select v.id, v.html from invoice_template_versions v where v.template_id = ${templateId} order by v.version desc limit 1`
    : await tx`select v.id, v.html from invoice_templates t join invoice_template_versions v on v.template_id = t.id where t.is_default order by v.version desc limit 1`;
  if (!r) return { versionId: null, compiled: undefined };
  return { versionId: r.id, compiled: compileTemplate(r.html) };
}
