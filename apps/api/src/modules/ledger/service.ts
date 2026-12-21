import type { Db } from "../../db.ts";
import { fail, type TransactionInput } from "../../../../../packages/contracts/src/index.ts";
import { TIME_ZONE } from "../../../../../packages/domain/src/ledger.ts";
import { addDays, periodMonth, previousPeriod, type Period } from "../../../../../packages/domain/src/period.ts";

export type Tx = Db; // Bun SQL transaction handles share the tagged-template interface.

export function toApiTransaction(r: any) {
  return {
    id: r.id,
    direction: r.direction,
    amountMinor: Number(r.amount_minor),
    currency: r.currency,
    occurredAt: new Date(r.occurred_at).toISOString(),
    source: r.source,
    categoryId: r.category_id,
    categoryCode: r.category_code ?? null,
    scope: r.scope,
    description: r.description,
    merchant: r.merchant,
    cardAlias: r.card_alias,
    version: r.version,
    voidedAt: r.voided_at ? new Date(r.voided_at).toISOString() : null,
    voidReason: r.void_reason,
    allocatedMinor: r.allocated_minor != null ? Number(r.allocated_minor) : 0,
  };
}

// An archived category is refused, except as the category the entry already had: old entries stay editable.
async function checkCategory(tx: Tx, categoryId: string | undefined, direction: string, currentCategoryId?: string | null) {
  if (!categoryId) return;
  // FOR SHARE waits for a concurrent direction change or archive of this category, so the two cannot both commit.
  const [c] = await tx`select direction from categories where id = ${categoryId} and (archived_at is null or id = ${currentCategoryId ?? null}) for share`;
  if (!c) throw fail("validation_failed", "Unknown category", 400, { field: "categoryId" });
  if (c.direction !== direction) throw fail("validation_failed", "Category does not match direction", 400, { field: "categoryId" });
}

export async function insertTransaction(
  tx: Tx,
  input: TransactionInput & { source: "manual" | "shortcut" | "invoice_payment" | "bank"; deviceId?: string; cardAlias?: string; id?: string },
) {
  await checkCategory(tx, input.categoryId, input.direction);
  const [row] = await tx`
    insert into transactions (id, direction, amount_minor, currency, occurred_at, source, category_id, scope, description, merchant, card_alias, device_id)
    values (coalesce(${input.id ?? null}::uuid, gen_random_uuid()), ${input.direction}, ${input.amountMinor}, ${input.currency}, ${input.occurredAt}, ${input.source}, ${input.categoryId ?? null},
            ${input.scope}, ${input.description}, ${input.merchant ?? null}, ${input.cardAlias ?? null}, ${input.deviceId ?? null})
    returning *`;
  await tx`insert into transaction_audit (transaction_id, action, after) values (${row.id}, 'created', ${auditView(row)})`;
  return row;
}

function auditView(r: any) {
  return {
    direction: r.direction,
    amountMinor: Number(r.amount_minor),
    occurredAt: new Date(r.occurred_at).toISOString(),
    categoryId: r.category_id,
    scope: r.scope,
    version: r.version,
    voided: !!r.voided_at,
  };
}

async function allocatedFor(tx: Tx, id: string): Promise<number> {
  const [a] = await tx`select coalesce(sum(amount_minor), 0)::bigint as s from invoice_payments where transaction_id = ${id}`;
  return Number(a.s);
}

export async function updateTransaction(db: Db, id: string, version: number, input: TransactionInput) {
  return db.begin(async (tx) => {
    const [cur] = await tx`select * from transactions where id = ${id} for update`;
    if (!cur) throw fail("not_found", "Transaction not found", 404);
    if (cur.voided_at) throw fail("conflict", "Voided transactions cannot be edited", 409);
    if (cur.version !== version) throw fail("conflict", "Transaction was changed elsewhere, reload", 409, { currentVersion: cur.version });
    const allocated = await allocatedFor(tx, id);
    if (allocated > 0 && (input.direction !== cur.direction || input.amountMinor < allocated)) {
      throw fail("linked_to_invoice", "This income is linked to invoice payments; unlink it first or keep the amount at least the allocated sum", 409, { allocatedMinor: allocated });
    }
    await checkCategory(tx, input.categoryId, input.direction, cur.category_id);
    const [row] = await tx`
      update transactions set
        direction = ${input.direction}, amount_minor = ${input.amountMinor}, occurred_at = ${input.occurredAt},
        category_id = ${input.categoryId ?? null}, scope = ${input.scope}, description = ${input.description},
        merchant = ${input.merchant ?? cur.merchant}, version = version + 1, updated_at = now()
      where id = ${id} returning *`;
    await tx`insert into transaction_audit (transaction_id, action, before, after) values (${id}, 'updated', ${auditView(cur)}, ${auditView(row)})`;
    return row;
  });
}

export async function voidTransaction(db: Db, id: string, version: number, reason: string) {
  return db.begin(async (tx) => {
    const [cur] = await tx`select * from transactions where id = ${id} for update`;
    if (!cur) throw fail("not_found", "Transaction not found", 404);
    if (cur.voided_at) return cur; // idempotent
    if (cur.version !== version) throw fail("conflict", "Transaction was changed elsewhere, reload", 409, { currentVersion: cur.version });
    if ((await allocatedFor(tx, id)) > 0) throw fail("linked_to_invoice", "Unlink invoice payments before voiding this income", 409);
    const [row] = await tx`
      update transactions set voided_at = now(), void_reason = ${reason}, version = version + 1, updated_at = now()
      where id = ${id} returning *`;
    await tx`insert into transaction_audit (transaction_id, action, before, after) values (${id}, 'voided', ${auditView(cur)}, ${auditView(row)})`;
    return row;
  });
}

/** SQL fragment bounds: [start, end) Warsaw dates of an inclusive period. */
export function periodBounds(p: Period) {
  return { start: p.from, end: addDays(p.to, 1) };
}

/** Rows a list returns at most; callers see `truncated` when there were more. */
export const LIST_LIMIT = 1000;

export async function listTransactions(
  db: Db,
  f: { period: Period; direction?: string; categoryId?: string; scope?: string; includeVoided?: boolean; uncategorized?: boolean },
) {
  const { start, end } = periodBounds(f.period);
  const rows = await db`
    select t.*, c.code as category_code,
      (select coalesce(sum(p.amount_minor), 0) from invoice_payments p where p.transaction_id = t.id) as allocated_minor
    from transactions t left join categories c on c.id = t.category_id
    where t.occurred_at >= (${start}::date::timestamp at time zone ${TIME_ZONE})
      and t.occurred_at < (${end}::date::timestamp at time zone ${TIME_ZONE})
      and (${f.includeVoided ?? false} or t.voided_at is null)
      and (${f.direction ?? null}::text is null or t.direction = ${f.direction ?? null})
      and (${f.scope ?? null}::text is null or t.scope = ${f.scope ?? null})
      and (${f.categoryId ?? null}::uuid is null or t.category_id = ${f.categoryId ?? null})
      and (not ${f.uncategorized ?? false} or t.category_id is null)
    order by t.occurred_at desc, t.created_at desc
    limit ${LIST_LIMIT + 1}`;
  return { transactions: rows.slice(0, LIST_LIMIT).map(toApiTransaction), truncated: rows.length > LIST_LIMIT };
}

export interface PeriodSummary {
  from: string;
  to: string;
  /** Set when the period is exactly one calendar month. */
  month: string | null;
  timeZone: string;
  currency: "PLN";
  incomeMinor: number;
  expenseMinor: number;
  netCashFlowMinor: number;
  count: number;
  uncategorizedCount: number;
  byCategory: { categoryCode: string | null; categoryName: string | null; direction: string; amountMinor: number; count: number }[];
  byScope: { scope: string; direction: string; amountMinor: number }[];
}

export async function periodSummary(db: Db, p: Period, onlyScope?: "personal" | "business"): Promise<PeriodSummary> {
  const { start, end } = periodBounds(p);
  const rows: any[] = await db`
    select t.direction, t.amount_minor, t.scope, t.category_id, c.code, c.name from transactions t
    left join categories c on c.id = t.category_id
    where t.voided_at is null
      and (${onlyScope ?? null}::text is null or t.scope = ${onlyScope ?? null})
      and t.occurred_at >= (${start}::date::timestamp at time zone ${TIME_ZONE})
      and t.occurred_at < (${end}::date::timestamp at time zone ${TIME_ZONE})`;
  let income = 0n;
  let expense = 0n;
  let uncategorized = 0;
  const cat = new Map<string, { categoryCode: string | null; categoryName: string | null; direction: string; amount: bigint; count: number }>();
  const scope = new Map<string, { scope: string; direction: string; amount: bigint }>();
  for (const r of rows) {
    const a = BigInt(r.amount_minor);
    if (r.direction === "income") income += a;
    else expense += a;
    if (!r.category_id) uncategorized++;
    const ck = `${r.direction}:${r.code ?? ""}`;
    const ce = cat.get(ck) ?? { categoryCode: r.code ?? null, categoryName: r.name ?? null, direction: r.direction, amount: 0n, count: 0 };
    ce.amount += a;
    ce.count++;
    cat.set(ck, ce);
    const sk = `${r.direction}:${r.scope}`;
    const se = scope.get(sk) ?? { scope: r.scope, direction: r.direction, amount: 0n };
    se.amount += a;
    scope.set(sk, se);
  }
  return {
    from: p.from,
    to: p.to,
    month: periodMonth(p),
    timeZone: TIME_ZONE,
    currency: "PLN",
    incomeMinor: Number(income),
    expenseMinor: Number(expense),
    netCashFlowMinor: Number(income - expense),
    count: rows.length,
    uncategorizedCount: uncategorized,
    byCategory: [...cat.values()]
      .map((v) => ({ categoryCode: v.categoryCode, categoryName: v.categoryName, direction: v.direction, amountMinor: Number(v.amount), count: v.count }))
      .sort((a, b) => b.amountMinor - a.amountMinor),
    byScope: [...scope.values()].map((v) => ({ scope: v.scope, direction: v.direction, amountMinor: Number(v.amount) })),
  };
}

export interface Receivables {
  /** PLN invoices only, so the figure never mixes currencies. */
  count: number;
  remainingMinor: number;
  /** One entry per currency with something open, PLN first. Never converted. */
  byCurrency: { currency: string; count: number; remainingMinor: number }[];
}

/** Unpaid remainder of issued VAT invoices, including their issued corrections, per invoice currency. A receivable, never income. */
export async function openReceivables(db: Db): Promise<Receivables> {
  const rows = await db`
    with due as (
      select i.id, i.currency,
        i.amount_due_minor + coalesce((select sum(c.amount_due_minor) from invoices c where c.corrected_invoice_id = i.id and c.status = 'issued' and c.deleted_at is null), 0)
          - coalesce((select sum(p.settled_minor) from invoice_payments p where p.invoice_id = i.id), 0) as remaining
      from invoices i where i.kind = 'vat' and i.status = 'issued' and i.deleted_at is null)
    select currency, count(*)::int as n, coalesce(sum(remaining), 0)::bigint as total from due where remaining > 0
    group by currency order by currency <> 'PLN', currency`;
  const byCurrency: Receivables["byCurrency"] = rows.map((r: any) => ({ currency: r.currency as string, count: r.n as number, remainingMinor: Number(r.total) }));
  const pln = byCurrency.find((r) => r.currency === "PLN");
  return { count: pln?.count ?? 0, remainingMinor: pln?.remainingMinor ?? 0, byCurrency };
}

/** One entry with its category code, the amount allocated to invoices and the audit trail. */
export async function transactionDetail(db: Db, id: string) {
  const [row] = await db`
    select t.*, c.code as category_code,
      (select coalesce(sum(p.amount_minor), 0) from invoice_payments p where p.transaction_id = t.id) as allocated_minor
    from transactions t left join categories c on c.id = t.category_id where t.id = ${id}`;
  if (!row) throw fail("not_found", "Transaction not found", 404);
  const audit = await db`select action, before, after, at from transaction_audit where transaction_id = ${id} order by id`;
  return { ...toApiTransaction(row), audit };
}

/** Period totals compared with the previous period of the same length, plus open receivables. */
export async function summaryWithComparison(db: Db, period: Period, scope?: "personal" | "business") {
  const prev = previousPeriod(period);
  const [cur, before, receivables] = await Promise.all([periodSummary(db, period, scope), periodSummary(db, prev, scope), openReceivables(db)]);
  // Comparison and receivables are computed here so no client ever does money arithmetic.
  const byCategory = cur.byCategory.map((r) => {
    const p = before.byCategory.find((b) => b.direction === r.direction && b.categoryCode === r.categoryCode)?.amountMinor ?? 0;
    return { ...r, previousMinor: p, deltaMinor: r.amountMinor - p, deltaPercent: p === 0 ? null : Math.round(((r.amountMinor - p) / p) * 100) };
  });
  return {
    ...cur,
    scope: scope ?? null,
    previousFrom: prev.from,
    previousTo: prev.to,
    previousMonth: periodMonth(prev),
    byCategory,
    openReceivables: receivables,
  };
}
