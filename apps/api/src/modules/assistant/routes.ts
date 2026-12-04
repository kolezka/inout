import { Hono } from "hono";
import { createHash } from "node:crypto";
import type { Db } from "../../db.ts";
import type { Env } from "../../context.ts";
import { requireSession } from "../auth/routes.ts";
import { fail, obj, str, uuid } from "../../../../../packages/contracts/src/index.ts";
import type { Period } from "../../../../../packages/domain/src/period.ts";
import type { ChatTurn } from "../../../../../integrations/ai/provider.ts";
import { periodQuery } from "../ledger/period-query.ts";
import { buildContext, providerView, reserveAiSlot } from "../insights/routes.ts";
import { redactQuestion, renderAnswer } from "./answer.ts";
import { effective } from "../settings/service.ts";

/** Questions per conversation; keeps the history sent to the provider bounded. */
export const MAX_QUESTIONS = 20;
const HISTORY_TURNS = 8;

const day = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d));

async function purge(db: Db, days: number) {
  await db`delete from ai_conversations where updated_at < now() - make_interval(days => ${days})`;
}

async function findConversation(db: Db, id: string, days: number) {
  const [row] = await db`select id, title, period_from, period_to, created_at, updated_at from ai_conversations
    where id = ${id} and updated_at >= now() - make_interval(days => ${days})`;
  if (!row) throw fail("not_found", "Conversation not found", 404);
  return { id: row.id as string, title: row.title as string, from: day(row.period_from), to: day(row.period_to), createdAt: row.created_at, updatedAt: row.updated_at };
}

/** The stored body as the browser sees it: the provider's template stays on the server. */
function publicMessage(m: any) {
  const base = { id: String(m.id), role: m.role, status: m.status, createdAt: m.created_at };
  if (m.role === "user") return { ...base, text: m.body.text };
  return { ...base, parts: m.body.parts ?? [], metricIds: m.body.metricIds ?? [] };
}

export function assistantRoutes() {
  const r = new Hono<Env>();
  r.use("*", requireSession);

  r.get("/conversations", async (c) => {
    const deps = c.get("deps");
    const db = deps.db;
    const eff = await effective(deps);
    await purge(db, eff.assistantRetentionDays);
    const rows = await db`select c.id, c.title, c.period_from, c.period_to, c.created_at, c.updated_at,
        (select count(*)::int from ai_messages m where m.conversation_id = c.id) as message_count
      from ai_conversations c order by c.updated_at desc limit 50`;
    return c.json({
      retentionDays: eff.assistantRetentionDays,
      ai: { enabled: !!eff.ai },
      conversations: rows.map((x: any) => ({ id: x.id, title: x.title, from: day(x.period_from), to: day(x.period_to), createdAt: x.created_at, updatedAt: x.updated_at, messageCount: x.message_count })),
    });
  });

  r.post("/conversations", async (c) => {
    const deps = c.get("deps");
    const o = obj(await c.req.json().catch(() => null));
    const s = (v: unknown) => (typeof v === "string" ? v : v === undefined ? undefined : "");
    if (o.from === undefined && o.to === undefined) throw fail("validation_failed", "from and to are required", 400, { field: "from" });
    const period = periodQuery({ from: s(o.from), to: s(o.to) }, deps.config.now?.() ?? new Date());
    const eff = await effective(deps);
    await purge(deps.db, eff.assistantRetentionDays);
    const [row] = await deps.db`insert into ai_conversations (title, period_from, period_to) values ('Nowa rozmowa', ${period.from}, ${period.to}) returning id`;
    return c.json({ conversation: await findConversation(deps.db, row.id, eff.assistantRetentionDays) }, 201);
  });

  r.get("/conversations/:id", async (c) => {
    const deps = c.get("deps");
    const eff = await effective(deps);
    const conv = await findConversation(deps.db, uuid(c.req.param("id"), "id"), eff.assistantRetentionDays);
    const [ctx, messages] = await Promise.all([
      buildContext(deps.db, { from: conv.from, to: conv.to }),
      deps.db`select id, role, status, body, created_at from ai_messages where conversation_id = ${conv.id} order by id`,
    ]);
    return c.json({ conversation: conv, context: ctx, ai: { enabled: !!eff.ai }, messages: messages.map(publicMessage) });
  });

  r.delete("/conversations/:id", async (c) => {
    const db = c.get("deps").db;
    const rows = await db`delete from ai_conversations where id = ${uuid(c.req.param("id"), "id")} returning id`;
    if (!rows.length) throw fail("not_found", "Conversation not found", 404);
    return c.body(null, 204);
  });

  r.post("/conversations/:id/messages", async (c) => {
    const deps = c.get("deps");
    const eff = await effective(deps);
    const conv = await findConversation(deps.db, uuid(c.req.param("id"), "id"), eff.assistantRetentionDays);
    const question = str(obj(await c.req.json().catch(() => null)), "text", { max: 500, min: 1 })!;
    const ai = eff.ai;
    if (!ai) return c.json({ status: "disabled", messages: [] });

    const history = await deps.db`select role, status, body from ai_messages where conversation_id = ${conv.id} order by id`;
    if (history.filter((m: any) => m.role === "user").length >= MAX_QUESTIONS) {
      throw fail("validation_failed", `a conversation holds at most ${MAX_QUESTIONS} questions; start a new one`, 400, { field: "text" });
    }
    const period: Period = { from: conv.from, to: conv.to };
    const ctx = await buildContext(deps.db, period);

    // Bun 1.4.0 (the production image) has no sql.json(); a plain object binds as jsonb on every version.
    const save = async (status: string, body: unknown) => {
      const rows = await deps.db.begin(async (tx) => {
        const u = await tx`insert into ai_messages (conversation_id, role, body) values (${conv.id}, 'user', ${{ text: question } as any}) returning *`;
        const a = await tx`insert into ai_messages (conversation_id, role, status, body) values (${conv.id}, 'assistant', ${status}, ${body as any}) returning *`;
        await tx`update ai_conversations set updated_at = now(), title = case when title = 'Nowa rozmowa' then ${question.slice(0, 60)} else title end where id = ${conv.id}`;
        return [u[0], a[0]];
      });
      return c.json({ status, messages: rows.map(publicMessage) });
    };

    if (!ctx.hasPreviousData && ctx.metrics.every((m) => m.currentMinor === 0)) return save("no_data", { parts: [], metricIds: [] });

    const { request, toLocal } = providerView(ctx);
    const turns: ChatTurn[] = history
      .filter((m: any) => m.status === "ok")
      .slice(-HISTORY_TURNS)
      .map((m: any) => (m.role === "user" ? { role: "user", content: redactQuestion(m.body.text) } : { role: "assistant", content: String(m.body.template ?? "") }));
    const chatReq = { context: request, history: turns, question: redactQuestion(question) };
    const hash = createHash("sha256").update(JSON.stringify(chatReq)).digest("hex");
    const slot = await reserveAiSlot(deps.db, ai, { kind: "chat", period, hash, conversationId: conv.id });
    if (slot.limited) return save("limited", { parts: [], metricIds: [] });

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ai.timeoutMs);
    try {
      const raw = await ai.provider.chat(chatReq, ac.signal);
      const template = typeof raw?.answer === "string" ? raw.answer.slice(0, 1500) : "";
      const rendered = renderAnswer(template, raw?.metricIds, ctx.metrics, toLocal);
      await deps.db`update ai_requests set outcome = 'ok' where id = ${slot.id}`;
      return save("ok", { ...rendered, template });
    } catch {
      await deps.db`update ai_requests set outcome = 'error' where id = ${slot.id}`;
      return save("unavailable", { parts: [], metricIds: [] });
    } finally {
      clearTimeout(timer);
    }
  });

  return r;
}
