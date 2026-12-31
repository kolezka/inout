import { createHash } from "node:crypto";
import { fail, obj, oneOf, str } from "../../../../../packages/contracts/src/index.ts";
import { closeLaterCorrection, reviewableLaterCorrection } from "./later-correction.ts";
import { findXmllint } from "../../../../../integrations/ksef/validate.ts";
import { verifyUpo } from "../../../../../integrations/ksef/verify-upo.ts";
import type { Deps } from "../../context.ts";
import { recordEvent, type EventSource } from "../invoices/events.ts";
import { isoDate } from "../invoices/service.ts";
import { isKsefNumberConflict, lockDeliveryInvoice, receiptXml } from "./service.ts";

/** Preview is advisory. Confirm repeats every check, including the invoice version and correction base. */
export async function manualReceipt({ db, config }: Deps, invoiceId: string, input: unknown, action: "verify" | "confirm", source: EventSource) {
  const body = obj(input);
  const environment = oneOf(body, "environment", ["test", "demo", "prod"] as const);
  const { version, upoXml } = body;
  if (!Number.isSafeInteger(version) || typeof version !== "number" || version < 1) throw fail("validation_failed", "Invoice version required");
  if (typeof upoXml !== "string" || !upoXml.length || upoXml.includes("\0") || !upoXml.isWellFormed()) throw fail("validation_failed", "UTF-8 UPO XML required");
  if (Buffer.byteLength(upoXml) > 128 * 1024) throw fail("validation_failed", "UPO exceeds 128 KiB", 413);
  const expectedNumber = action === "confirm" ? str(body, "ksefNumber", { max: 35, min: 35 }) : undefined;
  if (environment !== config.ksefEnvironment) throw fail("conflict", "KSeF environment has changed", 409);
  const upoSha256 = createHash("sha256").update(upoXml).digest("hex");
  if (expectedNumber) {
    // A lost response can be retried after signer rotation. Only return an identical, already committed receipt.
    const [saved] = await db`select s.id, s.xml_sha256_b64, s.accepted_at from ksef_submissions s join invoices i on i.id = s.invoice_id
      where i.id = ${invoiceId} and i.deleted_at is null and i.version = ${version} and i.environment = ${environment}
        and s.delivery_method = 'manual' and s.environment = i.environment and s.state = 'accepted' and s.ksef_number = ${expectedNumber}
        and s.upo_sha256 = ${upoSha256} and s.upo_xml = ${upoXml}`;
    if (saved) return { state: "accepted", submissionId: saved.id, environment, ksefNumber: expectedNumber,
      acceptedAt: saved.accepted_at, xmlSha256: saved.xml_sha256_b64, upoSha256 };
  }
  const signer = config.ksefUpoSignerSha256;
  if (!signer || !findXmllint()) throw fail("internal", "Manual UPO verification is unavailable for this environment", 503);
  const proof = await verifyUpo(upoXml, environment, signer);
  if (!proof) throw fail("validation_failed", "Expected a trusted, signed single-invoice UPO for this KSeF environment", 422, { field: "upoXml" });
  if (expectedNumber && expectedNumber !== proof.ksefNumber) throw fail("conflict", "The reviewed KSeF number has changed", 409);
  const { ksefNumber, acceptedAt, xmlSha256 } = proof;
  const summary = { environment, ksefNumber, acceptedAt, xmlSha256, upoSha256 };

  return db.begin(async (tx) => {
    const inv = await lockDeliveryInvoice(tx, invoiceId);
    if (inv.version !== version || inv.environment !== environment) throw fail("conflict", "Invoice version or environment changed", 409);
    const [existing] = await tx`select * from ksef_submissions where invoice_id = ${invoiceId} for update`;
    if (existing) {
      if (existing.delivery_method === "manual" && existing.environment === environment && existing.ksef_number === ksefNumber &&
          existing.upo_sha256 === upoSha256 && existing.xml_sha256_b64 === xmlSha256) {
        return { ...summary, state: "accepted", submissionId: existing.id };
      }
      // A restored invoice may still have its pre-send cancellation. Never take over a live or ambiguous job.
      const [job] = await tx`select state from jobs where dedupe_key = ${"ksef:" + existing.id} for update`;
      const stopped = existing.cancelled_at
        ? existing.state === "queued" && job?.state === "done" && !existing.session_reference && !existing.invoice_reference
        : (existing.state === "rejected" && job?.state === "done") ||
          (existing.state === "needs_reconciliation" && existing.status_code === 440 && job?.state === "held");
      if (!stopped || existing.environment !== environment || existing.ksef_number || existing.upo_xml) {
        throw fail("ksef_in_flight", "A different KSeF submission already exists", 409);
      }
      if (existing.xml_sha256_b64 !== xmlSha256) throw fail("validation_failed", "UPO differs from the frozen XML", 422, { field: "xmlSha256" });
    }
    if (proof.sellerNip !== inv.seller_snapshot.nip || proof.invoiceNumber !== inv.number || proof.issueDate !== isoDate(inv.issue_date)) {
      throw fail("validation_failed", "UPO identifies a different invoice", 422, { field: "upoXml" });
    }
    const later = await reviewableLaterCorrection(tx, inv, upoSha256);
    if (action === "confirm") await closeLaterCorrection(tx, later, body.laterReview, invoiceId, upoSha256);
    // Confirm uses the full base check. Any failure rolls the sibling closure back with the receipt.
    const { xml, legacyUsd, reviewedTax } = await receiptXml(tx, inv, existing?.xml, xmlSha256, body.buyerAccountsForTax, action === "verify" ? later?.id : undefined);
    if (action === "verify") {
      const [duplicate] = await tx`select 1 from ksef_submissions where state = 'accepted' and environment = ${environment}
        and replace(ksef_number, '-', '') = ${ksefNumber.replaceAll("-", "")}`;
      if (duplicate) throw fail("conflict", "This KSeF number is already linked", 409, { field: "ksefNumber" });
      return { ...summary, ...(legacyUsd && { legacyUsd }), laterCorrection: later?.preview };
    }

    if (legacyUsd !== (body.legacyUsd === true)) throw fail("conflict", "Review the historical USD format again", 409, { field: "legacyUsd" });
    const previous = existing ? { state: existing.state, cancelledAt: existing.cancelled_at, sessionReference: existing.session_reference,
      invoiceReference: existing.invoice_reference, statusCode: existing.status_code, statusDescription: existing.status_description,
      lastError: existing.last_error } : undefined;
    const [sub] = await tx`
      insert into ksef_submissions (invoice_id, environment, delivery_method, state, schema_code, xml, xml_sha256_b64,
        session_reference, ksef_number, upo_xml, upo_sha256, manual_submitted_at, accepted_at, reviewed_buyer_tax)
      values (${invoiceId}, ${environment}, 'manual', 'accepted', 'FA (3) 1-0E', ${xml}, ${xmlSha256},
        ${proof.sessionReference}, ${ksefNumber}, ${upoXml}, ${upoSha256}, ${proof.submittedAt}, ${acceptedAt}, ${reviewedTax ?? null})
      on conflict (invoice_id) do update set delivery_method = 'manual', state = 'accepted', cancelled_at = null,
        ksef_number = excluded.ksef_number, session_reference = excluded.session_reference, invoice_reference = null,
        upo_xml = excluded.upo_xml, upo_sha256 = excluded.upo_sha256, manual_submitted_at = excluded.manual_submitted_at,
        accepted_at = excluded.accepted_at, status_code = null, status_description = null, last_error = null, updated_at = now()
      where ksef_submissions.id = ${existing?.id ?? null} returning id`;
    if (!sub) throw fail("conflict", "This invoice is already linked", 409);
    if (existing) await tx`update jobs set state = 'done', locked_at = null, locked_by = null, last_error = null, updated_at = now()
      where dedupe_key = ${"ksef:" + sub.id}`;
    await tx`insert into ksef_attempts (submission_id, kind, outcome, detail)
      values (${sub.id}, 'operator', 'manual_confirmed', ${{ version, signerSha256: signer, upoSha256, xmlSha256, previous, buyerAccountsForTax: reviewedTax, ...(legacyUsd && { legacyUsd }), closedSubmissionId: later?.id }})`;
    await recordEvent(tx, invoiceId, "ksef_accepted", source);
    return { ...summary, state: "accepted", submissionId: sub.id };
  }).catch((e) => {
    if (isKsefNumberConflict(e)) {
      throw fail("conflict", "This KSeF number is already linked", 409, { field: "ksefNumber" });
    }
    throw e;
  });
}
