// Request validation and stable error codes shared by API and web.
import { DIRECTIONS, SCOPES, type Direction, type Scope } from "../../domain/src/ledger.ts";
import { assertAmountMinor, assertCurrency, MoneyError, parseAmountToMinor } from "../../domain/src/money.ts";

export const ERROR_CODES = [
  "unauthorized",
  "forbidden",
  "csrf_failed",
  "rate_limited",
  "invalid_credentials",
  "validation_failed",
  "unsupported_currency",
  "invalid_amount",
  "not_found",
  "conflict",
  "idempotency_conflict",
  "invoice_frozen",
  "invoice_type_unsupported",
  "ksef_original_not_accepted",
  "ksef_in_flight",
  "invoice_has_corrections",
  "invoice_deleted",
  "over_allocation",
  "linked_to_invoice",
  "ai_disabled",
  "ai_unavailable",
  "fx_unavailable",
  "bank_file_invalid",
  "currency_mismatch",
  "account_mismatch",
  "bank_row_closed",
  "bank_sync_not_configured",
  "bank_state_invalid",
  "bank_auth_failed",
  "bank_reconnect_needed",
  "bank_provider_error",
  "match_mismatch",
  "ai_limit",
  "internal",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: ErrorCode,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const fail = (code: ErrorCode, message: string, status = 400, details?: Record<string, unknown>) => new ApiError(status, code, message, details);

type Obj = Record<string, unknown>;

export function obj(v: unknown): Obj {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw fail("validation_failed", "Body must be a JSON object");
  return v as Obj;
}

export function str(o: Obj, k: string, opts: { max: number; optional?: boolean; min?: number }): string | undefined {
  const v = o[k];
  if (v === undefined || v === null || v === "") {
    if (opts.optional) return undefined;
    throw fail("validation_failed", `${k} is required`, 400, { field: k });
  }
  if (typeof v !== "string") throw fail("validation_failed", `${k} must be a string`, 400, { field: k });
  const t = v.trim();
  if (t.length > opts.max || t.length < (opts.min ?? 0)) throw fail("validation_failed", `${k} has invalid length`, 400, { field: k });
  return t;
}

export function oneOf<T extends string>(o: Obj, k: string, values: readonly T[], dflt?: T): T {
  const v = o[k] ?? dflt;
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) throw fail("validation_failed", `${k} must be one of ${values.join(", ")}`, 400, { field: k });
  return v as T;
}

export function amount(o: Obj, k = "amountMinor"): number {
  try {
    return assertAmountMinor(o[k]);
  } catch (e) {
    if (e instanceof MoneyError) throw fail("invalid_amount", e.message, 400, { field: k });
    throw e;
  }
}

export function currency(o: Obj, k = "currency") {
  try {
    return assertCurrency(o[k] ?? "PLN");
  } catch (e) {
    if (e instanceof MoneyError) throw fail("unsupported_currency", e.message, 400, { field: k });
    throw e;
  }
}

export function instant(o: Obj, k: string, optional = false): Date | undefined {
  const v = o[k];
  if (v === undefined || v === null || v === "") {
    if (optional) return undefined;
    throw fail("validation_failed", `${k} is required`, 400, { field: k });
  }
  // Require an explicit offset so a bare local time is never silently treated as UTC.
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/.test(v)) {
    throw fail("validation_failed", `${k} must be an ISO 8601 instant with offset`, 400, { field: k });
  }
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw fail("validation_failed", `${k} is not a valid date`, 400, { field: k });
  const y = d.getUTCFullYear();
  if (y < 2000 || y > 2100) throw fail("validation_failed", `${k} is out of range`, 400, { field: k });
  return d;
}

export function uuid(v: unknown, field: string): string {
  if (typeof v !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) {
    throw fail("validation_failed", `${field} must be a UUID`, 400, { field });
  }
  return v.toLowerCase();
}

export interface TransactionInput {
  direction: Direction;
  amountMinor: number;
  currency: "PLN";
  occurredAt: Date;
  categoryId?: string;
  scope: Scope;
  description: string;
  merchant?: string;
}

export function parseTransactionInput(body: unknown): TransactionInput {
  const o = obj(body);
  return {
    direction: oneOf(o, "direction", DIRECTIONS),
    amountMinor: amount(o),
    currency: currency(o),
    occurredAt: instant(o, "occurredAt")!,
    categoryId: o.categoryId ? uuid(o.categoryId, "categoryId") : undefined,
    scope: oneOf(o, "scope", SCOPES, "personal"),
    description: str(o, "description", { max: 500, optional: true }) ?? "",
    merchant: str(o, "merchant", { max: 200, optional: true }),
  };
}

export interface ShortcutInput {
  /** A UUID sent by the phone (used as is), or text the server hashes into one. */
  eventKey: string;
  direction: Direction;
  amountMinor: number;
  currency: "PLN";
  occurredAt: Date;
  merchant?: string;
  cardAlias?: string;
}

/**
 * Wallet sends the amount as display text ("23,50 zł", "PLN 23.50"). Shortcuts cannot do exact
 * maths on it, so the server takes it as is and parses it in major units.
 */
export function shortcutAmount(o: Obj): number {
  if (o.amountMinor !== undefined && o.amountMinor !== null && o.amountMinor !== "") return amount(o);
  const v = o.amount;
  if (typeof v !== "string" && typeof v !== "number") throw fail("invalid_amount", "amountMinor or amount is required", 400, { field: "amount" });
  const text = String(v).replace(/[^\d.,-]/g, "");
  try {
    return parseAmountToMinor(text.replace(/^-/, ""));
  } catch (e) {
    if (e instanceof MoneyError) throw fail("invalid_amount", `Invalid amount: ${String(v)}`, 400, { field: "amount" });
    throw e;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseShortcutInput(body: unknown): ShortcutInput {
  const o = obj(body);
  const amountMinor = shortcutAmount(o);
  const occurredAt = instant(o, "occurredAt")!;
  const merchant = str(o, "merchant", { max: 200, optional: true });
  const cardAlias = str(o, "cardAlias", { max: 60, optional: true });
  const direction = oneOf(o, "direction", DIRECTIONS, "expense");
  // eventKey is what the server hashes into the uuid dedup key. Without an id from the phone it is the
  // payment itself: a retry sends the same values and deduplicates, but two identical purchases in the
  // same second merge into one entry.
  let eventKey: string;
  const raw = o.eventId;
  if (raw === undefined || raw === null || raw === "") {
    const second = new Date(Math.floor(occurredAt.getTime() / 1000) * 1000).toISOString();
    eventKey = JSON.stringify(["derived", direction, amountMinor, second, merchant ?? null, cardAlias ?? null]);
  } else if (typeof raw === "string" && UUID_RE.test(raw)) {
    eventKey = raw.toLowerCase();
  } else if (typeof raw === "string" && raw.trim().length >= 8 && raw.trim().length <= 100) {
    eventKey = `id:${raw.trim()}`;
  } else {
    throw fail("validation_failed", "eventId must be a UUID or 8 to 100 characters", 400, { field: "eventId" });
  }
  return { eventKey, direction, amountMinor, currency: currency(o), occurredAt, merchant, cardAlias };
}
