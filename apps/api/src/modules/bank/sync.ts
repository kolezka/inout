// Enable Banking connections and sync. Synced rows go through storeRows, the same path as a file import, so dedup,
// NBP conversion and the review queue behave the same. Design: docs/design/bank-import.md, Phase B.
import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../../db.ts";
import type { Deps } from "../../context.ts";
import { fail } from "../../../../../packages/contracts/src/index.ts";
import { BankParseError, withExternalIds } from "../../../../../packages/domain/src/bank/index.ts";
import { mapEbTransactions, type EbTransaction } from "../../../../../packages/domain/src/bank/enable-banking.ts";
import { EnableBankingError, type EnableBankingApi } from "./enable-banking.ts";
import { storeRows } from "./service.ts";

export type SyncDeps = Pick<Deps, "db" | "fx"> & { bankApi: EnableBankingApi };

const STATE_TTL_MS = 30 * 60_000;
const MAX_CONSENT_S = 180 * 86400;
const FIRST_SYNC_DAYS = 90;
const OVERLAP_DAYS = 5;
const MAX_PAGES = 200;
export const SYNC_EVERY_MS = 6 * 3600_000;
const RECONNECT_CODES = new Set(["EXPIRED_SESSION", "REVOKED_SESSION", "CLOSED_SESSION"]);

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
const day = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: string, n: number) => day(new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000));
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

function api(deps: Pick<Deps, "bankApi">): EnableBankingApi {
  if (!deps.bankApi) throw fail("bank_sync_not_configured", "Bank sync is not configured: set ENABLE_BANKING_APP_ID and the private key", 503);
  return deps.bankApi;
}

function providerError(e: unknown) {
  const msg = e instanceof EnableBankingError ? `${e.code ?? `HTTP ${e.status}`}: ${e.message}` : (e as Error)?.message ?? String(e);
  return fail("bank_provider_error", clip(`Enable Banking: ${msg}`, 300), 503);
}

function toApiConnection(r: any, accounts: any[]) {
  return {
    id: r.id,
    aspspName: r.aspsp_name,
    aspspCountry: r.aspsp_country,
    psuType: r.psu_type,
    status: r.status,
    validUntil: iso(r.valid_until),
    lastSyncAt: iso(r.last_sync_at),
    lastSyncError: r.last_sync_error ?? null,
    accounts: accounts.filter((a) => a.connection_id === r.id).map((a) => ({ id: a.id, name: a.name, currency: a.currency, syncedThrough: a.synced_through ? day(new Date(a.synced_through)) : null })),
  };
}

async function connectionView(db: Db, id: string) {
  const [r] = await db`select * from bank_connections where id = ${id}`;
  if (!r) throw fail("not_found", "Bank connection not found", 404);
  return toApiConnection(r, await db`select * from bank_accounts where connection_id = ${id} and archived_at is null order by name`);
}

export async function listConnections(deps: Deps, now: Date) {
  const rows = await deps.db`
    select * from bank_connections
    where status in ('active', 'reconnect_needed') or (status = 'pending' and state_expires_at > ${now})
    order by created_at`;
  const accounts = await deps.db`select * from bank_accounts where connection_id is not null and archived_at is null order by name`;
  return { configured: !!deps.bankApi, connections: rows.map((r: any) => toApiConnection(r, accounts)) };
}

export async function listAspsps(deps: Deps, country: string) {
  const eb = api(deps);
  try {
    return (await eb.aspsps(country)).map((a) => ({ name: a.name, country: a.country, psuTypes: a.psu_types ?? [], maximumConsentValidity: a.maximum_consent_validity ?? null, beta: !!a.beta }));
  } catch (e) {
    throw providerError(e);
  }
}

/** Stores a pending connection keyed by a hash of a fresh state and returns the bank's consent URL. */
export async function startConnection(deps: Deps, o: { aspspName: string; aspspCountry: string; psuType: "personal" | "business" }, now: Date) {
  const eb = api(deps);
  let aspsp;
  try {
    aspsp = (await eb.aspsps(o.aspspCountry)).find((a) => a.name === o.aspspName && a.country === o.aspspCountry);
  } catch (e) {
    throw providerError(e);
  }
  if (!aspsp) throw fail("validation_failed", "Enable Banking does not list this bank", 400, { field: "aspspName" });
  if (aspsp.psu_types?.length && !aspsp.psu_types.includes(o.psuType)) throw fail("validation_failed", `This bank does not support ${o.psuType} access`, 400, { field: "psuType" });
  const consentS = Math.min(aspsp.maximum_consent_validity ?? MAX_CONSENT_S, MAX_CONSENT_S);
  const state = randomBytes(32).toString("base64url");
  const [row] = await deps.db`
    insert into bank_connections (aspsp_name, aspsp_country, psu_type, state_hash, state_expires_at)
    values (${aspsp.name}, ${aspsp.country}, ${o.psuType}, ${sha256(state)}, ${new Date(now.getTime() + STATE_TTL_MS)})
    returning id`;
  try {
    const { url } = await eb.startAuth({
      access: { valid_until: new Date(now.getTime() + consentS * 1000).toISOString() },
      aspsp: { name: aspsp.name, country: aspsp.country },
      state,
      redirect_url: `${deps.config.publicOrigin}/bank/callback`,
      psu_type: o.psuType,
    });
    return { id: row.id as string, url };
  } catch (e) {
    await deps.db`update bank_connections set status = 'failed', state_hash = null, last_sync_error = ${clip(String((e as Error)?.message ?? e), 500)} where id = ${row.id}`;
    throw providerError(e);
  }
}

const PROVIDERS: [RegExp, string][] = [
  [/revolut/i, "revolut"],
  [/wise/i, "wise"],
  [/millennium/i, "millennium"],
];

/**
 * The browser's return from the bank. The state is consumed before anything else, so an unknown, expired or replayed
 * state never reaches Enable Banking.
 */
export async function finishConnection(deps: Deps, o: { state: string; code: string | null; error: string | null; errorDescription: string | null }, now: Date) {
  const eb = api(deps);
  const [conn] = await deps.db`
    update bank_connections set status = 'failed', state_hash = null, state_expires_at = null
    where state_hash = ${sha256(o.state)} and status = 'pending' and state_expires_at > ${now}
    returning *`;
  if (!conn) throw fail("bank_state_invalid", "This bank link is unknown, expired or already used; start again", 400);
  if (o.error || !o.code) {
    const why = clip(o.errorDescription || o.error || "No authorization code", 300);
    await deps.db`update bank_connections set last_sync_error = ${why} where id = ${conn.id}`;
    throw fail("bank_auth_failed", `The bank did not grant access: ${why}`, 400);
  }
  let session;
  try {
    session = await eb.createSession(o.code);
  } catch (e) {
    await deps.db`update bank_connections set last_sync_error = ${clip(String((e as Error)?.message ?? e), 500)} where id = ${conn.id}`;
    throw providerError(e);
  }
  const provider = PROVIDERS.find(([re]) => re.test(conn.aspsp_name))?.[1] ?? "other";
  const scope = conn.psu_type === "business" ? "business" : "personal";
  await deps.db.begin(async (tx) => {
    await tx`
      update bank_connections set status = 'active', session_id = ${session.session_id}, valid_until = ${new Date(session.access.valid_until)}, last_sync_error = null
      where id = ${conn.id}`;
    for (const a of session.accounts) {
      const iban = a.account_id?.iban?.replace(/\s/g, "").toUpperCase() || null;
      const validIban = iban && /^[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}$/.test(iban) ? iban : null;
      let [hit] = await tx`select id from bank_accounts where identification_hash = ${a.identification_hash}`;
      if (!hit && validIban) {
        [hit] = await tx`
          select id from bank_accounts
          where iban = ${validIban} and currency = ${a.currency} and identification_hash is null and archived_at is null
          order by created_at limit 1`;
      }
      if (hit) {
        await tx`
          update bank_accounts set connection_id = ${conn.id}, provider_account_uid = ${a.uid ?? null}, identification_hash = ${a.identification_hash}, archived_at = null
          where id = ${hit.id}`;
      } else {
        const name = clip([conn.aspsp_name, a.currency, a.name].filter(Boolean).join(" "), 80);
        await tx`
          insert into bank_accounts (name, provider, currency, scope, iban, connection_id, provider_account_uid, identification_hash)
          values (${name}, ${provider}, ${a.currency}, ${scope}, ${validIban}, ${conn.id}, ${a.uid ?? null}, ${a.identification_hash})`;
      }
    }
    // A reconnect moves the accounts to the new connection; the lapsed one has nothing left to show.
    await tx`
      delete from bank_connections c
      where c.id <> ${conn.id} and c.status = 'reconnect_needed'
        and not exists (select 1 from bank_accounts a where a.connection_id = c.id)`;
  });
  return connectionView(deps.db, conn.id);
}

async function needReconnect(db: Db, id: string, why: string) {
  await db`update bank_connections set status = 'reconnect_needed', last_sync_error = ${clip(why, 500)} where id = ${id}`;
  return fail("bank_reconnect_needed", `Bank consent has lapsed; connect the bank again (${clip(why, 200)})`, 409);
}

async function fetchBooked(eb: EnableBankingApi, uid: string, dateFrom: string, dateTo: string) {
  const all: EbTransaction[] = [];
  let key: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) throw new Error(`more than ${MAX_PAGES} pages of transactions`);
    const res = await eb.transactions(uid, { dateFrom, dateTo, continuationKey: key });
    all.push(...(res.transactions ?? []));
    key = res.continuation_key ?? undefined;
    if (!key) return all;
  }
}

export async function syncConnection(deps: Pick<Deps, "db" | "fx" | "bankApi">, id: string, now: Date) {
  const eb = api(deps);
  const db = deps.db;
  const [conn] = await db`select * from bank_connections where id = ${id}`;
  if (!conn || conn.status === "failed") throw fail("not_found", "Bank connection not found", 404);
  if (conn.status === "pending") throw fail("conflict", "The bank has not been connected yet", 409);
  if (conn.status === "reconnect_needed") throw fail("bank_reconnect_needed", "Bank consent has lapsed; connect the bank again", 409);
  if (new Date(conn.valid_until) <= now) throw await needReconnect(db, id, `Consent ended ${iso(conn.valid_until)}`);

  const today = day(now);
  const accounts = await db`select * from bank_accounts where connection_id = ${id} and provider_account_uid is not null and archived_at is null order by name`;
  const results = [];
  for (const acc of accounts) {
    const from = acc.synced_through ? addDays(day(new Date(acc.synced_through)), -OVERLAP_DAYS) : addDays(today, -FIRST_SYNC_DAYS);
    let list: EbTransaction[];
    try {
      list = await fetchBooked(eb, acc.provider_account_uid, from < today ? from : today, today);
    } catch (e) {
      if (e instanceof EnableBankingError && e.code && RECONNECT_CODES.has(e.code)) throw await needReconnect(db, id, `${e.code}: ${e.message}`);
      await db`update bank_connections set last_sync_error = ${clip(String((e as Error)?.message ?? e), 500)} where id = ${id}`;
      throw providerError(e);
    }
    let rows;
    try {
      rows = withExternalIds(acc.id, mapEbTransactions(list));
    } catch (e) {
      if (e instanceof BankParseError) throw providerError(new Error(`transaction ${e.line}: ${e.message}`));
      throw e;
    }
    const res = await storeRows(deps, acc.id, rows);
    await db`update bank_accounts set synced_through = ${today} where id = ${acc.id}`;
    results.push({ accountId: acc.id as string, name: acc.name as string, imported: res.imported, alreadyImported: rows.length - res.imported, fxMissing: res.fxMissing });
  }
  await db`update bank_connections set last_sync_at = ${now}, last_sync_error = null where id = ${id}`;
  return { connection: await connectionView(db, id), accounts: results };
}

/** For the worker: every active connection not synced in the last SYNC_EVERY_MS. One failure does not stop the rest. */
export async function syncDue(deps: SyncDeps, now: Date): Promise<{ connectionId: string; ok: boolean; error?: string }[]> {
  const due = await deps.db`
    select id from bank_connections
    where status = 'active' and (last_sync_at is null or last_sync_at <= ${new Date(now.getTime() - SYNC_EVERY_MS)})
    order by last_sync_at nulls first`;
  const out = [];
  for (const { id } of due) {
    try {
      await syncConnection(deps, id, now);
      out.push({ connectionId: id as string, ok: true });
    } catch (e) {
      out.push({ connectionId: id as string, ok: false, error: (e as any)?.code ?? "internal" });
    }
  }
  return out;
}
