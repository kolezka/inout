import { Hono, type MiddlewareHandler } from "hono";
import { createHash } from "node:crypto";
import type { Env } from "../../context.ts";
import { requireSession } from "../auth/routes.ts";
import { fail, obj, parseShortcutInput, str, uuid } from "../../../../../packages/contracts/src/index.ts";
import { hashToken, newToken } from "../auth/tokens.ts";
import { insertTransaction, toApiTransaction } from "../ledger/service.ts";
import { buildShortcut, toXmlPlist } from "./file.ts";
import { effective } from "../settings/service.ts";

/** Bearer device credential. It grants exactly one capability: creating entries. */
export const requireDevice: MiddlewareHandler<Env> = async (c, next) => {
  const h = c.req.header("authorization") ?? "";
  const m = /^Bearer\s+(dev_[A-Za-z0-9_-]{20,})$/.exec(h);
  if (!m) throw fail("unauthorized", "Device credential required", 401);
  const [row] = await c.get("deps").db`
    update device_credentials dc set last_used_at = now()
    from devices d
    where dc.token_hash = ${hashToken(m[1]!)} and dc.revoked_at is null and d.id = dc.device_id and d.revoked_at is null
    returning dc.id, dc.device_id`;
  if (!row) throw fail("unauthorized", "Device credential revoked or unknown", 401);
  c.set("device", { deviceId: row.device_id, credentialId: row.id });
  await next();
};

function payloadHash(i: ReturnType<typeof parseShortcutInput>) {
  const canonical = JSON.stringify([i.direction, i.amountMinor, i.currency, i.occurredAt.toISOString(), i.merchant ?? null, i.cardAlias ?? null]);
  return createHash("sha256").update(canonical).digest("hex");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A phone UUID stays as is; any other key becomes a stable name-based UUID for the uuid column. */
export function eventUuid(key: string): string {
  if (UUID_RE.test(key)) return key;
  const h = createHash("sha256").update(key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** POST /api/v1/shortcuts/transactions */
export function shortcutIngestRoutes() {
  const r = new Hono<Env>();
  r.post("/transactions", requireDevice, async (c) => {
    const deps = c.get("deps");
    const { deviceId } = c.get("device");
    const parsed = parseShortcutInput(await c.req.json().catch(() => null));
    const input = { ...parsed, eventId: eventUuid(parsed.eventKey) };
    const hash = payloadHash(parsed);

    const result = await deps.db.begin(async (tx) => {
      // Claim the (device, event) key first. A concurrent duplicate blocks here until we commit,
      // then sees our row, so exactly one transaction is ever inserted per event.
      const claimed = await tx`
        insert into shortcut_events (device_id, event_id, payload_hash, transaction_id)
        select ${deviceId}, ${input.eventId}, ${hash}, gen_random_uuid()
        on conflict (device_id, event_id) do nothing
        returning transaction_id`;
      if (!claimed.length) {
        const [ev] = await tx`select payload_hash, transaction_id from shortcut_events where device_id = ${deviceId} and event_id = ${input.eventId}`;
        if (ev.payload_hash !== hash) return { status: 409 as const };
        const [t] = await tx`select * from transactions where id = ${ev.transaction_id}`;
        return { status: 200 as const, row: t };
      }
      const txId = claimed[0].transaction_id;
      const row = await insertTransaction(tx as any, {
        id: txId,
        direction: input.direction,
        amountMinor: input.amountMinor,
        currency: input.currency,
        occurredAt: input.occurredAt,
        scope: "personal",
        description: "",
        merchant: input.merchant,
        cardAlias: input.cardAlias,
        source: "shortcut",
        deviceId,
      });
      return { status: 201 as const, row };
    });

    if (result.status === 409) throw fail("idempotency_conflict", "eventId was already used with a different payload", 409);
    const t = toApiTransaction(result.row);
    return c.json({ id: t.id, eventId: input.eventId, replayed: result.status === 200, transaction: { id: t.id, direction: t.direction, amountMinor: t.amountMinor, occurredAt: t.occurredAt } }, result.status);
  });
  return r;
}

/** Owner-side device management (session-protected). */
export function deviceRoutes() {
  const r = new Hono<Env>();
  r.use("*", requireSession);

  r.get("/", async (c) => {
    const rows = await c.get("deps").db`
      select d.id, d.label, d.created_at, d.revoked_at,
        (select json_agg(json_build_object('id', dc.id, 'hint', dc.token_hint, 'createdAt', dc.created_at, 'lastUsedAt', dc.last_used_at, 'revokedAt', dc.revoked_at) order by dc.created_at desc)
         from device_credentials dc where dc.device_id = d.id) as credentials
      from devices d order by d.created_at desc`;
    const { publicOrigin } = c.get("deps").config;
    const { iosShortcutUrl } = await effective(c.get("deps"));
    return c.json({
      devices: rows.map((d: any) => ({ id: d.id, label: d.label, createdAt: d.created_at, revokedAt: d.revoked_at, credentials: d.credentials ?? [] })),
      shortcut: { url: iosShortcutUrl ?? null, host: publicOrigin },
    });
  });

  // Unsigned shortcut with this server's address. No token inside: the import asks for it.
  r.get("/shortcut-file", (c) =>
    new Response(toXmlPlist(buildShortcut(c.get("deps").config.publicOrigin)), {
      headers: { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="InOut.shortcut"', "cache-control": "no-store" },
    }),
  );

  r.post("/", async (c) => {
    const o = obj(await c.req.json().catch(() => null));
    const label = str(o, "label", { max: 60, min: 1 })!;
    const db = c.get("deps").db;
    const token = newToken("dev");
    const device = await db.begin(async (tx) => {
      const [d] = await tx`insert into devices (label) values (${label}) returning id, label`;
      await tx`insert into device_credentials (device_id, token_hash, token_hint) values (${d.id}, ${hashToken(token)}, ${token.slice(-4)})`;
      return d;
    });
    // The token is shown once; only its hash is stored.
    return c.json({ device, token }, 201);
  });

  // Rotation keeps the logical device so event dedup still works for queued retries.
  r.post("/:id/rotate", async (c) => {
    const id = uuid(c.req.param("id"), "id");
    const db = c.get("deps").db;
    const token = newToken("dev");
    await db.begin(async (tx) => {
      const [d] = await tx`select id from devices where id = ${id} and revoked_at is null for update`;
      if (!d) throw fail("not_found", "Device not found or revoked", 404);
      await tx`update device_credentials set revoked_at = now() where device_id = ${id} and revoked_at is null`;
      await tx`insert into device_credentials (device_id, token_hash, token_hint) values (${id}, ${hashToken(token)}, ${token.slice(-4)})`;
    });
    return c.json({ deviceId: id, token });
  });

  r.post("/:id/revoke", async (c) => {
    const id = uuid(c.req.param("id"), "id");
    const db = c.get("deps").db;
    await db.begin(async (tx) => {
      const [d] = await tx`update devices set revoked_at = coalesce(revoked_at, now()) where id = ${id} returning id`;
      if (!d) throw fail("not_found", "Device not found", 404);
      await tx`update device_credentials set revoked_at = now() where device_id = ${id} and revoked_at is null`;
    });
    return c.json({ ok: true });
  });

  return r;
}
