import { createHash } from "node:crypto";
import { fail, obj, str } from "../../../../../packages/contracts/src/index.ts";
import { sha256Base64 } from "../../../../../integrations/ksef/crypto.ts";
import type { Db } from "../../db.ts";

// The caller holds the earlier correction and original. Do not lock the sibling invoice in reverse order:
// its edits, operator actions and deletion also take the original lock before changing the submission.
export async function reviewableLaterCorrection(tx: Db, inv: any, upoSha256: string) {
  if (inv.kind !== "correction") return;
  const rows = await tx`
    select p.number, p.version, s.id, s.xml, s.xml_sha256_b64, s.session_reference, j.id as job_id
    from invoices i join invoices p on p.corrected_invoice_id = i.corrected_invoice_id
    join ksef_submissions s on s.invoice_id = p.id join jobs j on j.dedupe_key = 'ksef:' || s.id
    where i.id = ${inv.id} and p.issued_at > i.issued_at and p.deleted_at is null and p.status = 'issued'
      and p.environment = i.environment and s.environment = i.environment and p.currency = i.currency
      and p.fx_rate is not distinct from i.fx_rate
      and p.seller_snapshot->>'nip' = i.seller_snapshot->>'nip'
      and p.totals_snapshot->'before' = i.totals_snapshot->'after'
      and s.created_at < (select applied_at from schema_migrations where version = '032_close_unaccepted_correction.sql')
      and s.schema_code = 'FA (3) 1-0E' and s.manual_submitted_at is null
      and s.delivery_method = 'automatic' and s.state = 'needs_reconciliation' and s.cancelled_at is null
      and s.session_reference <> '' and s.invoice_reference is null and s.status_code is null and s.status_description is null
      and s.ksef_number is null and s.accepted_at is null and s.upo_xml is null and s.upo_sha256 is null
      and j.queue = 'ksef' and j.payload->>'submissionId' = s.id::text and j.state = 'held' and j.locked_at is null
      and not exists (select 1 from jobs other where other.id <> j.id and other.queue = 'ksef' and other.payload->>'submissionId' = s.id::text)
    for update of s, j`;
  if (rows.length !== 1) return;
  const [s] = rows;
  if (sha256Base64(s.xml) !== s.xml_sha256_b64) return;
  // A retry can clear status_code. Never turn a prior duplicate, found invoice or mismatch into a miss.
  const [last] = await tx`select id, kind, outcome from ksef_attempts where submission_id = ${s.id}
    and not exists (select 1 from ksef_attempts a where a.submission_id = ${s.id} and not (
      (a.kind = 'reconcile' and a.outcome in ('not_found', 'error')) or
      (a.kind = 'send' and a.outcome in ('ambiguous', 'session_failed')) or
      (a.kind = 'operator' and a.outcome in ('queued', 'cancelled', 'requeued', 'retry_reconcile', 'confirm_queued_tax'))))
    order by id desc limit 1`;
  if (last?.kind !== "reconcile" || last.outcome !== "not_found") return;
  const review = { number: s.number, sessionReference: s.session_reference, xmlSha256: s.xml_sha256_b64 };
  const reviewToken = createHash("sha256").update(JSON.stringify([
    inv.id, inv.version, inv.environment, upoSha256, s.id, s.version, s.job_id, last.id, review,
  ])).digest("hex");
  return { id: s.id, jobId: s.job_id, preview: { ...review, reviewToken } };
}

/** Only within the transaction recording the earlier signed receipt. A miss alone is never evidence. */
export async function closeLaterCorrection(tx: Db, later: Awaited<ReturnType<typeof reviewableLaterCorrection>>, input: unknown, earlierId: string, upoSha256: string) {
  if (!later && input === undefined) return;
  if (!later || !input || obj(input).reviewToken !== later.preview.reviewToken)
    throw fail("conflict", "Review the later correction and the receipt again", 409, { field: "laterReview" });
  const review = obj(input);
  if (review.nonAcceptanceConfirmed !== true) throw fail("validation_failed", "Independent confirmation of non-acceptance is required", 422);
  const evidenceReference = str(review, "evidenceReference", { min: 8, max: 300 })!;
  if (/[<>\p{Cc}]/u.test(evidenceReference)) throw fail("validation_failed", "Use a single-line evidence reference, not XML", 422);
  await tx`update ksef_submissions set state = 'closed_unaccepted', updated_at = now() where id = ${later.id}`;
  await tx`update jobs set state = 'done', locked_by = null, updated_at = now() where id = ${later.jobId}`;
  await tx`insert into ksef_attempts (submission_id, kind, outcome, detail) values (${later.id}, 'operator', 'closed_unaccepted',
    ${{ ...later.preview, earlierId, upoSha256, evidenceReference, nonAcceptanceConfirmed: true }})`;
}
