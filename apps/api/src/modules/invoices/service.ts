import { createHash } from "node:crypto";
import type { Db } from "../../db.ts";
import { fail, uuid } from "../../../../../packages/contracts/src/index.ts";
import {
  computeLines,
  correctionDelta,
  formatInvoiceNumber,
  InvoiceRuleError,
  isIsoDate,
  numberingPeriod,
  settlement,
  totalsFromLines,
  type ComputedLine,
  type InvoiceTotals,
  type LineInput,
} from "../../../../../packages/domain/src/invoices.ts";
import { renderInvoiceHtml, type PartySnapshot } from "./document.ts";
import { resolveTemplate } from "./templates.ts";
import { insertTransaction } from "../ledger/service.ts";

export type Env3 = "test" | "demo" | "prod";

function rule<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof InvoiceRuleError) throw fail(e.code, e.message, e.code === "invoice_type_unsupported" ? 422 : 400, e.field ? { field: e.field } : undefined);
    throw e;
  }
}

export interface DraftInput {
  kind: "vat" | "correction";
  buyerId: string;
  issueDate: string;
  saleDate: string;
  dueDate: string;
  placeOfIssue: string;
  paymentMethod: "transfer" | "cash" | "card";
  notes: string;
  lines: LineInput[];
  correctionReason?: string;
  templateId?: string | null;
}

export function parseDraft(o: any, kind: "vat" | "correction"): DraftInput {
  const get = (k: string) => (typeof o?.[k] === "string" ? o[k].trim() : "");
  for (const k of ["issueDate", "saleDate", "dueDate"]) {
    if (!isIsoDate(o?.[k])) throw fail("validation_failed", `${k} must be YYYY-MM-DD`, 400, { field: k });
  }
  if (o.dueDate < o.issueDate) throw fail("validation_failed", "Due date cannot be before issue date", 400, { field: "dueDate" });
  const pm = o.paymentMethod ?? "transfer";
  if (!["transfer", "cash", "card"].includes(pm)) throw fail("validation_failed", "Unsupported payment method", 400, { field: "paymentMethod" });
  if (!Array.isArray(o.lines)) throw fail("validation_failed", "lines must be an array", 400, { field: "lines" });
  const notes = get("notes");
  if (notes.length > 1000) throw fail("validation_failed", "notes too long", 400, { field: "notes" });
  const d: DraftInput = {
    kind,
    buyerId: get("buyerId"),
    issueDate: o.issueDate,
    saleDate: o.saleDate,
    dueDate: o.dueDate,
    placeOfIssue: get("placeOfIssue").slice(0, 100),
    paymentMethod: pm,
    notes,
    lines: o.lines.map((l: any) => ({ name: String(l?.name ?? ""), unit: String(l?.unit ?? ""), quantity: String(l?.quantity ?? ""), unitNetPrice: String(l?.unitNetPrice ?? ""), vatRate: String(l?.vatRate ?? "") })),
    templateId: o.templateId ? uuid(o.templateId, "templateId") : null,
  };
  if (kind === "correction") {
    const r = get("correctionReason");
    if (!r || r.length > 500) throw fail("validation_failed", "Correction reason is required", 400, { field: "correctionReason" });
    d.correctionReason = r;
  }
  rule(() => computeLines(d.lines));
  return d;
}

async function loadLines(tx: Db, invoiceId: string): Promise<ComputedLine[]> {
  const rows = await tx`select name, unit, quantity::text as quantity, unit_net_price::text as unit_net_price, vat_rate, net_minor from invoice_lines where invoice_id = ${invoiceId} order by position`;
  // Re-normalise numeric text (postgres pads to column scale) via the domain parser.
  return rule(() =>
    computeLines(rows.map((r: any) => ({ name: r.name, unit: r.unit, quantity: r.quantity, unitNetPrice: r.unit_net_price, vatRate: r.vat_rate }))).lines,
  );
}

async function writeLines(tx: Db, invoiceId: string, lines: ComputedLine[]) {
  await tx`delete from invoice_lines where invoice_id = ${invoiceId}`;
  for (const [i, l] of lines.entries()) {
    await tx`insert into invoice_lines (invoice_id, position, name, unit, quantity, unit_net_price, vat_rate, net_minor)
      values (${invoiceId}, ${i + 1}, ${l.name}, ${l.unit}, ${l.quantity}, ${l.unitNetPrice}, ${l.vatRate}, ${l.netMinor})`;
  }
}

async function seriesFor(tx: Db, kind: "vat" | "correction", env: Env3) {
  const [s] = await tx`select id, prefix, reset from numbering_series where kind = ${kind} and environment = ${env} order by code limit 1`;
  if (!s) throw fail("validation_failed", `No numbering series for ${kind} in ${env}`, 400);
  return s;
}

/** Totals the correction starts from: the latest issued state of the original. */
async function currentStateOf(tx: Db, originalId: string): Promise<InvoiceTotals> {
  const [lastCorr] = await tx`
    select totals_snapshot from invoices where corrected_invoice_id = ${originalId} and status = 'issued'
    order by issued_at desc limit 1`;
  if (lastCorr) return lastCorr.totals_snapshot.after as InvoiceTotals;
  const [orig] = await tx`select totals_snapshot from invoices where id = ${originalId}`;
  return orig.totals_snapshot as InvoiceTotals;
}

// Null means "use the default template when issuing". A built-in choice is only possible as that default.
async function templateRef(tx: any, templateId: string | null | undefined): Promise<string | null> {
  if (!templateId) return null;
  const [t] = await tx`select id from invoice_templates where id = ${templateId}`;
  if (!t) throw fail("validation_failed", "Unknown template", 400, { field: "templateId" });
  return t.id;
}

export async function createDraft(db: Db, env: Env3, d: DraftInput, correctedId?: string) {
  return db.begin(async (tx) => {
    const [b] = await tx`select id from buyers where id = ${d.buyerId} and archived_at is null`;
    if (!b) throw fail("validation_failed", "Unknown buyer", 400, { field: "buyerId" });
    if (correctedId) {
      const [orig] = await tx`select kind, status, buyer_id, environment from invoices where id = ${correctedId} for update`;
      if (!orig || orig.status !== "issued") throw fail("validation_failed", "Only issued invoices can be corrected", 400);
      if (orig.kind !== "vat") throw fail("invoice_type_unsupported", "Correct the original invoice, not a correction", 422);
      if (orig.buyer_id !== d.buyerId) throw fail("invoice_type_unsupported", "Changing the buyer by correction is not supported", 422);
      if (orig.environment !== env) throw fail("validation_failed", "Original invoice belongs to another environment", 400);
    }
    const s = await seriesFor(tx, d.kind, env);
    const totals = rule(() => computeLines(d.lines));
    const [inv] = await tx`
      insert into invoices (kind, environment, series_id, buyer_id, corrected_invoice_id, correction_reason, issue_date, sale_date, due_date, place_of_issue, payment_method, notes, template_id)
      values (${d.kind}, ${env}, ${s.id}, ${d.buyerId}, ${correctedId ?? null}, ${d.correctionReason ?? null}, ${d.issueDate}, ${d.saleDate}, ${d.dueDate}, ${d.placeOfIssue}, ${d.paymentMethod}, ${d.notes}, ${await templateRef(tx, d.templateId)})
      returning id`;
    await writeLines(tx, inv.id, totals.lines);
    return inv.id as string;
  });
}

export async function updateDraft(db: Db, id: string, version: number, d: DraftInput) {
  return db.begin(async (tx) => {
    const [inv] = await tx`select status, version, kind from invoices where id = ${id} for update`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    if (inv.status !== "draft") throw fail("invoice_frozen", "Issued invoices cannot be changed; create a correction", 409);
    if (inv.version !== version) throw fail("conflict", "Invoice was changed elsewhere, reload", 409);
    const [b] = await tx`select id from buyers where id = ${d.buyerId} and archived_at is null`;
    if (!b) throw fail("validation_failed", "Unknown buyer", 400, { field: "buyerId" });
    const totals = rule(() => computeLines(d.lines));
    await tx`update invoices set buyer_id = ${d.buyerId}, issue_date = ${d.issueDate}, sale_date = ${d.saleDate}, due_date = ${d.dueDate},
      place_of_issue = ${d.placeOfIssue}, payment_method = ${d.paymentMethod}, notes = ${d.notes},
      correction_reason = ${inv.kind === "correction" ? (d.correctionReason ?? null) : null}, template_id = ${await templateRef(tx, d.templateId)}, version = version + 1, updated_at = now()
      where id = ${id}`;
    await writeLines(tx, id, totals.lines);
  });
}

export async function deleteDraft(db: Db, id: string) {
  const rows = await db`delete from invoices where id = ${id} and status = 'draft' returning id`;
  if (!rows.length) throw fail("invoice_frozen", "Only drafts can be deleted", 409);
}

function sellerSnap(s: any): PartySnapshot {
  return { name: s.name, nip: s.nip, addressLine1: s.address_line1, addressLine2: s.address_line2, countryCode: s.country_code, bankAccount: s.bank_account, email: s.email, vatStatus: s.vat_status, exemptionBasis: s.exemption_basis };
}
function buyerSnap(b: any): PartySnapshot {
  return { name: b.name, nip: b.nip, addressLine1: b.address_line1, addressLine2: b.address_line2, countryCode: b.country_code, email: b.email };
}

/** Rules for the approved first profile. Anything else is blocked with a message. */
function checkProfile(seller: any, totals: InvoiceTotals) {
  const rates = new Set(totals.byRate.map((r) => r.vatRate));
  if (seller.vat_status === "exempt") {
    if ([...rates].some((r) => r !== "zw")) throw fail("invoice_type_unsupported", "Seller is VAT-exempt: all lines must use rate 'zw'", 422);
    if (!seller.exemption_basis) throw fail("validation_failed", "Seller profile needs the exemption legal basis", 400);
  } else if (rates.has("zw")) {
    throw fail("invoice_type_unsupported", "Exempt lines on a VAT payer's invoice need a per-line legal basis, which is not implemented yet", 422);
  }
}

export async function buildPreview(db: Db, id: string) {
  const [inv] = await db`select * from invoices where id = ${id}`;
  if (!inv) throw fail("not_found", "Invoice not found", 404);
  if (inv.status === "issued") return inv.document_html as string;
  const [seller] = await db`select * from seller_profile where id = 1`;
  const [buyer] = await db`select * from buyers where id = ${inv.buyer_id}`;
  const lines = await loadLines(db, id);
  const totals = totalsFromLines(lines);
  let correction;
  if (inv.kind === "correction") {
    const [orig] = await db`select number, issue_date from invoices where id = ${inv.corrected_invoice_id}`;
    const before = await currentStateOf(db, inv.corrected_invoice_id);
    correction = { originalNumber: orig.number, originalIssueDate: isoDate(orig.issue_date), reason: inv.correction_reason, before, delta: correctionDelta(before, totals) };
  }
  const tpl = await resolveTemplate(db, inv.template_id);
  return renderInvoiceHtml({
    kind: inv.kind,
    number: null,
    issueDate: isoDate(inv.issue_date),
    saleDate: isoDate(inv.sale_date),
    dueDate: isoDate(inv.due_date),
    placeOfIssue: inv.place_of_issue,
    paymentMethod: inv.payment_method,
    notes: inv.notes,
    seller: seller ? sellerSnap(seller) : { name: "(brak profilu sprzedawcy)", nip: "", addressLine1: "", addressLine2: "", countryCode: "PL" },
    buyer: buyerSnap(buyer),
    totals,
    correction,
    environment: inv.environment,
  }, tpl.compiled);
}

export function isoDate(d: any): string {
  if (typeof d === "string") return d.slice(0, 10);
  const x = d as Date;
  // DATE columns arrive as local-midnight Date objects; format in local time.
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
}

export async function issueInvoice(db: Db, id: string, opts: { allowProduction: boolean }) {
  return db.begin(async (tx) => {
    const [inv] = await tx`select * from invoices where id = ${id} for update`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    if (inv.status === "issued") return { id, number: inv.number, alreadyIssued: true };
    const [seller] = await tx`select * from seller_profile where id = 1`;
    if (!seller) throw fail("validation_failed", "Set up the seller profile before issuing", 400);
    if (inv.environment === "prod") {
      if (!opts.allowProduction) throw fail("forbidden", "Production issuance is disabled in this deployment", 403);
      if (!seller.confirmed_at) throw fail("forbidden", "The seller profile must be confirmed by the owner before production issuance", 403);
    }
    const [buyer] = await tx`select * from buyers where id = ${inv.buyer_id}`;
    const lines = await loadLines(tx, id);
    const totals = totalsFromLines(lines);
    checkProfile(seller, totals);
    const issueDate = isoDate(inv.issue_date);

    let totalsSnapshot: any = totals;
    let amountDue = totals.grossMinor;
    let correction;
    if (inv.kind === "correction") {
      const [orig] = await tx`select number, issue_date from invoices where id = ${inv.corrected_invoice_id} for update`;
      const before = await currentStateOf(tx, inv.corrected_invoice_id);
      const delta = correctionDelta(before, totals);
      if (delta.byRate.every((r) => r.netMinor === 0 && r.vatMinor === 0)) throw fail("validation_failed", "Correction changes nothing", 400);
      totalsSnapshot = { before, after: totals, delta, ...delta };
      amountDue = delta.grossMinor;
      correction = { originalNumber: orig.number, originalIssueDate: isoDate(orig.issue_date), reason: inv.correction_reason, before, delta };
    }

    // Row-locked counter: concurrent issuers serialize here; the unique index is the safety net.
    const [series] = await tx`select prefix, reset from numbering_series where id = ${inv.series_id}`;
    const period = numberingPeriod(series, issueDate);
    const [ctr] = await tx`
      insert into numbering_counters (series_id, period, last_value) values (${inv.series_id}, ${period}, 1)
      on conflict (series_id, period) do update set last_value = numbering_counters.last_value + 1
      returning last_value`;
    const number = formatInvoiceNumber(series, issueDate, ctr.last_value);

    const sellerSnapshot = sellerSnap(seller);
    const buyerSnapshot = buyerSnap(buyer);
    const tpl = await resolveTemplate(tx, inv.template_id);
    const html = renderInvoiceHtml({
      kind: inv.kind,
      number,
      issueDate,
      saleDate: isoDate(inv.sale_date),
      dueDate: isoDate(inv.due_date),
      placeOfIssue: inv.place_of_issue,
      paymentMethod: inv.payment_method,
      notes: inv.notes,
      seller: sellerSnapshot,
      buyer: buyerSnapshot,
      totals,
      correction,
      environment: inv.environment,
    }, tpl.compiled);
    const sha = createHash("sha256").update(html).digest("hex");
    await tx`update invoices set status = 'issued', number = ${number}, seller_snapshot = ${sellerSnapshot}, buyer_snapshot = ${buyerSnapshot},
      totals_snapshot = ${totalsSnapshot}, amount_due_minor = ${amountDue}, document_html = ${html}, document_sha256 = ${sha}, template_version_id = ${tpl.versionId},
      issued_at = now(), version = version + 1, updated_at = now()
      where id = ${id}`;
    return { id, number, alreadyIssued: false };
  });
}

/** Amount due on an original invoice after all issued corrections, and what has been paid. */
export async function settlementOf(tx: Db, originalId: string) {
  const [r] = await tx`
    select i.amount_due_minor
      + coalesce((select sum(c.amount_due_minor) from invoices c where c.corrected_invoice_id = i.id and c.status = 'issued'), 0) as due,
      coalesce((select sum(p.amount_minor) from invoice_payments p where p.invoice_id = i.id), 0) as paid
    from invoices i where i.id = ${originalId}`;
  const due = Number(r.due);
  const paid = Number(r.paid);
  return { amountDueMinor: due, paidMinor: paid, ...settlement(due, paid) };
}

export interface PaymentInput {
  transactionId?: string;
  amountMinor?: number;
  newTransaction?: { amountMinor: number; occurredAt: Date; description: string };
}

export async function addPayment(db: Db, invoiceId: string, p: PaymentInput) {
  if (!!p.transactionId === !!p.newTransaction) throw fail("validation_failed", "Provide either transactionId or newTransaction, not both", 400);
  return db.begin(async (tx) => {
    // Lock order: invoice, then transaction. Every allocation path follows it.
    const [inv] = await tx`select id, kind, status, number from invoices where id = ${invoiceId} for update`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    if (inv.status !== "issued") throw fail("validation_failed", "Payments can only be recorded for issued invoices", 400);
    if (inv.kind !== "vat") throw fail("validation_failed", "Record payments against the original invoice", 400);
    const s = await settlementOf(tx, invoiceId);

    let txRow;
    let amount: number;
    if (p.newTransaction) {
      amount = p.newTransaction.amountMinor;
      if (amount > s.remainingMinor) throw fail("over_allocation", "Payment exceeds the amount still due", 409, { remainingMinor: s.remainingMinor });
      const [cat] = await tx`select id from categories where code = 'sales'`;
      txRow = await insertTransaction(tx as any, {
        direction: "income",
        amountMinor: amount,
        currency: "PLN",
        occurredAt: p.newTransaction.occurredAt,
        categoryId: cat?.id,
        scope: "business",
        description: p.newTransaction.description || `Wpłata za ${inv.number}`,
        source: "invoice_payment",
      });
    } else {
      const [t] = await tx`select * from transactions where id = ${p.transactionId!} for update`;
      if (!t) throw fail("not_found", "Transaction not found", 404);
      if (t.voided_at) throw fail("validation_failed", "Voided transactions cannot be linked", 400);
      if (t.direction !== "income") throw fail("validation_failed", "Only income can settle an invoice", 400);
      const [a] = await tx`select coalesce(sum(amount_minor), 0) as s from invoice_payments where transaction_id = ${t.id}`;
      const free = Number(t.amount_minor) - Number(a.s);
      amount = p.amountMinor ?? Math.min(free, s.remainingMinor);
      if (!Number.isSafeInteger(amount) || amount <= 0) throw fail("over_allocation", "Nothing left to allocate from this transaction", 409, { freeMinor: free });
      if (amount > free) throw fail("over_allocation", "Transaction does not have that much unallocated", 409, { freeMinor: free });
      if (amount > s.remainingMinor) throw fail("over_allocation", "Payment exceeds the amount still due", 409, { remainingMinor: s.remainingMinor });
      txRow = t;
    }
    try {
      const [pay] = await tx`insert into invoice_payments (invoice_id, transaction_id, amount_minor) values (${invoiceId}, ${txRow.id}, ${amount}) returning id`;
      return { paymentId: pay.id, transactionId: txRow.id, amountMinor: amount, createdTransaction: !!p.newTransaction, settlement: await settlementOf(tx, invoiceId) };
    } catch (e: any) {
      if (e?.errno === "23505") throw fail("conflict", "This transaction is already linked to the invoice", 409);
      throw e;
    }
  });
}

export async function removePayment(db: Db, invoiceId: string, paymentId: string) {
  return db.begin(async (tx) => {
    await tx`select id from invoices where id = ${invoiceId} for update`;
    const rows = await tx`delete from invoice_payments where id = ${paymentId} and invoice_id = ${invoiceId} returning id`;
    if (!rows.length) throw fail("not_found", "Payment not found", 404);
    return settlementOf(tx, invoiceId);
  });
}

export async function invoiceDetail(db: Db, id: string) {
  const [inv] = await db`
    select i.*, b.name as buyer_name, k.state as ksef_state, k.ksef_number, (k.upo_xml is not null) as upo_available
    from invoices i join buyers b on b.id = i.buyer_id left join ksef_submissions k on k.invoice_id = i.id
    where i.id = ${id}`;
  if (!inv) throw fail("not_found", "Invoice not found", 404);
  const lines = await loadLines(db, id);
  const liveTotals = totalsFromLines(lines);
  const payments = await db`
    select p.id, p.amount_minor, p.transaction_id, t.occurred_at, t.amount_minor as transaction_amount_minor
    from invoice_payments p join transactions t on t.id = p.transaction_id where p.invoice_id = ${id} order by t.occurred_at`;
  const corrections = await db`select id, number, status, amount_due_minor from invoices where corrected_invoice_id = ${id} order by created_at`;
  const settle = inv.status === "issued" && inv.kind === "vat" ? await settlementOf(db, id) : null;
  return {
    id: inv.id,
    kind: inv.kind,
    status: inv.status,
    environment: inv.environment,
    number: inv.number,
    version: inv.version,
    buyerId: inv.buyer_id,
    buyerName: inv.buyer_name,
    correctedInvoiceId: inv.corrected_invoice_id,
    correctionReason: inv.correction_reason,
    issueDate: isoDate(inv.issue_date),
    saleDate: isoDate(inv.sale_date),
    dueDate: isoDate(inv.due_date),
    placeOfIssue: inv.place_of_issue,
    paymentMethod: inv.payment_method,
    notes: inv.notes,
    lines: lines.map((l) => ({ name: l.name, unit: l.unit, quantity: l.quantity, unitNetPrice: l.unitNetPrice, vatRate: l.vatRate, netMinor: l.netMinor })),
    totals: inv.status === "issued" ? inv.totals_snapshot : liveTotals,
    sellerSnapshot: inv.seller_snapshot,
    buyerSnapshot: inv.buyer_snapshot,
    documentSha256: inv.document_sha256,
    templateId: inv.template_id ?? null,
    templateVersionId: inv.template_version_id ?? null,
    issuedAt: inv.issued_at,
    settlement: settle,
    payments: payments.map((p: any) => ({ id: p.id, amountMinor: Number(p.amount_minor), transactionId: p.transaction_id, occurredAt: p.occurred_at, transactionAmountMinor: Number(p.transaction_amount_minor) })),
    corrections: corrections.map((c: any) => ({ id: c.id, number: c.number, status: c.status, amountDueMinor: c.amount_due_minor == null ? null : Number(c.amount_due_minor) })),
    ksef: { state: inv.ksef_state ?? "not_sent", ksefNumber: inv.ksef_number ?? null, upoAvailable: !!inv.upo_available },
  };
}

export async function listInvoices(db: Db) {
  const rows = await db`
    select i.id, i.kind, i.status, i.environment, i.number, i.issue_date, i.due_date, i.amount_due_minor, i.corrected_invoice_id, b.name as buyer_name,
      coalesce((select sum(p.amount_minor) from invoice_payments p where p.invoice_id = i.id), 0) as paid,
      i.amount_due_minor + coalesce((select sum(c.amount_due_minor) from invoices c where c.corrected_invoice_id = i.id and c.status = 'issued'), 0) as due,
      k.state as ksef_state
    from invoices i join buyers b on b.id = i.buyer_id left join ksef_submissions k on k.invoice_id = i.id
    order by i.created_at desc limit 500`;
  return rows.map((r: any) => {
    const due = r.due == null ? null : Number(r.due);
    const s = due == null || r.kind !== "vat" ? null : settlement(due, Number(r.paid));
    return {
      id: r.id,
      kind: r.kind,
      status: r.status,
      environment: r.environment,
      number: r.number,
      buyerName: r.buyer_name,
      issueDate: isoDate(r.issue_date),
      dueDate: isoDate(r.due_date),
      amountDueMinor: due,
      paidMinor: Number(r.paid),
      settlementStatus: s?.status ?? null,
      remainingMinor: s?.remainingMinor ?? null,
      ksefState: r.ksef_state ?? "not_sent",
    };
  });
}
