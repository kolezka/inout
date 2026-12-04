// Received (cost) invoices: store the file, read its fields with the configured AI, let the owner review.
import { createHash } from "node:crypto";
import type { Deps } from "../../context.ts";
import type { Db } from "../../db.ts";
import { fail } from "../../../../../packages/contracts/src/index.ts";
import { localDateOf } from "../../../../../packages/domain/src/period.ts";
import {
  type Extraction,
  type LineRead,
  type ReceivedCurrency,
  RECEIVED_CURRENCIES,
  RECEIVED_FIELDS,
  RECEIVED_VAT_RATES,
  linesMatch,
  lowFields,
  normalizeBankAccount,
  normalizeExtraction,
  normalizeSupplierTaxId,
} from "../../../../../packages/domain/src/received.ts";
import { TaxIdError } from "../../../../../packages/domain/src/parties.ts";
import { isIsoDate } from "../../../../../packages/domain/src/invoices.ts";
import type { ExtractRequest } from "../../../../../integrations/ai/provider.ts";
import { effective } from "../settings/service.ts";
import { reserveAiSlot } from "../insights/routes.ts";
import { log } from "../../log.ts";
import { pdftotext } from "./pdf-text.ts";

export const MAX_FILE = 20 * 1024 * 1024;
const MAX_TEXT = 30_000;
/** A processing row older than this with no running job was cut off by a restart. */
const STALE_MS = 5 * 60 * 1000;
const MIN_EXTRACT_TIMEOUT_MS = 45_000;

export type ReceivedMime = "application/pdf" | "image/jpeg" | "image/png" | "image/webp";

/** Trust the bytes, not the browser's content type. */
export function sniffMime(b: Uint8Array): ReceivedMime | null {
  const at = (i: number, ...xs: number[]) => xs.every((x, k) => b[i + k] === x);
  if (at(0, 0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

const inflight = new Map<string, Promise<void>>();

/** Wait for every running extraction. Tests use it instead of sleeping. */
export async function settleExtractions(): Promise<void> {
  while (inflight.size) await Promise.allSettled([...inflight.values()]);
}

const COLUMNS = `id, status, file_name, file_mime, file_size, extraction, extraction_error, extracted_at, supplier_name, supplier_tax_id,
  supplier_country, number, issue_date::text as issue_date, due_date::text as due_date, currency, net_minor, vat_minor, gross_minor,
  lines, bank_account, category_id, scope, paid_on::text as paid_on, accepted_at, version, created_at`;

export function toView(r: any) {
  const extraction = (r.extraction ?? null) as Extraction | null;
  const low = r.status === "review" ? lowFields(extraction) : [];
  const read = extraction ? RECEIVED_FIELDS.filter((k) => extraction.fields[k]?.value !== null && extraction.fields[k]?.value !== undefined).length : 0;
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    id: r.id as string,
    status: r.status as "processing" | "review" | "accepted",
    fileName: r.file_name as string,
    fileMime: r.file_mime as ReceivedMime,
    fileSize: r.file_size as number,
    extraction,
    extractionError: (r.extraction_error ?? null) as string | null,
    fieldsRead: read,
    fieldsTotal: RECEIVED_FIELDS.length,
    lowFields: low,
    supplierName: r.supplier_name ?? null,
    supplierTaxId: r.supplier_tax_id ?? null,
    supplierCountry: r.supplier_country ?? null,
    number: r.number ?? null,
    issueDate: r.issue_date ?? null,
    dueDate: r.due_date ?? null,
    currency: r.currency as ReceivedCurrency,
    netMinor: n(r.net_minor),
    vatMinor: n(r.vat_minor),
    grossMinor: n(r.gross_minor),
    lines: (r.lines ?? []) as LineRead[],
    linesMatchTotal: linesMatch((r.lines ?? []) as LineRead[], n(r.gross_minor)),
    bankAccount: r.bank_account ?? null,
    categoryId: r.category_id ?? null,
    scope: r.scope as "personal" | "business",
    paidOn: r.paid_on ?? null,
    acceptedAt: r.accepted_at ? new Date(r.accepted_at).toISOString() : null,
    version: r.version as number,
    createdAt: new Date(r.created_at).toISOString(),
  };
}
export type ReceivedView = ReturnType<typeof toView>;

async function markInterrupted(db: Db) {
  const stale = await db`select id from received_invoices where status = 'processing' and created_at < now() - make_interval(secs => ${STALE_MS / 1000})`;
  const ids = stale.map((r: any) => r.id as string).filter((id: string) => !inflight.has(id));
  if (ids.length) await db`update received_invoices set status = 'review', extraction_error = 'interrupted', updated_at = now() where id in ${db(ids)} and status = 'processing'`;
}

export async function listReceived(db: Db): Promise<ReceivedView[]> {
  await markInterrupted(db);
  const rows = await db.unsafe(`select ${COLUMNS} from received_invoices order by created_at desc limit 1000`);
  return rows.map(toView);
}

export async function getReceived(db: Db, id: string): Promise<ReceivedView> {
  const [r] = await db.unsafe(`select ${COLUMNS} from received_invoices where id = $1`, [id]);
  if (!r) throw fail("not_found", "Received invoice not found", 404);
  return toView(r);
}

/** Earlier accepted invoices from the same supplier: how many, the latest date and its category. */
export async function supplierHistory(db: Db, taxId: string | null, exceptId: string) {
  if (!taxId) return null;
  const [h] = await db`select count(*)::int as n, max(issue_date)::text as last from received_invoices
    where supplier_tax_id = ${taxId} and status = 'accepted' and id <> ${exceptId}`;
  if (!h || h.n === 0) return null;
  const [c] = await db`select category_id from received_invoices where supplier_tax_id = ${taxId} and status = 'accepted' and id <> ${exceptId}
    and category_id is not null order by issue_date desc, accepted_at desc limit 1`;
  return { count: h.n as number, lastIssueDate: h.last as string, categoryId: (c?.category_id ?? null) as string | null };
}

/** The oldest other invoice still waiting for review, so the owner can move through the queue. */
export async function nextToReview(db: Db, exceptId: string) {
  const [r] = await db`select id, supplier_name, gross_minor, currency, file_name from received_invoices
    where status = 'review' and id <> ${exceptId} order by created_at limit 1`;
  return r ? { id: r.id as string, supplierName: (r.supplier_name ?? null) as string | null, fileName: r.file_name as string, grossMinor: r.gross_minor === null ? null : Number(r.gross_minor), currency: r.currency as string } : null;
}

export async function upload(deps: Deps, fileName: string, bytes: Uint8Array): Promise<ReceivedView> {
  if (!bytes.length) throw fail("validation_failed", "File is empty", 400, { field: "file" });
  if (bytes.length > MAX_FILE) throw fail("validation_failed", "File is larger than 20 MB", 413, { field: "file" });
  const mime = sniffMime(bytes);
  if (!mime) throw fail("validation_failed", "Only PDF, JPEG, PNG and WebP files are accepted", 400, { field: "file" });
  const name = fileName.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim().slice(0, 200) || "faktura";
  const sha = createHash("sha256").update(bytes).digest("hex");
  const [dup] = await deps.db`select id from received_invoices where file_sha256 = ${sha}`;
  if (dup) throw fail("conflict", "This file was already uploaded", 409, { id: dup.id });
  let row: any;
  try {
    [row] = await deps.db`insert into received_invoices (file_name, file_mime, file_size, file_sha256, file_data)
      values (${name}, ${mime}, ${bytes.length}, ${sha}, ${bytes}) returning id`;
  } catch (e: any) {
    if (e?.errno === "23505" || e?.code === "23505") throw fail("conflict", "This file was already uploaded", 409);
    throw e;
  }
  startExtraction(deps, row.id);
  return getReceived(deps.db, row.id);
}

export async function readFile(db: Db, id: string): Promise<{ mime: string; name: string; data: Uint8Array }> {
  const [r] = await db`select file_mime, file_name, file_data from received_invoices where id = ${id}`;
  if (!r) throw fail("not_found", "Received invoice not found", 404);
  return { mime: r.file_mime, name: r.file_name, data: r.file_data };
}

export function startExtraction(deps: Deps, id: string): void {
  if (inflight.has(id)) return;
  const job = extract(deps, id)
    .catch(async (e) => {
      log("error", "received_extract_failed", { name: (e as Error)?.name });
      await deps.db`update received_invoices set status = 'review', extraction_error = 'ai_unavailable', updated_at = now() where id = ${id} and status = 'processing'`.catch(() => {});
    })
    .finally(() => inflight.delete(id));
  inflight.set(id, job);
}

async function finishWithError(db: Db, id: string, code: "ai_disabled" | "ai_limit" | "ai_unavailable" | "no_text") {
  await db`update received_invoices set status = 'review', extraction_error = ${code}, updated_at = now() where id = ${id} and status = 'processing'`;
}

async function extract(deps: Deps, id: string): Promise<void> {
  const [row] = await deps.db`select file_mime, file_data, file_sha256 from received_invoices where id = ${id} and status = 'processing'`;
  if (!row) return;
  const { ai } = await effective(deps);
  if (!ai || !ai.provider.extract) return finishWithError(deps.db, id, "ai_disabled");

  const data = new Uint8Array(row.file_data);
  let req: ExtractRequest;
  if (row.file_mime === "application/pdf") {
    let text = "";
    try {
      text = await (deps.pdfText ?? pdftotext)(data);
    } catch (e) {
      log("warn", "received_pdftotext_failed", { name: (e as Error)?.name });
    }
    text = text.replace(/[ \t]+\n/g, "\n").trim();
    if (text.replace(/\s/g, "").length < 20) return finishWithError(deps.db, id, "no_text");
    req = { kind: "text", text: text.slice(0, MAX_TEXT) };
  } else {
    req = { kind: "image", mime: row.file_mime, base64: Buffer.from(data).toString("base64") };
  }

  const today = localDateOf(deps.config.now?.() ?? new Date());
  const slot = await reserveAiSlot(deps.db, ai, { kind: "extract", period: { from: today, to: today }, hash: row.file_sha256, conversationId: null });
  if (slot.limited) return finishWithError(deps.db, id, "ai_limit");

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(ai.timeoutMs, MIN_EXTRACT_TIMEOUT_MS));
  let ex: Extraction;
  try {
    ex = normalizeExtraction(await ai.provider.extract(req, ac.signal));
    await deps.db`update ai_requests set outcome = 'ok' where id = ${slot.id}`;
  } catch (e) {
    await deps.db`update ai_requests set outcome = 'error' where id = ${slot.id}`;
    log("warn", "received_extract_unavailable", { name: (e as Error)?.name });
    return finishWithError(deps.db, id, "ai_unavailable");
  } finally {
    clearTimeout(timer);
  }

  const f = ex.fields;
  const taxId = (f.supplierTaxId.value as string | null) ?? null;
  const history = await supplierHistory(deps.db, taxId, id);
  await deps.db`update received_invoices set
    status = 'review', extraction = ${ex}, extraction_error = null, extracted_at = now(),
    supplier_name = ${f.supplierName.value}, supplier_tax_id = ${taxId}, supplier_country = ${ex.supplierCountry},
    number = ${f.number.value}, issue_date = ${f.issueDate.value}, due_date = ${f.dueDate.value},
    currency = ${(f.currency.value as string | null) ?? "PLN"}, net_minor = ${f.netMinor.value}, vat_minor = ${f.vatMinor.value},
    gross_minor = ${f.grossMinor.value}, lines = ${ex.lines}, bank_account = ${f.bankAccount.value},
    category_id = ${history?.categoryId ?? null}, version = version + 1, updated_at = now()
    where id = ${id} and status = 'processing'`;
}

/** Run extraction again, for example after enabling AI or when the first attempt failed. */
export async function retryExtraction(deps: Deps, id: string): Promise<ReceivedView> {
  const [r] = await deps.db`update received_invoices set status = 'processing', extraction_error = null, updated_at = now()
    where id = ${id} and status = 'review' returning id`;
  if (!r) {
    const cur = await getReceived(deps.db, id);
    throw fail("conflict", `Invoice is ${cur.status}`, 409);
  }
  startExtraction(deps, id);
  return getReceived(deps.db, id);
}

export interface ReviewInput {
  version: number;
  supplierName: string | null;
  supplierTaxId: string | null;
  number: string | null;
  issueDate: string | null;
  dueDate: string | null;
  currency: ReceivedCurrency;
  netMinor: number | null;
  vatMinor: number | null;
  grossMinor: number | null;
  lines: LineRead[];
  bankAccount: string | null;
  categoryId: string | null;
  scope: "personal" | "business";
  paidOn: string | null;
}

const bad = (field: string, message: string) => fail("validation_failed", message, 400, { field });

function optText(o: Record<string, unknown>, k: string, max: number): string | null {
  const v = o[k];
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") throw bad(k, `${k} must be a string`);
  const t = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (t.length > max) throw bad(k, `${k} has invalid length`);
  return t || null;
}
function optDate(o: Record<string, unknown>, k: string): string | null {
  const v = optText(o, k, 10);
  if (v !== null && !isIsoDate(v)) throw bad(k, `${k} must be a date YYYY-MM-DD`);
  return v;
}
function optMinor(v: unknown, k: string): number | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > 100_000_000_00) throw bad(k, `${k} must be a non-negative amount in minor units`);
  return v;
}

export function parseReview(body: unknown): ReviewInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("body", "Body must be a JSON object");
  const o = body as Record<string, unknown>;
  if (typeof o.version !== "number" || !Number.isSafeInteger(o.version)) throw bad("version", "version is required");
  const currency = (o.currency ?? "PLN") as ReceivedCurrency;
  if (!(RECEIVED_CURRENCIES as readonly string[]).includes(currency)) throw fail("unsupported_currency", "currency must be PLN, EUR or USD", 400, { field: "currency" });
  const scope = (o.scope ?? "business") as string;
  if (scope !== "personal" && scope !== "business") throw bad("scope", "scope must be personal or business");
  let supplierTaxId = optText(o, "supplierTaxId", 60);
  if (supplierTaxId) {
    try {
      supplierTaxId = normalizeSupplierTaxId(supplierTaxId).value;
    } catch (e) {
      if (!(e instanceof TaxIdError)) throw e;
      throw bad("supplierTaxId", "supplierTaxId is not a valid NIP or EU VAT number");
    }
  }
  let bankAccount = optText(o, "bankAccount", 60);
  if (bankAccount) {
    const b = normalizeBankAccount(bankAccount)!;
    if (!b.valid) throw bad("bankAccount", "bankAccount is not a valid IBAN or Polish account number");
    bankAccount = b.value;
  }
  const rawLines = o.lines ?? [];
  if (!Array.isArray(rawLines) || rawLines.length > 100) throw bad("lines", "lines must be an array of at most 100 items");
  const lines = rawLines.map((l, i): LineRead => {
    if (!l || typeof l !== "object") throw bad(`lines.${i}`, "line must be an object");
    const x = l as Record<string, unknown>;
    const name = optText(x, "name", 300) ?? "";
    const vatRate = x.vatRate === null || x.vatRate === undefined || x.vatRate === "" ? null : String(x.vatRate);
    if (vatRate !== null && !(RECEIVED_VAT_RATES as readonly string[]).includes(vatRate)) throw bad(`lines.${i}.vatRate`, "unknown VAT rate");
    return { name, netMinor: optMinor(x.netMinor, `lines.${i}.netMinor`), vatRate, grossMinor: optMinor(x.grossMinor, `lines.${i}.grossMinor`) };
  });
  const issueDate = optDate(o, "issueDate");
  const dueDate = optDate(o, "dueDate");
  if (issueDate && dueDate && dueDate < issueDate) throw bad("dueDate", "dueDate is before issueDate");
  const categoryId = optText(o, "categoryId", 36);
  if (categoryId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(categoryId)) throw bad("categoryId", "categoryId must be a UUID");
  return {
    version: o.version,
    supplierName: optText(o, "supplierName", 256),
    supplierTaxId,
    number: optText(o, "number", 100),
    issueDate,
    dueDate,
    currency,
    netMinor: optMinor(o.netMinor, "netMinor"),
    vatMinor: optMinor(o.vatMinor, "vatMinor"),
    grossMinor: optMinor(o.grossMinor, "grossMinor"),
    lines,
    bankAccount,
    categoryId: categoryId?.toLowerCase() ?? null,
    scope,
    paidOn: optDate(o, "paidOn"),
  };
}

/** Save the owner's values. With accept, the invoice must be complete and leaves the review queue. */
export async function saveReview(db: Db, id: string, d: ReviewInput, accept: boolean): Promise<ReceivedView> {
  if (accept) {
    for (const k of ["supplierName", "number", "issueDate"] as const) if (!d[k]) throw bad(k, `${k} is required`);
    if (!d.grossMinor) throw fail("invalid_amount", "grossMinor must be greater than zero", 400, { field: "grossMinor" });
  }
  await db.begin(async (tx) => {
    const [cur] = await tx`select status, version from received_invoices where id = ${id} for update`;
    if (!cur) throw fail("not_found", "Received invoice not found", 404);
    if (cur.status === "processing") throw fail("conflict", "Invoice is still being read", 409);
    if (cur.version !== d.version) throw fail("conflict", "Invoice was changed elsewhere, reload", 409);
    if (d.categoryId) {
      const [c] = await tx`select direction, archived_at from categories where id = ${d.categoryId}`;
      if (!c || c.direction !== "expense") throw bad("categoryId", "categoryId must be an expense category");
    }
    const country = d.supplierTaxId ? normalizeSupplierTaxId(d.supplierTaxId).countryCode : null;
    await tx`update received_invoices set
      supplier_name = ${d.supplierName}, supplier_tax_id = ${d.supplierTaxId}, supplier_country = ${country},
      number = ${d.number}, issue_date = ${d.issueDate}, due_date = ${d.dueDate}, currency = ${d.currency},
      net_minor = ${d.netMinor}, vat_minor = ${d.vatMinor}, gross_minor = ${d.grossMinor}, lines = ${d.lines},
      bank_account = ${d.bankAccount}, category_id = ${d.categoryId}, scope = ${d.scope}, paid_on = ${d.paidOn},
      status = ${accept || cur.status === "accepted" ? "accepted" : "review"},
      accepted_at = case when ${accept}::boolean and accepted_at is null then now() else accepted_at end,
      version = version + 1, updated_at = now()
      where id = ${id}`;
  });
  return getReceived(db, id);
}

/** Mark an accepted invoice paid or unpaid again. */
export async function setPaid(db: Db, id: string, version: number, paidOn: string | null): Promise<ReceivedView> {
  const [r] = await db`update received_invoices set paid_on = ${paidOn}, version = version + 1, updated_at = now()
    where id = ${id} and version = ${version} and status = 'accepted' returning id`;
  if (!r) {
    const cur = await getReceived(db, id);
    if (cur.status !== "accepted") throw fail("conflict", "Only accepted invoices can be marked paid", 409);
    throw fail("conflict", "Invoice was changed elsewhere, reload", 409);
  }
  return getReceived(db, id);
}

export async function removeReceived(db: Db, id: string): Promise<void> {
  if (inflight.has(id)) throw fail("conflict", "Invoice is still being read", 409);
  const [r] = await db`delete from received_invoices where id = ${id} returning id`;
  if (!r) throw fail("not_found", "Received invoice not found", 404);
}
