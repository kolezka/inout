import type { Db } from "./db.ts";

export const BACKUP_STALE_HOURS = 36;
export const JOB_DELAY_SECONDS = 15 * 60;
export const JOB_STUCK_SECONDS = 300; // matches the worker's stale-lock takeover

/** Counts and ages only: safe to expose to a monitor without a session. */
export async function operationalSignals(db: Db, now: Date) {
  const [j] = await db`
    select
      extract(epoch from (${now}::timestamptz - min(coalesce(seller_blocked_at, run_at)) filter (where state = 'pending' and coalesce(seller_blocked_at, run_at) <= ${now})))::int as oldest_pending,
      count(*) filter (where state in ('pending', 'running') and buyer_tax_blocked_at is not null)::int as buyer_tax_blocked,
      count(*) filter (where state in ('pending', 'running') and seller_blocked_at is not null)::int as seller_blocked,
      count(*) filter (where state = 'held')::int as held,
      count(*) filter (where state = 'failed')::int as failed,
      count(*) filter (where state = 'running' and locked_at < ${now}::timestamptz - make_interval(secs => ${JOB_STUCK_SECONDS}))::int as stuck
    from jobs`;
  const [k] = await db`select count(*) filter (where state = 'needs_reconciliation')::int as recon from ksef_submissions`;
  const [b] = await db`select max(at) as last_at, max(at) filter (where verified) as last_verified_at from backup_runs`;
  const lastAt: Date | null = b.last_at ? new Date(b.last_at) : null;
  const ageHours = lastAt ? Math.floor((now.getTime() - lastAt.getTime()) / 3_600_000) : null;
  const backup = {
    lastAt: lastAt?.toISOString() ?? null,
    lastVerifiedAt: b.last_verified_at ? new Date(b.last_verified_at).toISOString() : null,
    ageHours,
    stale: ageHours === null || ageHours > BACKUP_STALE_HOURS,
  };
  const jobs = { oldestPendingSeconds: j.oldest_pending ?? null, held: j.held, failed: j.failed, stuckRunning: j.stuck };
  const problems: string[] = [];
  if (backup.stale) problems.push("backup_stale");
  if (jobs.oldestPendingSeconds !== null && jobs.oldestPendingSeconds > JOB_DELAY_SECONDS) problems.push("jobs_delayed");
  if (jobs.held > 0) problems.push("jobs_held");
  if (jobs.failed > 0) problems.push("jobs_failed");
  if (jobs.stuckRunning > 0) problems.push("jobs_stuck");
  if (j.buyer_tax_blocked > 0) problems.push("ksef_buyer_tax_blocked");
  if (j.seller_blocked > 0) problems.push("ksef_seller_blocked");
  if (k.recon > 0) problems.push("ksef_needs_reconciliation");
  return { ok: problems.length === 0, problems, backup, jobs, ksef: { needsReconciliation: k.recon } };
}
