import { formatMinor } from "../../../../../packages/domain/src/money.ts";
import type { InvoiceTotals, RateTotal } from "../../../../../packages/domain/src/invoices.ts";
import { compileTemplate, renderTemplate, type Compiled } from "../../../../../packages/domain/src/template.ts";

export interface PartySnapshot {
  name: string;
  nip: string;
  addressLine1: string;
  addressLine2: string;
  countryCode: string;
  bankAccount?: string;
  email?: string;
  vatStatus?: "vat" | "exempt";
  exemptionBasis?: string;
}

export interface DocumentInput {
  kind: "vat" | "correction";
  number: string | null; // null for draft preview
  issueDate: string;
  saleDate: string;
  dueDate: string;
  placeOfIssue: string;
  paymentMethod: string;
  notes: string;
  seller: PartySnapshot;
  buyer: PartySnapshot;
  totals: InvoiceTotals;
  correction?: { originalNumber: string; originalIssueDate: string; reason: string; before: InvoiceTotals; delta: { byRate: RateTotal[]; netMinor: number; vatMinor: number; grossMinor: number } };
  environment: "test" | "demo" | "prod";
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const rateLabel = (r: string) => (r === "zw" ? "zw" : `${r}%`);
const PAY: Record<string, string> = { transfer: "przelew", cash: "gotówka", card: "karta" };

function linesTable(t: InvoiceTotals) {
  const rows = t.lines
    .map(
      (l, i) =>
        `<tr><td>${i + 1}</td><td>${esc(l.name)}</td><td class="n">${esc(l.quantity)}</td><td>${esc(l.unit)}</td><td class="n">${esc(l.unitNetPrice)}</td><td class="n">${rateLabel(l.vatRate)}</td><td class="n">${formatMinor(l.netMinor)}</td></tr>`,
    )
    .join("");
  return `<table><thead><tr><th>Lp.</th><th>Nazwa</th><th>Ilość</th><th>J.m.</th><th>Cena netto</th><th>VAT</th><th>Wartość netto</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function ratesTable(byRate: RateTotal[], totals: { netMinor: number; vatMinor: number; grossMinor: number }) {
  const rows = byRate.map((r) => `<tr><td>${rateLabel(r.vatRate)}</td><td class="n">${formatMinor(r.netMinor)}</td><td class="n">${formatMinor(r.vatMinor)}</td><td class="n">${formatMinor(r.grossMinor)}</td></tr>`).join("");
  return `<table class="rates"><thead><tr><th>Stawka</th><th>Netto</th><th>VAT</th><th>Brutto</th></tr></thead><tbody>${rows}<tr class="sum"><td>Razem</td><td class="n">${formatMinor(totals.netMinor)}</td><td class="n">${formatMinor(totals.vatMinor)}</td><td class="n">${formatMinor(totals.grossMinor)}</td></tr></tbody></table>`;
}

/** Everything a template can read. Amounts are pre-formatted strings; tables are app-rendered HTML. */
export function documentView(d: DocumentInput) {
  const draft = d.number === null;
  const due = d.correction ? d.correction.delta.grossMinor : d.totals.grossMinor;
  const partyView = (p: PartySnapshot) => ({ name: p.name, nip: p.nip, addressLine1: p.addressLine1, addressLine2: p.addressLine2, bankAccount: p.bankAccount ?? "", email: p.email ?? "" });
  const amounts = (t: { netMinor: number; vatMinor: number; grossMinor: number }) => ({ net: formatMinor(t.netMinor), vat: formatMinor(t.vatMinor), gross: formatMinor(t.grossMinor) });
  const rates = (byRate: RateTotal[]) => byRate.map((r) => ({ rate: rateLabel(r.vatRate), ...amounts(r) }));
  return {
    title: d.kind === "correction" ? "Faktura korygująca" : "Faktura VAT",
    isCorrection: d.kind === "correction",
    isDraft: draft,
    number: d.number ?? "",
    banner: draft ? "PODGLĄD SZKICU. To nie jest wystawiona faktura." : d.environment !== "prod" ? `Środowisko ${d.environment.toUpperCase()}. Dokument testowy, bez skutków podatkowych.` : "",
    issueDate: d.issueDate,
    saleDate: d.saleDate,
    dueDate: d.dueDate,
    placeOfIssue: d.placeOfIssue,
    paymentMethod: PAY[d.paymentMethod] ?? d.paymentMethod,
    notes: d.notes,
    seller: { ...partyView(d.seller), exempt: d.seller.vatStatus === "exempt", exemptionBasis: d.seller.exemptionBasis ?? "" },
    buyer: partyView(d.buyer),
    lines: d.totals.lines.map((l) => ({ name: l.name, quantity: l.quantity, unit: l.unit, unitNetPrice: l.unitNetPrice, vatRate: rateLabel(l.vatRate), net: formatMinor(l.netMinor) })),
    rates: rates(d.totals.byRate),
    totals: amounts(d.totals),
    amountDue: { label: due >= 0 ? "Do zapłaty" : "Do zwrotu", value: formatMinor(Math.abs(due)) },
    correction: d.correction
      ? { originalNumber: d.correction.originalNumber, originalIssueDate: d.correction.originalIssueDate, reason: d.correction.reason, before: { rates: rates(d.correction.before.byRate), totals: amounts(d.correction.before) }, delta: { rates: rates(d.correction.delta.byRate), totals: amounts(d.correction.delta) } }
      : null,
    tables: {
      lines: linesTable(d.totals),
      rates: ratesTable(d.totals.byRate, d.totals),
      before: d.correction ? linesTable(d.correction.before) + ratesTable(d.correction.before.byRate, d.correction.before) : "",
      delta: d.correction ? ratesTable(d.correction.delta.byRate, d.correction.delta) : "",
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
<div class="parties">{{#seller}}<section class="party"><h2>Sprzedawca</h2><p><strong>{{name}}</strong><br>{{addressLine1}}{{#addressLine2}}<br>{{addressLine2}}{{/addressLine2}}<br>NIP: {{nip}}</p></section>{{/seller}}{{#buyer}}<section class="party"><h2>Nabywca</h2><p><strong>{{name}}</strong><br>{{addressLine1}}{{#addressLine2}}<br>{{addressLine2}}{{/addressLine2}}<br>NIP: {{nip}}</p></section>{{/buyer}}</div>
{{#correction}}<section><p>Korekta faktury nr <strong>{{originalNumber}}</strong> z dnia {{originalIssueDate}}. Przyczyna: {{reason}}</p>
<h3>Przed korektą</h3>{{{tables.before}}}
<h3>Po korekcie</h3></section>{{/correction}}{{{tables.lines}}}{{{tables.rates}}}{{#correction}}<h3>Różnica</h3>{{{tables.delta}}}{{/correction}}{{#seller.exempt}}<p>Sprzedaż zwolniona z VAT. Podstawa: {{seller.exemptionBasis}}</p>{{/seller.exempt}}
<p><strong>{{amountDue.label}}: {{amountDue.value}}</strong></p>
{{#seller.bankAccount}}<p>Rachunek: {{seller.bankAccount}}</p>{{/seller.bankAccount}}{{#notes}}<p>Uwagi: {{notes}}</p>{{/notes}}
</body></html>`;

const builtinCompiled = compileTemplate(BUILTIN_TEMPLATE);

/** Renders an invoice with a template source (the built-in one when omitted). */
export function renderInvoiceHtml(d: DocumentInput, template?: Compiled): string {
  return renderTemplate(template ?? builtinCompiled, documentView(d));
}
