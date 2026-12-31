import { PUBLIC, arrayOf, jsonResponse, nullable, object, ref, type ModuleSpec } from "../common.ts";

const signals = object({
  ok: { type: "boolean" },
  problems: arrayOf({ type: "string", enum: ["backup_stale", "jobs_delayed", "jobs_held", "jobs_failed", "jobs_stuck", "ksef_buyer_tax_blocked", "ksef_seller_blocked", "ksef_needs_reconciliation"] }),
  backup: object({ lastAt: nullable(ref("Instant")), lastVerifiedAt: nullable(ref("Instant")), ageHours: nullable({ type: "integer" }), stale: { type: "boolean" } }),
  jobs: object({ oldestPendingSeconds: nullable({ type: "integer" }), held: { type: "integer" }, failed: { type: "integer" }, stuckRunning: { type: "integer" } }),
  ksef: object({ needsReconciliation: { type: "integer" } }),
});
const ready = object({ status: { type: "string", enum: ["ready", "not_ready"] }, db: { type: "boolean" }, schema: { type: "boolean" } });

// Health endpoints live outside /api/v1, hence the absolute server override.
const servers = [{ url: "/" }];

export const health: ModuleSpec = {
  tag: { name: "Health", description: "Probes for the container runtime and an uptime monitor. No session needed." },
  paths: {
    "/health/live": {
      get: {
        ...PUBLIC,
        servers,
        tags: ["Health"],
        summary: "Liveness",
        operationId: "healthLive",
        responses: { 200: jsonResponse(object({ status: { type: "string", const: "live" } })) },
      },
    },
    "/health/ready": {
      get: {
        ...PUBLIC,
        servers,
        tags: ["Health"],
        summary: "Readiness: database reachable and all migrations applied",
        operationId: "healthReady",
        responses: { 200: jsonResponse(ready), 503: jsonResponse(ready, "Not ready") },
      },
    },
    "/health/signals": {
      get: {
        ...PUBLIC,
        servers,
        tags: ["Health"],
        summary: "Operational signals: stale backups, stuck jobs, KSeF reconciliation",
        description: "Counts and ages only. 503 when any problem is present.",
        operationId: "healthSignals",
        responses: { 200: jsonResponse(signals), 503: jsonResponse(signals, "At least one problem") },
      },
    },
  },
};
