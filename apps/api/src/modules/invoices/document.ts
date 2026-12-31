import { formatMoney } from "../../../../../packages/domain/src/money.ts";
import { amountInWords } from "../../../../../packages/domain/src/words.ts";
import type { InvoiceTotals, RateTotal } from "../../../../../packages/domain/src/invoices.ts";
import { isOutOfScopeRate, reverseChargeFor } from "../../../../../packages/domain/src/invoices.ts";
import { displayTaxId, type BuyerKind, type DocLanguage } from "../../../../../packages/domain/src/parties.ts";
import { compileTemplate, renderTemplate, type Compiled } from "../../../../../packages/domain/src/template.ts";

export interface PartySnapshot {
  name: string;
  nip: string | null;
  addressLine1: string;
  addressLine2: string;
  countryCode: string;
  bankAccount?: string;
  /** Sellers only, absent when not set (snapshots keep their old shape). */
  bankName?: string;
  swift?: string;
  signatoryName?: string;
  email?: string;
  /** Sellers only; a data:image URI. Absent on snapshots taken before logos existed (no logo shown). */
  logo?: string;
  vatStatus?: "vat" | "exempt";
  exemptionBasis?: string;
  /** Buyers only; absent on snapshots taken before foreign buyers existed (read as domestic). */
  kind?: BuyerKind;
  taxId?: string;
}

export interface FxInfo {
  rate: string;
  tableNo: string;
  date: string;
}

export interface DocumentInput {
  kind: "vat" | "correction";
  number: string | null; // null for draft preview
  issueDate: string;
  saleDate: string;
  serviceFrom?: string;
  dueDate: string;
  placeOfIssue: string;
  paymentMethod: string;
  notes: string;
  seller: PartySnapshot;
  buyer: PartySnapshot;
  totals: InvoiceTotals;
  correction?: { originalNumber: string; originalIssueDate: string; reason: string; before: InvoiceTotals; delta: { byRate: RateTotal[]; netMinor: number; vatMinor: number; grossMinor: number } };
  environment: "test" | "demo" | "prod";
  /** Defaults: PLN, Polish. */
  currency?: string;
  language?: DocLanguage;
  fx?: FxInfo | null;
  /** Mechanizm podzielonej płatności; printed only when set. */
  splitPayment?: boolean;
  buyerAccountsForTax?: boolean | null;
  /** Outside production, print the test-environment banner. Default true. */
  testMarking?: boolean;
  /** Owner's title for this invoice; absent or null prints the default title of its kind. */
  documentTitle?: string | null;
  /** Owner's transfer title; absent or null uses the invoice number. */
  transferTitle?: string | null;
}

/** Every fixed text of the document, per language. Polish strings are the ones used before languages existed. */
export const LABELS = {
  pl: {
    titleVat: "Faktura VAT",
    titleCorrection: "Faktura korygująca",
    draftTitle: "szkic",
    draftHeading: "(szkic)",
    numberPrefix: "nr",
    bannerDraft: "PODGLĄD SZKICU. To nie jest wystawiona faktura.",
    bannerEnv: (env: string) => `Środowisko ${env}. Dokument testowy, bez skutków podatkowych.`,
    issueDate: "Data wystawienia",
    saleDate: "Data sprzedaży",
    dueDate: "Termin płatności",
    seller: "Sprzedawca",
    buyer: "Nabywca",
    nip: "NIP",
    euVat: "NIP UE",
    foreignId: "Identyfikator podatkowy",
    correctionOf: "Korekta faktury nr",
    correctionDated: "z dnia",
    correctionReason: "Przyczyna",
    before: "Przed korektą",
    after: "Po korekcie",
    difference: "Różnica",
    exemptNote: "Sprzedaż zwolniona z VAT. Podstawa",
    reverseCharge: "Odwrotne obciążenie",
    amountDue: "Do zapłaty",
    amountRefund: "Do zwrotu",
    bankAccount: "Rachunek",
    bankName: "Bank",
    splitPayment: "Mechanizm podzielonej płatności",
    transferTitle: "Tytuł przelewu",
    notes: "Uwagi",
    fx: "Kurs NBP",
    fxTable: "tabela",
    pay: { transfer: "przelew", cash: "gotówka", card: "karta" } as Record<string, string>,
    th: { no: "Lp.", name: "Nazwa", qty: "Ilość", unit: "J.m.", price: "Cena netto", vat: "VAT", net: "Wartość netto", rate: "Stawka", netSum: "Netto", gross: "Brutto", total: "Razem" },
    np: "np",
  },
  en: {
    titleVat: "Invoice",
    titleCorrection: "Corrective invoice",
    draftTitle: "draft",
    draftHeading: "(draft)",
    numberPrefix: "no.",
    bannerDraft: "DRAFT PREVIEW. This is not an issued invoice.",
    bannerEnv: (env: string) => `${env} environment. Test document with no tax effect.`,
    issueDate: "Issue date",
    saleDate: "Date of supply",
    dueDate: "Payment due",
    seller: "Seller",
    buyer: "Buyer",
    nip: "Tax ID (NIP)",
    euVat: "EU VAT No.",
    foreignId: "Tax ID",
    correctionOf: "Correction of invoice no.",
    correctionDated: "dated",
    correctionReason: "Reason",
    before: "Before correction",
    after: "After correction",
    difference: "Difference",
    exemptNote: "VAT-exempt supply. Legal basis",
    reverseCharge: "Reverse charge",
    amountDue: "Amount due",
    amountRefund: "Amount to refund",
    bankAccount: "Bank account",
    bankName: "Bank",
    splitPayment: "Split payment",
    transferTitle: "Payment reference",
    notes: "Notes",
    fx: "NBP exchange rate",
    fxTable: "table",
    pay: { transfer: "bank transfer", cash: "cash", card: "card" } as Record<string, string>,
    th: { no: "No.", name: "Description", qty: "Qty", unit: "Unit", price: "Unit net price", vat: "VAT", net: "Net amount", rate: "Rate", netSum: "Net", gross: "Gross", total: "Total" },
    np: "out of scope",
  },
};
type Labels = (typeof LABELS)["pl"];

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

interface Fmt {
  L: Labels;
  money: (minor: number) => string;
  rate: (r: string) => string;
}

function linesTable(t: InvoiceTotals, f: Fmt) {
  const rows = t.lines
    .map(
      (l, i) =>
        `<tr><td>${i + 1}</td><td>${esc(l.name)}</td><td class="n">${esc(l.quantity)}</td><td>${esc(l.unit)}</td><td class="n">${esc(l.unitNetPrice)}</td><td class="n">${f.rate(l.vatRate)}</td><td class="n">${f.money(l.netMinor)}</td></tr>`,
    )
    .join("");
  const h = f.L.th;
  return `<table><thead><tr><th>${h.no}</th><th>${h.name}</th><th>${h.qty}</th><th>${h.unit}</th><th>${h.price}</th><th>${h.vat}</th><th>${h.net}</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function ratesTable(byRate: RateTotal[], totals: { netMinor: number; vatMinor: number; grossMinor: number }, f: Fmt) {
  const m = f.money;
  const h = f.L.th;
  const rows = byRate.map((r) => `<tr><td>${f.rate(r.vatRate)}</td><td class="n">${m(r.netMinor)}</td><td class="n">${m(r.vatMinor)}</td><td class="n">${m(r.grossMinor)}</td></tr>`).join("");
  return `<table class="rates"><thead><tr><th>${h.rate}</th><th>${h.netSum}</th><th>${h.vat}</th><th>${h.gross}</th></tr></thead><tbody>${rows}<tr class="sum"><td>${h.total}</td><td class="n">${m(totals.netMinor)}</td><td class="n">${m(totals.vatMinor)}</td><td class="n">${m(totals.grossMinor)}</td></tr></tbody></table>`;
}

/** Everything a template can read. Amounts are pre-formatted strings; tables are app-rendered HTML. */
export function documentView(d: DocumentInput) {
  const lang: DocLanguage = d.language ?? "pl";
  const currency = d.currency ?? "PLN";
  const L = LABELS[lang];
  const f: Fmt = { L, money: (x) => formatMoney(x, currency, lang), rate: (r) => (r === "zw" ? "zw" : isOutOfScopeRate(r) ? L.np : `${r}%`) };
  const draft = d.number === null;
  const due = d.correction ? d.correction.delta.grossMinor : d.totals.grossMinor;
  const buyerKind: BuyerKind = d.buyer.kind ?? "domestic";
  const abroad = buyerKind !== "domestic";
  const sellerNip = d.seller.nip ?? "";
  const partyView = (p: PartySnapshot, nip: string, taxIdLabel: string) => ({
    name: p.name,
    nip,
    taxId: nip,
    taxIdLabel,
    country: p.countryCode && p.countryCode !== "PL" ? p.countryCode : "",
    addressLine1: p.addressLine1,
    addressLine2: p.addressLine2,
    bankAccount: p.bankAccount ?? "",
    bankName: p.bankName ?? "",
    swift: p.swift ?? "",
    email: p.email ?? "",
  });
  const amounts = (t: { netMinor: number; vatMinor: number; grossMinor: number }) => ({ net: f.money(t.netMinor), vat: f.money(t.vatMinor), gross: f.money(t.grossMinor) });
  const rates = (byRate: RateTotal[]) => byRate.map((r) => ({ rate: f.rate(r.vatRate), ...amounts(r) }));
  const allRates = [...d.totals.byRate, ...(d.correction?.before.byRate ?? [])].map((r) => r.vatRate);
  const reverseCharge = reverseChargeFor(d.correction ? { before: d.correction.before, after: d.totals } : d.totals, d.buyerAccountsForTax);
  if (reverseCharge === null && !draft) throw new Error("Missing np I buyer tax decision");
  const warning = lang === "pl" ? "Nie ustalono, czy nabywca rozlicza podatek dla np I." : "Buyer tax liability for np I is undecided.";
  const labels = { ...L, bannerEnv: undefined, pay: undefined };
  return {
    language: lang,
    currency,
    labels,
    title: d.documentTitle || (d.kind === "correction" ? L.titleCorrection : L.titleVat),
    isCorrection: d.kind === "correction",
    isDraft: draft,
    number: d.number ?? "",
    banner: draft ? (reverseCharge === null ? `${L.bannerDraft} ${warning}` : L.bannerDraft) : d.environment !== "prod" && d.testMarking !== false ? L.bannerEnv(d.environment.toUpperCase()) : "",
    issueDate: d.issueDate,
    // Every approved template already prints the date of supply. For successive settlements show its bounds.
    saleDate: d.serviceFrom ? (lang === "pl" ? `od ${d.serviceFrom} do ${d.saleDate}` : `from ${d.serviceFrom} to ${d.saleDate}`) : d.saleDate,
    dueDate: d.dueDate,
    placeOfIssue: d.placeOfIssue,
    paymentMethod: L.pay[d.paymentMethod] ?? d.paymentMethod,
    // What to put in the transfer title; only when there is an account to pay into.
    transferTitle: d.paymentMethod === "transfer" && d.seller.bankAccount ? d.transferTitle || (d.number ?? L.draftHeading) : "",
    notes: d.notes,
    splitPayment: d.splitPayment ? L.splitPayment : "",
    // A seller invoicing abroad shows its NIP with the PL prefix, as its EU VAT number.
    seller: { ...partyView(d.seller, abroad ? `PL${sellerNip}` : sellerNip, abroad ? L.euVat : L.nip), exempt: d.seller.vatStatus === "exempt" && !allRates.every(isOutOfScopeRate), exemptionBasis: d.seller.exemptionBasis ?? "", logo: d.seller.logo ?? "" },
    buyer: { ...partyView(d.buyer, displayTaxId({ ...d.buyer, kind: buyerKind }), buyerKind === "domestic" ? L.nip : buyerKind === "eu" ? L.euVat : L.foreignId), kind: buyerKind },
    lines: d.totals.lines.map((l) => ({ name: l.name, quantity: l.quantity, unit: l.unit, unitNetPrice: l.unitNetPrice, vatRate: f.rate(l.vatRate), net: f.money(l.netMinor), ...(l.lumpSumRate ? { lumpSumRate: `${l.lumpSumRate}%` } : {}) })),
    rates: rates(d.totals.byRate),
    totals: amounts(d.totals),
    amountDue: { label: due >= 0 ? L.amountDue : L.amountRefund, value: f.money(Math.abs(due)) },
    amountInWords: amountInWords(Math.abs(due), currency, lang),
    // A mixed draft still has an independent np II obligation while np I is undecided.
    reverseCharge: (reverseCharge ?? allRates.includes("np II")) ? L.reverseCharge : "",
    fx: d.fx ? { rate: d.fx.rate, tableNo: d.fx.tableNo, date: d.fx.date, text: `${L.fx}: 1 ${currency} = ${lang === "pl" ? d.fx.rate.replace(".", ",") : d.fx.rate} PLN, ${L.fxTable} ${d.fx.tableNo} (${d.fx.date})` } : null,
    correction: d.correction
      ? { originalNumber: d.correction.originalNumber, originalIssueDate: d.correction.originalIssueDate, reason: d.correction.reason, before: { rates: rates(d.correction.before.byRate), totals: amounts(d.correction.before) }, delta: { rates: rates(d.correction.delta.byRate), totals: amounts(d.correction.delta) } }
      : null,
    tables: {
      lines: linesTable(d.totals, f),
      rates: ratesTable(d.totals.byRate, d.totals, f),
      before: d.correction ? linesTable(d.correction.before, f) + ratesTable(d.correction.before.byRate, d.correction.before, f) : "",
      delta: d.correction ? ratesTable(d.correction.delta.byRate, d.correction.delta, f) : "",
    },
  };
}

export type DocumentView = ReturnType<typeof documentView>;

/** Built-in template, version 1. Its output is byte-identical to the documents issued before templates existed. */
export const BUILTIN_TEMPLATE = `<!doctype html><html lang="pl"><head><meta charset="utf-8"><title>{{title}} {{#isDraft}}szkic{{/isDraft}}{{^isDraft}}{{number}}{{/isDraft}}</title>
<style>body{font:14px/1.4 system-ui,sans-serif;max-width:800px;margin:2rem auto;padding:0 1rem}h1{font-size:1.5rem}.banner{border:2px dashed #b00;padding:.5rem;margin-bottom:1rem;font-weight:bold}
table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border:1px solid #999;padding:.3rem .4rem;text-align:left}.n{text-align:right;white-space:nowrap}.parties{display:flex;gap:2rem}.party{flex:1}.sum td{font-weight:bold}
@media print{.banner{border-color:#000}}</style></head><body>
{{#banner}}<div class="banner">{{banner}}</div>{{/banner}}<h1>{{title}} {{#isDraft}}(szkic){{/isDraft}}{{^isDraft}}nr {{number}}{{/isDraft}}</h1>
<p>Data wystawienia: {{issueDate}}{{#placeOfIssue}}, {{placeOfIssue}}{{/placeOfIssue}}<br>Data sprzedaży: {{saleDate}}<br>Termin płatności: {{dueDate}}, {{paymentMethod}}</p>
<div class="parties">{{#seller}}<section class="party"><h2>Sprzedawca</h2><p><strong>{{name}}</strong><br>{{addressLine1}}{{#addressLine2}}<br>{{addressLine2}}{{/addressLine2}}<br>{{taxIdLabel}}: {{taxId}}</p></section>{{/seller}}{{#buyer}}<section class="party"><h2>Nabywca</h2><p><strong>{{name}}</strong><br>{{addressLine1}}{{#addressLine2}}<br>{{addressLine2}}{{/addressLine2}}{{#country}}<br>{{country}}{{/country}}<br>{{taxIdLabel}}: {{taxId}}</p></section>{{/buyer}}</div>
{{#correction}}<section><p>Korekta faktury nr <strong>{{originalNumber}}</strong> z dnia {{originalIssueDate}}. Przyczyna: {{reason}}</p>
<h3>Przed korektą</h3>{{{tables.before}}}
<h3>Po korekcie</h3></section>{{/correction}}{{{tables.lines}}}{{{tables.rates}}}{{#correction}}<h3>Różnica</h3>{{{tables.delta}}}{{/correction}}{{#seller.exempt}}<p>Sprzedaż zwolniona z VAT. Podstawa: {{seller.exemptionBasis}}</p>{{/seller.exempt}}{{#reverseCharge}}<p><strong>{{reverseCharge}}</strong></p>{{/reverseCharge}}
<p><strong>{{amountDue.label}}: {{amountDue.value}}</strong></p>{{#fx}}<p>{{fx.text}}</p>{{/fx}}
{{#seller.bankAccount}}<p>Rachunek: {{seller.bankAccount}}</p>{{/seller.bankAccount}}{{#seller.bankName}}<p>Bank: {{seller.bankName}}</p>{{/seller.bankName}}{{#seller.swift}}<p>SWIFT: {{seller.swift}}</p>{{/seller.swift}}{{#splitPayment}}<p>{{splitPayment}}</p>{{/splitPayment}}{{#notes}}<p>Uwagi: {{notes}}</p>{{/notes}}
</body></html>`;

/** Built-in English template. Same structure as the Polish one, every text from `labels`. */
export const BUILTIN_TEMPLATE_EN = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{{title}} {{#isDraft}}{{labels.draftTitle}}{{/isDraft}}{{^isDraft}}{{number}}{{/isDraft}}</title>
<style>body{font:14px/1.4 system-ui,sans-serif;max-width:800px;margin:2rem auto;padding:0 1rem}h1{font-size:1.5rem}.banner{border:2px dashed #b00;padding:.5rem;margin-bottom:1rem;font-weight:bold}
table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border:1px solid #999;padding:.3rem .4rem;text-align:left}.n{text-align:right;white-space:nowrap}.parties{display:flex;gap:2rem}.party{flex:1}.sum td{font-weight:bold}
@media print{.banner{border-color:#000}}</style></head><body>
{{#banner}}<div class="banner">{{banner}}</div>{{/banner}}<h1>{{title}} {{#isDraft}}{{labels.draftHeading}}{{/isDraft}}{{^isDraft}}{{labels.numberPrefix}} {{number}}{{/isDraft}}</h1>
<p>{{labels.issueDate}}: {{issueDate}}{{#placeOfIssue}}, {{placeOfIssue}}{{/placeOfIssue}}<br>{{labels.saleDate}}: {{saleDate}}<br>{{labels.dueDate}}: {{dueDate}}, {{paymentMethod}}</p>
<div class="parties">{{#seller}}<section class="party"><h2>{{labels.seller}}</h2><p><strong>{{name}}</strong><br>{{addressLine1}}{{#addressLine2}}<br>{{addressLine2}}{{/addressLine2}}<br>Poland<br>{{taxIdLabel}}: {{taxId}}</p></section>{{/seller}}{{#buyer}}<section class="party"><h2>{{labels.buyer}}</h2><p><strong>{{name}}</strong><br>{{addressLine1}}{{#addressLine2}}<br>{{addressLine2}}{{/addressLine2}}{{#country}}<br>{{country}}{{/country}}<br>{{taxIdLabel}}: {{taxId}}</p></section>{{/buyer}}</div>
{{#correction}}<section><p>{{labels.correctionOf}} <strong>{{originalNumber}}</strong> {{labels.correctionDated}} {{originalIssueDate}}. {{labels.correctionReason}}: {{reason}}</p>
<h3>{{labels.before}}</h3>{{{tables.before}}}
<h3>{{labels.after}}</h3></section>{{/correction}}{{{tables.lines}}}{{{tables.rates}}}{{#correction}}<h3>{{labels.difference}}</h3>{{{tables.delta}}}{{/correction}}{{#seller.exempt}}<p>{{labels.exemptNote}}: {{seller.exemptionBasis}}</p>{{/seller.exempt}}{{#reverseCharge}}<p><strong>{{reverseCharge}}</strong></p>{{/reverseCharge}}
<p><strong>{{amountDue.label}}: {{amountDue.value}}</strong></p>{{#fx}}<p>{{fx.text}}</p>{{/fx}}
{{#seller.bankAccount}}<p>{{labels.bankAccount}}: {{seller.bankAccount}}</p>{{/seller.bankAccount}}{{#seller.bankName}}<p>{{labels.bankName}}: {{seller.bankName}}</p>{{/seller.bankName}}{{#seller.swift}}<p>SWIFT: {{seller.swift}}</p>{{/seller.swift}}{{#splitPayment}}<p>{{splitPayment}}</p>{{/splitPayment}}{{#notes}}<p>{{labels.notes}}: {{notes}}</p>{{/notes}}
</body></html>`;

const builtinCompiled: Record<DocLanguage, Compiled> = { pl: compileTemplate(BUILTIN_TEMPLATE), en: compileTemplate(BUILTIN_TEMPLATE_EN) };

/** Renders an invoice with a template source (the built-in one for the document language when omitted). */
export function renderInvoiceHtml(d: DocumentInput, template?: Compiled): string {
  return renderTemplate(template ?? builtinCompiled[d.language ?? "pl"], documentView(d));
}
