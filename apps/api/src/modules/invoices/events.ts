import type { Context } from "hono";
import type { Env } from "../../context.ts";
import type { Db } from "../../db.ts";

export type EventKind =
  | "created"
  | "issued"
  | "edited"
  | "duplicated"
  | "ksef_sent"
  | "ksef_accepted"
  | "ksef_rejected"
  | "pdf_downloaded"
  | "html_downloaded"
  | "payment_added"
  | "payment_removed"
  | "share_enabled"
  | "share_disabled"
  | "attachment_added"
  | "attachment_removed"
  | "deleted"
  | "restored";

export type EventSource = "web" | "api" | "worker";

/** Record an invoice event. Pass the action's transaction so the event commits or rolls back with it. */
export async function recordEvent(tx: Db, invoiceId: string, kind: EventKind, source: EventSource): Promise<void> {
  await tx`insert into invoice_events (invoice_id, kind, source) values (${invoiceId}, ${kind}, ${source})`;
}

/** A browser session is "web"; any other authenticated caller is "api". */
export function sourceOf(c: Context<Env>): EventSource {
  return c.get("session") ? "web" : "api";
}

export async function listEvents(db: Db, invoiceId: string) {
  const rows = await db`select kind, source, at from invoice_events where invoice_id = ${invoiceId} order by at desc, id desc limit 200`;
  return rows.map((r: any) => ({ kind: r.kind as EventKind, source: r.source as EventSource, at: new Date(r.at).toISOString() }));
}
