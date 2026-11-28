import { Hono } from "hono";
import { createHash } from "node:crypto";
import type { Db } from "../../db.ts";
import type { Env } from "../../context.ts";
import { requireSession } from "../auth/routes.ts";
import { fail, obj } from "../../../../../packages/contracts/src/index.ts";
import { isMonth, localMonthOf, previousMonth } from "../../../../../packages/domain/src/ledger.ts";
import { monthSummary } from "../ledger/service.ts";
import type { InsightsMetric, InsightsRequest, InsightsResponse } from "../../../../../integrations/ai/provider.ts";

export function deltaPercent(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

function metric(id: string, kind: InsightsMetric["kind"], direction: InsightsMetric["direction"], categoryCode: string | null, cur: number, prev: number): InsightsMetric {
  return { id, kind, direction, categoryCode, currentMinor: cur, previousMinor: prev, deltaMinor: cur - prev, deltaPercent: deltaPercent(cur, prev) };
}

/** All numbers come from PostgreSQL aggregates. Only category codes and amounts leave this function. */
export async function buildContext(db: Db, month: string): Promise<InsightsRequest> {
  const prev = previousMonth(month);
  const [a, b] = await Promise.all([monthSummary(db, month), monthSummary(db, prev)]);
  const metrics: InsightsMetric[] = [
    metric("total.income", "total", "income", null, a.incomeMinor, b.incomeMinor),
    metric("total.expense", "total", "expense", null, a.expenseMinor, b.expenseMinor),
    metric("total.net", "total", "net", null, a.netCashFlowMinor, b.netCashFlowMinor),
  ];
  const keys = new Map<string, { direction: "income" | "expense"; code: string | null }>();
  for (const r of [...a.byCategory, ...b.byCategory]) keys.set(`${r.direction}.${r.categoryCode ?? "uncategorized"}`, { direction: r.direction as any, code: r.categoryCode });
  for (const [id, k] of [...keys.entries()].sort()) {
    const cur = a.byCategory.find((r) => r.direction === k.direction && r.categoryCode === k.code)?.amountMinor ?? 0;
    const pr = b.byCategory.find((r) => r.direction === k.direction && r.categoryCode === k.code)?.amountMinor ?? 0;
    metrics.push(metric(id, "category", k.direction, k.code, cur, pr));
  }
  return { question: "why_spending_changed", month, previousMonth: prev, currency: "PLN", hasPreviousData: b.count > 0, metrics };
}

/** Keep only observations that reference supplied metric ids; strip any digits the model invented. */
export function sanitizeResponse(req: InsightsRequest, res: InsightsResponse): InsightsResponse {
  const ids = new Set(req.metrics.map((m) => m.id));
  const clean = (s: unknown) => (typeof s === "string" ? s.slice(0, 600) : "");
  return {
    summary: clean(res?.summary),
    observations: (Array.isArray(res?.observations) ? res.observations : [])
      .filter((o) => o && ids.has(o.metricId))
      .slice(0, 8)
      .map((o) => ({ metricId: o.metricId, text: clean(o.text) })),
  };
}

export function insightsRoutes() {
  const r = new Hono<Env>();
  r.use("*", requireSession);

  r.get("/context", async (c) => {
    const deps = c.get("deps");
    const m = c.req.query("month") ?? localMonthOf(deps.config.now?.() ?? new Date());
    if (!isMonth(m)) throw fail("validation_failed", "month must be YYYY-MM", 400, { field: "month" });
    const ctx = await buildContext(deps.db, m);
    return c.json({ ...ctx, ai: { enabled: !!deps.config.ai, provider: deps.config.ai?.provider.name ?? null } });
  });

  r.post("/explain", async (c) => {
    const deps = c.get("deps");
    const o = obj(await c.req.json().catch(() => null));
    if (!isMonth(o.month)) throw fail("validation_failed", "month must be YYYY-MM", 400, { field: "month" });
    const ctx = await buildContext(deps.db, o.month);
    const ai = deps.config.ai;
    if (!ai) return c.json({ status: "disabled", context: ctx, explanation: null });
    if (!ctx.hasPreviousData && ctx.metrics.every((m) => m.currentMinor === 0)) {
      return c.json({ status: "no_data", context: ctx, explanation: null });
    }
    const [{ n }] = await deps.db`select count(*)::int as n from ai_requests where at > date_trunc('month', now()) and outcome <> 'limited'`;
    const reqHash = createHash("sha256").update(JSON.stringify(ctx)).digest("hex");
    if (n >= ai.monthlyLimit) {
      await deps.db`insert into ai_requests (month, provider, outcome, request_sha256) values (${o.month}, ${ai.provider.name}, 'limited', ${reqHash})`;
      return c.json({ status: "limited", context: ctx, explanation: null });
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ai.timeoutMs);
    try {
      const raw = await ai.provider.explain(ctx, ac.signal);
      await deps.db`insert into ai_requests (month, provider, outcome, request_sha256) values (${o.month}, ${ai.provider.name}, 'ok', ${reqHash})`;
      return c.json({ status: "ok", context: ctx, explanation: sanitizeResponse(ctx, raw) });
    } catch {
      await deps.db`insert into ai_requests (month, provider, outcome, request_sha256) values (${o.month}, ${ai.provider.name}, 'error', ${reqHash})`;
      return c.json({ status: "unavailable", context: ctx, explanation: null });
    } finally {
      clearTimeout(timer);
    }
  });

  return r;
}
