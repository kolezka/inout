import type { Db } from "../../db.ts";
import { fail } from "../../../../../packages/contracts/src/index.ts";
import { checkUpload } from "../../uploads.ts";
import { recordEvent, type EventSource } from "./events.ts";
import { refuseDeleted } from "./service.ts";

const toApi = (r: any) => ({ id: r.id as string, fileName: r.file_name as string, mime: r.file_mime as string, size: Number(r.file_size), createdAt: new Date(r.created_at).toISOString() });

/** Any invoice status: attachments are working papers, not part of the frozen document. */
export async function addAttachment(db: Db, invoiceId: string, fileName: string, bytes: Uint8Array, source: EventSource) {
  const { mime, name } = checkUpload(fileName, bytes, "zalacznik");
  return db.begin(async (tx) => {
    const [inv] = await tx`select id, deleted_at from invoices where id = ${invoiceId} for share`;
    if (!inv) throw fail("not_found", "Invoice not found", 404);
    refuseDeleted(inv);
    const [row] = await tx`insert into invoice_attachments (invoice_id, file_name, file_mime, file_size, file_data)
      values (${invoiceId}, ${name}, ${mime}, ${bytes.length}, ${bytes}) returning id, file_name, file_mime, file_size, created_at`;
    await recordEvent(tx, invoiceId, "attachment_added", source);
    return toApi(row);
  });
}

export async function readAttachment(db: Db, invoiceId: string, id: string) {
  const [r] = await db`select file_name, file_mime, file_data from invoice_attachments where id = ${id} and invoice_id = ${invoiceId}`;
  if (!r) throw fail("not_found", "Attachment not found", 404);
  return { name: r.file_name as string, mime: r.file_mime as string, data: r.file_data as Uint8Array };
}

export async function removeAttachment(db: Db, invoiceId: string, id: string, source: EventSource) {
  await db.begin(async (tx) => {
    const [inv] = await tx`select deleted_at from invoices where id = ${invoiceId} for share`;
    if (inv) refuseDeleted(inv);
    const rows = await tx`delete from invoice_attachments where id = ${id} and invoice_id = ${invoiceId} returning id`;
    if (!rows.length) throw fail("not_found", "Attachment not found", 404);
    await recordEvent(tx, invoiceId, "attachment_removed", source);
  });
}
