import { commonResponses, commonSchemas, securitySchemes, type ModuleSpec, type PathItem, type Schema } from "./common.ts";
import { agents } from "./paths/agents.ts";
import { assistant } from "./paths/assistant.ts";
import { bank } from "./paths/bank.ts";
import { auth } from "./paths/auth.ts";
import { devices } from "./paths/devices.ts";
import { health } from "./paths/health.ts";
import { insights } from "./paths/insights.ts";
import { invoices } from "./paths/invoices.ts";
import { ledger } from "./paths/ledger.ts";
import { issued } from "./paths/issued.ts";
import { received } from "./paths/received.ts";
import { settings } from "./paths/settings.ts";

export const MODULES: ModuleSpec[] = [auth, ledger, bank, devices, invoices, received, issued, insights, assistant, agents, settings, health];

function merge<T>(target: Record<string, T>, source: Record<string, T>, what: string) {
  for (const [k, v] of Object.entries(source)) {
    if (k in target) throw new Error(`OpenAPI: duplicate ${what} ${k}`);
    target[k] = v;
  }
}

let cached: Record<string, unknown> | undefined;

/** The OpenAPI 3.1 document for /api/v1. Built once; duplicate paths or schema names throw at startup. */
export function openApiDocument(): Record<string, unknown> {
  if (cached) return cached;
  const paths: Record<string, PathItem> = {};
  const schemas: Record<string, Schema> = { ...commonSchemas };
  for (const m of MODULES) {
    merge(paths, m.paths, "path");
    merge(schemas, m.schemas ?? {}, "schema");
  }
  cached = {
    openapi: "3.1.0",
    info: {
      title: "InOut API",
      version: "1",
      description:
        "Personal and business ledger, sales invoicing with KSeF, received invoices and AI insights.\n\nMost endpoints need the owner session cookie from `POST /auth/login`. Errors share one shape: `{ error: { code, message, details? } }`. Money is always an integer in minor units.",
    },
    servers: [{ url: "/api/v1" }],
    security: [{ session: [] }],
    tags: MODULES.map((m) => m.tag),
    paths,
    components: { schemas, responses: commonResponses, securitySchemes },
  };
  return cached;
}
