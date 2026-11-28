// Request validation and stable error codes shared by API and web.
import { DIRECTIONS, SCOPES, type Direction, type Scope } from "../../domain/src/ledger.ts";
import { assertAmountMinor, assertCurrency, MoneyError } from "../../domain/src/money.ts";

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
  "over_allocation",
  "linked_to_invoice",
  "ai_disabled",
  "ai_unavailable",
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
  eventId: string;
  direction: Direction;
  amountMinor: number;
  currency: "PLN";
  occurredAt: Date;
  merchant?: string;
  cardAlias?: string;
}

export function parseShortcutInput(body: unknown): ShortcutInput {
  const o = obj(body);
  return {
    eventId: uuid(o.eventId, "eventId"),
    direction: oneOf(o, "direction", DIRECTIONS),
    amountMinor: amount(o),
    currency: currency(o),
    occurredAt: instant(o, "occurredAt")!,
    merchant: str(o, "merchant", { max: 200, optional: true }),
    cardAlias: str(o, "cardAlias", { max: 60, optional: true }),
  };
}
