import type { InsightsMetric } from "../../../../../integrations/ai/provider.ts";

export type AnswerField = "current" | "previous" | "delta" | "percent";
export type AnswerPart =
  | { t: "text"; v: string }
  /** `minor` is grosze for amounts; for percent it is the delta percent, null when the previous value was zero. */
  | { t: "value"; metricId: string; field: AnswerField; minor: number | null };

const TOKEN = /\{\{\s*([a-z0-9_.]+)\s*:\s*(current|previous|delta|percent)\s*\}\}/g;
// Any digits the model wrote itself, with the separators and units that usually follow them.
const LOOSE_NUMBER = /[-+−]?\d[\d\s.,]*\s*(?:%|zł|PLN|gr\b)?/g;

/**
 * Question text as it leaves the app: runs of six or more digits (NIP, account and phone numbers,
 * IBAN) and e-mail addresses are replaced, and the length is capped.
 */
export function redactQuestion(q: string): string {
  return q
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[e-mail]")
    .replace(/\b(?:[A-Z]{2}\s?)?\d(?:[\s-]?\d){5,}/g, "[numer]")
    .slice(0, 500);
}

function cleanText(s: string): string {
  return s
    .replace(LOOSE_NUMBER, "")
    .replace(/\(\s*\)/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ ([,.;:!?)])/g, "$1");
}

/**
 * Turns the provider's template into parts. Placeholders become values computed by the app;
 * placeholders for unknown metrics and digits the model wrote are dropped.
 * `toLocal` maps provider metric ids (aliased custom codes) back to local ids.
 */
export function renderAnswer(
  template: string,
  metricIds: unknown,
  metrics: InsightsMetric[],
  toLocal: Map<string, string>,
): { parts: AnswerPart[]; metricIds: string[] } {
  const byProviderId = new Map<string, InsightsMetric>();
  for (const m of metrics) for (const [pid, lid] of toLocal) if (lid === m.id) byProviderId.set(pid, m);
  const parts: AnswerPart[] = [];
  const pushText = (s: string) => {
    const v = cleanText(s);
    if (!v) return;
    const last = parts[parts.length - 1];
    if (last?.t === "text") last.v += v;
    else parts.push({ t: "text", v });
  };
  const text = typeof template === "string" ? template.slice(0, 1500) : "";
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    pushText(text.slice(at, m.index));
    at = m.index! + m[0].length;
    const metric = byProviderId.get(m[1]!);
    if (!metric) continue;
    const field = m[2] as AnswerField;
    const minor = field === "current" ? metric.currentMinor : field === "previous" ? metric.previousMinor : field === "delta" ? metric.deltaMinor : metric.deltaPercent;
    parts.push({ t: "value", metricId: metric.id, field, minor });
  }
  pushText(text.slice(at));
  const ids = (Array.isArray(metricIds) ? metricIds : [])
    .filter((x): x is string => typeof x === "string" && byProviderId.has(x))
    .map((x) => byProviderId.get(x)!.id);
  for (const p of parts) if (p.t === "value") ids.push(p.metricId);
  return { parts, metricIds: [...new Set(ids)].slice(0, 8) };
}
