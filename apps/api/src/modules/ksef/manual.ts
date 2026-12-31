import { createHash } from "node:crypto";
import { fail, obj, oneOf, str } from "../../../../../packages/contracts/src/index.ts";
import { sha256Base64 } from "../../../../../integrations/ksef/crypto.ts";
import { findXmllint } from "../../../../../integrations/ksef/validate.ts";
import { verifyUpo } from "../../../../../integrations/ksef/verify-upo.ts";
import type { Deps } from "../../context.ts";
import { recordEvent, type EventSource } from "../invoices/events.ts";
import { isoDate } from "../invoices/service.ts";
import { invoiceXml, lockDeliveryInvoice } from "./service.ts";

/** Preview is advisory. Confirm repeats every check, including the invoice version and correction base. */
export async function manualReceipt({ db, config }: Deps, invoiceId: string, input: unknown, action: "verify" | "confirm", source: EventSource) {
  const body = obj(input);
  const environment = oneOf(body, "environment", ["test", "demo", "prod"] as const);
  const { version, upoXml } = body;
  if (!Number.isSafeInteger(version) || typeof version !== "number" || version < 1) throw fail("validation_failed", "Invoice version required");
  if (typeof upoXml !== "string" || !upoXml.length || !upoXml.isWellFormed()) throw fail("validation_failed", "UTF-8 UPO XML required");
  if (Buffer.byteLength(upoXml) > 128 * 1024) throw fail("validation_failed", "UPO exceeds 128 KiB", 413);
  const expectedNumber = action === "confirm" ? str(body, "ksefNumber", { max: 35, min: 35 }) : undefined;
  if (environment !== config.ksefEnvironment) throw fail("conflict", "KSeF environment has changed", 409);
  const signer = config.ksefUpoSignerSha256;
  if (!signer || !findXmllint()) throw fail("internal", "Manual UPO verification is unavailable for this environment", 503);
  const proof = await verifyUpo(upoXml, environment, signer);
  if (!proof) throw fail("validation_failed", "Expected a trusted, signed single-invoice UPO for this KSeF environment", 422, { field: "upoXml" });
  if (expectedNumber && expectedNumber !== proof.ksefNumber) throw fail("conflict", "The reviewed KSeF number has changed", 409);
  const upoSha256 = createHash("sha256").update(upoXml).digest("hex");
  const { ksefNumber, acceptedAt, xmlSha256 } = proof;
  const summary = { environment, ksefNumber, acceptedAt, xmlSha256, upoSha256 };

  return db.begin(async (tx) => {
    const inv = await lockDeliveryInvoice(tx, invoiceId);
    if (inv.version !== version || inv.environment !== environment) throw fail("conflict", "Invoice version or environment changed", 409);
    const [existing] = await tx`select * from ksef_submissions where invoice_id = ${invoiceId} for update`;
    if (existing) {
      if (existing.delivery_method === "manual" && existing.environment === environment && existing.ksef_number === ksefNumber &&
          existing.upo_sha256 === upoSha256 && existing.xml_sha256_b64 === xmlSha256) {
        return { ...summary, state: "accepted", submissionId: existing.id };
      }
      // Even an unclaimed queue entry belongs to the worker. Never convert or overwrite a send attempt.
      throw fail("ksef_in_flight", "A different KSeF submission already exists", 409);
    }
    if (proof.sellerNip !== inv.seller_snapshot.nip || proof.invoiceNumber !== inv.number || proof.issueDate !== isoDate(inv.issue_date)) {
      throw fail("validation_failed", "UPO identifies a different invoice", 422, { field: "upoXml" });
    }
    const { xml } = await invoiceXml(tx, invoiceId);
    if (sha256Base64(xml) !== xmlSha256) throw fail("validation_failed", "UPO does not match the current FA(3) bytes", 422, { field: "xmlSha256" });
    if (action === "verify") return summary;

    const [sub] = await tx`
      insert into ksef_submissions (invoice_id, environment, delivery_method, state, schema_code, xml, xml_sha256_b64,
        session_reference, ksef_number, upo_xml, upo_sha256, manual_submitted_at, accepted_at)
      values (${invoiceId}, ${environment}, 'manual', 'accepted', 'FA (3) 1-0E', ${xml}, ${xmlSha256},
        ${proof.sessionReference}, ${ksefNumber}, ${upoXml}, ${upoSha256}, ${proof.submittedAt}, ${acceptedAt})
      on conflict do nothing returning id`;
    if (!sub) throw fail("conflict", "This KSeF number or invoice is already linked", 409);
    await tx`insert into ksef_attempts (submission_id, kind, outcome, detail)
      values (${sub.id}, 'operator', 'manual_confirmed', ${{ version, signerSha256: signer, upoSha256, xmlSha256 }})`;
    await recordEvent(tx, invoiceId, "ksef_accepted", source);
    return { ...summary, state: "accepted", submissionId: sub.id };
  });
}
