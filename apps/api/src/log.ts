// Structured logs. Callers pass only non-sensitive fields; this also strips known-sensitive keys defensively.
const REDACT = /pass|token|secret|key|cookie|authorization|xml|prompt|nip|amount|merchant|description|name|email|account/i;

export function redact(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (k === "route" || k === "method" || k === "status" || k === "ms" || k === "event" || k === "state" || k === "queue" || k === "pgCode") {
      out[k] = v;
    } else if (REDACT.test(k)) {
      out[k] = "[redacted]";
    } else {
      out[k] = typeof v === "string" && v.length > 120 ? v.slice(0, 120) + "…" : v;
    }
  }
  return out;
}

let quiet = process.env.LOG_QUIET === "1";
export function setQuiet(q: boolean) {
  quiet = q;
}

export function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}) {
  if (quiet && level === "info") return;
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...redact(fields) });
  if (level === "error") console.error(line);
  else console.log(line);
}
