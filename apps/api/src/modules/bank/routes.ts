import { Hono } from "hono";
import type { Env } from "../../context.ts";
import { requireSession } from "../auth/routes.ts";
import { fail, obj, oneOf, str, uuid } from "../../../../../packages/contracts/src/index.ts";
import { SCOPES } from "../../../../../packages/domain/src/ledger.ts";
import { MAX_FILE, rawFile } from "../../uploads.ts";
import { sourceOf } from "../invoices/events.ts";
import { finishConnection, listAspsps, listConnections, startConnection, syncConnection } from "./sync.ts";
import { createAccount, createFromRow, eachItem, ignoreRow, importFile, listAccounts, markTransfer, matchRow, reviewCount, reviewQueue, settleFromRow } from "./service.ts";

const PROVIDERS = ["revolut", "wise", "millennium", "other"] as const;
const MAX_BULK = 200;

function version(o: Record<string, unknown>, field = "version") {
  const v = o.version;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw fail("validation_failed", "version is required", 400, { field });
  return v;
}

function items(o: Record<string, unknown>) {
  const list = o.items;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_BULK) throw fail("validation_failed", `items must list 1 to ${MAX_BULK} rows`, 400, { field: "items" });
  return list.map((it, i) => {
    const x = obj(it);
    return { id: uuid(x.id, `items[${i}].id`), version: version(x, `items[${i}].version`), transactionId: x.transactionId === undefined ? undefined : uuid(x.transactionId, `items[${i}].transactionId`) };
  });
}

function createOptions(o: Record<string, unknown>) {
  return {
    categoryId: o.categoryId == null ? undefined : uuid(o.categoryId, "categoryId"),
    scope: o.scope === undefined ? undefined : oneOf(o, "scope", SCOPES),
    description: str(o, "description", { max: 500, optional: true }),
  };
}

export function bankRoutes() {
  const r = new Hono<Env>();
  r.use("*", requireSession);

  r.get("/accounts", async (c) => c.json({ accounts: await listAccounts(c.get("deps").db) }));

  r.post("/accounts", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const name = str(o, "name", { max: 80, min: 1 })!.trim();
    const provider = oneOf(o, "provider", PROVIDERS);
    const currency = str(o, "currency", { max: 3, min: 3 })!.toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw fail("validation_failed", "currency must be a 3-letter code", 400, { field: "currency" });
    const scope = oneOf(o, "scope", SCOPES, "personal");
    const rawIban = str(o, "iban", { max: 40, optional: true })?.replace(/\s/g, "").toUpperCase() || null;
    if (rawIban && !/^[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}$/.test(rawIban)) throw fail("validation_failed", "iban is not an account number", 400, { field: "iban" });
    return c.json(await createAccount(c.get("deps").db, { name, provider, currency, scope, iban: rawIban }), 201);
  });

  r.post("/accounts/:id/imports", async (c) => {
    const id = uuid(c.req.param("id"), "id");
    const dryRun = c.req.query("dryRun") === "1";
    const { bytes } = await rawFile(c, "wyciag");
    if (!bytes.length) throw fail("validation_failed", "File is empty", 400, { field: "file" });
    if (bytes.length > MAX_FILE) throw fail("validation_failed", "File is larger than 20 MB", 413, { field: "file" });
    const res = await importFile(c.get("deps"), id, bytes, dryRun);
    return c.json(res, dryRun ? 200 : 201);
  });

  const nowOf = (c: { get(k: "deps"): Env["Variables"]["deps"] }) => c.get("deps").config.now?.() ?? new Date();
  const country = (v: unknown, field: string) => {
    const s = typeof v === "string" ? v.trim().toUpperCase() : "";
    if (!/^[A-Z]{2}$/.test(s)) throw fail("validation_failed", `${field} must be a 2-letter country code`, 400, { field });
    return s;
  };

  r.get("/connections", async (c) => c.json(await listConnections(c.get("deps"), nowOf(c))));
  r.get("/aspsps", async (c) => c.json({ aspsps: await listAspsps(c.get("deps"), country(c.req.query("country"), "country")) }));

  r.post("/connections", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const aspspName = str(o, "aspspName", { min: 1, max: 200 })!;
    const res = await startConnection(c.get("deps"), { aspspName, aspspCountry: country(o.aspspCountry, "aspspCountry"), psuType: oneOf(o, "psuType", ["personal", "business"] as const, "personal") }, nowOf(c));
    return c.json(res, 201);
  });

  // The bank sends the browser to /bank/callback (the web app), which posts here with the session cookie.
  r.post("/connections/callback", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const state = str(o, "state", { min: 1, max: 200 })!;
    const res = await finishConnection(
      c.get("deps"),
      { state, code: str(o, "code", { max: 2000, optional: true }) ?? null, error: str(o, "error", { max: 200, optional: true }) ?? null, errorDescription: str(o, "errorDescription", { max: 1000, optional: true }) ?? null },
      nowOf(c),
    );
    return c.json(res);
  });

  r.post("/connections/:id/sync", async (c) => c.json(await syncConnection(c.get("deps"), uuid(c.req.param("id"), "id"), nowOf(c))));

  r.get("/review", async (c) => c.json(await reviewQueue(c.get("deps").db)));
  r.get("/review/count", async (c) => c.json({ count: await reviewCount(c.get("deps").db) }));

  r.post("/transactions/:id/match", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    return c.json(await matchRow(c.get("deps"), uuid(c.req.param("id"), "id"), version(o), uuid(o.transactionId, "transactionId")));
  });

  r.post("/transactions/:id/create", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    return c.json(await createFromRow(c.get("deps"), uuid(c.req.param("id"), "id"), version(o), createOptions(o)));
  });

  r.post("/transactions/:id/transfer", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const peerId = o.peerId == null ? null : uuid(o.peerId, "peerId");
    return c.json(await markTransfer(c.get("deps").db, uuid(c.req.param("id"), "id"), version(o), peerId));
  });

  r.post("/transactions/:id/ignore", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    return c.json(await ignoreRow(c.get("deps").db, uuid(c.req.param("id"), "id"), version(o)));
  });

  r.post("/transactions/:id/settle", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    return c.json(await settleFromRow(c.get("deps"), uuid(c.req.param("id"), "id"), version(o), uuid(o.invoiceId, "invoiceId"), sourceOf(c)));
  });

  r.post("/review/accept-matches", async (c) => {
    const list = items(obj(await c.req.json().catch(() => null)));
    if (list.some((x) => !x.transactionId)) throw fail("validation_failed", "Every item needs its transactionId", 400, { field: "items" });
    const deps = c.get("deps");
    return c.json({ results: await eachItem(list, (x) => matchRow(deps, x.id, x.version, x.transactionId!)) });
  });

  r.post("/review/create-all", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const list = items(o);
    const opts = createOptions(o);
    const deps = c.get("deps");
    return c.json({ results: await eachItem(list, (x) => createFromRow(deps, x.id, x.version, opts)) });
  });

  return r;
}
