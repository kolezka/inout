import { Hono } from "hono";
import type { Env } from "../../context.ts";
import { requireSession } from "../auth/routes.ts";
import { fail, obj, oneOf, parseTransactionInput, str, uuid } from "../../../../../packages/contracts/src/index.ts";
import { CATEGORY_CODE_RE } from "../../../../../packages/domain/src/categories.ts";
import { DIRECTIONS } from "../../../../../packages/domain/src/ledger.ts";
import { createCategory, listCategories, setArchived, updateCategory } from "./categories.ts";
import { periodMonth } from "../../../../../packages/domain/src/period.ts";
import { periodQuery } from "./period-query.ts";
import { insertTransaction, listTransactions, summaryWithComparison, toApiTransaction, transactionDetail, updateTransaction, voidTransaction } from "./service.ts";

function version(o: Record<string, unknown>) {
  const v = o.version;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw fail("validation_failed", "version is required", 400, { field: "version" });
  return v;
}

export function ledgerRoutes() {
  const r = new Hono<Env>();
  r.use("*", requireSession);

  r.get("/categories", async (c) => {
    const includeArchived = c.req.query("includeArchived") === "1";
    return c.json({ categories: await listCategories(c.get("deps").db, includeArchived) });
  });

  r.post("/categories", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const name = str(o, "name", { max: 60, min: 1 })!;
    const direction = oneOf(o, "direction", DIRECTIONS);
    const raw = str(o, "code", { max: 32, optional: true });
    const code = raw?.toLowerCase();
    if (code !== undefined && !CATEGORY_CODE_RE.test(code)) throw fail("validation_failed", "code must be lowercase letters, digits, underscore", 400, { field: "code" });
    return c.json(await createCategory(c.get("deps").db, { name, direction, code }), 201);
  });

  r.put("/categories/:id", async (c) => {
    const id = uuid(c.req.param("id"), "id");
    const o = obj(await c.req.json().catch(() => null));
    const name = str(o, "name", { max: 60, min: 1 })!;
    const direction = o.direction === undefined ? undefined : oneOf(o, "direction", DIRECTIONS);
    return c.json(await updateCategory(c.get("deps").db, id, { name, direction }));
  });

  r.post("/categories/:id/archive", async (c) => c.json(await setArchived(c.get("deps").db, uuid(c.req.param("id"), "id"), true)));
  r.post("/categories/:id/restore", async (c) => c.json(await setArchived(c.get("deps").db, uuid(c.req.param("id"), "id"), false)));

  r.get("/transactions", async (c) => {
    const deps = c.get("deps");
    const q = c.req.query();
    const period = periodQuery(q, deps.config.now?.() ?? new Date());
    const { transactions, truncated } = await listTransactions(deps.db, {
      period,
      direction: q.direction === "income" || q.direction === "expense" ? q.direction : undefined,
      scope: q.scope === "personal" || q.scope === "business" ? q.scope : undefined,
      categoryId: q.categoryId ? uuid(q.categoryId, "categoryId") : undefined,
      includeVoided: q.includeVoided === "1",
      uncategorized: q.uncategorized === "1",
    });
    return c.json({ from: period.from, to: period.to, month: periodMonth(period), transactions, truncated });
  });

  r.post("/transactions", async (c) => {
    const deps = c.get("deps");
    const input = parseTransactionInput(await c.req.json().catch(() => null));
    const row = await deps.db.begin((tx) => insertTransaction(tx as any, { ...input, source: "manual" }));
    return c.json(toApiTransaction(row), 201);
  });

  r.get("/transactions/:id", async (c) => {
    const id = uuid(c.req.param("id"), "id");
    return c.json(await transactionDetail(c.get("deps").db, id));
  });

  r.put("/transactions/:id", async (c) => {
    const id = uuid(c.req.param("id"), "id");
    const body = await c.req.json().catch(() => null);
    const input = parseTransactionInput(body);
    const row = await updateTransaction(c.get("deps").db, id, version(obj(body)), input);
    return c.json(toApiTransaction(row));
  });

  r.post("/transactions/:id/void", async (c) => {
    const id = uuid(c.req.param("id"), "id");
    const o = obj(await c.req.json().catch(() => null));
    const reason = str(o, "reason", { max: 200, optional: true }) ?? "";
    const row = await voidTransaction(c.get("deps").db, id, version(o), reason);
    return c.json(toApiTransaction(row));
  });

  r.get("/summary", async (c) => {
    const deps = c.get("deps");
    const period = periodQuery(c.req.query(), deps.config.now?.() ?? new Date());
    const s = c.req.query("scope");
    if (s !== undefined && s !== "personal" && s !== "business") throw fail("validation_failed", "scope must be personal or business", 400, { field: "scope" });
    return c.json(await summaryWithComparison(deps.db, period, s));
  });

  return r;
}
