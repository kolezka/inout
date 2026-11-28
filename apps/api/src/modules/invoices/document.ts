import { formatMinor } from "../../../../../packages/domain/src/money.ts";
import type { InvoiceTotals, RateTotal } from "../../../../../packages/domain/src/invoices.ts";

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

function party(title: string, p: PartySnapshot) {
  return `<section class="party"><h2>${title}</h2><p><strong>${esc(p.name)}</strong><br>${esc(p.addressLine1)}${p.addressLine2 ? "<br>" + esc(p.addressLine2) : ""}<br>NIP: ${esc(p.nip)}</p></section>`;
}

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

/** Self-contained printable HTML. The issued version is stored byte-for-byte and hashed. */
export function renderInvoiceHtml(d: DocumentInput): string {
  const draft = d.number === null;
  const title = d.kind === "correction" ? "Faktura korygująca" : "Faktura VAT";
  const banner = draft
    ? `<div class="banner">PODGLĄD SZKICU. To nie jest wystawiona faktura.</div>`
    : d.environment !== "prod"
      ? `<div class="banner">Środowisko ${d.environment.toUpperCase()}. Dokument testowy, bez skutków podatkowych.</div>`
      : "";
  const exempt = d.seller.vatStatus === "exempt" ? `<p>Sprzedaż zwolniona z VAT. Podstawa: ${esc(d.seller.exemptionBasis ?? "")}</p>` : "";
  const corr = d.correction
    ? `<section><p>Korekta faktury nr <strong>${esc(d.correction.originalNumber)}</strong> z dnia ${esc(d.correction.originalIssueDate)}. Przyczyna: ${esc(d.correction.reason)}</p>
<h3>Przed korektą</h3>${linesTable(d.correction.before)}${ratesTable(d.correction.before.byRate, d.correction.before)}
<h3>Po korekcie</h3></section>`
    : "";
  const due = d.correction ? d.correction.delta.grossMinor : d.totals.grossMinor;
  const tail = d.correction ? `<h3>Różnica</h3>${ratesTable(d.correction.delta.byRate, d.correction.delta)}` : "";
  return `<!doctype html><html lang="pl"><head><meta charset="utf-8"><title>${title} ${esc(d.number ?? "szkic")}</title>
<style>body{font:14px/1.4 system-ui,sans-serif;max-width:800px;margin:2rem auto;padding:0 1rem}h1{font-size:1.5rem}.banner{border:2px dashed #b00;padding:.5rem;margin-bottom:1rem;font-weight:bold}
table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border:1px solid #999;padding:.3rem .4rem;text-align:left}.n{text-align:right;white-space:nowrap}.parties{display:flex;gap:2rem}.party{flex:1}.sum td{font-weight:bold}
@media print{.banner{border-color:#000}}</style></head><body>
${banner}<h1>${title} ${draft ? "(szkic)" : "nr " + esc(d.number!)}</h1>
<p>Data wystawienia: ${esc(d.issueDate)}${d.placeOfIssue ? ", " + esc(d.placeOfIssue) : ""}<br>Data sprzedaży: ${esc(d.saleDate)}<br>Termin płatności: ${esc(d.dueDate)}, ${PAY[d.paymentMethod] ?? esc(d.paymentMethod)}</p>
<div class="parties">${party("Sprzedawca", d.seller)}${party("Nabywca", d.buyer)}</div>
${corr}${linesTable(d.totals)}${ratesTable(d.totals.byRate, d.totals)}${tail}${exempt}
<p><strong>${due >= 0 ? "Do zapłaty" : "Do zwrotu"}: ${formatMinor(Math.abs(due))}</strong></p>
${d.seller.bankAccount ? `<p>Rachunek: ${esc(d.seller.bankAccount)}</p>` : ""}${d.notes ? `<p>Uwagi: ${esc(d.notes)}</p>` : ""}
</body></html>`;
}
