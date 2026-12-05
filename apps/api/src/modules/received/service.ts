// Uploaded invoices: store the file, read its fields with the configured AI, let the owner review.
// Received (cost) invoices and issued (sales) invoices made outside the app share one table, split by direction.
import { createHash } from "node:crypto";
import type { Deps } from "../../context.ts";
import type { Db } from "../../db.ts";
import { fail } from "../../../../../packages/contracts/src/index.ts";
import { localDateOf } from "../../../../../packages/domain/src/period.ts";
import {
  type Extraction,
  type IssuedExtraction,
  type LineRead,
  ISSUED_FIELDS,
  issuedLowFields,
  normalizeIssuedExtraction,
  type ReceivedCurrency,
  RECEIVED_CURRENCIES,
  RECEIVED_FIELDS,
  RECEIVED_VAT_RATES,
  ISSUED_VAT_RATES,
  linesMatch,
  lowFields,
  normalizeBankAccount,
  normalizeExtraction,
  normalizeSupplierTaxId,
} from "../../../../../packages/domain/src/received.ts";
import { parseTaxId, TaxIdError, type TaxId } from "../../../../../packages/domain/src/parties.ts";
import { isIsoDate } from "../../../../../packages/domain/src/invoices.ts";
import type { ExtractRequest } from "../../../../../integrations/ai/provider.ts";
import { effective } from "../settings/service.ts";
import { reserveAiSlot } from "../insights/routes.ts";
import { log } from "../../log.ts";
import { pdftotext } from "./pdf-text.ts";
import { createImportedInvoice } from "../invoices/service.ts";

export type Direction = "received" | "issued";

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
  lines, bank_account, category_id, scope, paid_on::text as paid_on, accepted_at, version, created_at,
  party_address, sale_date::text as sale_date, invoice_id`;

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

/** An issued upload: the counterparty is the buyer, stored in the supplier_* columns. */
export function toIssuedView(r: any) {
  const extraction = (r.extraction ?? null) as IssuedExtraction | null;
  const low = r.status === "review" ? issuedLowFields(extraction) : [];
  const read = extraction ? ISSUED_FIELDS.filter((k) => extraction.fields[k]?.value !== null && extraction.fields[k]?.value !== undefined).length : 0;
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
    fieldsTotal: ISSUED_FIELDS.length,
    lowFields: low,
    sellerMismatch: extraction?.sellerMismatch ?? null,
    buyerName: r.supplier_name ?? null,
    buyerTaxId: r.supplier_tax_id ?? null,
    buyerCountry: r.supplier_country ?? null,
    buyerAddress: r.party_address ?? null,
    number: r.number ?? null,
    issueDate: r.issue_date ?? null,
    saleDate: r.sale_date ?? null,
    dueDate: r.due_date ?? null,
    currency: r.currency as ReceivedCurrency,
    netMinor: n(r.net_minor),
    vatMinor: n(r.vat_minor),
    grossMinor: n(r.gross_minor),
    lines: (r.lines ?? []) as LineRead[],
    linesMatchTotal: linesMatch((r.lines ?? []) as LineRead[], n(r.gross_minor)),
    invoiceId: (r.invoice_id ?? null) as string | null,
    acceptedAt: r.accepted_at ? new Date(r.accepted_at).toISOString() : null,
    version: r.version as number,
    createdAt: new Date(r.created_at).toISOString(),
  };
}
export type IssuedUploadView = ReturnType<typeof toIssuedView>;
const notFound = (direction: Direction) => fail("not_found", direction === "issued" ? "Issued invoice upload not found" : "Received invoice not found", 404);

async function markInterrupted(db: Db, direction: Direction) {
  const stale = await db`select id from received_invoices where direction = ${direction} and status = 'processing' and updated_at < now() - make_interval(secs => ${STALE_MS / 1000})`;
  const ids = stale.map((r: any) => r.id as string).filter((id: string) => !inflight.has(id));
  if (ids.length) await db`update received_invoices set status = 'review', extraction_error = 'interrupted', updated_at = now() where id in ${db(ids)} and status = 'processing'`;
}

async function listRows(db: Db, direction: Direction) {
  await markInterrupted(db, direction);
  return db.unsafe(`select ${COLUMNS} from received_invoices where direction = $1 order by created_at desc limit 1000`, [direction]);
}
async function getRow(db: Db, id: string, direction: Direction) {
  const [r] = await db.unsafe(`select ${COLUMNS} from received_invoices where id = $1 and direction = $2`, [id, direction]);
  if (!r) throw notFound(direction);
  return r;
}

export const listReceived = async (db: Db): Promise<ReceivedView[]> => (await listRows(db, "received")).map(toView);
export const getReceived = async (db: Db, id: string): Promise<ReceivedView> => toView(await getRow(db, id, "received"));
export const listIssuedUploads = async (db: Db): Promise<IssuedUploadView[]> => (await listRows(db, "issued")).map(toIssuedView);
export const getIssuedUpload = async (db: Db, id: string): Promise<IssuedUploadView> => toIssuedView(await getRow(db, id, "issued"));

/** Earlier accepted invoices from the same supplier: how many, the latest date and its category. */
export async function supplierHistory(db: Db, taxId: string | null, exceptId: string) {
  if (!taxId) return null;
  const [h] = await db`select count(*)::int as n, max(issue_date)::text as last from received_invoices
    where direction = 'received' and supplier_tax_id = ${taxId} and status = 'accepted' and id <> ${exceptId}`;
  if (!h || h.n === 0) return null;
  const [c] = await db`select category_id from received_invoices where direction = 'received' and supplier_tax_id = ${taxId} and status = 'accepted' and id <> ${exceptId}
    and category_id is not null order by issue_date desc, accepted_at desc limit 1`;
  return { count: h.n as number, lastIssueDate: h.last as string, categoryId: (c?.category_id ?? null) as string | null };
}

/** The oldest other invoice still waiting for review, so the owner can move through the queue. */
export async function nextToReview(db: Db, exceptId: string, direction: Direction = "received") {
  const [r] = await db`select id, supplier_name, gross_minor, currency, file_name from received_invoices
    where direction = ${direction} and status = 'review' and id <> ${exceptId} order by created_at limit 1`;
  if (!r) return null;
  const party = (r.supplier_name ?? null) as string | null;
  const rest = { fileName: r.file_name as string, grossMinor: r.gross_minor === null ? null : Number(r.gross_minor), currency: r.currency as string };
  return direction === "issued" ? { id: r.id as string, buyerName: party, ...rest } : { id: r.id as string, supplierName: party, ...rest };
}

export async function upload(deps: Deps, fileName: string, bytes: Uint8Array): Promise<ReceivedView> {
  return getReceived(deps.db, await store(deps, fileName, bytes, "received"));
}

export async function uploadIssued(deps: Deps, fileName: string, bytes: Uint8Array): Promise<IssuedUploadView> {
  return getIssuedUpload(deps.db, await store(deps, fileName, bytes, "issued"));
}

async function store(deps: Deps, fileName: string, bytes: Uint8Array, direction: Direction): Promise<string> {
  if (!bytes.length) throw fail("validation_failed", "File is empty", 400, { field: "file" });
  if (bytes.length > MAX_FILE) throw fail("validation_failed", "File is larger than 20 MB", 413, { field: "file" });
  const mime = sniffMime(bytes);
  if (!mime) throw fail("validation_failed", "Only PDF, JPEG, PNG and WebP files are accepted", 400, { field: "file" });
  const name = fileName.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim().slice(0, 200) || "faktura";
  const sha = createHash("sha256").update(bytes).digest("hex");
  // Global across directions: one file is either a cost or a sale, never both.
  const [dup] = await deps.db`select id from received_invoices where file_sha256 = ${sha}`;
  if (dup) throw fail("conflict", "This file was already uploaded", 409, { id: dup.id });
  let row: any;
  try {
    [row] = await deps.db`insert into received_invoices (direction, file_name, file_mime, file_size, file_sha256, file_data)
      values (${direction}, ${name}, ${mime}, ${bytes.length}, ${sha}, ${bytes}) returning id`;
  } catch (e: any) {
    if (e?.errno === "23505" || e?.code === "23505") throw fail("conflict", "This file was already uploaded", 409);
    throw e;
  }
  startExtraction(deps, row.id);
  return row.id as string;
}

export async function readFile(db: Db, id: string, direction: Direction = "received"): Promise<{ mime: string; name: string; data: Uint8Array }> {
  const [r] = await db`select file_mime, file_name, file_data from received_invoices where id = ${id} and direction = ${direction}`;
  if (!r) throw notFound(direction);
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
  const [row] = await deps.db`select direction, file_mime, file_data, file_sha256 from received_invoices where id = ${id} and status = 'processing'`;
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
  const issued = row.direction === "issued";
  if (issued) req.direction = "issued";

  const today = localDateOf(deps.config.now?.() ?? new Date());
  const slot = await reserveAiSlot(deps.db, ai, { kind: "extract", period: { from: today, to: today }, hash: row.file_sha256, conversationId: null });
  if (slot.limited) return finishWithError(deps.db, id, "ai_limit");

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(ai.timeoutMs, MIN_EXTRACT_TIMEOUT_MS));
  let rawAnswer: unknown;
  try {
    rawAnswer = await ai.provider.extract(req, ac.signal);
    await deps.db`update ai_requests set outcome = 'ok' where id = ${slot.id}`;
  } catch (e) {
    await deps.db`update ai_requests set outcome = 'error' where id = ${slot.id}`;
    log("warn", "received_extract_unavailable", { name: (e as Error)?.name });
    return finishWithError(deps.db, id, "ai_unavailable");
  } finally {
    clearTimeout(timer);
  }
  if (issued) return storeIssuedExtraction(deps.db, id, rawAnswer);

  const ex: Extraction = normalizeExtraction(rawAnswer);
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

// The seller NIP read from the document is compared here with the owner's; the profile is never sent to the model.
async function storeIssuedExtraction(db: Db, id: string, rawAnswer: unknown) {
  const [seller] = await db`select nip from seller_profile where id = 1`;
  const ex = normalizeIssuedExtraction(rawAnswer, seller?.nip ?? null);
  const f = ex.fields;
  await db`update received_invoices set
    status = 'review', extraction = ${ex}, extraction_error = null, extracted_at = now(),
    supplier_name = ${f.buyerName.value}, supplier_tax_id = ${f.buyerTaxId.value}, supplier_country = ${ex.buyerCountry},
    party_address = ${f.buyerAddress.value}, number = ${f.number.value}, issue_date = ${f.issueDate.value}, sale_date = ${f.saleDate.value},
    due_date = ${f.dueDate.value}, currency = ${(f.currency.value as string | null) ?? "PLN"}, net_minor = ${f.netMinor.value},
    vat_minor = ${f.vatMinor.value}, gross_minor = ${f.grossMinor.value}, lines = ${ex.lines}, version = version + 1, updated_at = now()
    where id = ${id} and status = 'processing'`;
}

/** Run extraction again, for example after enabling AI or when the first attempt failed. */
async function restartExtraction(deps: Deps, id: string, direction: Direction): Promise<void> {
  const [r] = await deps.db`update received_invoices set status = 'processing', extraction_error = null, updated_at = now()
    where id = ${id} and direction = ${direction} and status = 'review' returning id`;
  if (!r) {
    const cur = await getRow(deps.db, id, direction);
    throw fail("conflict", `Invoice is ${cur.status}`, 409);
  }
  startExtraction(deps, id);
}
export async function retryExtraction(deps: Deps, id: string): Promise<ReceivedView> {
  await restartExtraction(deps, id, "received");
  return getReceived(deps.db, id);
}
export async function retryIssuedExtraction(deps: Deps, id: string): Promise<IssuedUploadView> {
  await restartExtraction(deps, id, "issued");
  return getIssuedUpload(deps.db, id);
}

export interface ReviewInput {
  version: number;
  supplierName: string | null;
  supplierTaxId: string | null;
  supplierCountry: string | null;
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

export function parseReview(body: unknown, rates: readonly string[] = RECEIVED_VAT_RATES): ReviewInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("body", "Body must be a JSON object");
  const o = body as Record<string, unknown>;
  if (typeof o.version !== "number" || !Number.isSafeInteger(o.version)) throw bad("version", "version is required");
  const currency = (o.currency ?? "PLN") as ReceivedCurrency;
  if (!(RECEIVED_CURRENCIES as readonly string[]).includes(currency)) throw fail("unsupported_currency", "currency must be PLN, EUR or USD", 400, { field: "currency" });
  const scope = (o.scope ?? "business") as string;
  if (scope !== "personal" && scope !== "business") throw bad("scope", "scope must be personal or business");
  const givenCountry = optText(o, "supplierCountry", 2)?.toUpperCase() ?? null;
  if (givenCountry && !/^[A-Z]{2}$/.test(givenCountry)) throw bad("supplierCountry", "supplierCountry must be a two-letter ISO code");
  let supplierTaxId = optText(o, "supplierTaxId", 60);
  let supplierCountry: string | null = null;
  if (supplierTaxId) {
    try {
      const t = normalizeSupplierTaxId(supplierTaxId, givenCountry ?? undefined);
      supplierTaxId = t.value;
      supplierCountry = t.countryCode;
    } catch (e) {
      if (!(e instanceof TaxIdError)) throw e;
      // A tax id that is neither a NIP nor an EU VAT number (e.g. a US EIN) is valid once its country is known.
      if (!givenCountry) throw bad("supplierCountry", "supplierCountry is required for a tax id that is not a NIP or an EU VAT number");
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
    if (vatRate !== null && !rates.includes(vatRate)) throw bad(`lines.${i}.vatRate`, "unknown VAT rate");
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
    supplierCountry,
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
    const [cur] = await tx`select status, version from received_invoices where id = ${id} and direction = 'received' for update`;
    if (!cur) throw notFound("received");
    if (cur.status === "processing") throw fail("conflict", "Invoice is still being read", 409);
    if (cur.version !== d.version) throw fail("conflict", "Invoice was changed elsewhere, reload", 409);
    if (d.categoryId) {
      const [c] = await tx`select direction, archived_at from categories where id = ${d.categoryId}`;
      if (!c || c.direction !== "expense") throw bad("categoryId", "categoryId must be an expense category");
    }
    await tx`update received_invoices set
      supplier_name = ${d.supplierName}, supplier_tax_id = ${d.supplierTaxId}, supplier_country = ${d.supplierCountry},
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
    where id = ${id} and direction = 'received' and version = ${version} and status = 'accepted' returning id`;
  if (!r) {
    const cur = await getReceived(db, id);
    if (cur.status !== "accepted") throw fail("conflict", "Only accepted invoices can be marked paid", 409);
    throw fail("conflict", "Invoice was changed elsewhere, reload", 409);
  }
  return getReceived(db, id);
}

export async function removeReceived(db: Db, id: string, direction: Direction = "received"): Promise<void> {
  // Existence first, so the other direction's processing state is never revealed.
  await getRow(db, id, direction);
  if (inflight.has(id)) throw fail("conflict", "Invoice is still being read", 409);
  // An accepted issued upload is the original of a frozen invoice, so it stays.
  const [r] = await db`delete from received_invoices where id = ${id} and direction = ${direction} and invoice_id is null returning id`;
  if (r) return;
  await getRow(db, id, direction);
  throw fail("conflict", "This upload became an issued invoice and is its original; it cannot be deleted", 409);
}

export interface IssuedReviewInput {
  version: number;
  buyerName: string | null;
  buyerTaxId: string | null;
  buyerCountry: string | null;
  buyerAddress: string | null;
  number: string | null;
  issueDate: string | null;
  saleDate: string | null;
  dueDate: string | null;
  currency: ReceivedCurrency;
  netMinor: number | null;
  vatMinor: number | null;
  grossMinor: number | null;
  lines: LineRead[];
}

/** The buyer's tax id as recognised: NIP, EU VAT number, or a foreign id with its country. */
function parseBuyerTaxId(input: string, country: string | null): TaxId {
  try {
    return parseTaxId(input, country ?? undefined);
  } catch (e) {
    if (!(e instanceof TaxIdError)) throw e;
    throw bad("buyerTaxId", `buyerTaxId: ${e.message}`);
  }
}
const storedTaxId = (t: TaxId) => (t.kind === "eu" ? `${t.vatPrefix}${t.taxId}` : t.taxId);

/** The buyer to match on accept. A buyer abroad may have no tax id (e.g. a US company); a Polish one needs its NIP. */
function buyerIdentity(taxId: string | null, country: string | null): TaxId {
  if (taxId) return parseBuyerTaxId(taxId, country);
  if (!country || country === "PL") throw bad("buyerTaxId", "buyerTaxId is required for a Polish buyer; for a buyer abroad without one, send buyerCountry");
  return { kind: "foreign", countryCode: country, taxId: "" };
}

export function parseIssuedReview(body: unknown): IssuedReviewInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("body", "Body must be a JSON object");
  const o = body as Record<string, unknown>;
  const base = parseReview({ ...o, supplierName: o.buyerName, supplierTaxId: null, bankAccount: null, categoryId: null, scope: "business", paidOn: null }, ISSUED_VAT_RATES);
  const buyerCountry = optText(o, "buyerCountry", 2)?.toUpperCase() ?? null;
  if (buyerCountry && !/^[A-Z]{2}$/.test(buyerCountry)) throw bad("buyerCountry", "buyerCountry must be a two-letter ISO code");
  let buyerTaxId = optText(o, "buyerTaxId", 60);
  let country = buyerCountry;
  if (buyerTaxId) {
    const t = parseBuyerTaxId(buyerTaxId, buyerCountry);
    buyerTaxId = storedTaxId(t);
    country = t.countryCode;
  }
  const saleDate = optDate(o, "saleDate");
  return {
    version: base.version,
    buyerName: base.supplierName,
    buyerTaxId,
    buyerCountry: country,
    buyerAddress: optText(o, "buyerAddress", 512),
    number: base.number,
    issueDate: base.issueDate,
    saleDate,
    dueDate: base.dueDate,
    currency: base.currency,
    netMinor: base.netMinor,
    vatMinor: base.vatMinor,
    grossMinor: base.grossMinor,
    lines: base.lines,
  };
}

/** Find the buyer by tax id (by name and country when it has none), or add one. An existing buyer is never changed by an import. */
async function buyerFor(tx: Db, t: TaxId, name: string, address: string | null): Promise<string> {
  const noId = !t.taxId;
  // Two accepts for the same new buyer would otherwise both miss the lookup and insert twice.
  await tx`select pg_advisory_xact_lock(hashtext(${"buyer:" + t.kind + t.countryCode + t.taxId + (noId ? name.trim().toLowerCase() : "")}))`;
  const [found] =
    t.kind === "domestic"
      ? await tx`select id from buyers where archived_at is null and nip = ${t.taxId} order by created_at limit 1`
      : noId
        ? await tx`select id from buyers where archived_at is null and kind = ${t.kind} and country_code = ${t.countryCode} and tax_id = '' and lower(trim(name)) = ${name.trim().toLowerCase()} order by created_at limit 1`
        : await tx`select id from buyers where archived_at is null and kind = ${t.kind} and country_code = ${t.countryCode} and tax_id = ${t.taxId} order by created_at limit 1`;
  if (found) return found.id;
  const [b] = await tx`insert into buyers (name, kind, country_code, tax_id, nip, language, address_line1)
    values (${name.slice(0, 256)}, ${t.kind}, ${t.countryCode}, ${t.taxId}, ${t.kind === "domestic" ? t.taxId : null}, ${t.kind === "domestic" ? "pl" : "en"}, ${(address ?? "").slice(0, 200)})
    returning id`;
  return b.id;
}

/**
 * Save the owner's values of an issued upload. With accept, it becomes an issued receivable in invoices,
 * in the same transaction; after that the upload is the invoice's original and cannot change.
 */
export async function saveIssuedReview(deps: Deps, id: string, d: IssuedReviewInput, accept: boolean): Promise<IssuedUploadView> {
  let net = d.netMinor;
  let vat = d.vatMinor;
  if (accept) {
    for (const k of ["buyerName", "number", "issueDate"] as const) if (!d[k]) throw bad(k, `${k} is required`);
    buyerIdentity(d.buyerTaxId, d.buyerCountry);
    if (!d.grossMinor) throw fail("invalid_amount", "grossMinor must be greater than zero", 400, { field: "grossMinor" });
    if (net === null && vat === null) throw bad("netMinor", "netMinor and vatMinor are required");
    // One of net and VAT may be missing on the document; the other follows from the gross total.
    if (net === null) net = d.grossMinor - vat!;
    if (vat === null) vat = d.grossMinor - net;
    if (net < 0 || vat < 0 || net + vat !== d.grossMinor) throw fail("invalid_amount", "netMinor + vatMinor must equal grossMinor", 400, { field: "grossMinor" });
    const np = d.lines.findIndex((l) => l.vatRate === "np");
    if (np >= 0) throw bad(`lines.${np}.vatRate`, `lines.${np}.vatRate: choose np I or np II`);
  }
  await deps.db.begin(async (tx) => {
    const [cur] = await tx`select status, version, file_sha256 from received_invoices where id = ${id} and direction = 'issued' for update`;
    if (!cur) throw notFound("issued");
    if (cur.status === "processing") throw fail("conflict", "Invoice is still being read", 409);
    if (cur.status === "accepted") throw fail("conflict", "This invoice was already added to issued invoices and cannot change", 409);
    if (cur.version !== d.version) throw fail("conflict", "Invoice was changed elsewhere, reload", 409);
    let invoiceId: string | null = null;
    if (accept) {
      const buyerId = await buyerFor(tx as Db, buyerIdentity(d.buyerTaxId, d.buyerCountry), d.buyerName!, d.buyerAddress);
      invoiceId = await createImportedInvoice(tx as Db, deps.config.ksefEnvironment, {
        buyerId,
        number: d.number!,
        issueDate: d.issueDate!,
        saleDate: d.saleDate ?? d.issueDate!,
        dueDate: d.dueDate ?? d.issueDate!,
        currency: d.currency,
        netMinor: net!,
        vatMinor: vat!,
        grossMinor: d.grossMinor!,
        lines: d.lines,
        fileSha256: cur.file_sha256,
        buyerName: d.buyerName!,
        buyerAddress: d.buyerAddress,
      });
    }
    await tx`update received_invoices set
      supplier_name = ${d.buyerName}, supplier_tax_id = ${d.buyerTaxId}, supplier_country = ${d.buyerCountry},
      party_address = ${d.buyerAddress}, number = ${d.number}, issue_date = ${d.issueDate}, sale_date = ${d.saleDate}, due_date = ${d.dueDate},
      currency = ${d.currency}, net_minor = ${accept ? net : d.netMinor}, vat_minor = ${accept ? vat : d.vatMinor}, gross_minor = ${d.grossMinor},
      lines = ${d.lines}, invoice_id = ${invoiceId},
      status = ${accept ? "accepted" : "review"}, accepted_at = case when ${accept}::boolean then now() else null end,
      version = version + 1, updated_at = now()
      where id = ${id}`;
  });
  return getIssuedUpload(deps.db, id);
}
