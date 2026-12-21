import { createHash } from "node:crypto";
import type { Db } from "../../db.ts";
import { fail } from "../../../../../packages/contracts/src/index.ts";
import { recordEvent, type EventSource } from "./events.ts";
import { refuseDeleted } from "./service.ts";

/** base64url of 32 random bytes is always 43 characters. */
export const SHARE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

const hash = (token: string) => createHash("sha256").update(token).digest();

/** Make (or replace) the public link. The token is returned once; only its hash is kept. */
export async function enableShare(db: Db, invoiceId: string, source: EventSource): Promise<string> {
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  await db.begin(async (tx) => {
    const [inv] = await tx`select status, origin, deleted_at from invoices where id = ${invoiceId} for share`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    refuseDeleted(inv);
    if (inv.status !== "issued") throw fail("conflict", "Only an issued invoice can be shared", 409);
    if (inv.origin === "imported") throw fail("invoice_type_unsupported", "This invoice was issued outside the app; there is no document to share", 409);
    await tx`insert into invoice_shares (invoice_id, token_hash) values (${invoiceId}, ${hash(token)})
      on conflict (invoice_id) do update set token_hash = excluded.token_hash, created_at = now()`;
    await recordEvent(tx, invoiceId, "share_enabled", source);
  });
  return token;
}

export async function disableShare(db: Db, invoiceId: string, source: EventSource): Promise<void> {
  await db.begin(async (tx) => {
    const [inv] = await tx`select id from invoices where id = ${invoiceId}`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    const rows = await tx`delete from invoice_shares where invoice_id = ${invoiceId} returning invoice_id`;
    if (rows.length) await recordEvent(tx, invoiceId, "share_disabled", source);
  });
}

/** The issued, app-made invoice a public token points to, or null. Lookup is by hash only. */
export async function sharedInvoice(db: Db, token: string): Promise<{ id: string; number: string; html: string } | null> {
  if (!SHARE_TOKEN.test(token)) return null;
  const [r] = await db`
    select i.id, i.number, i.document_html from invoice_shares s join invoices i on i.id = s.invoice_id
    where s.token_hash = ${hash(token)} and i.status = 'issued' and i.origin <> 'imported' and i.document_html is not null and i.deleted_at is null`;
  return r ? { id: r.id, number: r.number, html: r.document_html } : null;
}
