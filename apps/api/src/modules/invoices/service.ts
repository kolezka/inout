import { confirmedSnapshot, environmentEnabled, requireEnvironment, sellerSnap, type KsefScope } from "./seller.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { buildFa3Xml, sha256Base64 } from "../../../../../integrations/ksef/fa3.ts";
import { recordEvent, listEvents, type EventSource } from "./events.ts";
import type { Db } from "../../db.ts";
import { fail, uuid } from "../../../../../packages/contracts/src/index.ts";
import {
  computeLines,
  correctionDelta,
  reverseChargeFor,
  formatInvoiceNumber,
  InvoiceRuleError,
  isIsoDate,
  checkRates,
  SUPPORTED_VAT_RATES,
  numberingPeriod,
  settlement,
  totalsFromLines,
  lumpSumTaxMinor,
  type ComputedLine,
  type InvoiceTotals,
  type LineInput,
  type RateTotal,
  type SeriesFormat,
  type VatRate,
} from "../../../../../packages/domain/src/invoices.ts";
import { minorToDecimalString, toPlnMinor } from "../../../../../packages/domain/src/money.ts";
import { amountInWords } from "../../../../../packages/domain/src/words.ts";
import { isInvoiceCurrency, type InvoiceCurrency } from "../../../../../packages/domain/src/money.ts";
import type { DocLanguage } from "../../../../../packages/domain/src/parties.ts";
import { documentView, renderInvoiceHtml, type DocumentInput, type FxInfo, type PartySnapshot } from "./document.ts";
import { normaliseRate, type FxLookup } from "./nbp.ts";
import { checkPeriod, fxReferenceDate, incomeView, parsePeriod, periodRate, preparePeriodFx, saveIncomeFx, tableDay, type ServicePeriod } from "./periodic-fx.ts";
import { compileTemplate, renderTemplate, type Compiled } from "../../../../../packages/domain/src/template.ts";
import type { PdfRenderer } from "./pdf.ts";
import { assertReverseChargeTemplate, resolveTemplate } from "./templates.ts";
import { insertTransaction } from "../ledger/service.ts";
import { correctionBase, fa3InputFromInvoice, legacyUsdCorrection, resumeCancelled, storedReverseCharge, submissionXml } from "../ksef/service.ts";

export type Env3 = "test" | "demo" | "prod";

export function rule<T>(f: () => T): T {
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
  /** Omitted: PLN on a new draft, the original's on a correction. */
  currency?: InvoiceCurrency;
  /** Omitted: the buyer's language. */
  language?: DocLanguage;
  /** Omitted: off / service on a new draft, the original's on a correction. */
  splitPayment?: boolean;
  buyerAccountsForTax?: boolean | null;
  saleKind?: SaleKind;
  /** Omit to keep the existing agreement on edit; null explicitly clears it. */
  servicePeriod?: ServicePeriod | null;
  /** Null: the default title of the invoice kind in the document language. */
  documentTitle: string | null;
  /** Null: the invoice number. */
  transferTitle: string | null;
}

export const TITLE_MAX = 120;
// C0 and C1 controls plus line and paragraph separators: a title is one printed line.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Optional one-line title: trimmed, empty means none. */
function titleInput(o: any, field: string): string | null {
  const v = o?.[field];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw fail("validation_failed", `${field} must be a string`, 400, { field });
  const t = v.trim();
  if (!t) return null;
  if (t.length > TITLE_MAX) throw fail("validation_failed", `${field} is longer than ${TITLE_MAX} characters`, 400, { field });
  if (CONTROL.test(t)) throw fail("validation_failed", `${field} cannot contain control characters`, 400, { field });
  return t;
}

export type SaleKind = "service" | "goods";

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
    lines: o.lines.map((l: any) => ({ name: String(l?.name ?? ""), unit: String(l?.unit ?? ""), quantity: String(l?.quantity ?? ""), unitNetPrice: String(l?.unitNetPrice ?? ""), vatRate: String(l?.vatRate ?? ""), lumpSumRate: lumpSumRateInput(l?.lumpSumRate) })),
    templateId: o.templateId ? uuid(o.templateId, "templateId") : null,
    documentTitle: titleInput(o, "documentTitle"),
    transferTitle: titleInput(o, "transferTitle"),
  };
  if (o.currency !== undefined && o.currency !== null) {
    if (!isInvoiceCurrency(o.currency)) throw fail("validation_failed", "currency must be PLN or USD", 400, { field: "currency" });
    d.currency = o.currency;
  }
  if (o.language !== undefined && o.language !== null) {
    if (o.language !== "pl" && o.language !== "en") throw fail("validation_failed", "language must be pl or en", 400, { field: "language" });
    d.language = o.language;
  }
  if (o.buyerAccountsForTax !== undefined) {
    if (o.buyerAccountsForTax !== null && typeof o.buyerAccountsForTax !== "boolean")
      throw fail("validation_failed", "buyerAccountsForTax must be true, false or null", 400, { field: "buyerAccountsForTax" });
    d.buyerAccountsForTax = o.buyerAccountsForTax;
  }
  if (o.splitPayment !== undefined && o.splitPayment !== null) {
    if (typeof o.splitPayment !== "boolean") throw fail("validation_failed", "splitPayment must be true or false", 400, { field: "splitPayment" });
    d.splitPayment = o.splitPayment;
  }
  if (o.saleKind !== undefined && o.saleKind !== null) {
    if (o.saleKind !== "service" && o.saleKind !== "goods") throw fail("validation_failed", "saleKind must be service or goods", 400, { field: "saleKind" });
    d.saleKind = o.saleKind;
  }
  if (o.servicePeriod !== undefined) d.servicePeriod = o.servicePeriod === null ? null : parsePeriod(o.servicePeriod, d.saleDate);
  if (kind === "correction") {
    const r = get("correctionReason");
    if (!r || r.length > 500) throw fail("validation_failed", "Correction reason is required", 400, { field: "correctionReason" });
    d.correctionReason = r;
  }
  rule(() => computeLines(d.lines));
  return d;
}

// undefined (omitted) lets a new draft take the seller's default rate; null or "" means no rate.
function lumpSumRateInput(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  return v === null || v === "" ? null : String(v);
}

async function loadLines(tx: Db, invoiceId: string): Promise<ComputedLine[]> {
  const rows = await tx`select name, unit, quantity::text as quantity, unit_net_price::text as unit_net_price, vat_rate, net_minor, lump_sum_rate from invoice_lines where invoice_id = ${invoiceId} order by position`;
  // Only an imported invoice can have no lines: none of the lines read from its file had a usable amount and rate.
  if (!rows.length) return [];
  // Re-normalise numeric text (postgres pads to column scale) via the domain parser.
  return rule(() =>
    computeLines(rows.map((r: any) => ({ name: r.name, unit: r.unit, quantity: r.quantity, unitNetPrice: r.unit_net_price, vatRate: r.vat_rate, lumpSumRate: r.lump_sum_rate }))).lines,
  );
}

async function writeLines(tx: Db, invoiceId: string, lines: ComputedLine[]) {
  await tx`delete from invoice_lines where invoice_id = ${invoiceId}`;
  for (const [i, l] of lines.entries()) {
    await tx`insert into invoice_lines (invoice_id, position, name, unit, quantity, unit_net_price, vat_rate, net_minor, lump_sum_rate)
      values (${invoiceId}, ${i + 1}, ${l.name}, ${l.unit}, ${l.quantity}, ${l.unitNetPrice}, ${l.vatRate}, ${l.netMinor}, ${l.lumpSumRate ?? null})`;
  }
}

export const NUMBERING_LOCK = 74_626_002;

/** Serializes number allocation and numbering changes of one environment until the transaction ends. */
export async function lockNumbering(tx: Db, env: string) {
  await tx`select pg_advisory_xact_lock(${NUMBERING_LOCK}, hashtext(${env}))`;
}

export async function seriesFor(tx: Db, kind: "vat" | "correction", env: Env3) {
  const [s] = await tx`select id, code, kind, format, reset from numbering_series where kind = ${kind} and environment = ${env} order by code limit 1`;
  if (!s) throw fail("validation_failed", `No numbering series for ${kind} in ${env}`, 400);
  return s;
}

/** Totals the correction starts from: the latest issued state of the original, leaving out the correction itself. */
async function currentStateOf(tx: Db, originalId: string, exceptId: string | null = null): Promise<InvoiceTotals> {
  const [lastCorr] = await tx`
    select totals_snapshot from invoices where corrected_invoice_id = ${originalId} and status = 'issued' and deleted_at is null and id is distinct from ${exceptId}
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

const hasNpI = (t?: InvoiceTotals) => t?.lines.some((l) => l.vatRate === "np I") ?? false;

// A decision belongs to this transaction, never to the buyer or to the rate by itself.
function draftDecision(d: DraftInput, totals: InvoiceTotals, before?: InvoiceTotals, previous?: boolean | null) {
  if (!hasNpI(totals) && !hasNpI(before)) return null;
  return d.buyerAccountsForTax === undefined ? previous ?? null : d.buyerAccountsForTax;
}

export interface CreateOptions {
  source: EventSource;
  correctedId?: string;
  /** The invoice this one copies; it gets a "duplicated" event in the same transaction. */
  duplicatedFrom?: string;
}

export async function createDraft(db: Db, env: Env3, d: DraftInput, opts: CreateOptions) {
  const correctedId = opts.correctedId;
  return db.begin(async (tx) => {
    const [b] = await tx`select id, kind, language from buyers where id = ${d.buyerId} and archived_at is null`;
    if (!b) throw fail("validation_failed", "Unknown buyer", 400, { field: "buyerId" });
    let currency: string = d.currency ?? "PLN";
    let language: string = d.language ?? b.language;
    let splitPayment = d.splitPayment ?? false;
    let saleKind: SaleKind = d.saleKind ?? "service";
    if (correctedId) {
      const [orig] = await tx`select kind, status, origin, buyer_id, environment, currency, language, split_payment, sale_kind, deleted_at from invoices where id = ${correctedId} for update`;
      if (!orig || orig.status !== "issued") throw fail("validation_failed", "Only issued invoices can be corrected", 400);
      refuseDeleted(orig);
      if (orig.origin === "imported") throw fail("invoice_type_unsupported", "This invoice was issued outside the app; correct it where it was issued", 422);
      if (orig.kind !== "vat") throw fail("invoice_type_unsupported", "Correct the original invoice, not a correction", 422);
      if (orig.buyer_id !== d.buyerId) throw fail("invoice_type_unsupported", "Changing the buyer by correction is not supported", 422);
      if (orig.environment !== env) throw fail("validation_failed", "Original invoice belongs to another environment", 400);
      if (d.currency && d.currency !== orig.currency) throw fail("invoice_type_unsupported", "Changing the currency by correction is not supported", 422);
      if (d.language && d.language !== orig.language) throw fail("invoice_type_unsupported", "A correction uses the language of the original invoice", 422);
      if ((d.splitPayment !== undefined && d.splitPayment !== orig.split_payment) || (d.saleKind && d.saleKind !== orig.sale_kind))
        throw fail("invoice_type_unsupported", "A correction keeps the split payment and sale kind of the original invoice", 422);
      currency = orig.currency;
      language = orig.language;
      splitPayment = orig.split_payment;
      saleKind = orig.sale_kind;
    }
    let lines = d.lines;
    if (!correctedId) {
      const [seller] = await tx`select income_tax_form, lump_sum_rate from seller_profile where id = 1`;
      const fallback = seller?.income_tax_form === "lump_sum" ? (seller.lump_sum_rate ?? null) : null;
      lines = lines.map((l) => (l.lumpSumRate === undefined ? { ...l, lumpSumRate: fallback } : l));
    }
    const s = await seriesFor(tx, d.kind, env);
    const totals = rule(() => computeLines(lines));
    draftRules(totals, currency, b.kind);
    const decision = draftDecision(d, totals, correctedId ? await currentStateOf(tx, correctedId) : undefined);
    const period = checkPeriod(d.servicePeriod ?? null, d.kind, currency, saleKind, d.saleDate);
    const [inv] = await tx`
      insert into invoices (kind, environment, series_id, buyer_id, corrected_invoice_id, correction_reason, issue_date, sale_date, due_date, place_of_issue, payment_method, notes, template_id, currency, language, split_payment, sale_kind, document_title, transfer_title, service_from, income_method, vat_fx_method, buyer_accounts_for_tax)
      values (${d.kind}, ${env}, ${s.id}, ${d.buyerId}, ${correctedId ?? null}, ${d.correctionReason ?? null}, ${d.issueDate}, ${d.saleDate}, ${d.dueDate}, ${d.placeOfIssue}, ${d.paymentMethod}, ${d.notes}, ${await templateRef(tx, d.templateId)}, ${currency}, ${language}, ${splitPayment}, ${saleKind}, ${d.documentTitle}, ${d.transferTitle}, ${period?.from ?? null}, ${period?.incomeMethod ?? null}, ${period?.vatMethod ?? null}, ${decision})
      returning id`;
    await writeLines(tx, inv.id, totals.lines);
    await recordEvent(tx, inv.id, "created", opts.source);
    if (opts.duplicatedFrom) await recordEvent(tx, opts.duplicatedFrom, "duplicated", opts.source);
    return inv.id as string;
  });
}

function servicePeriodOf(inv: any): ServicePeriod | null {
  return inv.service_from ? { from: isoDate(inv.service_from), to: isoDate(inv.sale_date), incomeMethod: inv.income_method, vatMethod: inv.vat_fx_method } : null;
}

/** Field rules shared by a draft save and the edit of an issued invoice. */
async function draftChange(tx: Db, inv: any, d: DraftInput) {
  const [b] = await tx`select id, kind, language from buyers where id = ${d.buyerId} and archived_at is null`;
  if (!b) throw fail("validation_failed", "Unknown buyer", 400, { field: "buyerId" });
  const isKor = inv.kind === "correction";
  if (isKor && ((d.currency && d.currency !== inv.currency) || (d.language && d.language !== inv.language)))
    throw fail("invoice_type_unsupported", "A correction keeps the currency and language of the original invoice", 422);
  if (isKor && ((d.splitPayment !== undefined && d.splitPayment !== inv.split_payment) || (d.saleKind && d.saleKind !== inv.sale_kind)))
    throw fail("invoice_type_unsupported", "A correction keeps the split payment and sale kind of the original invoice", 422);
  const splitPayment = isKor ? inv.split_payment : (d.splitPayment ?? inv.split_payment);
  const saleKind = isKor ? inv.sale_kind : (d.saleKind ?? inv.sale_kind);
  const currency = isKor ? inv.currency : (d.currency ?? inv.currency);
  // Changing the buyer without naming a language follows the new buyer's default.
  const language = isKor ? inv.language : (d.language ?? (d.buyerId !== inv.buyer_id ? b.language : inv.language));
  const totals = rule(() => computeLines(d.lines));
  draftRules(totals, currency, b.kind);
  const period = checkPeriod(d.servicePeriod === undefined ? servicePeriodOf(inv) : d.servicePeriod, inv.kind, currency, saleKind, d.saleDate);
  const before = isKor ? await currentStateOf(tx, inv.corrected_invoice_id, inv.id) : undefined;
  const decision = draftDecision(d, totals, before, d.buyerId === inv.buyer_id ? inv.buyer_accounts_for_tax : null);
  return { period, decision, splitPayment, saleKind, currency, language, totals, templateId: await templateRef(tx, d.templateId) };
}

async function writeDraftChange(tx: Db, id: string, kind: string, d: DraftInput, ch: Awaited<ReturnType<typeof draftChange>>) {
  if (ch.period) await tx`select set_config('inout.periodic_invoice', ${id}, true)`;
  await tx`update invoices set buyer_id = ${d.buyerId}, currency = ${ch.currency}, language = ${ch.language}, split_payment = ${ch.splitPayment}, sale_kind = ${ch.saleKind}, issue_date = ${d.issueDate}, sale_date = ${d.saleDate}, due_date = ${d.dueDate},
    place_of_issue = ${d.placeOfIssue}, payment_method = ${d.paymentMethod}, notes = ${d.notes},
    correction_reason = ${kind === "correction" ? (d.correctionReason ?? null) : null}, template_id = ${ch.templateId},
    service_from = ${ch.period?.from ?? null}, income_method = ${ch.period?.incomeMethod ?? null}, vat_fx_method = ${ch.period?.vatMethod ?? null},
    document_title = ${d.documentTitle}, transfer_title = ${d.transferTitle}, buyer_accounts_for_tax = ${ch.decision}, updated_at = now()
    where id = ${id}`;
  await writeLines(tx, id, ch.totals.lines);
}

export async function updateDraft(db: Db, id: string, version: number, d: DraftInput) {
  return db.begin(async (tx) => {
    const [inv] = await tx`select status, version, kind, currency, language, buyer_id, split_payment, sale_kind, service_from, sale_date, income_method, vat_fx_method, corrected_invoice_id, buyer_accounts_for_tax from invoices where id = ${id} for update`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    if (inv.status !== "draft") throw fail("invoice_frozen", "Issued invoices cannot be changed; create a correction", 409);
    if (inv.version !== version) throw fail("conflict", "Invoice was changed elsewhere, reload", 409);
    const ch = await draftChange(tx, inv, d);
    await writeDraftChange(tx, id, inv.kind, d, ch);
    await tx`update invoices set version = version + 1 where id = ${id}`;
  });
}

/** A deleted invoice is read-only until it is restored. */
export function refuseDeleted(inv: { deleted_at?: unknown }) {
  if (inv.deleted_at) throw fail("invoice_deleted", "This invoice is deleted; restore it first", 409);
}

/**
 * A draft is removed. An issued invoice is hidden (deleted_at): its number stays taken and its KSeF record and
 * document stay. Refused while KSeF delivery is under way or a correction of it exists; a queued submission the
 * worker has not claimed is cancelled, and the public link is dropped.
 */
export async function deleteInvoice(db: Db, id: string, source: EventSource): Promise<{ mode: "draft" | "issued" }> {
  return db.begin(async (tx) => {
    const [inv] = await tx`select id, status, corrected_invoice_id, deleted_at from invoices where id = ${id} for update`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    if (inv.status === "draft") {
      await tx`delete from invoices where id = ${id}`;
      return { mode: "draft" as const };
    }
    if (inv.deleted_at) return { mode: "issued" as const };
    if (inv.corrected_invoice_id) {
      await tx`select id from invoices where id = ${inv.corrected_invoice_id} for update`;
      const [later] = await tx`select 1 from invoices i join invoices p on p.corrected_invoice_id = i.corrected_invoice_id
        where i.id = ${id} and p.issued_at > i.issued_at and p.deleted_at is null limit 1`;
      if (later) throw fail("conflict", "Hide later corrections first", 409, { field: "laterCorrection" });
    }
    const [kor] = await tx`select 1 from invoices where corrected_invoice_id = ${id} and deleted_at is null limit 1`;
    if (kor) throw fail("invoice_has_corrections", "This invoice has corrections; delete them first", 409);
    // Same lock as the issued edit: a worker claim waits for this transaction, and a claimed submission is refused.
    const [sub] = await tx`select id, state, session_reference from ksef_submissions where invoice_id = ${id} for update`;
    if (sub) {
      if (sub.state === "submitted" || (sub.state === "queued" && sub.session_reference))
        throw fail("ksef_in_flight", "The invoice is being sent to KSeF; wait for the outcome before deleting it", 409);
      if (sub.state === "needs_reconciliation") throw fail("ksef_in_flight", "KSeF delivery of this invoice needs operator review; resolve it before deleting", 409);
      if (sub.state === "queued") {
        await tx`update ksef_submissions set cancelled_at = now(), updated_at = now() where id = ${sub.id}`;
        await tx`update jobs set state = 'done', locked_at = null, updated_at = now() where dedupe_key = ${"ksef:" + sub.id}`;
        await tx`insert into ksef_attempts (submission_id, kind, outcome) values (${sub.id}, 'operator', 'cancelled')`;
      }
    }
    await tx`update invoices set deleted_at = now() where id = ${id}`;
    const dropped = await tx`delete from invoice_shares where invoice_id = ${id} returning invoice_id`;
    if (dropped.length) await recordEvent(tx, id, "share_disabled", source);
    await recordEvent(tx, id, "deleted", source);
    return { mode: "issued" as const };
  });
}

async function overlapsCorrection(tx: Db, id: string) {
  const [overlap] = await tx`select 1 from invoices i join invoices p on p.corrected_invoice_id = i.corrected_invoice_id
    left join ksef_submissions k on k.invoice_id = p.id where i.id = ${id} and p.id <> i.id and p.status = 'issued'
      and ((p.deleted_at is null and p.issued_at >= i.issued_at) or (p.deleted_at is not null and k.state = 'accepted')) limit 1`;
  return !!overlap;
}

/** Undoes a delete. A local restore must succeed even when resuming delivery is not allowed. */
export async function restoreInvoice(db: Db, id: string, source: EventSource, scope: KsefScope) {
  return db.begin(async (tx) => {
    const [inv] = await tx`select id, kind, corrected_invoice_id, deleted_at, environment, seller_snapshot, totals_snapshot, buyer_accounts_for_tax from invoices where id = ${id} for update`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    if (!inv.deleted_at) return;
    if (inv.corrected_invoice_id) {
      const [orig] = await tx`select deleted_at from invoices where id = ${inv.corrected_invoice_id} for update`;
      if (orig.deleted_at) throw fail("invoice_deleted", "The corrected invoice is deleted; restore it first", 409);
    }
    await tx`update invoices set deleted_at = null where id = ${id}`;
    const [sub] = await tx`select id, state, environment, cancelled_at, reviewed_buyer_tax,
      exists (select 1 from correction_fx_repairs where submission_id = k.id) as repaired
      from ksef_submissions k where invoice_id = ${id} for update`;
    if (sub?.cancelled_at || sub?.state === "closed_unaccepted") await correctionBase(tx, inv);
    // Check both directions: the item being restored may predate a visible recovered sibling.
    const [recovered] = inv.corrected_invoice_id ? await tx`select 1 from invoices p join ksef_submissions k on k.invoice_id = p.id
      where p.corrected_invoice_id = ${inv.corrected_invoice_id} and p.deleted_at is null and
        (k.state = 'closed_unaccepted' or exists (select 1 from correction_fx_repairs where submission_id = k.id)) limit 1` : [];
    if (recovered) {
      if (await overlapsCorrection(tx, id) || !isDeepStrictEqual(await currentStateOf(tx, inv.corrected_invoice_id, id), inv.totals_snapshot.before)
        || (await settlementOf(tx, inv.corrected_invoice_id)).amountDueMinor !== inv.totals_snapshot.after.grossMinor)
        throw fail("conflict", "Cannot restore an overlapping correction", 409, { field: "correctionBase" });
    }
    if (sub?.cancelled_at && !sub.repaired && reverseChargeFor(inv.totals_snapshot, inv.buyer_accounts_for_tax ?? sub.reviewed_buyer_tax) !== null
      && sub.environment === inv.environment && environmentEnabled(scope, inv.environment)
      && (inv.environment !== "prod" || await confirmedSnapshot(tx, inv.seller_snapshot))) {
      await resumeCancelled(tx, sub.id);
    }
    await recordEvent(tx, id, "restored", source);
  });
}

// Domestic snapshots keep exactly the old shape, so documents and XML of Polish buyers do not change.
function buyerSnap(b: any): PartySnapshot {
  const base = { name: b.name, nip: b.nip, addressLine1: b.address_line1, addressLine2: b.address_line2, countryCode: b.country_code, email: b.email };
  return b.kind === "domestic" ? base : { ...base, kind: b.kind, taxId: b.tax_id };
}

/** Currency and buyer rules that hold already on a draft (the seller status is checked at issue). */
function draftRules(totals: InvoiceTotals, currency: string, buyerKind: any) {
  const rates = totals.byRate.map((r) => r.vatRate);
  // The seller's VAT status may still change before issue, so only the rules independent of it apply here.
  rule(() => checkRates(rates.filter((r) => r !== "zw"), { currency, buyerKind, sellerVatStatus: "vat" }));
  if (currency !== "PLN" && rates.includes("zw")) rule(() => checkRates(rates, { currency, buyerKind, sellerVatStatus: "exempt" }));
}

/** Rules for the supported profiles. Anything else is blocked with a message. */
function checkProfile(seller: any, totals: InvoiceTotals, currency: string, buyerKind: any, beforeRates: string[] = []) {
  const rates = [...totals.byRate.map((r) => r.vatRate), ...beforeRates];
  rule(() => checkRates(rates, { currency, buyerKind, sellerVatStatus: seller.vat_status }));
  if (seller.vat_status === "exempt" && rates.includes("zw") && !seller.exemption_basis)
    throw fail("validation_failed", "Seller profile needs the exemption legal basis", 400);
}

/** Owner setting; it changes only documents rendered from now on. */
async function testMarking(tx: Db): Promise<boolean> {
  const [r] = await tx`select invoice_test_marking from app_settings where id = 1`;
  return r?.invoice_test_marking ?? true;
}

async function renderDocument(d: DocumentInput, template?: Compiled, pdf?: PdfRenderer) {
  if (!template || (!hasNpI(d.totals) && !hasNpI(d.correction?.before))) return renderInvoiceHtml(d, template);
  const view = documentView(d);
  await assertReverseChargeTemplate(template, view, pdf);
  return renderTemplate(template, view);
}

export async function buildPreview(db: Db, id: string, pdf?: PdfRenderer) {
  const [inv] = await db`select * from invoices where id = ${id}`;
  if (!inv) throw fail("not_found", "Invoice not found", 404);
  if (inv.origin === "imported") throw importedNoDocument();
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
  const tpl = await resolveTemplate(db, inv.template_id, inv.language);
  return renderDocument({
    kind: inv.kind,
    number: null,
    issueDate: isoDate(inv.issue_date),
    saleDate: isoDate(inv.sale_date),
    serviceFrom: inv.service_from ? isoDate(inv.service_from) : undefined,
    dueDate: isoDate(inv.due_date),
    placeOfIssue: inv.place_of_issue,
    paymentMethod: inv.payment_method,
    notes: inv.notes,
    seller: seller ? sellerSnap(seller) : { name: "(brak profilu sprzedawcy)", nip: "", addressLine1: "", addressLine2: "", countryCode: "PL" },
    buyer: buyerSnap(buyer),
    totals,
    correction,
    environment: inv.environment,
    currency: inv.currency,
    language: inv.language,
    splitPayment: inv.split_payment,
    buyerAccountsForTax: inv.buyer_accounts_for_tax,
    testMarking: await testMarking(db),
    documentTitle: inv.document_title,
    transferTitle: inv.transfer_title,
  }, tpl.compiled, pdf);
}

/** An imported invoice has no document of ours; its original is the uploaded file. */
export const importedNoDocument = () =>
  fail("not_found", "This invoice was issued outside the app; open the original file from the invoice instead", 404);

export function isoDate(d: any): string {
  if (typeof d === "string") return d.slice(0, 10);
  const x = d as Date;
  // DATE columns arrive as local-midnight Date objects; format in local time.
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
}

export interface IssueOptions {
  pdf?: PdfRenderer;
  scope: KsefScope;
  source: EventSource;
  /** NBP lookup for non-PLN invoices. */
  fx?: FxLookup;
  /** Owner-typed rate; wins over the lookup. */
  manualFx?: FxInfo;
}

/** An accounting-only action, even after KSeF acceptance. Do not reopen the frozen invoice. */
export async function fillIncomeFx(db: Db, id: string, version: number, opts: Pick<IssueOptions, "scope" | "fx">) {
  await db.begin(async (tx) => {
    const [inv] = await tx`select status, environment, deleted_at, version, income_method, sale_date from invoices where id = ${id} for update`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    requireEnvironment(opts.scope, inv.environment);
    refuseDeleted(inv);
    if (inv.version !== version) throw fail("conflict", "Invoice was changed elsewhere, reload", 409);
    if (inv.status !== "issued" || inv.income_method !== "accrual") throw fail("conflict", "No periodic income date to resolve", 409);
    const date = isoDate(inv.sale_date);
    const [known] = await tx`select 1 from invoice_income_fx where invoice_id = ${id} and income_date = ${date}`;
    if (!known) await saveIncomeFx(tx, id, date, await periodRate(date, opts.fx));
  });
}

// Only compare a past declaration, never use it to answer the new invoice's question.
async function previousCharge(tx: Db, inv: any): Promise<boolean | null> {
  const [prev] = await tx`select i.totals_snapshot, i.buyer_accounts_for_tax, k.xml
    from invoices i left join ksef_submissions k on k.invoice_id = i.id
    where (i.id = ${inv.corrected_invoice_id} or i.corrected_invoice_id = ${inv.corrected_invoice_id})
      and i.id <> ${inv.id} and i.status = 'issued' and i.deleted_at is null
    order by (i.kind = 'correction') desc, i.issued_at desc limit 1`;
  if (!prev) return null;
  return prev.xml ? storedReverseCharge(prev.xml) : reverseChargeFor(prev.totals_snapshot, prev.buyer_accounts_for_tax);
}

/** Everything the document needs, computed from the invoice row and its lines. Shared by issue and the issued edit. */
async function prepareDocument(tx: Db, inv: any, seller: { vat_status: string; exemption_basis: string }, opts: Pick<IssueOptions, "fx" | "manualFx">) {
  const [buyer] = await tx`select * from buyers where id = ${inv.buyer_id}`;
  const totals = totalsFromLines(await loadLines(tx, inv.id));
  const issueDate = isoDate(inv.issue_date);
  const isKor = inv.kind === "correction";
  // Lock the original before reading its state, so a concurrent edit or correction of it cannot leave this one stale.
  const [orig] = isKor ? await tx`select number, issue_date from invoices where id = ${inv.corrected_invoice_id} for update` : [];
  if (isKor) {
    const [hidden] = await tx`select 1 from invoices p join ksef_submissions s on s.invoice_id = p.id
      where p.corrected_invoice_id = ${inv.corrected_invoice_id} and p.deleted_at is not null and s.state = 'accepted' limit 1`;
    if (hidden) throw fail("conflict", "Restore accepted corrections first", 409, { field: "hiddenCorrection" });
    const [closed] = await tx`select 1 from invoices p join ksef_submissions s on s.invoice_id = p.id
      where p.corrected_invoice_id = ${inv.corrected_invoice_id} and p.deleted_at is null and s.state = 'closed_unaccepted' limit 1`;
    if (closed) throw fail("conflict", "Hide the correction closed without acceptance first", 409, { field: "closedCorrection" });
  }
  const before = isKor ? await currentStateOf(tx, inv.corrected_invoice_id, inv.id) : null;
  checkProfile(seller, totals, inv.currency, buyer.kind, before ? before.byRate.map((r) => r.vatRate) : []);

  const charge = reverseChargeFor(before ? { before, after: totals } : totals, inv.buyer_accounts_for_tax);
  if (charge === null)
    throw fail("validation_failed", "Specify whether the buyer accounts for tax on np I before issuing", 400, { field: "buyerAccountsForTax" });

  // A correction repeats the rate of the original; a new invoice gets the NBP rate before its dates.
  let fx: FxInfo | null = null;
  const period = servicePeriodOf(inv);
  if (inv.currency !== "PLN") {
    if (isKor) {
      const [o] = await tx`select fx_rate::text as rate, fx_table_no, fx_date from invoices where id = ${inv.corrected_invoice_id}`;
      fx = o?.rate ? { rate: normaliseRate(o.rate), tableNo: o.fx_table_no, date: isoDate(o.fx_date) } : null;
    } else if (period) {
      fx = await preparePeriodFx(tx, inv.id, period, issueDate, opts.fx, opts.manualFx);
    } else if (opts.manualFx) fx = opts.manualFx;
    else if (opts.fx) fx = await opts.fx(inv.currency, fxReferenceDate(isoDate(inv.sale_date), issueDate));
    else throw fail("fx_unavailable", "No exchange-rate source configured; enter the NBP rate by hand", 503);
  }

  let totalsSnapshot: any = totals;
  let amountDue = totals.grossMinor;
  let correction;
  if (before) {
    const delta = correctionDelta(before, totals);
    if (delta.byRate.every((r) => r.netMinor === 0 && r.vatMinor === 0)) {
      const previous = hasNpI(before) && hasNpI(totals) ? await previousCharge(tx, inv) : null;
      if (previous === null || previous === charge) throw fail("validation_failed", "Correction changes nothing", 400);
    }
    totalsSnapshot = { before, after: totals, delta, ...delta };
    amountDue = delta.grossMinor;
    correction = { originalNumber: orig.number, originalIssueDate: isoDate(orig.issue_date), reason: inv.correction_reason, before, delta };
  }
  return { buyer, totals, issueDate, fx, totalsSnapshot, amountDue, correction };
}

function issuedDocumentInput(inv: any, number: string, seller: PartySnapshot, buyer: PartySnapshot,
  p: Pick<DocumentInput, "totals" | "correction" | "fx" | "issueDate">, marking: boolean): DocumentInput {
  return {
    kind: inv.kind,
    number,
    issueDate: p.issueDate,
    saleDate: isoDate(inv.sale_date),
    serviceFrom: inv.service_from ? isoDate(inv.service_from) : undefined,
    dueDate: isoDate(inv.due_date),
    placeOfIssue: inv.place_of_issue,
    paymentMethod: inv.payment_method,
    notes: inv.notes,
    seller,
    buyer,
    totals: p.totals,
    correction: p.correction,
    environment: inv.environment,
    currency: inv.currency,
    language: inv.language,
    fx: p.fx,
    splitPayment: inv.split_payment,
    buyerAccountsForTax: inv.buyer_accounts_for_tax,
    testMarking: marking,
    documentTitle: inv.document_title,
    transferTitle: inv.transfer_title,
  };
}

/** Renders and stores the issued document. A first issue sets issued_at; an edit keeps it. */
async function storeDocument(tx: Db, inv: any, number: string, numbering: SeriesFormat, sellerSnapshot: PartySnapshot, p: Awaited<ReturnType<typeof prepareDocument>>, pdf?: PdfRenderer) {
  const buyerSnapshot = buyerSnap(p.buyer);
  const tpl = await resolveTemplate(tx, inv.template_id, inv.language);
  const html = await renderDocument(issuedDocumentInput(inv, number, sellerSnapshot, buyerSnapshot, p, await testMarking(tx)), tpl.compiled, pdf);
  const sha = createHash("sha256").update(html).digest("hex");
  const fx = p.fx;
  await tx`update invoices set status = 'issued', number = ${number}, number_format = ${numbering.format}, number_reset = ${numbering.reset}, seller_snapshot = ${sellerSnapshot}, buyer_snapshot = ${buyerSnapshot},
    totals_snapshot = ${p.totalsSnapshot}, amount_due_minor = ${p.amountDue}, document_html = ${html}, document_sha256 = ${sha}, template_version_id = ${tpl.versionId},
    fx_rate = ${fx?.rate ?? null}, fx_table_no = ${fx?.tableNo ?? null}, fx_date = ${fx?.date ?? null},
    issued_at = coalesce(issued_at, clock_timestamp()), version = version + 1, updated_at = now()
    where id = ${inv.id}`;
}

export async function issueInvoice(db: Db, id: string, opts: IssueOptions) {
  return db.begin(async (tx) => {
    const [inv] = await tx`select * from invoices where id = ${id} for update`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    requireEnvironment(opts.scope, inv.environment);
    if (inv.status === "issued") return { id, number: inv.number, alreadyIssued: true };
    const [seller] = await tx`select * from seller_profile where id = 1 for share`;
    if (!seller) throw fail("validation_failed", "Set up the seller profile before issuing", 400);
    if (inv.environment === "prod" && !seller.confirmed_at)
      throw fail("forbidden", "The seller profile must be confirmed by the owner before production issuance", 403);
    if (inv.service_from) await tx`select set_config('inout.periodic_invoice', ${id}, true)`;
    const prep = await prepareDocument(tx, inv, seller, opts);

    // Series and counter are read under the environment lock, so a numbering change or another
    // series sharing the template cannot interleave; the unique index is the safety net.
    await lockNumbering(tx, inv.environment);
    const [series] = await tx`select format, reset from numbering_series where id = ${inv.series_id}`;
    const period = numberingPeriod(series, prep.issueDate);
    let number = "";
    // Imported invoices may already hold the next numbers of this series; skip past them.
    for (let attempt = 0; ; attempt++) {
      if (attempt >= 1000) throw fail("conflict", "No free invoice number found in this series", 409);
      const [ctr] = await tx`
        insert into numbering_counters (series_id, period, last_value) values (${inv.series_id}, ${period}, 1)
        on conflict (series_id, period) do update set last_value = numbering_counters.last_value + 1
        returning last_value`;
      number = formatInvoiceNumber(series, prep.issueDate, ctr.last_value);
      const [taken] = await tx`select 1 from invoices where environment = ${inv.environment} and number = ${number}`;
      if (!taken) break;
    }

    await storeDocument(tx, inv, number, { format: series.format, reset: series.reset }, sellerSnap(seller), prep, opts.pdf).catch((e: any) => {
      throw isNumberConflict(e) ? fail("conflict", `Invoice number ${number} was taken at the same time; issue again`, 409, { field: "number" }) : e;
    });
    await recordEvent(tx, id, "issued", opts.source);
    return { id, number, alreadyIssued: false };
  });
}

/**
 * Why an issued invoice cannot be edited, or null when it can: made in the app, not yet handed to KSeF
 * (no submission, or one still queued that the worker has not touched), and no later correction builds on it.
 */
export async function issuedEditBlocker(tx: Db, inv: any, lock: boolean): Promise<string | null> {
  if (inv.status !== "issued") return "Only issued invoices are edited this way; save the draft instead";
  if (inv.deleted_at) return "This invoice is deleted; restore it first";
  if (inv.origin === "imported") return "This invoice was issued outside the app; it cannot be edited here";
  const [sub] = lock
    ? await tx`select id, state, session_reference, invoice_reference from ksef_submissions where invoice_id = ${inv.id} for update`
    : await tx`select id, state, session_reference, invoice_reference from ksef_submissions where invoice_id = ${inv.id}`;
  if (sub) {
    // The enqueue, delete and restore steps write operator rows; any other attempt means the worker has started.
    const [tried] = await tx`select 1 from ksef_attempts where submission_id = ${sub.id} and not (kind = 'operator' and outcome in ('queued', 'cancelled', 'requeued')) limit 1`;
    if (sub.state !== "queued" || sub.session_reference || sub.invoice_reference || tried) return "The invoice has already been sent to KSeF; issue a correction instead";
  }
  if (inv.kind === "vat") {
    const [kor] = await tx`select 1 from invoices where corrected_invoice_id = ${inv.id} and status = 'issued' and deleted_at is null limit 1`;
    if (kor) return "A correction of this invoice has been issued; issue another correction instead";
  } else {
    const [later] = await tx`select 1 from invoices where corrected_invoice_id = ${inv.corrected_invoice_id} and status = 'issued' and deleted_at is null and id <> ${inv.id} and issued_at > ${inv.issued_at} limit 1`;
    if (later) return "A later correction of the same invoice has been issued; correct that one instead";
  }
  return null;
}

/**
 * Edit of an issued invoice not yet sent to KSeF. Keeps the number, issue time and seller snapshot;
 * buyer, dates and lines come from the payload. The document, its hash and a queued FA(3) XML are rebuilt.
 */
export async function editIssuedInvoice(db: Db, id: string, version: number, d: DraftInput, opts: Pick<IssueOptions, "scope" | "fx" | "source" | "pdf">) {
  return db.begin(async (tx) => {
    const [inv] = await tx`select * from invoices where id = ${id} for update`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    // A correction's later-correction check and its starting state both depend on the original: hold it first.
    if (inv.corrected_invoice_id) await tx`select id from invoices where id = ${inv.corrected_invoice_id} for update`;
    refuseDeleted(inv);
    const blocked = await issuedEditBlocker(tx, inv, true);
    if (blocked) throw fail("invoice_frozen", blocked, 409);
    if (inv.version !== version) throw fail("conflict", "Invoice was changed elsewhere, reload", 409);
    requireEnvironment(opts.scope, inv.environment);

    // The format and reset that made the number, frozen at issue; the series may have changed since.
    const numbering: SeriesFormat = { format: inv.number_format, reset: inv.number_reset };
    const oldDate = isoDate(inv.issue_date);
    // The number stays, so the new date must belong to the same counter period and print the same date parts.
    if (numberingPeriod(numbering, oldDate) !== numberingPeriod(numbering, d.issueDate) || formatInvoiceNumber(numbering, oldDate, 1) !== formatInvoiceNumber(numbering, d.issueDate, 1))
      throw fail("validation_failed", `The issue date must stay in the numbering period of ${inv.number}; issue a correction instead`, 400, { field: "issueDate" });

    // Payments and corrections are counted in the invoice currency; a new one would reinterpret them.
    if (d.currency && d.currency !== inv.currency)
      throw fail("validation_failed", "The currency of an issued invoice cannot change; issue a correction or a new invoice", 400, { field: "currency" });
    if (inv.kind === "vat") {
      // A correction draft copied these from the original and issues with them.
      const [draftKor] = await tx`select 1 from invoices where corrected_invoice_id = ${id} and status = 'draft' limit 1`;
      const changed = !draftKor ? null : d.buyerId !== inv.buyer_id ? "buyerId" : d.splitPayment !== undefined && d.splitPayment !== inv.split_payment ? "splitPayment" : d.saleKind && d.saleKind !== inv.sale_kind ? "saleKind" : null;
      if (changed) throw fail("validation_failed", "A correction draft of this invoice keeps the buyer, split payment and sale kind; delete it first", 400, { field: changed });
    }
    const ch = await draftChange(tx, inv, d);
    // Same currency and rate date: keep the frozen NBP rate instead of looking it up again.
    const oldFx = inv.fx_rate ? { rate: normaliseRate(String(inv.fx_rate)), tableNo: inv.fx_table_no as string, date: isoDate(inv.fx_date) } : undefined;
    const before = fxReferenceDate(d.saleDate, d.issueDate);
    const keepFx = oldFx && ch.period?.vatMethod !== "income" && ch.currency === inv.currency
      && before === fxReferenceDate(isoDate(inv.sale_date), oldDate, inv.vat_fx_method)
      && (!ch.period || oldFx.date === tableDay(before)) ? oldFx : undefined;

    await tx`select set_config('inout.invoice_reedit', ${id}, true)`;
    await writeDraftChange(tx, id, inv.kind, d, ch);
    if (inv.service_from && !ch.period) await tx`delete from invoice_income_fx where invoice_id = ${id}`;
    const [fresh] = await tx`select * from invoices where id = ${id}`;
    const snap = inv.seller_snapshot as PartySnapshot;
    const prep = await prepareDocument(tx, fresh, { vat_status: snap.vatStatus ?? "vat", exemption_basis: snap.exemptionBasis ?? "" }, { fx: opts.fx, manualFx: keepFx });
    if (inv.kind === "vat") {
      const paid = (await settlementOf(tx, id)).paidMinor;
      if (paid > prep.amountDue) throw fail("over_allocation", "Payments already recorded exceed the new amount due; remove a payment first", 409, { paidMinor: paid });
    }
    await storeDocument(tx, fresh, inv.number, numbering, snap, prep, opts.pdf);
    await tx`select set_config('inout.invoice_reedit', '', true)`;

    const [sub] = await tx`select id from ksef_submissions where invoice_id = ${id}`;
    if (sub) {
      const [after] = await tx`select * from invoices where id = ${id}`;
      const { xml, hash } = await submissionXml(tx, after);
      await tx`update ksef_submissions set xml = ${xml}, xml_sha256_b64 = ${hash}, updated_at = now() where id = ${sub.id}`;
    }
    await recordEvent(tx, id, "edited", opts.source);
    // The public link was handed to the old buyer; it must not show the invoice of another one.
    if (d.buyerId !== inv.buyer_id) {
      const dropped = await tx`delete from invoice_shares where invoice_id = ${id} returning invoice_id`;
      if (dropped.length) await recordEvent(tx, id, "share_disabled", opts.source);
    }
  });
}

/** A cancelled row alone is not evidence that no worker previously claimed the job. */
async function lockUnsentCorrection(tx: Db, inv: any, xmlSha256: string) {
  const [sub] = await tx`select * from ksef_submissions k where invoice_id = ${inv.id}
    and environment = ${inv.environment} and schema_code = 'FA (3) 1-0E' and delivery_method = 'automatic'
    and state = 'queued' and cancelled_at is not null and session_reference is null and invoice_reference is null
    and manual_submitted_at is null and accepted_at is null and ksef_number is null and upo_xml is null and upo_sha256 is null
    and status_code is null and status_description is null and last_error is null and operator_note is null and reviewed_buyer_tax is null
    and not exists (select 1 from correction_fx_repairs where submission_id = k.id) for update`;
  if (!sub) throw fail("conflict", "Expected a cancelled, unsent correction in this environment", 409);
  if (sub.xml_sha256_b64 !== xmlSha256 || sha256Base64(sub.xml) !== xmlSha256)
    throw fail("conflict", "Review the current frozen XML before repairing it", 409, { field: "xmlSha256" });

  const key = "ksef:" + sub.id;
  const jobs = await tx`select * from jobs where dedupe_key = ${key} or (queue = 'ksef' and payload->>'submissionId' = ${sub.id}) for update`;
  const job = jobs[0];
  if (jobs.length !== 1 || job.queue !== "ksef" || job.dedupe_key !== key || !isDeepStrictEqual(job.payload, { submissionId: sub.id })
    || job.state !== "done" || job.attempts !== 0 || job.locked_at != null || job.locked_by != null || job.last_error != null
    || job.seller_blocked_at != null || job.buyer_tax_blocked_at != null)
    throw fail("conflict", "The KSeF job is not an unclaimed, cancelled send", 409);

  // Each earlier restore, if any, must have a matching delete. No worker or other operator actions.
  const attempts = await tx`select kind, outcome, detail from ksef_attempts where submission_id = ${sub.id} order by id for update`;
  if (!attempts.length || attempts.length % 2 !== 0 || !attempts.every((a: any, i: number) =>
    a.kind === "operator" && a.outcome === (i === 0 ? "queued" : i % 2 ? "cancelled" : "requeued") && isDeepStrictEqual(a.detail, {})))
    throw fail("conflict", "The KSeF history does not prove a pre-claim cancellation", 409);
  return sub;
}

/** Repair only the FX of a hidden pre-claim KOR. Never call resumeCancelled, including on a later restore. */
export async function repairCorrectionFx(db: Db, id: string,
  review: { version: number; xmlSha256: string; originalRate: string; notSent: true; buyerAccountsForTax?: boolean },
  opts: Pick<IssueOptions, "scope" | "source" | "pdf">) {
  if (review.notSent !== true) throw fail("validation_failed", "Confirm the correction was never sent", 400, { field: "notSent" });
  await db.begin(async (tx) => {
    const [inv] = await tx`select i.*, exists (
      select 1 from invoice_lines l where l.invoice_id = i.id and to_jsonb(l.net_minor) is distinct from
        i.totals_snapshot->'after'->'lines'->(l.position - 1)->'netMinor'
      ) as changed_line_amount from invoices i where i.id = ${id} for no key update`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    requireEnvironment(opts.scope, inv.environment);
    if (inv.version !== review.version) throw fail("conflict", "Invoice was changed elsewhere, reload", 409);
    if (!inv.deleted_at || inv.status !== "issued" || inv.origin !== "app" || inv.kind !== "correction" || inv.currency !== "USD"
      || !inv.fx_rate || !inv.fx_table_no || !inv.fx_date || !inv.issued_at || !inv.document_html)
      throw fail("conflict", "Only a deleted, issued USD correction with a frozen rate can be repaired", 409);

    const [orig] = await tx`select * from invoices where id = ${inv.corrected_invoice_id} for no key update`;
    if (!orig || orig.deleted_at || orig.origin !== "app" || orig.kind !== "vat" || orig.status !== "issued" || orig.environment !== inv.environment
      || orig.currency !== inv.currency || orig.buyer_id !== inv.buyer_id || !isDeepStrictEqual(orig.buyer_snapshot, inv.buyer_snapshot)
      || orig.seller_snapshot.nip !== inv.seller_snapshot.nip || orig.language !== inv.language || orig.sale_kind !== inv.sale_kind || orig.split_payment !== inv.split_payment)
      throw fail("conflict", "The original invoice no longer matches this correction", 409, { field: "correctionBase" });
    const originalRate = orig.fx_rate ? normaliseRate(String(orig.fx_rate)) : null;
    if (!originalRate || !orig.fx_date || !orig.fx_table_no || originalRate !== review.originalRate || orig.fx_rate === inv.fx_rate)
      throw fail("conflict", "The reviewed original rate is stale or no repair is needed", 409, { field: "originalRate" });
    const sub = await lockUnsentCorrection(tx, inv, review.xmlSha256);
    const [accepted] = await tx`select ksef_number from ksef_submissions where invoice_id = ${orig.id} and environment = ${inv.environment}
      and state = 'accepted' and cancelled_at is null for share`;
    if (!accepted?.ksef_number) throw fail("ksef_original_not_accepted", "The original invoice needs an accepted KSeF number in this environment", 409);

    // Check the local chain as well as the accepted chain checked by submissionXml. A local-only
    // successor or a hidden accepted predecessor can otherwise make the restored balance wrong.
    const before = await currentStateOf(tx, orig.id);
    const after = totalsFromLines(await loadLines(tx, id));
    const delta = correctionDelta(before, after);
    if (await overlapsCorrection(tx, id) || inv.changed_line_amount || !isDeepStrictEqual(inv.totals_snapshot, { before, after, delta, ...delta }) || Number(inv.amount_due_minor) !== delta.grossMinor
      || (await settlementOf(tx, orig.id)).amountDueMinor !== before.grossMinor)
      throw fail("conflict", "The correction does not match the current local balance and lines", 409, { field: "correctionBase" });

    const needsDecision = reverseChargeFor({ before, after }, inv.buyer_accounts_for_tax) === null;
    const decision = needsDecision ? review.buyerAccountsForTax : inv.buyer_accounts_for_tax;
    const charge = reverseChargeFor({ before, after }, decision);
    if (charge === null || charge !== storedReverseCharge(sub.xml) || (!needsDecision && review.buyerAccountsForTax !== undefined))
      throw fail("validation_failed", "Review buyer tax liability without changing the existing declaration", 422, { field: "buyerAccountsForTax" });

    // Reproduce the frozen document with the issued template version and banner, not today's
    // address book, seller, default template or settings. Refuse an unexplained difference.
    const [version] = inv.template_version_id ? await tx`select html from invoice_template_versions where id = ${inv.template_version_id}` : [];
    const template = version ? compileTemplate(version.html) : undefined;
    const previousFx = { rate: normaliseRate(String(inv.fx_rate)), tableNo: inv.fx_table_no, date: isoDate(inv.fx_date) };
    const fx = { rate: originalRate, tableNo: orig.fx_table_no, date: isoDate(orig.fx_date) };
    const correction = { originalNumber: orig.number, originalIssueDate: isoDate(orig.issue_date), reason: inv.correction_reason, before, delta };
    const doc = issuedDocumentInput({ ...inv, buyer_accounts_for_tax: decision }, inv.number, inv.seller_snapshot, inv.buyer_snapshot,
      { issueDate: isoDate(inv.issue_date), totals: after, correction, fx: previousFx }, true);
    const marking = [true, false].find(testMarking => renderInvoiceHtml({ ...doc, testMarking }, template) === inv.document_html);
    if (marking === undefined || createHash("sha256").update(inv.document_html).digest("hex") !== inv.document_sha256)
      throw fail("conflict", "Cannot reproduce the frozen correction document", 409);
    const html = await renderDocument({ ...doc, testMarking: marking, fx }, template, opts.pdf);
    const sha = createHash("sha256").update(html).digest("hex");

    // The freeze trigger allows visibility and scoped issuance edits only as separate writes.
    // Neither becomes visible until the ordinary delivery checks on the saved row pass.
    const [visible] = await tx`update invoices set deleted_at = null where id = ${id} returning *`;
    const blocked = await issuedEditBlocker(tx, visible, true);
    if (blocked) throw fail("invoice_frozen", blocked, 409);
    await tx`select set_config('inout.invoice_reedit', ${id}, true)`;
    const [saved] = await tx`update invoices set fx_rate = ${fx.rate}, fx_table_no = ${fx.tableNo}, fx_date = ${fx.date},
      buyer_accounts_for_tax = ${decision}, document_html = ${html}, document_sha256 = ${sha}, version = version + 1, updated_at = now()
      where id = ${id} returning *`;
    await tx`select set_config('inout.invoice_reedit', '', true)`;
    const { xml, hash } = await submissionXml(tx, saved);
    const input = fa3InputFromInvoice(saved, { number: orig.number, issueDate: correction.originalIssueDate, ksefNumber: accepted.ksef_number });
    // Both historical encodings are known: no rate, or the correction's old rate on every line.
    if (sub.xml !== buildFa3Xml({ ...input, exchangeRate: undefined }) && sub.xml !== buildFa3Xml({ ...input, exchangeRate: previousFx.rate }))
      throw fail("conflict", "The frozen XML differs from this correction beyond the exchange rate", 409, { field: "xmlSha256" });
    await tx`insert into correction_fx_repairs (submission_id, source, invoice_version, not_sent, previous_rate, previous_table_no, previous_fx_date,
      previous_buyer_accounts_for_tax, previous_xml, previous_xml_sha256_b64, previous_document_html, previous_document_sha256,
      original_rate, original_table_no, original_fx_date, buyer_accounts_for_tax, xml_sha256_b64, document_sha256)
      values (${sub.id}, ${opts.source}, ${inv.version}, ${review.notSent}, ${previousFx.rate}, ${previousFx.tableNo}, ${previousFx.date},
        ${inv.buyer_accounts_for_tax}, ${sub.xml}, ${sub.xml_sha256_b64}, ${inv.document_html}, ${inv.document_sha256},
        ${fx.rate}, ${fx.tableNo}, ${fx.date}, ${decision}, ${hash}, ${sha})`;
    await tx`update ksef_submissions set xml = ${xml}, xml_sha256_b64 = ${hash}, updated_at = now() where id = ${sub.id}`;
    await recordEvent(tx, id, "edited", opts.source);
    await recordEvent(tx, id, "restored", opts.source);
  });
}

/** Amount due on an original invoice after all issued corrections, and what has been paid, in the invoice currency. */
export async function settlementOf(tx: Db, originalId: string) {
  const [r] = await tx`
    select i.currency, i.amount_due_minor
      + coalesce((select sum(c.amount_due_minor) from invoices c where c.corrected_invoice_id = i.id and c.status = 'issued' and c.deleted_at is null), 0) as due,
      coalesce((select sum(p.settled_minor) from invoice_payments p where p.invoice_id = i.id), 0) as paid
    from invoices i where i.id = ${originalId}`;
  const due = Number(r.due);
  const paid = Number(r.paid);
  return { currency: r.currency as string, amountDueMinor: due, paidMinor: paid, ...settlement(due, paid) };
}

export interface PaymentInput {
  transactionId?: string;
  /** PLN taken from the ledger transaction. */
  amountMinor?: number;
  /** Invoice-currency amount this payment settles. Required for non-PLN invoices, equal to amountMinor for PLN. */
  settledMinor?: number;
  newTransaction?: { amountMinor: number; occurredAt: Date; description: string };
}

export async function addPayment(db: Db, invoiceId: string, p: PaymentInput, source: EventSource) {
  if (!!p.transactionId === !!p.newTransaction) throw fail("validation_failed", "Provide either transactionId or newTransaction, not both", 400);
  return db.begin((tx) => addPaymentIn(tx as any, invoiceId, p, source));
}

/** addPayment inside a caller's transaction, so a bank row and its payment commit together. */
export async function addPaymentIn(tx: Db, invoiceId: string, p: PaymentInput, source: EventSource, txSource: "invoice_payment" | "bank" = "invoice_payment") {
  // Lock order: invoice, then transaction. Every allocation path follows it.
  const [inv] = await tx`select id, kind, status, number, currency, deleted_at from invoices where id = ${invoiceId} for update`;
  if (!inv) throw fail("not_found", "Invoice not found", 404);
  refuseDeleted(inv);
  if (inv.status !== "issued") throw fail("validation_failed", "Payments can only be recorded for issued invoices", 400);
  if (inv.kind !== "vat") throw fail("validation_failed", "Record payments against the original invoice", 400);
  const s = await settlementOf(tx, invoiceId);
  const pln = inv.currency === "PLN";
  if (!pln && (p.settledMinor === undefined || (p.transactionId && p.amountMinor === undefined)))
    throw fail("validation_failed", `For a ${inv.currency} invoice give both the PLN amount received and the ${inv.currency} amount it settles`, 400, { field: "settledMinor" });
  if (pln && p.settledMinor !== undefined && p.settledMinor !== (p.amountMinor ?? p.newTransaction?.amountMinor))
    throw fail("validation_failed", "For a PLN invoice the settled amount equals the payment", 400, { field: "settledMinor" });
  if (!pln && p.settledMinor! > s.remainingMinor)
    throw fail("over_allocation", "Payment exceeds the amount still due", 409, { remainingMinor: s.remainingMinor });

  let txRow;
  let amount: number;
  if (p.newTransaction) {
    amount = p.newTransaction.amountMinor;
    if (pln && amount > s.remainingMinor) throw fail("over_allocation", "Payment exceeds the amount still due", 409, { remainingMinor: s.remainingMinor });
    const [cat] = await tx`select id from categories where code = 'sales'`;
    txRow = await insertTransaction(tx as any, {
      direction: "income",
      amountMinor: amount,
      currency: "PLN",
      occurredAt: p.newTransaction.occurredAt,
      categoryId: cat?.id,
      scope: "business",
      description: p.newTransaction.description || `Wpłata za ${inv.number}`,
      source: txSource,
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
    if (pln && amount > s.remainingMinor) throw fail("over_allocation", "Payment exceeds the amount still due", 409, { remainingMinor: s.remainingMinor });
    txRow = t;
  }
  try {
    const settled = pln ? amount : p.settledMinor!;
    const [pay] = await tx`insert into invoice_payments (invoice_id, transaction_id, amount_minor, settled_minor) values (${invoiceId}, ${txRow.id}, ${amount}, ${settled}) returning id`;
    await recordEvent(tx, invoiceId, "payment_added", source);
    return { paymentId: pay.id, transactionId: txRow.id, amountMinor: amount, settledMinor: settled, createdTransaction: !!p.newTransaction, settlement: await settlementOf(tx, invoiceId) };
  } catch (e: any) {
    if (e?.errno === "23505") throw fail("conflict", "This transaction is already linked to the invoice", 409);
    throw e;
  }
}

export async function removePayment(db: Db, invoiceId: string, paymentId: string, source: EventSource) {
  return db.begin(async (tx) => {
    const [inv] = await tx`select deleted_at from invoices where id = ${invoiceId} for update`;
    if (inv) refuseDeleted(inv);
    const rows = await tx`delete from invoice_payments where id = ${paymentId} and invoice_id = ${invoiceId} returning id`;
    if (!rows.length) throw fail("not_found", "Payment not found", 404);
    await recordEvent(tx, invoiceId, "payment_removed", source);
    return settlementOf(tx, invoiceId);
  });
}

export async function invoiceDetail(db: Db, id: string) {
  const [inv] = await db`
    select i.*, f.rate::text as income_rate, f.table_no as income_table, f.table_date as income_table_date,
      case when i.origin = 'imported' then i.buyer_snapshot->>'name' else b.name end as buyer_name, k.state as ksef_state, k.delivery_method, k.reviewed_buyer_tax, k.ksef_number, (k.upo_xml is not null) as upo_available, coalesce(k.manual_submitted_at, k.created_at) as ksef_sent_at, k.accepted_at as ksef_accepted_at, (k.cancelled_at is not null) as ksef_cancelled, u.id as source_upload_id
    from invoices i join buyers b on b.id = i.buyer_id left join ksef_submissions k on k.invoice_id = i.id
    left join received_invoices u on u.invoice_id = i.id
    left join invoice_income_fx f on f.invoice_id = i.id and f.income_date = i.sale_date
    where i.id = ${id}`;
  if (!inv) throw fail("not_found", "Invoice not found", 404);
  // An issued edit can commit between queries. Use the same snapshot for rates, revenue and per-line tax.
  const lines: ComputedLine[] = inv.service_from && inv.status === "issued" ? inv.totals_snapshot.lines : await loadLines(db, id);
  const liveTotals = totalsFromLines(lines);
  const payments = await db`
    select p.id, p.amount_minor, p.settled_minor, p.transaction_id, t.occurred_at, t.amount_minor as transaction_amount_minor
    from invoice_payments p join transactions t on t.id = p.transaction_id where p.invoice_id = ${id} order by t.occurred_at`;
  const corrections = await db`select id, number, status, amount_due_minor from invoices where corrected_invoice_id = ${id} and deleted_at is null order by created_at`;
  const [share] = await db`select created_at from invoice_shares where invoice_id = ${id}`;
  const settle = inv.status === "issued" && inv.kind === "vat" ? await settlementOf(db, id) : null;
  const totals = inv.status === "issued" ? inv.totals_snapshot : liveTotals;
  const fx = inv.fx_rate ? { rate: normaliseRate(String(inv.fx_rate)), tableNo: inv.fx_table_no as string, date: isoDate(inv.fx_date) } : null;
  const servicePeriod = servicePeriodOf(inv);
  const income = incomeView(servicePeriod, inv.status, totals.netMinor, inv.income_rate ? {
    rate: inv.income_rate, tableNo: inv.income_table, date: isoDate(inv.income_table_date),
  } : null);
  // Historical non-periodic estimates keep their contract. Never fall back for an unresolved period.
  const estimateFx = servicePeriod ? income?.fx : fx;
  // A draft correction has no stored amount due yet; its live delta is the same figure the issue step will store.
  const before = inv.kind !== "correction" ? undefined : inv.status === "issued" ? totals.before : await currentStateOf(db, inv.corrected_invoice_id);
  const correctionBase = inv.kind === "vat" && inv.status === "issued" && inv.origin !== "imported"
    ? corrections.some((c: any) => c.status === "issued") ? await currentStateOf(db, inv.id) : liveTotals
    : undefined;
  const amountDue = inv.amount_due_minor != null ? Number(inv.amount_due_minor) : before ? correctionDelta(before, liveTotals).grossMinor : totals.grossMinor;
  return {
    id: inv.id,
    kind: inv.kind,
    status: inv.status,
    origin: inv.origin as "app" | "imported",
    sourceUploadId: (inv.source_upload_id ?? null) as string | null,
    environment: inv.environment,
    number: inv.number,
    version: inv.version,
    deletedAt: inv.deleted_at ? new Date(inv.deleted_at).toISOString() : null,
    // Drafts always; an issued invoice only until KSeF delivery starts or a correction builds on it.
    editable: inv.status === "draft" || (await issuedEditBlocker(db, inv, false)) === null,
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
    currency: inv.currency,
    language: inv.language,
    splitPayment: inv.split_payment as boolean,
    buyerAccountsForTax: (inv.buyer_accounts_for_tax ?? inv.reviewed_buyer_tax ?? null) as boolean | null,
    legacyTaxReview: !inv.ksef_state && inv.kind === "correction" && inv.status === "issued" &&
      reverseChargeFor(totals, inv.buyer_accounts_for_tax) === null && await legacyUsdCorrection(db, inv),
    beforeHasNpI: hasNpI(before),
    correctionBaseHasNpI: hasNpI(correctionBase),
    saleKind: inv.sale_kind as SaleKind,
    documentTitle: (inv.document_title ?? null) as string | null,
    transferTitle: (inv.transfer_title ?? null) as string | null,
    servicePeriod,
    income,
    fx,
    pln: fx ? { netMinor: toPlnMinor(totals.netMinor, fx.rate), vatMinor: toPlnMinor(totals.vatMinor, fx.rate), grossMinor: toPlnMinor(totals.grossMinor, fx.rate) } : null,
    amountInWords: amountInWords(amountDue, inv.currency, inv.language),
    // Per-line VAT is for display; the invoice VAT is computed per rate, so these may not add up to it exactly.
    lines: lines.map((l) => {
      const one = totalsFromLines([l]);
      return { name: l.name, unit: l.unit, quantity: l.quantity, unitNetPrice: l.unitNetPrice, vatRate: l.vatRate, ...(l.lumpSumRate ? { lumpSumRate: l.lumpSumRate } : {}), netMinor: l.netMinor, vatMinor: one.vatMinor, grossMinor: one.grossMinor };
    }),
    lumpSumTaxMinor: inv.kind === "vat" && (inv.currency === "PLN" || estimateFx) ? lumpSumTaxMinor(lines, estimateFx?.rate) : null,
    totals,
    sellerSnapshot: inv.seller_snapshot,
    buyerSnapshot: inv.buyer_snapshot,
    documentSha256: inv.document_sha256,
    templateId: inv.template_id ?? null,
    templateVersionId: inv.template_version_id ?? null,
    issuedAt: inv.issued_at,
    settlement: settle,
    payments: payments.map((p: any) => ({ id: p.id, amountMinor: Number(p.amount_minor), settledMinor: Number(p.settled_minor), transactionId: p.transaction_id, occurredAt: p.occurred_at, transactionAmountMinor: Number(p.transaction_amount_minor) })),
    corrections: corrections.map((c: any) => ({ id: c.id, number: c.number, status: c.status, amountDueMinor: c.amount_due_minor == null ? null : Number(c.amount_due_minor) })),
    ksef: { state: inv.ksef_state ?? "not_sent", deliveryMethod: inv.delivery_method ?? null, ksefNumber: inv.ksef_number ?? null, upoAvailable: !!inv.upo_available, sentAt: inv.ksef_sent_at ?? null, acceptedAt: inv.ksef_accepted_at ?? null, cancelled: !!inv.ksef_cancelled },
    attachments: (await db`select id, file_name, file_mime, file_size, created_at from invoice_attachments where invoice_id = ${id} order by created_at, id`).map((a: any) => ({
      id: a.id,
      fileName: a.file_name,
      mime: a.file_mime,
      size: a.file_size,
      createdAt: new Date(a.created_at).toISOString(),
    })),
    // The token itself is shown once, when the link is made; only its hash is stored.
    share: share ? { active: true, createdAt: new Date(share.created_at).toISOString() } : { active: false, createdAt: null },
    events: await listEvents(db, id),
  };
}

/** "Wystaw podobną": a new draft like an app-issued VAT invoice, dated today, keeping its payment term in days. */
export async function duplicateInvoice(db: Db, id: string, today: string, source: EventSource, scope: KsefScope): Promise<string> {
  const [inv] = await db`select * from invoices where id = ${id}`;
  if (!inv) throw fail("not_found", "Invoice not found", 404);
  refuseDeleted(inv);
  requireEnvironment(scope, inv.environment);
  if (inv.kind !== "vat") throw fail("invoice_type_unsupported", "A correction cannot be duplicated; duplicate the original invoice", 409);
  if (inv.origin === "imported") throw fail("invoice_type_unsupported", "This invoice was issued outside the app and cannot be duplicated", 409);
  const lines = await loadLines(db, id);
  const termDays = Math.round((Date.parse(isoDate(inv.due_date)) - Date.parse(isoDate(inv.issue_date))) / 86_400_000);
  const due = new Date(`${today}T00:00:00Z`);
  due.setUTCDate(due.getUTCDate() + termDays);
  return createDraft(db, inv.environment, {
    kind: "vat",
    buyerId: inv.buyer_id,
    issueDate: today,
    saleDate: today,
    dueDate: due.toISOString().slice(0, 10),
    placeOfIssue: inv.place_of_issue,
    paymentMethod: inv.payment_method,
    notes: inv.notes,
    lines: lines.map((l) => ({ name: l.name, unit: l.unit, quantity: l.quantity, unitNetPrice: l.unitNetPrice, vatRate: l.vatRate, lumpSumRate: l.lumpSumRate ?? null })),
    templateId: inv.template_id,
    currency: inv.currency,
    language: inv.language,
    splitPayment: inv.split_payment,
    saleKind: inv.sale_kind,
    // A copy is a new transaction; leave np I undecided.
    buyerAccountsForTax: null,
    // The transfer title usually names the copied invoice; the new one starts from its own number.
    documentTitle: inv.document_title,
    transferTitle: null,
  }, { source, duplicatedFrom: id });
}

/** Invoices in use by default; `deleted` lists only the deleted ones instead. */
export async function listInvoices(db: Db, opts: { deleted?: boolean } = {}) {
  const deleted = opts.deleted ?? false;
  const rows = await db`
    select i.id, i.kind, i.status, i.origin, i.environment, i.number, i.issue_date, i.due_date, i.amount_due_minor, i.corrected_invoice_id, i.currency, case when i.origin = 'imported' then i.buyer_snapshot->>'name' else b.name end as buyer_name,
      (select u.id from received_invoices u where u.invoice_id = i.id) as source_upload_id,
      coalesce((select sum(p.settled_minor) from invoice_payments p where p.invoice_id = i.id), 0) as paid,
      i.amount_due_minor + coalesce((select sum(c.amount_due_minor) from invoices c where c.corrected_invoice_id = i.id and c.status = 'issued' and c.deleted_at is null), 0) as due,
      k.state as ksef_state, i.deleted_at
    from invoices i join buyers b on b.id = i.buyer_id left join ksef_submissions k on k.invoice_id = i.id
    where (i.deleted_at is not null) = ${deleted}
    order by i.created_at desc limit 500`;
  return rows.map((r: any) => {
    const due = r.due == null ? null : Number(r.due);
    const s = due == null || r.kind !== "vat" ? null : settlement(due, Number(r.paid));
    return {
      id: r.id,
      kind: r.kind,
      status: r.status,
      origin: r.origin as "app" | "imported",
      sourceUploadId: (r.source_upload_id ?? null) as string | null,
      environment: r.environment,
      number: r.number,
      buyerName: r.buyer_name,
      currency: r.currency,
      issueDate: isoDate(r.issue_date),
      dueDate: isoDate(r.due_date),
      amountDueMinor: due,
      paidMinor: Number(r.paid),
      settlementStatus: s?.status ?? null,
      remainingMinor: s?.remainingMinor ?? null,
      ksefState: r.ksef_state ?? "not_sent",
      deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null,
    };
  });
}

export interface ImportedInvoiceInput {
  buyerId: string;
  number: string;
  issueDate: string;
  saleDate: string;
  dueDate: string;
  currency: "PLN" | "EUR" | "USD";
  netMinor: number;
  vatMinor: number;
  grossMinor: number;
  lines: { name: string; netMinor: number | null; vatRate: string | null; grossMinor: number | null }[];
  /** SHA-256 of the uploaded original: the document this receivable stands for. */
  fileSha256: string;
  /** Buyer name and address as the document states them; the buyer row may hold other details. */
  buyerName: string;
  buyerAddress: string | null;
}

const IMPORT_RATES: readonly string[] = ["23", "8", "5", "0", "zw", "np I", "np II"];

/**
 * Totals of an imported invoice as the document states them. Lines are kept only when they have a net amount
 * and a rate the app knows; the split by rate is kept only when those lines add up to the document totals.
 */
export function importedTotals(d: Pick<ImportedInvoiceInput, "lines" | "netMinor" | "vatMinor" | "grossMinor">): InvoiceTotals {
  const usable = d.lines.filter((l) => l.netMinor !== null && l.vatRate !== null && IMPORT_RATES.includes(l.vatRate));
  const computed = usable.length
    ? rule(() =>
        computeLines(usable.map((l, i) => ({ name: l.name.trim().slice(0, 256) || `Pozycja ${i + 1}`, unit: "szt.", quantity: "1", unitNetPrice: minorToDecimalString(l.netMinor!), vatRate: l.vatRate! }))).lines,
      )
    : [];
  const complete = usable.length > 0 && usable.length === d.lines.length && usable.every((l) => l.grossMinor !== null && l.grossMinor >= l.netMinor!);
  const sum = (f: (l: (typeof usable)[number]) => number) => usable.reduce((a, l) => a + f(l), 0);
  let byRate: RateTotal[] = [];
  if (complete && sum((l) => l.netMinor!) === d.netMinor && sum((l) => l.grossMinor!) === d.grossMinor) {
    for (const rate of SUPPORTED_VAT_RATES) {
      const of = usable.filter((l) => l.vatRate === rate);
      if (!of.length) continue;
      const net = of.reduce((a, l) => a + l.netMinor!, 0);
      const gross = of.reduce((a, l) => a + l.grossMinor!, 0);
      byRate.push({ vatRate: rate as VatRate, netMinor: net, vatMinor: gross - net, grossMinor: gross });
    }
  }
  return { lines: computed, byRate, netMinor: d.netMinor, vatMinor: d.vatMinor, grossMinor: d.grossMinor };
}

const numberTaken = (number: string, invoiceId?: string) =>
  fail("conflict", `An invoice numbered ${number} already exists`, 409, { field: "number", ...(invoiceId ? { invoiceId } : {}) });
/** A concurrent insert of the same number got past the precheck. */
export const isNumberConflict = (e: any) => (e?.errno ?? e?.code) === "23505" && e?.constraint === "invoices_number_unique";

/**
 * Record a sales invoice issued outside the app as an issued receivable. No series, no number of ours,
 * no document: the original file is the document. Runs inside the caller's transaction.
 */
export async function createImportedInvoice(tx: Db, env: Env3, d: ImportedInvoiceInput): Promise<string> {
  await lockNumbering(tx, env);
  const [seller] = await tx`select * from seller_profile where id = 1`;
  if (!seller) throw fail("validation_failed", "Set up the seller profile before adding issued invoices", 400);
  const [buyer] = await tx`select * from buyers where id = ${d.buyerId}`;
  const [dup] = await tx`select id from invoices where environment = ${env} and number = ${d.number}`;
  if (dup) throw numberTaken(d.number, dup.id);
  const totals = importedTotals(d);
  // Lines of an issued invoice are frozen by a trigger, so the row starts as a draft within this transaction.
  const [inv] = await tx`
    insert into invoices (kind, status, origin, environment, series_id, number, buyer_id, issue_date, sale_date, due_date, currency, language,
      seller_snapshot, buyer_snapshot, totals_snapshot, amount_due_minor, document_html, document_sha256)
    values ('vat', 'draft', 'imported', ${env}, null, ${d.number}, ${d.buyerId}, ${d.issueDate}, ${d.saleDate}, ${d.dueDate}, ${d.currency}, ${buyer.language},
      ${sellerSnap(seller)}, ${{ ...buyerSnap(buyer), name: d.buyerName, addressLine1: d.buyerAddress ?? "", addressLine2: null }}, ${totals}, ${d.grossMinor}, null, ${d.fileSha256})
    returning id`.catch((e: any) => {
    throw isNumberConflict(e) ? numberTaken(d.number) : e;
  });
  await writeLines(tx, inv.id, totals.lines);
  await tx`update invoices set status = 'issued', issued_at = now(), updated_at = now() where id = ${inv.id}`;
  return inv.id as string;
}
