// KSeF delivery state machine. One logical submission per invoice; the stored XML is sent byte-for-byte.
//
// queued                      -> open session (persist ref) -> send -> submitted
// queued + session ref, no invoice ref (crash or ambiguous send) -> reconcile by hash, never blind resend
// submitted                   -> poll status -> accepted | rejected
// accepted without UPO        -> fetch UPO with backoff
// anything inconclusive       -> needs_reconciliation (held for the operator)
import { ApiError } from "../../../packages/contracts/src/index.ts";
import { correctionBase, isKsefNumberConflict } from "../../api/src/modules/ksef/service.ts";
import type { Db } from "../../api/src/db.ts";
import { reverseChargeFor } from "../../../packages/domain/src/invoices.ts";
import { recordEvent } from "../../api/src/modules/invoices/events.ts";
import { confirmedSnapshot } from "../../api/src/modules/invoices/seller.ts";
import type { InvoiceStatus, KsefEnvironment } from "../../../integrations/ksef/client.ts";
import { parseUpo } from "../../../integrations/ksef/upo.ts";
import { createHash } from "node:crypto";

export interface GatewaySession {
  sessionRef: string;
}

export interface KsefGateway {
  readonly environment: KsefEnvironment;
  readonly nip: string;
  openSession(): Promise<GatewaySession>;
  send(session: GatewaySession, xml: string): Promise<{ invoiceRef: string; hashB64: string }>;
  status(sessionRef: string, invoiceRef: string): Promise<InvoiceStatus>;
  findByHash(sessionRef: string, hashB64: string): Promise<InvoiceStatus | null>;
  close(sessionRef: string): Promise<void>;
  upo(sessionRef: string, ksefNumber: string): Promise<string>;
}

/** Errors from the gateway expose these, matching KsefError. */
interface Classified {
  ambiguous?: boolean;
  definiteRejection?: boolean;
  kind?: string;
  status?: number;
  message: string;
}

export type StepResult = { next: "done" } | { next: "retry" | "wait" | "auth_wait"; delayMs: number; reason: string; sellerBlocked?: boolean; buyerTaxBlocked?: boolean } | { next: "held"; reason: string };

/** No invoice operation took place. In particular this is never a rejection of the invoice. */
export class AuthenticationPause extends Error {
  constructor(readonly until: number, readonly kind?: string, readonly status?: number) {
    super("KSeF authentication failed");
  }

  wait(): StepResult {
    return { next: "auth_wait", delayMs: Math.max(0, this.until - Date.now()), reason: this.message };
  }
}

export const STATUS_POLL_LIMIT = 40;
const RECONCILE_LIMIT = 6;

export function backoffMs(attempt: number): number {
  return Math.min(5 * 60_000, 2000 * 2 ** Math.min(attempt, 8));
}

async function attempt(db: Db, id: string, kind: string, outcome: string, detail: Record<string, unknown> = {}) {
  await db`insert into ksef_attempts (submission_id, kind, outcome, detail) values (${id}, ${kind}, ${outcome}, ${detail})`;
}

async function setState(db: Db, id: string, fields: Record<string, unknown>) {
  const allowed = ["state", "session_reference", "invoice_reference", "ksef_number", "status_code", "status_description", "upo_xml", "upo_sha256", "accepted_at", "last_error"];
  for (const k of Object.keys(fields)) if (!allowed.includes(k)) throw new Error(`bad field ${k}`);
  const [row] = await db`update ksef_submissions set ${db(fields)}, updated_at = now()
    where id = ${id} and delivery_method = 'automatic' and state <> 'closed_unaccepted' returning id`;
  if (!row) throw new Error("KSeF submission no longer belongs to worker");
}

/** A terminal KSeF outcome and its invoice event commit together. */
async function setFinalState(db: Db, sub: any, fields: Record<string, unknown> & { state: "accepted" | "rejected" }) {
  await db.begin(async (tx) => {
    await setState(tx, sub.id, fields);
    await recordEvent(tx, sub.invoice_id, fields.state === "accepted" ? "ksef_accepted" : "ksef_rejected", "worker");
  });
}

function errInfo(e: unknown): Classified {
  const x = e as any;
  return { ambiguous: x?.ambiguous, definiteRejection: x?.definiteRejection, kind: x?.kind, status: x?.status, message: String(x?.message ?? e).slice(0, 300) };
}

async function applyStatus(db: Db, sub: any, st: InvoiceStatus, attemptNo: number): Promise<StepResult> {
  const code = st.status.code;
  if (code === 200 && st.ksefNumber) {
    if (st.invoiceHash !== sub.xml_sha256_b64) {
      const reason = "KSeF status hash does not match the stored XML";
      await setState(db, sub.id, { state: "needs_reconciliation", last_error: reason });
      await attempt(db, sub.id, "status", "mismatch");
      return { next: "held", reason };
    }
    try {
      await setFinalState(db, sub, {
        state: "accepted",
        ksef_number: st.ksefNumber,
        status_code: code,
        status_description: st.status.description,
        accepted_at: st.acquisitionDate ? new Date(st.acquisitionDate) : new Date(),
        invoice_reference: st.referenceNumber ?? sub.invoice_reference,
      });
    } catch (e) {
      if (!isKsefNumberConflict(e)) throw e;
      const reason = "KSeF number already linked to another invoice";
      await setState(db, sub.id, { state: "needs_reconciliation", last_error: reason });
      await attempt(db, sub.id, "status", "number_conflict", { ksefNumber: st.ksefNumber });
      return { next: "held", reason };
    }
    await attempt(db, sub.id, "status", "accepted", { code, ksefNumber: st.ksefNumber });
    return { next: "retry", delayMs: 0, reason: "fetch upo" };
  }
  if (code === 100 || code === 150) {
    await attempt(db, sub.id, "status", "pending", { code });
    if (attemptNo >= STATUS_POLL_LIMIT) {
      await setState(db, sub.id, { state: "needs_reconciliation", last_error: `still processing after ${attemptNo} checks` });
      return { next: "held", reason: "status did not become terminal" };
    }
    return { next: "retry", delayMs: backoffMs(Math.min(attemptNo, 4)), reason: "processing" };
  }
  // 440 = duplicate: an identical invoice was already accepted. That is not a new rejection; the operator links it.
  const state = code === 440 ? "needs_reconciliation" : "rejected";
  const outcome = { state, status_code: code, status_description: [st.status.description, ...(st.status.details ?? [])].join("; ").slice(0, 1000) };
  if (state === "rejected") await setFinalState(db, sub, { ...outcome, state });
  else await setState(db, sub.id, outcome);
  await attempt(db, sub.id, "status", state, { code, extensions: st.status.extensions ?? null });
  return state === "rejected" ? { next: "done" } : { next: "held", reason: "duplicate reported by KSeF" };
}

export async function processSubmission(db: Db, gw: KsefGateway, submissionId: string, attemptNo: number): Promise<StepResult> {
  const [sub] = await db`select k.*, i.seller_snapshot, i.kind as invoice_kind, i.totals_snapshot, i.buyer_accounts_for_tax from ksef_submissions k join invoices i on i.id = k.invoice_id
    where k.id = ${submissionId} and k.environment = ${gw.environment} and i.environment = k.environment
      and i.seller_snapshot->>'nip' = ${gw.nip}`;
  if (!sub) return { next: "held", reason: "submission missing or outside worker scope" };

  if (sub.delivery_method === "manual") return { next: "done" };

  switch (sub.state) {
    case "queued": {
      // Cancelled by deleting the invoice before the worker claimed it; a restore queues the job again.
      if (sub.cancelled_at) return { next: "done" };
      if (sub.session_reference && !sub.invoice_reference) return reconcile(db, gw, sub, attemptNo);
      if (sub.invoice_kind === "correction") {
        // Pre-027 queues can contain a delta calculated from a correction KSeF never received.
        try {
          await correctionBase(db, { id: sub.invoice_id, kind: sub.invoice_kind });
        } catch (e) {
          if (!(e instanceof ApiError) || e.status !== 409) throw e;
          return { next: "held", reason: "Unsettled correction base; cancel the queue and resolve previous corrections first" };
        }
      }
      // Legacy queued XML is evidence, not an explicit decision. Never interrupt reconciliation above.
      const buyerTaxBlocked = reverseChargeFor(sub.totals_snapshot, sub.buyer_accounts_for_tax ?? sub.reviewed_buyer_tax) === null;
      const sellerBlocked = gw.environment === "prod" && !(await confirmedSnapshot(db, sub.seller_snapshot));
      if (buyerTaxBlocked || sellerBlocked)
        return { next: "wait", delayMs: 300_000, reason: buyerTaxBlocked ? "waiting for np I buyer tax decision" : "waiting for matching seller confirmation", sellerBlocked, buyerTaxBlocked };
      let session: GatewaySession;
      try {
        session = await gw.openSession();
      } catch (e) {
        const i = errInfo(e);
        await setState(db, sub.id, { last_error: `open session: ${i.message}` });
        await attempt(db, sub.id, "send", "session_failed", { kind: i.kind, status: i.status });
        if (e instanceof AuthenticationPause) return e.wait();
        // Nothing was sent yet, so any failure here is safe to retry.
        return { next: "retry", delayMs: backoffMs(attemptNo), reason: "session open failed" };
      }
      // Persist the session before sending, so a crash leaves a place to look. The write also claims the row: it waits
      // out an issued-invoice edit or a delete holding the lock and re-checks the committed row; once set, both are refused.
      const claimed = await db.begin(async (tx) => {
        const [row] = await tx`select xml, xml_sha256_b64 from ksef_submissions
          where id = ${sub.id} and invoice_id = ${sub.invoice_id} and environment = ${gw.environment}
            and state = 'queued' and session_reference is null and cancelled_at is null for update`;
        if (!row) return null;
        // Profile edits while authenticating must win. The seller lock covers the durable claim, not the network call.
        if (gw.environment === "prod" && !(await confirmedSnapshot(tx, sub.seller_snapshot))) return null;
        await tx`update ksef_submissions set session_reference = ${session.sessionRef}, updated_at = now() where id = ${sub.id}`;
        return row;
      });
      if (!claimed) {
        await gw.close(session.sessionRef).catch(() => {});
        return { next: "wait", delayMs: 0, reason: "submission changed before send" };
      }
      try {
        const sent = await gw.send(session, claimed.xml);
        if (sent.hashB64 !== claimed.xml_sha256_b64) {
          await setState(db, sub.id, { state: "needs_reconciliation", invoice_reference: sent.invoiceRef, last_error: "hash reported by client differs from stored XML hash" });
          return { next: "held", reason: "hash mismatch" };
        }
        await setState(db, sub.id, { state: "submitted", invoice_reference: sent.invoiceRef, last_error: null });
        await attempt(db, sub.id, "send", "submitted", { sessionRef: session.sessionRef, invoiceRef: sent.invoiceRef });
        return { next: "retry", delayMs: 1500, reason: "poll status" };
      } catch (e) {
        const i = errInfo(e);
        if (i.definiteRejection) {
          await setFinalState(db, sub, { state: "rejected", status_code: i.status ?? null, status_description: i.message, session_reference: null });
          await attempt(db, sub.id, "send", "rejected", { kind: i.kind, status: i.status });
          return { next: "done" };
        }
        // Timeout, network or 5xx: KSeF may have the invoice. Reconcile before anything else.
        await setState(db, sub.id, { last_error: `ambiguous send: ${i.message}` });
        await attempt(db, sub.id, "send", "ambiguous", { kind: i.kind, status: i.status });
        return { next: "retry", delayMs: 3000, reason: "reconcile ambiguous send" };
      }
    }
    case "submitted": {
      if (!sub.invoice_reference) return reconcile(db, gw, sub, attemptNo);
      try {
        return await applyStatus(db, sub, await gw.status(sub.session_reference, sub.invoice_reference), attemptNo);
      } catch (e) {
        const i = errInfo(e);
        await attempt(db, sub.id, "status", "error", { kind: i.kind, status: i.status });
        await setState(db, sub.id, { last_error: `status: ${i.message}` });
        if (e instanceof AuthenticationPause) return e.wait();
        if (attemptNo >= STATUS_POLL_LIMIT) {
          await setState(db, sub.id, { state: "needs_reconciliation" });
          return { next: "held", reason: "status reads keep failing" };
        }
        return { next: "retry", delayMs: backoffMs(attemptNo), reason: "status read failed" };
      }
    }
    case "accepted": {
      if (sub.upo_xml) return { next: "done" };
      try {
        await gw.close(sub.session_reference).catch(() => {});
        const xml = await gw.upo(sub.session_reference, sub.ksef_number);
        const upo = parseUpo(xml);
        const doc = upo.documents.find((d) => d.ksefNumber === sub.ksef_number);
        if (!doc || doc.invoiceHash !== sub.xml_sha256_b64) {
          await setState(db, sub.id, { last_error: "UPO does not match the KSeF number or stored XML hash" });
          await attempt(db, sub.id, "upo", "mismatch", {});
          return { next: "held", reason: "UPO mismatch" };
        }
        await setState(db, sub.id, { upo_xml: xml, upo_sha256: createHash("sha256").update(xml).digest("hex"), last_error: null });
        await attempt(db, sub.id, "upo", "stored", { ksefNumber: sub.ksef_number });
        return { next: "done" };
      } catch (e) {
        const i = errInfo(e);
        await attempt(db, sub.id, "upo", "error", { kind: i.kind, status: i.status });
        await setState(db, sub.id, { last_error: `upo: ${i.message}` });
        if (e instanceof AuthenticationPause) return e.wait();
        // Acceptance stands; only the receipt is pending.
        return attemptNo >= STATUS_POLL_LIMIT ? { next: "held", reason: "UPO unavailable" } : { next: "retry", delayMs: backoffMs(attemptNo), reason: "upo not ready" };
      }
    }
    default:
      return { next: "done" };
  }
}

async function reconcile(db: Db, gw: KsefGateway, sub: any, attemptNo: number): Promise<StepResult> {
  try {
    const found = await gw.findByHash(sub.session_reference, sub.xml_sha256_b64);
    if (found) {
      await setState(db, sub.id, { state: "submitted", invoice_reference: found.referenceNumber, last_error: null });
      await attempt(db, sub.id, "reconcile", "found_by_hash", { invoiceRef: found.referenceNumber, code: found.status.code });
      return applyStatus(db, { ...sub, invoice_reference: found.referenceNumber }, found, attemptNo);
    }
    await attempt(db, sub.id, "reconcile", "not_found", { try: attemptNo });
  } catch (e) {
    const i = errInfo(e);
    await attempt(db, sub.id, "reconcile", "error", { kind: i.kind, status: i.status });
    if (e instanceof AuthenticationPause) return e.wait();
  }
  if (attemptNo >= RECONCILE_LIMIT) {
    // Inconclusive: stop. The operator checks KSeF and either reconciles or explicitly allows one resend.
    await setState(db, sub.id, { state: "needs_reconciliation", last_error: "send outcome unknown; operator review required before any resend" });
    return { next: "held", reason: "reconciliation inconclusive" };
  }
  return { next: "retry", delayMs: backoffMs(attemptNo), reason: "reconcile again" };
}

// ---- job loop ----

export const JOB_LOCK_STALE_SEC = 300;

async function claimJob(db: Db, gw: KsefGateway, workerId: string) {
  // A running job whose lock is stale belonged to a crashed worker; the submission state decides what happens next.
  const [job] = await db`
    update jobs set state = 'running', locked_at = now(), locked_by = ${workerId}, attempts = attempts + 1, updated_at = now()
    where id = (
      select j.id from jobs j
      join ksef_submissions k on k.id::text = j.payload->>'submissionId'
      join invoices i on i.id = k.invoice_id
      where j.queue = 'ksef' and k.environment = ${gw.environment} and i.environment = k.environment
        and i.seller_snapshot->>'nip' = ${gw.nip} and (
          (j.state = 'pending' and j.run_at <= now()) or
          (j.state = 'running' and j.locked_at < now() - make_interval(secs => ${JOB_LOCK_STALE_SEC}))
        )
      order by j.run_at for update of j skip locked limit 1)
    returning *`;
  return job ?? null;
}

// A late worker must not re-open a job already stopped by the owner.
export async function finishJob(db: Db, jobId: number, r: StepResult) {
  if (r.next === "done") await db`update jobs set state = 'done', locked_at = null, updated_at = now() where id = ${jobId} and state = 'running'`;
  else if (r.next === "held") await db`update jobs set state = 'held', last_error = ${r.reason}, locked_at = null, seller_blocked_at = null, buyer_tax_blocked_at = null, updated_at = now() where id = ${jobId} and state = 'running'`;
  // Neither owner review nor authentication consumes the status, reconciliation or receipt budget.
  else await db`update jobs set state = 'pending', run_at = now() + make_interval(secs => ${r.delayMs / 1000}),
    buyer_tax_blocked_at = case when ${r.next === "wait" && r.buyerTaxBlocked === true} then coalesce(buyer_tax_blocked_at, now()) else null end,
    seller_blocked_at = case when ${r.next === "wait" && r.sellerBlocked === true} then coalesce(seller_blocked_at, now()) else null end,
    attempts = greatest(0, attempts - ${r.next === "retry" ? 0 : 1}::int), last_error = ${r.reason}, locked_at = null, updated_at = now()
    where id = ${jobId} and state = 'running'`;
}

export async function runOnce(db: Db, gw: KsefGateway, workerId = "w"): Promise<boolean> {
  const job = await claimJob(db, gw, workerId);
  if (!job) return false;
  let r: StepResult;
  try {
    r = await processSubmission(db, gw, job.payload.submissionId, job.attempts);
  } catch (e) {
    r = { next: "retry", delayMs: backoffMs(job.attempts), reason: `worker error: ${String((e as any)?.message ?? e).slice(0, 200)}` };
  }
  await finishJob(db, job.id, r);
  return true;
}
