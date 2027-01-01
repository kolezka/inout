import { requireDeliverySeller, requireEnvironment, type KsefScope } from "../invoices/seller.ts";
import type { Db } from "../../db.ts";
import { ApiError, fail } from "../../../../../packages/contracts/src/index.ts";
import { minorToDecimalString } from "../../../../../packages/domain/src/money.ts";
import { reverseChargeFor, type InvoiceTotals } from "../../../../../packages/domain/src/invoices.ts";
import { buildFa3Xml, sha256Base64, type Fa3BuyerId, type Fa3Currency, type Fa3Input, type Fa3VatRate } from "../../../../../integrations/ksef/fa3.ts";
import { FA3_XSD, findXmllint, validateWithXsd } from "../../../../../integrations/ksef/validate.ts";
import { isoDate } from "../invoices/service.ts";
import { normaliseRate } from "../invoices/nbp.ts";
import { recordEvent, type EventSource } from "../invoices/events.ts";
import { countryToVatPrefix } from "../../../../../packages/domain/src/parties.ts";

export const KSEF_QUEUE = "ksef";
export const isKsefNumberConflict = (e: any) => (e?.errno ?? e?.code) === "23505" && e?.constraint === "ksef_accepted_number";
const RATE_MAP: Record<string, Fa3VatRate> = { "23": "23", "8": "8", "5": "5", "0": "0 KR", zw: "zw", "np I": "np I", "np II": "np II" };
const NO_VAT_AMOUNT = new Set<Fa3VatRate>(["0 KR", "zw", "np I", "np II"]);

/** Podmiot2 identification from the buyer snapshot; snapshots from before foreign buyers are Polish NIPs. */
export function fa3BuyerId(b: any): Fa3BuyerId {
  const kind = b.kind ?? "domestic";
  if (kind === "domestic") return { nip: b.nip };
  if (kind === "eu") return { euCode: countryToVatPrefix(b.countryCode), euVatNumber: b.taxId };
  return b.taxId ? { countryCode: b.countryCode, id: b.taxId } : { noId: true };
}

const fa3Lines = (t: InvoiceTotals) =>
  t.lines.map((l) => ({ name: l.name, unit: l.unit, quantity: l.quantity, unitNetPrice: l.unitNetPrice, netAmount: minorToDecimalString(l.netMinor), vatRate: RATE_MAP[l.vatRate]! }));

/** Original invoice data a correction refers to. */
export interface CorrectedRef {
  number: string;
  issueDate: string;
  ksefNumber?: string;
}

// Only InOut's frozen FA(3) payloads, not arbitrary uploaded XML. P_18A is a different field.
export function storedReverseCharge(xml: string): boolean | null {
  const value = xml.match(/<P_18>([12])<\/P_18>/)?.[1];
  return value ? value === "1" : null;
}

function requireReverseChargeDecision(inv: any, reviewed?: boolean | null): boolean {
  const charge = reverseChargeFor(inv.totals_snapshot, inv.buyer_accounts_for_tax ?? reviewed);
  if (charge === null) throw fail("validation_failed", "Missing np I buyer tax decision; review the invoice before creating XML or sending", 422, { field: "buyerAccountsForTax" });
  return charge;
}

export function fa3InputFromInvoice(inv: any, corrected?: CorrectedRef): Fa3Input {
  // For a correction the snapshot holds { before, after, delta }: lines go out as before (StanPrzed) and after, totals as the delta.
  const snap = inv.totals_snapshot;
  const isKor = inv.kind === "correction";
  if (isKor && !corrected) throw new Error("correction needs the corrected invoice reference");
  if (inv.currency === "USD" && inv.fx_rate == null) throw new Error("Missing exchange rate for USD invoice");
  const t = (isKor ? snap.after : snap) as InvoiceTotals;
  const sums = (isKor ? snap.delta : snap) as { byRate: InvoiceTotals["byRate"]; grossMinor: number };
  const s = inv.seller_snapshot;
  const b = inv.buyer_snapshot;
  const issueDate = isoDate(inv.issue_date);
  const saleDate = isoDate(inv.sale_date);
  return {
    seller: { nip: s.nip, name: s.name, address: { countryCode: "PL", line1: s.addressLine1, line2: s.addressLine2 || undefined }, email: s.email || undefined },
    buyer: { id: fa3BuyerId(b), name: b.name, address: { countryCode: b.countryCode ?? "PL", line1: b.addressLine1, line2: b.addressLine2 || undefined }, email: b.email || undefined },
    invoiceNumber: inv.number,
    issueDate,
    issuePlace: inv.place_of_issue || undefined,
    saleDate: !inv.service_from && saleDate !== issueDate ? saleDate : undefined,
    servicePeriod: inv.service_from ? { from: isoDate(inv.service_from), to: saleDate } : undefined,
    currency: inv.currency as Fa3Currency,
    exchangeRate: inv.fx_rate == null ? undefined : normaliseRate(String(inv.fx_rate)),
    reverseCharge: requireReverseChargeDecision(inv),
    splitPayment: !!inv.split_payment,
    lines: fa3Lines(t),
    // Both sets of correction lines are present, so unchanged rates need their zero deltas too.
    totals: sums.byRate.map((r) => ({ vatRate: RATE_MAP[r.vatRate]!, net: minorToDecimalString(r.netMinor), vat: NO_VAT_AMOUNT.has(RATE_MAP[r.vatRate]!) ? undefined : minorToDecimalString(r.vatMinor) })),
    grossTotal: minorToDecimalString(sums.grossMinor),
    correction: isKor
      ? {
          reason: inv.correction_reason,
          originalNumber: corrected!.number,
          originalIssueDate: corrected!.issueDate,
          originalKsefNumber: corrected!.ksefNumber,
          linesBefore: fa3Lines(snap.before as InvoiceTotals),
        }
      : undefined,
    createdAt: new Date(inv.issued_at),
    systemInfo: "InOut",
    payment: {
      dueDate: isoDate(inv.due_date),
      form: inv.payment_method === "cash" ? "1" : inv.payment_method === "card" ? "2" : "6",
      bankAccount: s.bankAccount || undefined,
    },
  };
}

/** Same lock order as issued edits: correction first, then its original, then submission. */
export async function lockDeliveryInvoice(tx: Db, invoiceId: string) {
  // Serialize with edits but allow the worker to insert an event (FK KEY SHARE) while we wait for its submission.
  const [inv] = await tx`select * from invoices where id = ${invoiceId} for no key update`;
  if (!inv) throw fail("not_found", "Invoice not found", 404);
  if (inv.deleted_at) throw fail("invoice_deleted", "This invoice is deleted; restore it first", 409);
  if (inv.origin === "imported") throw fail("validation_failed", "This invoice was issued outside the app; it is not sent to KSeF from here", 400);
  if (inv.status !== "issued") throw fail("validation_failed", "Issue the invoice before sending it to KSeF", 400);
  if (inv.corrected_invoice_id) await tx`select id from invoices where id = ${inv.corrected_invoice_id} for no key update`;
  return inv;
}

/** A KOR carries a delta. Hidden acceptances and visible paused sends count; a hidden cancelled send does not. */
export async function correctionBase(tx: Db, inv: any): Promise<CorrectedRef | undefined> {
  return checkedBase(tx, inv);
}

// Only a read-only receipt preview may project closure of one locked later submission.
async function checkedBase(tx: Db, inv: any, previewClosure?: string): Promise<CorrectedRef | undefined> {
  if (inv.kind !== "correction") return;
  const [orig] = await tx`
    select o.number, o.issue_date, k.ksef_number, o.fx_rate is distinct from i.fx_rate as wrong_rate,
      i.totals_snapshot->'before' is distinct from coalesce((
        select p.totals_snapshot->'after' from invoices p
        join ksef_submissions s on s.invoice_id = p.id and s.state = 'accepted'
        where p.corrected_invoice_id = o.id and p.issued_at < i.issued_at and s.environment = i.environment
        order by p.issued_at desc limit 1
      ), o.totals_snapshot) as wrong_base,
      exists (select 1 from invoices p join ksef_submissions s on s.invoice_id = p.id
        where p.corrected_invoice_id = o.id and p.id <> i.id and s.id is distinct from ${previewClosure ?? null}::uuid and (s.cancelled_at is null or p.deleted_at is null) and
          (s.state in ('queued','submitted','needs_reconciliation') or
            (s.state = 'accepted' and (p.issued_at >= i.issued_at or s.environment <> i.environment)))) as competing
    from invoices i join invoices o on o.id = i.corrected_invoice_id and o.environment = i.environment
    join ksef_submissions k on k.invoice_id = o.id and k.environment = i.environment and k.state = 'accepted'
    where i.id = ${inv.id}`;
  if (!orig?.ksef_number) throw fail("ksef_original_not_accepted", "The original invoice needs an accepted KSeF number in this environment", 409);
  if (orig.wrong_rate) throw fail("conflict", "Correction exchange rate differs from the accepted original", 409);
  if (orig.wrong_base || orig.competing) throw fail("conflict", "Correction does not start from the last settled KSeF state", 409, { field: "correctionBase" });
  return { number: orig.number, issueDate: isoDate(orig.issue_date), ksefNumber: orig.ksef_number };
}

/** The FA(3) XML of an issued invoice row and its Base64 SHA-256, as frozen in its submission. */
export async function submissionXml(tx: Db, inv: any): Promise<{ xml: string; hash: string }> {
  return renderSubmission(inv, await correctionBase(tx, inv));
}

function renderSubmission(inv: any, corrected?: CorrectedRef, format: "current" | "usd-before-kurs-waluty" = "current") {
  if (inv.seller_snapshot.vatStatus === "exempt") throw fail("invoice_type_unsupported", "KSeF mapping for VAT-exempt sellers is not implemented yet", 422);
  let xml: string;
  try {
    const input = fa3InputFromInvoice(inv, corrected);
    xml = buildFa3Xml(format === "current" ? input : { ...input, exchangeRate: undefined });
  } catch (e: any) {
    if (e instanceof ApiError) throw e;
    throw fail("validation_failed", `Cannot build FA(3): ${e.message}`, 422);
  }
  return { xml, hash: sha256Base64(xml) };
}

/** Read the invoice and its frozen payload together, even if a queued invoice is being edited. */
export async function invoiceXml(db: Db, invoiceId: string): Promise<{ number: string; xml: string }> {
  const [inv] = await db`
    select i.*, k.xml as submitted_xml, k.state as submission_state from invoices i
    left join ksef_submissions k on k.invoice_id = i.id where i.id = ${invoiceId}`;
  if (!inv) throw fail("not_found", "Invoice not found", 404);
  if (inv.deleted_at) throw fail("invoice_deleted", "This invoice is deleted; restore it first", 409);
  if (inv.origin === "imported" || inv.status !== "issued") throw fail("validation_failed", "XML is available only for invoices issued in this app", 400);
  if (inv.submission_state === "closed_unaccepted") throw fail("conflict", "This delivery was closed without acceptance", 409);
  if (inv.submitted_xml && inv.submission_state !== "accepted") await correctionBase(db, inv);

  const xml = inv.submitted_xml ?? (await submissionXml(db, inv)).xml;
  await validateInvoiceXml(xml);
  return { number: inv.number, xml };
}

async function validateInvoiceXml(xml: string) {
  if (!findXmllint()) throw fail("internal", "XML schema validation is unavailable on this server", 503);
  if (!(await validateWithXsd(xml, FA3_XSD)).valid) throw fail("validation_failed", "Invoice XML does not match the FA(3) schema", 422);
}

// A previous writer could still issue after 027/028 during rollout. Drain writes before 032.
export async function legacyUsdCorrection(db: Db, inv: any) {
  if (inv.kind !== "correction" || inv.currency !== "USD" || inv.origin !== "app" || inv.status !== "issued") return false;
  const [old] = await db`select 1 from invoices i join schema_migrations m on m.version = '032_close_unaccepted_correction.sql'
    where i.id = ${inv.id} and i.version = ${inv.version} and greatest(i.issued_at, i.updated_at) < m.applied_at`;
  return !!old;
}

/** Evidence only, never export or enqueue this fallback. The caller has locked the issued invoice and submission. */
export async function receiptXml(tx: Db, inv: any, frozen: string | undefined, xmlSha256: string, taxReview: unknown, previewClosure?: string) {
  const corrected = await checkedBase(tx, inv, previewClosure);
  const historical = frozen == null && await legacyUsdCorrection(tx, inv);
  const needsTax = historical && reverseChargeFor(inv.totals_snapshot, inv.buyer_accounts_for_tax) === null;
  // Before the tax decision existed, np I always set P_18 to 1. Never supply an answer on the owner's behalf.
  if (needsTax ? typeof taxReview !== "boolean" || !reverseChargeFor(inv.totals_snapshot, taxReview) : taxReview !== undefined)
    throw fail("validation_failed", "Review buyer tax liability without changing the historical declaration", 422, { field: "buyerAccountsForTax" });
  const reviewedTax = typeof taxReview === "boolean" ? taxReview : undefined;
  const snapshot = needsTax ? { ...inv, buyer_accounts_for_tax: reviewedTax } : inv;
  let xml = frozen ?? renderSubmission(snapshot, corrected).xml;
  const legacyUsd = historical && sha256Base64(xml) !== xmlSha256;
  if (legacyUsd) xml = renderSubmission(snapshot, corrected, "usd-before-kurs-waluty").xml;
  if (sha256Base64(xml) !== xmlSha256) throw fail("validation_failed", "UPO does not match the exact FA(3) bytes", 422, { field: "xmlSha256" });
  await validateInvoiceXml(xml);
  return { xml, legacyUsd, reviewedTax };
}

/** Caller holds invoice and submission locks, and has checked environment and seller. */
export async function resumeCancelled(tx: Db, id: string) {
  const rows = await tx`update ksef_submissions set cancelled_at = null, updated_at = now()
    where id = ${id} and cancelled_at is not null and state = 'queued' and session_reference is null returning id`;
  if (!rows.length) throw fail("conflict", "Cannot resume an in-flight submission", 409);
  await tx`update jobs set state = 'pending', run_at = now(), attempts = 0, locked_at = null, last_error = null,
    seller_blocked_at = null, buyer_tax_blocked_at = null, updated_at = now() where dedupe_key = ${"ksef:" + id}`;
  await tx`insert into ksef_attempts (submission_id, kind, outcome) values (${id}, 'operator', 'requeued')`;
}

/** Freeze the exact XML and enqueue one logical submission. Repeated calls return the existing one. */
export async function enqueueKsef(db: Db, invoiceId: string, source: EventSource, scope: KsefScope) {
  return db.begin(async (tx) => {
    const inv = await lockDeliveryInvoice(tx, invoiceId);
    requireEnvironment(scope, inv.environment);
    const [existing] = await tx`select id, state, delivery_method, cancelled_at, environment, session_reference, reviewed_buyer_tax from ksef_submissions where invoice_id = ${invoiceId} for update`;
    if (existing?.state === "closed_unaccepted") throw fail("conflict", "This delivery was closed without acceptance", 409);
    if (existing?.delivery_method === "manual") throw fail("conflict", "Manual KSeF acceptance already confirmed", 409);
    if (existing?.state === "queued" && !existing.session_reference) requireReverseChargeDecision(inv, existing.reviewed_buyer_tax);
    if (existing?.cancelled_at) {
      requireEnvironment(scope, existing.environment);
      await requireDeliverySeller(tx, inv);
      await correctionBase(tx, inv);
      await tx`select set_config('inout.explicit_resume', ${existing.id}, true)`;
      await resumeCancelled(tx, existing.id);
      await tx`select set_config('inout.explicit_resume', '', true)`;
    }
    if (existing) return { submissionId: existing.id, state: existing.state, created: false };
    await requireDeliverySeller(tx, inv);
    const { xml, hash } = await submissionXml(tx, inv);
    const [sub] = await tx`
      insert into ksef_submissions (invoice_id, environment, schema_code, xml, xml_sha256_b64)
      values (${invoiceId}, ${inv.environment}, ${"FA (3) 1-0E"}, ${xml}, ${hash}) returning id`;
    await tx`insert into jobs (queue, payload, dedupe_key) values (${KSEF_QUEUE}, ${{ submissionId: sub.id }}, ${"ksef:" + sub.id})`;
    await tx`insert into ksef_attempts (submission_id, kind, outcome) values (${sub.id}, 'operator', 'queued')`;
    await recordEvent(tx, invoiceId, "ksef_sent", source);
    return { submissionId: sub.id, state: "queued", created: true };
  });
}

export async function ksefDetail(db: Db, invoiceId: string) {
  const [k] = await db`select * from ksef_submissions where invoice_id = ${invoiceId}`;
  if (!k) return { state: "not_sent" };
  const attempts = await db`select kind, outcome, detail, at from ksef_attempts where submission_id = ${k.id} order by id`;
  const [job] = await db`select state, attempts, run_at, last_error, seller_blocked_at from jobs where dedupe_key = ${"ksef:" + k.id}`;
  return {
    submissionId: k.id,
    environment: k.environment,
    deliveryMethod: k.delivery_method,
    state: k.state,
    schema: k.schema_code,
    xmlSha256: k.xml_sha256_b64,
    sessionReference: k.session_reference,
    invoiceReference: k.invoice_reference,
    ksefNumber: k.ksef_number,
    statusCode: k.status_code,
    statusDescription: k.status_description,
    acceptedAt: k.accepted_at,
    upoAvailable: !!k.upo_xml,
    upoSha256: k.upo_sha256,
    lastError: k.last_error,
    cancelledAt: k.cancelled_at ?? null,
    operatorNote: k.operator_note,
    job: job ? { state: job.state, attempts: job.attempts, runAt: job.run_at, sellerBlockedAt: job.seller_blocked_at, lastError: job.last_error } : null,
    attempts: attempts.map((a: any) => ({ kind: a.kind, outcome: a.outcome, detail: a.detail, at: a.at })),
  };
}

/**
 * Operator actions for submissions stopped at needs_reconciliation:
 * - confirm_queued_tax: confirm a legacy, unclaimed XML without changing its bytes or resetting a session.
 * - retry_reconcile: look up the remote state again (never resends by itself).
 * - mark_rejected_resend: operator confirmed in KSeF that nothing was accepted; allow one new send.
 */
export async function operatorAction(db: Db, invoiceId: string, action: "retry_reconcile" | "mark_rejected_resend" | "confirm_queued_tax", note: string, scope: KsefScope, review?: { buyerAccountsForTax: unknown; xmlSha256: unknown }) {
  return db.begin(async (tx) => {
    const inv = await lockDeliveryInvoice(tx, invoiceId);
    const [k] = await tx`select * from ksef_submissions where invoice_id = ${invoiceId} for update`;
    if (!k) throw fail("not_found", "No KSeF submission", 404);
    requireEnvironment(scope, inv.environment);
    requireEnvironment(scope, k.environment);
    if (action === "confirm_queued_tax") {
      if (k.state !== "queued" || k.session_reference || k.invoice_reference || k.reviewed_buyer_tax != null || reverseChargeFor(inv.totals_snapshot, inv.buyer_accounts_for_tax) !== null)
        throw fail("conflict", "No unclaimed XML awaiting a buyer tax decision", 409);
    } else if (k.state !== "needs_reconciliation" && !(action === "mark_rejected_resend" && k.state === "rejected")) {
      throw fail("conflict", `Operator action not allowed in state ${k.state}`, 409);
    }
    let detail: Record<string, unknown> = { note };
    if (action !== "retry_reconcile") {
      await requireDeliverySeller(tx, inv);
      if (action === "mark_rejected_resend") await correctionBase(tx, inv);
      if (reverseChargeFor(inv.totals_snapshot, inv.buyer_accounts_for_tax ?? k.reviewed_buyer_tax) === null) {
        if (typeof review?.buyerAccountsForTax !== "boolean")
          throw fail("validation_failed", "Review buyer tax liability before releasing this XML", 422, { field: "buyerAccountsForTax" });
        if (review.xmlSha256 !== k.xml_sha256_b64 || sha256Base64(k.xml) !== review.xmlSha256)
          throw fail("conflict", "Review the current XML before releasing it", 409);
        if (requireReverseChargeDecision(inv, review.buyerAccountsForTax) !== storedReverseCharge(k.xml))
          throw fail("validation_failed", "Buyer tax decision conflicts with the frozen XML; do not resend", 422);
        await tx`update ksef_submissions set reviewed_buyer_tax = ${review.buyerAccountsForTax} where id = ${k.id}`;
        detail = { note, buyerAccountsForTax: review.buyerAccountsForTax, xmlSha256: review.xmlSha256 };
      } else if (review) throw fail("conflict", "This invoice already has a decision", 409);
    }
    if (action === "confirm_queued_tax") {
      await tx`insert into ksef_attempts (submission_id, kind, outcome, detail) values (${k.id}, 'operator', ${action}, ${detail})`;
      if (!k.cancelled_at) await tx`update jobs set run_at = now(), buyer_tax_blocked_at = null, updated_at = now()
        where dedupe_key = ${"ksef:" + k.id} and state = 'pending'`;
      return { state: "queued" };
    }
    const nextState = action === "retry_reconcile" ? "submitted" : "queued";
    const phase = action === "retry_reconcile" ? "reconcile" : "send";
    await tx`update ksef_submissions set state = ${nextState}, operator_note = ${note},
      session_reference = case when ${phase} = 'send' then null else session_reference end,
      invoice_reference = case when ${phase} = 'send' then null else invoice_reference end,
      status_code = null, status_description = null, last_error = null, updated_at = now() where id = ${k.id}`;
    await tx`update jobs set state = 'pending', run_at = now(), attempts = 0, buyer_tax_blocked_at = null, payload = ${{ submissionId: k.id, phase }}, updated_at = now() where dedupe_key = ${"ksef:" + k.id}`;
    await tx`insert into ksef_attempts (submission_id, kind, outcome, detail) values (${k.id}, 'operator', ${action}, ${detail})`;
    return { state: nextState };
  });
}
