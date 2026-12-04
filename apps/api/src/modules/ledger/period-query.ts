import { fail } from "../../../../../packages/contracts/src/index.ts";
import { isMonth, localMonthOf } from "../../../../../packages/domain/src/ledger.ts";
import { MAX_PERIOD_DAYS, checkPeriod, monthPeriod, type Period } from "../../../../../packages/domain/src/period.ts";

const MESSAGES = {
  invalid_from: ["from", "from must be YYYY-MM-DD"],
  invalid_to: ["to", "to must be YYYY-MM-DD"],
  reversed: ["to", "to must not be before from"],
  too_long: ["to", `range is limited to ${MAX_PERIOD_DAYS} days`],
} as const;

/**
 * Reads the requested period from `month` (YYYY-MM) or `from` and `to` (YYYY-MM-DD,
 * both inclusive). Mixing the two forms is rejected. Neither means the current month.
 */
export function periodQuery(q: { month?: string; from?: string; to?: string }, now: Date): Period {
  const hasRange = q.from !== undefined || q.to !== undefined;
  if (q.month !== undefined && hasRange) throw fail("validation_failed", "use month or from and to, not both", 400, { field: "month" });
  if (q.month !== undefined) {
    if (!isMonth(q.month)) throw fail("validation_failed", "month must be YYYY-MM", 400, { field: "month" });
    return monthPeriod(q.month);
  }
  if (!hasRange) return monthPeriod(localMonthOf(now));
  const r = checkPeriod(q.from, q.to);
  if ("error" in r) {
    const [field, message] = MESSAGES[r.error];
    throw fail("validation_failed", message, 400, { field });
  }
  return r.period;
}
