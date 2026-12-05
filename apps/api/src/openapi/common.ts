// Building blocks for the hand-written OpenAPI 3.1 document. Plain objects, no schema library.
import { ERROR_CODES } from "../../../../packages/contracts/src/index.ts";
import { DIRECTIONS, SCOPES } from "../../../../packages/domain/src/ledger.ts";

export type Schema = Record<string, unknown>;
export type Operation = Record<string, unknown>;
export type PathItem = Partial<Record<"get" | "post" | "put" | "patch" | "delete", Operation>>;

/** One API module: its tag, its paths (relative to the server URL /api/v1) and the schemas it owns. */
export interface ModuleSpec {
  tag: { name: string; description: string };
  paths: Record<string, PathItem>;
  schemas?: Record<string, Schema>;
}

export const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
export const arrayOf = (items: Schema): Schema => ({ type: "array", items });
export const nullable = (s: Schema): Schema => ({ anyOf: [s, { type: "null" }] });

/** Object schema; every listed property is required unless named in `optional`. */
export function object(properties: Record<string, Schema>, optional: string[] = []): Schema {
  const required = Object.keys(properties).filter((k) => !optional.includes(k));
  return { type: "object", properties, ...(required.length ? { required } : {}) };
}

export const jsonBody = (schema: Schema, description?: string) => ({
  required: true,
  ...(description ? { description } : {}),
  content: { "application/json": { schema } },
});

export const jsonResponse = (schema: Schema, description = "OK") => ({ description, content: { "application/json": { schema } } });
export const noContent = { description: "No content" };

export type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 503;

/** References to the shared error responses, e.g. `...errors(400, 404)`. */
export const errors = (...statuses: ErrorStatus[]) => Object.fromEntries(statuses.map((s) => [String(s), { $ref: `#/components/responses/Error${s}` }]));

export const pathId = (name = "id", description?: string) => ({ name, in: "path", required: true, ...(description ? { description } : {}), schema: ref("Uuid") });
export const query = (name: string, schema: Schema, description?: string) => ({ name, in: "query", required: false, ...(description ? { description } : {}), schema });

/** Operations reachable without a session cookie. */
export const PUBLIC: Operation = { security: [] };

export const commonSchemas: Record<string, Schema> = {
  Uuid: { type: "string", format: "uuid" },
  Instant: { type: "string", format: "date-time", description: "ISO 8601 instant with an explicit offset, e.g. 2026-12-04T18:30:00+01:00" },
  Date: { type: "string", format: "date", description: "YYYY-MM-DD" },
  Month: { type: "string", pattern: "^\\d{4}-\\d{2}$", description: "YYYY-MM" },
  AmountMinor: { type: "integer", description: "Amount in minor units (grosze for PLN). Never a float." },
  Direction: { type: "string", enum: [...DIRECTIONS] },
  Scope: { type: "string", enum: [...SCOPES] },
  ErrorCode: { type: "string", enum: [...ERROR_CODES] },
  Error: object({
    error: object(
      {
        code: ref("ErrorCode"),
        message: { type: "string" },
        details: { type: "object", additionalProperties: true, description: "Usually `{ field }` naming the rejected input." },
      },
      ["details"],
    ),
  }),
  Ok: object({ ok: { type: "boolean", const: true } }),
};

const errorDescriptions: Record<ErrorStatus, string> = {
  400: "Validation failed (`validation_failed`, `invalid_amount`, `unsupported_currency`, ...)",
  401: "No valid session or device credential (`unauthorized`, `invalid_credentials`)",
  403: "Cross-origin mutation rejected (`csrf_failed`) or `forbidden`",
  404: "Resource not found (`not_found`)",
  409: "Conflict: stale version, duplicate, frozen invoice or idempotency clash",
  413: "Body too large",
  422: "Request understood but cannot be processed in the current state",
  429: "Rate limited (`rate_limited`, `ai_limit`)",
  503: "Feature disabled or dependency unavailable (`ai_disabled`, `ai_unavailable`)",
};

export const commonResponses = Object.fromEntries(
  Object.entries(errorDescriptions).map(([s, description]) => [`Error${s}`, jsonResponse(ref("Error"), description)]),
);

export const securitySchemes = {
  session: {
    type: "apiKey",
    in: "cookie",
    name: "__Host-inout_session",
    description:
      "Owner session set by `POST /auth/login`. Named `inout_session` when served over plain HTTP. Mutations (anything but GET/HEAD/OPTIONS) also require an `Origin` header matching the app origin; the browser sends it automatically.",
  },
  device: {
    type: "http",
    scheme: "bearer",
    bearerFormat: "dev_…",
    description: "Device credential created in Devices. It can only create entries through `POST /shortcuts/transactions`.",
  },
  agent: {
    type: "http",
    scheme: "bearer",
    bearerFormat: "agt_…",
    description: "Agent token created in Settings. It can only call the read-only MCP endpoint `POST /mcp`.",
  },
};
