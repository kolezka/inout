// Bank file import and the review queue. Nothing reaches the ledger until the owner confirms a row.
import type { Db } from "../../db.ts";
import type { Deps } from "../../context.ts";
import { ApiError, fail } from "../../../../../packages/contracts/src/index.ts";
import { BankParseError, parseBankFile, withExternalIds, type BankRow } from "../../../../../packages/domain/src/bank/index.ts";
import { toPlnMinor } from "../../../../../packages/domain/src/money.ts";
import { TIME_ZONE } from "../../../../../packages/domain/src/ledger.ts";
import { insertTransaction } from "../ledger/service.ts";
import { addPaymentIn } from "../invoices/service.ts";
import type { EventSource } from "../invoices/events.ts";

/** Days either side of the booking date that a ledger entry or a transfer leg may sit on. */
export const MATCH_WINDOW_DAYS = 3;

export function toApiAccount(r: any) {
  return { id: r.id, name: r.name, provider: r.provider, iban: r.iban, currency: r.currency, scope: r.scope, connectionId: r.connection_id ?? null, archivedAt: r.archived_at ? new Date(r.archived_at).toISOString() : null };
}

export async function listAccounts(db: Db) {
  return (await db`select * from bank_accounts where archived_at is null order by created_at`).map(toApiAccount);
}

export async function createAccount(db: Db, a: { name: string; provider: string; currency: string; scope: string; iban: string | null }) {
  const [r] = await db`insert into bank_accounts (name, provider, currency, scope, iban) values (${a.name}, ${a.provider}, ${a.currency}, ${a.scope}, ${a.iban}) returning *`;
  return toApiAccount(r);
}

const isoDay = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const direction = (signed: number) => (signed > 0 ? "income" : "expense");

/** Ledger entries a PLN amount on a day could duplicate: same direction and amount within the window. */
async function nearbyEntries(db: Db, plnMinor: number, day: string) {
  return db`
    select t.id from transactions t
    where t.voided_at is null and t.direction = ${direction(plnMinor)} and t.amount_minor = ${Math.abs(plnMinor)}
      and (t.occurred_at at time zone ${TIME_ZONE})::date between ${day}::date - ${MATCH_WINDOW_DAYS}::int and ${day}::date + ${MATCH_WINDOW_DAYS}::int
      and not exists (select 1 from bank_transactions b where b.transaction_id = t.id)
    limit 2`;
}

function parseFile(bytes: Uint8Array) {
  try {
    return parseBankFile(bytes);
  } catch (e) {
    if (e instanceof BankParseError) throw fail("bank_file_invalid", e.message, 400, { line: e.line });
    throw e;
  }
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

/** NBP rate per booking date, fetched once per date in a file. A failure is kept as the row's reason, never guessed. */
async function plnFor(deps: Pick<Deps, "fx">, rows: BankRow[]): Promise<Map<string, { pln: number; rate: string; table: string; date: string } | { reason: string }>> {
  const byDate = new Map<string, Promise<{ rate: string; tableNo: string; date: string } | { reason: string }>>();
  const out = new Map();
  for (const r of rows) {
    if (r.currency === "PLN") continue;
    const key = `${r.currency}:${r.bookedOn}`;
    if (!byDate.has(key)) {
      byDate.set(
        key,
        deps.fx
          ? deps.fx(r.currency, r.bookedOn).catch((e) => ({ reason: `Brak kursu NBP ${r.currency} przed ${r.bookedOn}: ${(e as Error).message}` }))
          : Promise.resolve({ reason: "Pobieranie kursów NBP jest wyłączone" }),
      );
    }
    const f = await byDate.get(key)!;
    out.set(r.externalId!, "reason" in f ? f : { pln: Math.sign(r.amountMinor) * toPlnMinor(Math.abs(r.amountMinor), f.rate), rate: f.rate, table: f.tableNo, date: f.date });
  }
  return out;
}

export async function importFile(deps: Deps, accountId: string, bytes: Uint8Array, dryRun: boolean) {
  const db = deps.db;
  const [acc] = await db`select * from bank_accounts where id = ${accountId} and archived_at is null`;
  if (!acc) throw fail("not_found", "Bank account not found", 404);
  const file = parseFile(bytes);
  const other = file.rows.find((r) => r.currency !== acc.currency);
  if (other) throw fail("currency_mismatch", `Line ${other.line} is in ${other.currency}; this account holds ${acc.currency}`, 400, { line: other.line, currency: other.currency });
  if (acc.iban && file.iban && file.iban.replace(/^PL(?=\d{26}$)/, "") !== acc.iban.replace(/^PL(?=\d{26}$)/, "")) {
    throw fail("account_mismatch", "The file is for a different account number", 400, { iban: file.iban });
  }
  const rows = withExternalIds(accountId, file.rows);
  const ids = rows.map((r) => r.externalId!);
  const known = new Set((await db`select external_id from bank_transactions where bank_account_id = ${accountId} and external_id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb))`).map((r: any) => r.external_id));
  const fresh = rows.filter((r) => !known.has(r.externalId));

  if (dryRun) {
    const preview = [];
    for (const r of rows) {
      const isNew = !known.has(r.externalId);
      // PLN rows only: a foreign row's PLN value needs the NBP rate, fetched on import.
      const likelyDuplicate = isNew && r.currency === "PLN" ? (await nearbyEntries(db, r.amountMinor, r.bookedOn)).length > 0 : false;
      preview.push({ line: r.line, bookedOn: r.bookedOn, amountMinor: r.amountMinor, currency: r.currency, counterparty: r.counterparty, title: r.title, state: isNew ? "new" : "already_imported", likelyDuplicate });
    }
    return { format: file.format, encoding: file.encoding, newCount: fresh.length, alreadyImported: rows.length - fresh.length, rows: preview };
  }

  const res = await storeRows(deps, accountId, fresh);
  return { format: file.format, encoding: file.encoding, imported: res.imported, alreadyImported: rows.length - res.imported, fxMissing: res.fxMissing };
}

/**
 * The shared tail of file import and bank sync: NBP conversion, then insert. Rows must carry external ids; a row whose
 * id is already stored for the account is skipped, so overlapping files or syncs add nothing twice.
 */
export async function storeRows(deps: Pick<Deps, "db" | "fx">, accountId: string, fresh: BankRow[]) {
  const db = deps.db;
  const pln = await plnFor(deps, fresh);
  let imported = 0;
  let fxMissing = 0;
  await db.begin(async (tx) => {
    for (const r of fresh) {
      const f = r.currency === "PLN" ? { pln: r.amountMinor, rate: null, table: null, date: null } : pln.get(r.externalId!)!;
      const ok = "pln" in f;
      const ins = await tx`
        insert into bank_transactions (bank_account_id, external_id, booked_on, amount_minor, currency, counterparty, title, raw, pln_minor, fx_rate, fx_table, fx_date, status_reason)
        values (${accountId}, ${r.externalId}, ${r.bookedOn}, ${r.amountMinor}, ${r.currency}, ${clip(r.counterparty, 200)}, ${clip(r.title, 500)}, ${r.raw},
                ${ok ? f.pln : null}, ${ok ? f.rate : null}, ${ok ? f.table : null}, ${ok ? f.date : null}, ${ok ? null : f.reason})
        on conflict (bank_account_id, external_id) do nothing
        returning id`;
      if (ins.length) {
        imported++;
        if (!ok) fxMissing++;
      }
    }
  });
  return { imported, fxMissing };
}

function toApiRow(r: any) {
  return {
    id: r.id,
    accountId: r.bank_account_id,
    accountName: r.account_name,
    bookedOn: isoDay(r.booked_on),
    amountMinor: Number(r.amount_minor),
    currency: r.currency,
    plnMinor: r.pln_minor == null ? null : Number(r.pln_minor),
    fx: r.fx_rate ? { rate: r.fx_rate, tableNo: r.fx_table, date: isoDay(r.fx_date) } : null,
    counterparty: r.counterparty,
    title: r.title,
    status: r.status,
    reason: r.status_reason,
    transactionId: r.transaction_id,
    version: r.version,
  };
}

/** Exact invoice number in a transfer title, not as part of a longer number. */
const mentions = (title: string, number: string) => {
  const i = title.toUpperCase().indexOf(number.toUpperCase());
  if (i < 0) return false;
  const edge = (ch: string | undefined) => ch === undefined || !/[0-9A-Za-z/]/.test(ch);
  return edge(title[i - 1]) && edge(title[i + number.length]);
};

export const REVIEW_LIMIT = 500;

/** Open rows with at most one proposal each: an invoice payment, a transfer pair or a ledger match. Proposals only. */
export async function reviewQueue(db: Db) {
  const rows = await db`
    select b.*, a.name as account_name, a.scope as account_scope,
      (select coalesce(json_agg(x.id), '[]') from (
        select t.id from transactions t
        where b.pln_minor is not null and t.voided_at is null
          and t.direction = case when b.pln_minor > 0 then 'income' else 'expense' end and t.amount_minor = abs(b.pln_minor)
          and (t.occurred_at at time zone ${TIME_ZONE})::date between b.booked_on - ${MATCH_WINDOW_DAYS}::int and b.booked_on + ${MATCH_WINDOW_DAYS}::int
          and not exists (select 1 from bank_transactions o where o.transaction_id = t.id)
        limit 2) x) as match_ids,
      (select coalesce(json_agg(x.id), '[]') from (
        select o.id from bank_transactions o
        where b.pln_minor is not null and o.status = 'new' and o.bank_account_id <> b.bank_account_id and o.pln_minor = -b.pln_minor
          and o.booked_on between b.booked_on - ${MATCH_WINDOW_DAYS}::int and b.booked_on + ${MATCH_WINDOW_DAYS}::int
        limit 2) x) as transfer_ids,
      (select t.category_id from bank_transactions p join transactions t on t.id = p.transaction_id
        where p.status = 'created' and t.category_id is not null
          and coalesce(nullif(p.counterparty, ''), p.title) = coalesce(nullif(b.counterparty, ''), b.title)
        order by p.imported_at desc, t.created_at desc limit 1) as last_category_id
    from bank_transactions b join bank_accounts a on a.id = b.bank_account_id
    where b.status = 'new'
    order by b.booked_on desc, b.imported_at desc, b.id
    limit ${REVIEW_LIMIT + 1}`;
  const open = await db`
    select i.id, i.number, i.currency,
      i.amount_due_minor + coalesce((select sum(c.amount_due_minor) from invoices c where c.corrected_invoice_id = i.id and c.status = 'issued' and c.deleted_at is null), 0)
        - coalesce((select sum(p.settled_minor) from invoice_payments p where p.invoice_id = i.id), 0) as remaining
    from invoices i where i.kind = 'vat' and i.status = 'issued' and i.number is not null and i.deleted_at is null`;
  const invoices = (open as any[]).map((i: any) => ({ id: i.id as string, number: i.number as string, currency: i.currency as string, remaining: Number(i.remaining) })).filter((i: { remaining: number }) => i.remaining > 0);
  const txIds = rows.flatMap((r: any) => (r.match_ids.length === 1 ? r.match_ids : []));
  const txs = new Map<string, any>((txIds.length ? await db`select id, occurred_at, description, source, merchant from transactions where id in (select jsonb_array_elements_text(${JSON.stringify(txIds)}::text::jsonb)::uuid)` : []).map((t: any) => [t.id, t]));

  const out = rows.slice(0, REVIEW_LIMIT).map((r: any) => {
    const amount = Number(r.amount_minor);
    let proposal: any = null;
    const inv = amount > 0 && r.pln_minor != null ? invoices.filter((i) => i.currency === r.currency && amount <= i.remaining && mentions(r.title, i.number)) : [];
    if (inv.length === 1) proposal = { kind: "invoice", invoiceId: inv[0]!.id, number: inv[0]!.number, remainingMinor: inv[0]!.remaining };
    else if (r.transfer_ids.length === 1) proposal = { kind: "transfer", peerId: r.transfer_ids[0] };
    else if (r.match_ids.length === 1) {
      const t = txs.get(r.match_ids[0])!;
      proposal = { kind: "match", transactionId: t.id, occurredAt: new Date(t.occurred_at).toISOString(), description: t.description, source: t.source };
    }
    return { ...toApiRow(r), proposal, defaults: { categoryId: r.last_category_id ?? null, scope: r.account_scope } };
  });
  return { rows: out, truncated: rows.length > REVIEW_LIMIT };
}

export async function reviewCount(db: Db): Promise<number> {
  const [r] = await db`select count(*)::int as n from bank_transactions where status = 'new'`;
  return r.n;
}

/** Locks an open row at the version the owner saw; a second confirm of the same row gets 409, not a second entry. */
async function lockOpen(tx: Db, id: string, version: number) {
  const [row] = await tx`select b.*, a.scope as account_scope from bank_transactions b join bank_accounts a on a.id = b.bank_account_id where b.id = ${id} for update of b`;
  if (!row) throw fail("not_found", "Bank transaction not found", 404);
  if (row.status !== "new") throw fail("bank_row_closed", "This bank transaction was already handled", 409, { status: row.status });
  if (row.version !== version) throw fail("conflict", "This bank transaction was changed elsewhere, reload", 409, { currentVersion: row.version });
  return row;
}

async function close(tx: Db, id: string, status: string, transactionId: string | null, peerId: string | null = null) {
  const [r] = await tx`
    update bank_transactions set status = ${status}, transaction_id = ${transactionId}, transfer_peer_id = ${peerId}, version = version + 1
    where id = ${id} returning *`;
  return toApiRow(r);
}

/** Fetches a missing NBP rate before booking; 503 fx_unavailable when NBP still has none. */
async function ensurePln(deps: Deps, id: string) {
  const [r] = await deps.db`select currency, booked_on, amount_minor, pln_minor from bank_transactions where id = ${id}`;
  if (!r) throw fail("not_found", "Bank transaction not found", 404);
  if (r.pln_minor != null) return;
  if (!deps.fx) throw fail("fx_unavailable", "Exchange rates are not configured", 503);
  const day = isoDay(r.booked_on);
  const f = await deps.fx(r.currency, day);
  const amount = Number(r.amount_minor);
  const pln = Math.sign(amount) * toPlnMinor(Math.abs(amount), f.rate);
  await deps.db`
    update bank_transactions set pln_minor = ${pln}, fx_rate = ${f.rate}, fx_table = ${f.tableNo}, fx_date = ${f.date}, status_reason = null
    where id = ${id} and pln_minor is null`;
}

const entryDate = (bookedOn: unknown) => new Date(`${isoDay(bookedOn)}T12:00:00.000Z`);

export async function matchRow(deps: Deps, id: string, version: number, transactionId: string) {
  await ensurePln(deps, id);
  return deps.db.begin(async (tx: any) => {
    const row = await lockOpen(tx, id, version);
    const [t] = await tx`select id, direction, amount_minor, voided_at, (occurred_at at time zone ${TIME_ZONE})::date as day from transactions where id = ${transactionId} for update`;
    if (!t) throw fail("not_found", "Transaction not found", 404);
    const pln = Number(row.pln_minor);
    const days = Math.abs((Date.parse(isoDay(t.day)) - Date.parse(isoDay(row.booked_on))) / 864e5);
    if (t.voided_at || t.direction !== direction(pln) || Number(t.amount_minor) !== Math.abs(pln) || days > MATCH_WINDOW_DAYS) {
      throw fail("match_mismatch", `The entry must have the same direction and PLN amount and be within ${MATCH_WINDOW_DAYS} days`, 409);
    }
    try {
      return await close(tx, id, "matched", t.id);
    } catch (e: any) {
      if (e?.errno === "23505") throw fail("conflict", "This entry is already matched to another bank transaction", 409);
      throw e;
    }
  });
}

export async function createFromRow(deps: Deps, id: string, version: number, o: { categoryId?: string; scope?: "personal" | "business"; description?: string }) {
  await ensurePln(deps, id);
  return deps.db.begin(async (tx: any) => {
    const row = await lockOpen(tx, id, version);
    const pln = Number(row.pln_minor);
    const t = await insertTransaction(tx, {
      direction: direction(pln),
      amountMinor: Math.abs(pln),
      currency: "PLN",
      occurredAt: entryDate(row.booked_on),
      categoryId: o.categoryId,
      scope: o.scope ?? row.account_scope,
      description: clip(o.description ?? row.title, 500),
      merchant: row.counterparty ? clip(row.counterparty, 200) : undefined,
      source: "bank",
    });
    return close(tx, id, "created", t.id);
  });
}

export async function markTransfer(db: Db, id: string, version: number, peerId: string | null) {
  return db.begin(async (tx: any) => {
    const row = await lockOpen(tx, id, version);
    if (!peerId) return close(tx, id, "transfer", null);
    if (peerId === id) throw fail("validation_failed", "A transfer needs two different rows", 400, { field: "peerId" });
    const [peer] = await tx`select * from bank_transactions where id = ${peerId} for update`;
    if (!peer) throw fail("not_found", "Bank transaction not found", 404);
    if (peer.status !== "new") throw fail("bank_row_closed", "The other side was already handled", 409, { status: peer.status });
    if (peer.bank_account_id === row.bank_account_id || Math.sign(Number(peer.amount_minor)) === Math.sign(Number(row.amount_minor))) {
      throw fail("validation_failed", "The other side must be on another own account and go the opposite way", 400, { field: "peerId" });
    }
    await tx`update bank_transactions set status = 'transfer', transfer_peer_id = ${id}, version = version + 1 where id = ${peerId}`;
    return close(tx, id, "transfer", null, peerId);
  });
}

export async function ignoreRow(db: Db, id: string, version: number) {
  return db.begin(async (tx: any) => {
    await lockOpen(tx, id, version);
    return close(tx, id, "ignored", null);
  });
}

/** Settles an invoice from an incoming row through the existing payments path, in the row's transaction. */
export async function settleFromRow(deps: Deps, id: string, version: number, invoiceId: string, source: EventSource) {
  await ensurePln(deps, id);
  return deps.db.begin(async (tx: any) => {
    const row = await lockOpen(tx, id, version);
    const amount = Number(row.amount_minor);
    if (amount <= 0) throw fail("validation_failed", "Only incoming money can settle an invoice", 400);
    const [inv] = await tx`select currency from invoices where id = ${invoiceId}`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    if (inv.currency !== "PLN" && inv.currency !== row.currency) {
      throw fail("validation_failed", `A ${inv.currency} invoice is settled from a ${inv.currency} account`, 400, { field: "invoiceId" });
    }
    const pay = await addPaymentIn(
      tx,
      invoiceId,
      {
        newTransaction: { amountMinor: Number(row.pln_minor), occurredAt: entryDate(row.booked_on), description: clip(row.title, 500) },
        settledMinor: inv.currency === "PLN" ? undefined : amount,
      },
      source,
      "bank",
    );
    const closed = await close(tx, id, "created", pay.transactionId);
    return { ...closed, paymentId: pay.paymentId, settlement: pay.settlement };
  });
}

/** Runs each item on its own, so one stale row does not undo the others. */
export async function eachItem<T>(items: T[], f: (item: T) => Promise<unknown>) {
  const results = [];
  for (const it of items) {
    try {
      await f(it);
      results.push({ id: (it as any).id, ok: true });
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      results.push({ id: (it as any).id, ok: false, error: e.code, message: e.message });
    }
  }
  return results;
}
