import { PUBLIC, arrayOf, errors, jsonBody, jsonResponse, nullable, object, pathId, query, ref, type ModuleSpec, type Schema } from "../common.ts";
import { SUPPORTED_VAT_RATES } from "../../../../../packages/domain/src/invoices.ts";
import { INVOICE_CURRENCIES } from "../../../../../packages/domain/src/money.ts";

const tags = ["Invoicing"];
const str = (maxLength: number, extra: Schema = {}): Schema => ({ type: "string", maxLength, ...extra });
const language = { type: "string", enum: ["pl", "en"] };
const environment = { type: "string", enum: ["test", "demo", "prod"], description: "KSeF environment the invoice was created for." };
const ksefState = { type: "string", enum: ["not_sent", "queued", "submitted", "accepted", "rejected", "needs_reconciliation", "closed_unaccepted"] };
const numberingReset = { type: "string", enum: ["yearly", "monthly", "never"], description: "When the counter starts again at 1. `never`: one counter for the life of the series." };
const version = { type: "integer", minimum: 1, description: "Current version, for optimistic locking. A stale value returns 409." };
const receiptInput = { environment, version, buyerAccountsForTax: { type: "boolean", description: "Required only for legacyTaxReview; supply the explicit decision on both verify and confirm. Cannot change the historical declaration." }, upoXml: str(131072, { description: "Unmodified, signed single-invoice UPO v4-3, up to 128 KiB UTF-8." }) };
const receiptSummary = { environment, ksefNumber: str(35), acceptedAt: ref("Instant"), xmlSha256: str(44), upoSha256: str(64) };
const confirmed = { type: "boolean", const: true };
const laterCorrection = object({ number: str(256), sessionReference: str(256), xmlSha256: str(44), reviewToken: str(64) });
const laterReview = object({ reviewToken: str(64), nonAcceptanceConfirmed: confirmed, evidenceReference: str(300, { minLength: 8 }) });
const html = (description = "HTML document") => ({ description, content: { "text/html": { schema: { type: "string" } } } });
const pdf = (description = "PDF document") => ({ description, content: { "application/pdf": { schema: { type: "string", format: "binary" } } } });

const templateId = {
  name: "id",
  in: "path",
  required: true,
  description: "Template id, or `builtin` / `builtin-en` for the built-in Polish and English templates.",
  schema: { anyOf: [ref("Uuid"), { type: "string", enum: ["builtin", "builtin-en"] }] },
};

const gallerySlug = { name: "slug", in: "path", required: true, schema: { type: "string", enum: ["rejestr", "rachunek", "saldo", "wyciag", "kontrast"] } };

const lineInput = object(
  {
    name: str(256, { minLength: 1 }),
    unit: str(20, { description: "Defaults to `szt.` when empty." }),
    quantity: { type: "string", description: "Positive decimal, up to 6 fraction digits.", example: "1.5" },
    unitNetPrice: { type: "string", description: "Non-negative decimal, up to 8 fraction digits.", example: "1500.00" },
    vatRate: ref("VatRate"),
    lumpSumRate: {
      ...nullable(ref("LumpSumRate")),
      description: "Ryczałt rate. Omitted on a new invoice: the seller's default when the seller is on lump_sum. Null: no rate. Corrections take the lines as sent.",
    },
  },
  ["unit", "lumpSumRate"],
);

const vatMethod = { type: "string", enum: ["nbp", "income"], description: "Existing VAT conversion method, not a per-invoice election. income requires accrual and uses the income date (art. 31a(2a))." };
const servicePeriod = {
  ...nullable(object({
    from: ref("Date"), to: ref("Date"),
    incomeMethod: { type: "string", enum: ["accrual", "cash", "unknown"] }, vatMethod,
  })),
  description: "Agreed periodic USD service on an original invoice without advances. Inclusive, at most one year; to equals saleDate. Omit to keep on edit, null to clear. Not inferred from text. Frozen with the document; FA(3) uses OkresFa.",
};

const draftFields: Record<string, Schema> = {
  buyerId: ref("Uuid"),
  issueDate: ref("Date"),
  saleDate: ref("Date"),
  servicePeriod,
  dueDate: { ...ref("Date"), description: "YYYY-MM-DD, not before issueDate." },
  placeOfIssue: str(100, { description: "Truncated to 100 characters." }),
  paymentMethod: { type: "string", enum: ["transfer", "cash", "card"], default: "transfer" },
  notes: str(1000),
  lines: { ...arrayOf(lineInput), minItems: 1, maxItems: 200 },
  templateId: { ...nullable(ref("Uuid")), description: "A saved template. Null or omitted renders with the default template for the invoice language." },
  currency: { type: "string", enum: [...INVOICE_CURRENCIES], description: "Omitted: PLN on a new draft, the original's on a correction. Non-PLN invoices may only use rates `np I` or `np II`." },
  language: { ...language, description: "Document language. Omitted: the buyer's language." },
  buyerAccountsForTax: {
    ...nullable({ type: "boolean" }),
    description: "Whether the buyer must account for VAT or a similar tax on `np I` supplies. Required before issue (including either side of a correction). Null clears the choice. Omitted on creation: undecided. Omitted on edit: keep the choice for the same buyer. Cleared without `np I`. `np II` independently requires reverse charge.",
  },
  splitPayment: { type: "boolean", description: "Mechanizm podzielonej płatności (FA(3) P_18A). Omitted: false on a new draft, the original's on a correction, which cannot change it." },
  saleKind: { type: "string", enum: ["service", "goods"], description: "Omitted: service on a new draft, the original's on a correction, which cannot change it." },
  documentTitle: {
    ...nullable(str(120)),
    description: "Title printed on the document instead of `Faktura VAT` / `Faktura korygująca` (or the English ones). Trimmed; empty, null or omitted means the default. No control characters. Not sent to KSeF.",
  },
  transferTitle: {
    ...nullable(str(120)),
    description: "Transfer title printed by templates that show one, instead of the invoice number. Trimmed; empty, null or omitted means the number. No control characters. Not sent to KSeF.",
  },
};
const draftOptional = ["placeOfIssue", "paymentMethod", "notes", "templateId", "currency", "language", "splitPayment", "buyerAccountsForTax", "saleKind", "servicePeriod", "documentTitle", "transferTitle"];
const correctionReason = str(500, { minLength: 1 });

const buyerInput = object(
  {
    name: str(256, { minLength: 1 }),
    taxId: str(60, { description: "Tax id in any accepted spelling: a Polish NIP (with or without PL), an EU VAT number, or a foreign id such as a US EIN." }),
    nip: str(60, { description: "Legacy alias read when taxId is absent." }),
    countryCode: str(2, { description: "ISO 3166 alpha-2. Needed when the tax id does not carry a country prefix." }),
    language: { ...language, description: "Defaults to pl for domestic buyers, en otherwise." },
    addressLine1: str(200, { minLength: 1 }),
    addressLine2: str(200),
    email: str(200),
  },
  ["taxId", "nip", "countryCode", "language", "addressLine2", "email"],
);

const settlement = object({
  currency: { type: "string" },
  amountDueMinor: { ...ref("AmountMinor"), description: "Due after all issued corrections, in the invoice currency." },
  paidMinor: ref("AmountMinor"),
  status: ref("SettlementStatus"),
  remainingMinor: { type: "integer", description: "Negative when overpaid." },
});

const templateFields = {
  name: str(80, { minLength: 1 }),
  html: { type: "string", minLength: 1, maxLength: 200000, description: "Template source. Rejected with 400 (details.missing) when a required invoice field would not be visible." },
};

export const invoices: ModuleSpec = {
  tag: { name: "Invoicing", description: "Seller profile, buyers, invoices and corrections, payments, document templates and KSeF delivery." },
  schemas: {
    VatRate: { type: "string", enum: [...SUPPORTED_VAT_RATES], description: "`np I`: service outside Poland. `np II`: B2B service to an EU taxable person. `zw` only for VAT-exempt sellers." },
    SettlementStatus: { type: "string", enum: ["unpaid", "partially_paid", "paid", "nothing_due"] },
    LumpSumRate: { type: "string", enum: ["17", "15", "14", "12.5", "12", "10", "8.5", "5.5", "3", "2"], description: "Ryczałt od przychodów ewidencjonowanych, percent. Not sent to KSeF and not printed by built-in templates." },
    IncomeTaxForm: { type: "string", enum: ["none", "lump_sum", "scale", "linear"] },
    InvoiceLineInput: lineInput,
    InvoiceLine: object(
      {
        name: { type: "string" },
        unit: { type: "string" },
        quantity: { type: "string" },
        unitNetPrice: { type: "string" },
        vatRate: ref("VatRate"),
        lumpSumRate: { ...ref("LumpSumRate"), description: "Present only when the line has a rate." },
        netMinor: ref("AmountMinor"),
        vatMinor: { type: "integer", description: "Invoice detail only. For display: the invoice VAT is computed per rate, so line amounts may not add up to it exactly." },
        grossMinor: { type: "integer", description: "Invoice detail only." },
      },
      ["lumpSumRate", "vatMinor", "grossMinor"],
    ),
    InvoiceRateTotal: object({ vatRate: ref("VatRate"), netMinor: { type: "integer" }, vatMinor: { type: "integer" }, grossMinor: { type: "integer" } }),
    InvoiceTotals: object(
      {
        lines: arrayOf(ref("InvoiceLine")),
        byRate: arrayOf(ref("InvoiceRateTotal")),
        netMinor: { type: "integer" },
        vatMinor: { type: "integer" },
        grossMinor: { type: "integer" },
        before: { type: "object", additionalProperties: true, description: "Issued corrections only: totals of the corrected state." },
        after: { type: "object", additionalProperties: true, description: "Issued corrections only: totals after the correction." },
        delta: { type: "object", additionalProperties: true, description: "Issued corrections only: after minus before per rate. The top-level sums then equal the delta and can be negative." },
      },
      ["lines", "before", "after", "delta"],
    ),
    InvoiceDraftInput: object(draftFields, draftOptional),
    InvoiceFx: object({ rate: { type: "string", example: "3.9876" }, tableNo: { type: "string", example: "231/A/NBP/2026" }, date: ref("Date") }),
    PartySnapshot: object(
      {
        name: { type: "string" },
        nip: nullable({ type: "string" }),
        addressLine1: { type: "string" },
        addressLine2: { type: "string" },
        countryCode: { type: "string" },
        bankAccount: { type: "string" },
        bankName: { type: "string", description: "Sellers only, present when set." },
        swift: { type: "string", description: "Sellers only, present when set." },
        signatoryName: { type: "string", description: "Sellers only, present when set." },
        email: { type: "string" },
        vatStatus: { type: "string", enum: ["vat", "exempt"] },
        exemptionBasis: { type: "string" },
        kind: { type: "string", enum: ["domestic", "eu", "foreign"], description: "Non-domestic buyers only." },
        taxId: { type: "string" },
      },
      ["nip", "addressLine2", "countryCode", "bankAccount", "bankName", "swift", "signatoryName", "email", "vatStatus", "exemptionBasis", "kind", "taxId"],
    ),
    SellerProfile: object({
      name: { type: "string" },
      nip: { type: "string" },
      addressLine1: { type: "string" },
      addressLine2: { type: "string" },
      bankAccount: { type: "string" },
      bankName: { type: "string" },
      swift: { type: "string" },
      signatoryName: { type: "string" },
      incomeTaxForm: ref("IncomeTaxForm"),
      lumpSumRate: { ...nullable(ref("LumpSumRate")), description: "Default rate for new lines; set only when incomeTaxForm is lump_sum." },
      email: { type: "string" },
      vatStatus: { type: "string", enum: ["vat", "exempt"] },
      exemptionBasis: { type: "string" },
      logo: { type: "string", description: "PNG, JPEG or WebP data URI, or empty." },
      confirmedAt: nullable(ref("Instant")),
    }),
    Buyer: object({
      id: ref("Uuid"),
      name: { type: "string" },
      kind: { type: "string", enum: ["domestic", "eu", "foreign"] },
      countryCode: { type: "string" },
      taxId: { type: "string" },
      nip: nullable({ type: "string" }),
      language,
      addressLine1: { type: "string" },
      addressLine2: { type: "string" },
      email: { type: "string" },
    }),
    BuyerInput: buyerInput,
    Invoice: object({
      id: ref("Uuid"),
      kind: { type: "string", enum: ["vat", "correction"] },
      status: { type: "string", enum: ["draft", "issued"] },
      environment,
      number: nullable({ type: "string" }),
      buyerName: { type: "string" },
      currency: { type: "string" },
      issueDate: ref("Date"),
      dueDate: ref("Date"),
      amountDueMinor: { ...nullable({ type: "integer" }), description: "Null for drafts. Includes issued corrections." },
      paidMinor: ref("AmountMinor"),
      settlementStatus: { ...nullable(ref("SettlementStatus")), description: "Null for drafts and corrections." },
      remainingMinor: nullable({ type: "integer" }),
      ksefState,
      origin: { type: "string", enum: ["app", "imported"], description: "`imported`: issued outside the app and uploaded; no series, document or KSeF." },
      sourceUploadId: { ...nullable(ref("Uuid")), description: "For imported invoices, the upload whose file is the original." },
      deletedAt: { ...nullable(ref("Instant")), description: "Set on a deleted issued invoice. Only `?deleted=true` lists those." },
    }),
    InvoicePayment: object({
      id: ref("Uuid"),
      amountMinor: { ...ref("AmountMinor"), description: "PLN taken from the ledger transaction." },
      settledMinor: { ...ref("AmountMinor"), description: "Amount settled in the invoice currency." },
      transactionId: ref("Uuid"),
      occurredAt: ref("Instant"),
      transactionAmountMinor: ref("AmountMinor"),
    }),
    InvoiceSettlement: settlement,
    NumberingSeries: object({
      kind: { type: "string", enum: ["vat", "correction"] },
      code: { type: "string", example: "FV-TEST" },
      format: { type: "string", maxLength: 64, example: "FV/{NR}/{RRRR}", description: "Number template. Tokens `{NR}`, `{NR:n}` (zero padded to n, 1 to 9), `{RRRR}`, `{RR}`, `{MM}`; literals `A-Z a-z 0-9 / _ - .`." },
      reset: numberingReset,
      period: { type: "string", example: "2026", description: "Counter period of `today`: `YYYY`, `YYYY-MM` or `all`." },
      nextNumber: { type: "integer", minimum: 1, description: "Sequence value the counter gives next in `period`." },
      preview: { ...nullable({ type: "string" }), example: "FV/8/2026", description: "Number the next invoice issued today gets; numbers already held by other invoices are skipped. Null when none of the next 1000 is free." },
      previewError: { ...nullable({ type: "string" }), description: "Why `preview` is null; the series needs a higher next number or another format." },
    }),
    NumberingView: object({ environment, today: ref("Date"), series: arrayOf(ref("NumberingSeries")) }),
    InvoiceDetail: object({
      id: ref("Uuid"),
      kind: { type: "string", enum: ["vat", "correction"] },
      status: { type: "string", enum: ["draft", "issued"] },
      environment,
      number: nullable({ type: "string" }),
      version: { type: "integer" },
      deletedAt: {
        ...nullable(ref("Instant")),
        description: "Set while an issued invoice is deleted: read-only, hidden from the list, receivables and bank proposals until `POST /invoicing/invoices/{id}/restore`.",
      },
      editable: {
        type: "boolean",
        description: "Drafts: always. Issued: true while it can still be changed with `PUT /invoicing/invoices/{id}/issued` (made in the app, not yet picked up for KSeF delivery, no later issued correction).",
      },
      origin: { type: "string", enum: ["app", "imported"], description: "`imported`: issued outside the app and uploaded; no series, document or KSeF." },
      sourceUploadId: { ...nullable(ref("Uuid")), description: "For imported invoices, the upload whose file is the original." },
      buyerId: ref("Uuid"),
      buyerName: { type: "string" },
      correctedInvoiceId: nullable(ref("Uuid")),
      correctionReason: nullable({ type: "string" }),
      issueDate: ref("Date"),
      saleDate: ref("Date"),
      dueDate: ref("Date"),
      placeOfIssue: { type: "string" },
      paymentMethod: { type: "string", enum: ["transfer", "cash", "card"] },
      notes: { type: "string" },
      currency: { type: "string", enum: [...INVOICE_CURRENCIES, "EUR"], description: "EUR only on imported invoices." },
      language,
      splitPayment: { type: "boolean" },
      buyerAccountsForTax: { ...nullable({ type: "boolean" }), description: "Explicit np I decision, including a separate operator review of a frozen submission. Null: not applicable or undecided, including older invoices." },
      correctionBaseHasNpI: { type: "boolean", description: "The latest state of this original would include np I before a new correction." },
      legacyTaxReview: { type: "boolean", description: "Historical USD correction with no submission and an undecided np I. Manual receipt verification needs an explicit answer." },
      beforeHasNpI: { type: "boolean", description: "The correction includes np I in its before state, even if removed afterwards." },
      saleKind: { type: "string", enum: ["service", "goods"] },
      documentTitle: { ...nullable({ type: "string" }), description: "Owner's document title; null prints the default." },
      transferTitle: { ...nullable({ type: "string" }), description: "Owner's transfer title; null uses the invoice number." },
      servicePeriod,
      income: {
        ...nullable(object({
          status: { type: "string", enum: ["draft", "pending", "ready", "review"] },
          date: nullable(ref("Date")), fx: nullable(ref("InvoiceFx")), netPlnMinor: nullable(ref("AmountMinor")),
        })),
        description: "Only an explicit period has income data. date is the recognition date, fx.date the actual table day. Only ready has a rate and PLN revenue. Retry pending; review cash or unknown methods separately. Amounts exclude corrections.",
      },
      fx: { ...nullable(ref("InvoiceFx")), description: "NBP rate printed on non-PLN invoices; set at issue." },
      pln: {
        ...nullable(object({ netMinor: { type: "integer" }, vatMinor: { type: "integer" }, grossMinor: { type: "integer" } })),
        description: "Totals in grosze at the frozen `fx` rate, rounded half up. Null when `fx` is null. Document amounts only, not PIT revenue.",
      },
      lumpSumTaxMinor: {
        ...nullable({ type: "integer" }),
        description: "Estimated ryczałt in PLN grosze: each line's net (at `income.fx` for periodic services, otherwise the historical `fx` estimate for foreign invoices) times its rate, rounded half away from zero per line. Null when no line has a rate, for corrections, or while the relevant rate is unknown.",
      },
      amountInWords: { type: "string", description: "Amount due in words in the invoice language, e.g. `dziewięć tysięcy sto sześćdziesiąt sześć USD 66/100`. Corrections use their amount due; a negative amount starts with `minus`.", example: "nine thousand one hundred sixty-six USD 66/100" },
      lines: arrayOf(ref("InvoiceLine")),
      totals: { ...ref("InvoiceTotals"), description: "Live totals for drafts; the frozen snapshot once issued." },
      sellerSnapshot: { ...nullable(ref("PartySnapshot")), description: "Set at issue." },
      buyerSnapshot: { ...nullable(ref("PartySnapshot")), description: "Set at issue. Later buyer edits do not change it." },
      documentSha256: { ...nullable({ type: "string" }), description: "Hex SHA-256 of the issued HTML document." },
      templateId: nullable(ref("Uuid")),
      templateVersionId: nullable(ref("Uuid")),
      issuedAt: nullable(ref("Instant")),
      settlement: { ...nullable(ref("InvoiceSettlement")), description: "Issued VAT invoices only." },
      payments: arrayOf(ref("InvoicePayment")),
      corrections: arrayOf(
        object({ id: ref("Uuid"), number: nullable({ type: "string" }), status: { type: "string", enum: ["draft", "issued"] }, amountDueMinor: nullable({ type: "integer" }) }),
      ),
      ksef: object({
        state: ksefState,
        ksefNumber: nullable({ type: "string" }),
        deliveryMethod: nullable({ type: "string", enum: ["automatic", "manual"] }),
        upoAvailable: { type: "boolean" },
        sentAt: { ...nullable(ref("Instant")), description: "Queue time for automatic delivery, signed submission time for a manual receipt." },
        acceptedAt: nullable(ref("Instant")),
        cancelled: { type: "boolean", description: "A queued submission stopped by deleting the invoice before the worker picked it up. Restoring queues it again only when the environment and seller allow delivery." },
      }),
      attachments: arrayOf(ref("InvoiceAttachment")),
      share: {
        ...object({ active: { type: "boolean" }, createdAt: { ...nullable(ref("Instant")), description: "When the current link was made." } }),
        description: "The token is never shown again after it is made; only its SHA-256 is stored.",
      },
      events: { ...arrayOf(ref("InvoiceEvent")), description: "Activity, newest first, at most 200." },
    }),
    InvoiceAttachment: object({
      id: ref("Uuid"),
      fileName: { type: "string" },
      mime: { type: "string", enum: ["application/pdf", "image/jpeg", "image/png", "image/webp"] },
      size: { type: "integer" },
      createdAt: ref("Instant"),
    }),
    InvoiceEvent: object({
      kind: {
        type: "string",
        enum: ["created", "issued", "edited", "duplicated", "ksef_sent", "ksef_accepted", "ksef_rejected", "pdf_downloaded", "html_downloaded", "payment_added", "payment_removed", "share_enabled", "share_disabled", "attachment_added", "attachment_removed", "deleted", "restored"],
      },
      source: { type: "string", enum: ["web", "api", "worker"], description: "web: a browser session; api: another authenticated client; worker: the KSeF worker." },
      at: ref("Instant"),
    }),
    InvoiceTemplate: object({
      id: { type: "string", description: "Uuid, or `builtin` / `builtin-en`." },
      name: { type: "string" },
      isDefault: { type: "boolean", description: "Default for its language." },
      language,
      builtin: { type: "boolean" },
      version: { type: "integer" },
      versionId: { ...nullable(ref("Uuid")), description: "Null for built-in templates." },
      updatedAt: ref("Instant"),
    }),
    GalleryTemplate: object({ slug: { type: "string" }, name: { type: "string" }, description: { type: "string" } }),
    InvoiceTemplateDetail: { allOf: [ref("InvoiceTemplate"), object({ html: { type: "string" } })] },
    KsefSubmission: object(
      {
        state: ksefState,
        submissionId: ref("Uuid"),
        environment,
        deliveryMethod: { type: "string", enum: ["automatic", "manual"] },
        schema: { type: "string", example: "FA (3) 1-0E" },
        xmlSha256: { type: "string", description: "Base64 SHA-256 of the FA(3) XML." },
        sessionReference: nullable({ type: "string" }),
        invoiceReference: nullable({ type: "string" }),
        ksefNumber: nullable({ type: "string" }),
        statusCode: nullable({ type: "integer" }),
        statusDescription: nullable({ type: "string" }),
        acceptedAt: nullable(ref("Instant")),
        upoAvailable: { type: "boolean" },
        upoSha256: nullable({ type: "string" }),
        lastError: nullable({ type: "string" }),
        operatorNote: nullable({ type: "string" }),
        cancelledAt: { ...nullable(ref("Instant")), description: "Set while delivery remains cancelled, including after a local-only restore." },
        job: nullable(object({ state: { type: "string" }, attempts: { type: "integer" }, runAt: ref("Instant"), sellerBlockedAt: nullable(ref("Instant")), lastError: nullable({ type: "string" }) })),
        attempts: arrayOf(
          object({ kind: { type: "string" }, outcome: { type: "string" }, detail: nullable({ type: "object", additionalProperties: true }), at: ref("Instant") }),
        ),
      },
      [
        "submissionId",
        "environment",
        "schema",
        "deliveryMethod",
        "xmlSha256",
        "sessionReference",
        "invoiceReference",
        "ksefNumber",
        "statusCode",
        "statusDescription",
        "acceptedAt",
        "upoAvailable",
        "upoSha256",
        "lastError",
        "operatorNote",
        "cancelledAt",
        "job",
        "attempts",
      ],
    ),
  },
  paths: {
    "/invoicing/totals": {
      post: {
        tags,
        summary: "Compute invoice totals for the editor",
        description: "Stateless. Applies the server rounding rules so the client never does invoice arithmetic.",
        operationId: "computeInvoiceTotals",
        requestBody: jsonBody(object({ lines: arrayOf(ref("InvoiceLineInput")) })),
        responses: {
          200: jsonResponse(object({ totals: object({ netMinor: { type: "integer" }, vatMinor: { type: "integer" }, grossMinor: { type: "integer" }, byRate: arrayOf(ref("InvoiceRateTotal")) }) })),
          ...errors(400, 401, 403),
        },
      },
    },
    "/invoicing/seller": {
      get: {
        tags,
        summary: "Get the seller profile",
        operationId: "getSellerProfile",
        responses: {
          200: jsonResponse(object({ seller: nullable(ref("SellerProfile")), revision: nullable(ref("Uuid")), environment: { ...environment, description: "KSeF environment new invoices are created for." } })),
          ...errors(401),
        },
      },
      put: {
        tags,
        summary: "Create or replace the seller profile",
        description: "Any edit clears `confirmedAt`; production issuance stays blocked until the owner confirms again.",
        operationId: "updateSellerProfile",
        requestBody: jsonBody(
          object(
            {
              name: str(256, { minLength: 1 }),
              nip: str(20, { description: "Polish NIP; spaces, dashes and a PL prefix are stripped. Checksum validated." }),
              addressLine1: str(200, { minLength: 1 }),
              addressLine2: str(200),
              email: str(200),
              bankAccount: str(40, { description: "Whitespace is removed." }),
              bankName: str(100),
              swift: { ...str(11, { description: "BIC, 8 or 11 characters; upper-cased." }), pattern: "^[A-Za-z]{6}[A-Za-z0-9]{2}([A-Za-z0-9]{3})?$" },
              signatoryName: str(100, { description: "Printed under Podpisy." }),
              incomeTaxForm: { ...ref("IncomeTaxForm"), description: "Defaults to none." },
              lumpSumRate: { ...nullable(ref("LumpSumRate")), description: "Kept only when incomeTaxForm is lump_sum." },
              vatStatus: { type: "string", enum: ["vat", "exempt"] },
              exemptionBasis: str(256, { description: "Required when vatStatus is exempt." }),
              logo: str(200000, { description: "`data:image/(png|jpeg|webp);base64,...`; SVG and URLs are refused. Empty or omitted removes the logo." }),
            },
            ["addressLine2", "email", "bankAccount", "bankName", "swift", "signatoryName", "incomeTaxForm", "lumpSumRate", "exemptionBasis", "logo"],
          ),
        ),
        responses: { 200: jsonResponse(ref("Ok")), ...errors(400, 401, 403) },
      },
    },
    "/invoicing/seller/confirm": {
      post: {
        tags,
        summary: "Confirm the saved seller profile as its owner",
        description: "Review the current saved revision and environment first. Edits invalidate all confirmations. Does not enable production or queue invoices.",
        operationId: "confirmSellerProfile",
        requestBody: jsonBody(object({ confirmed: { type: "boolean", enum: [true] }, revision: ref("Uuid"), environment })),
        responses: { 200: jsonResponse(ref("Ok")), ...errors(400, 401, 403, 409) },
      },
    },
    "/invoicing/numbering": {
      get: {
        tags,
        summary: "Get invoice numbering",
        description: "VAT and correction series of the current KSeF environment, with the counter of today's period.",
        operationId: "getInvoiceNumbering",
        responses: { 200: jsonResponse(ref("NumberingView")), ...errors(401) },
      },
    },
    "/invoicing/numbering/{kind}": {
      put: {
        tags,
        summary: "Update a numbering series",
        description:
          "Changes the template and reset of the series. Issued invoices keep their numbers. `nextNumber` sets the counter of today's period; a lower value is allowed because issuing skips numbers already taken. A yearly series needs a year token, a monthly one `{MM}` and a year token.",
        operationId: "updateInvoiceNumbering",
        parameters: [{ name: "kind", in: "path", required: true, schema: { type: "string", enum: ["vat", "correction"] } }],
        requestBody: jsonBody(
          object(
            {
              format: { type: "string", minLength: 1, maxLength: 64, example: "FV/{NR:3}/{MM}/{RRRR}" },
              reset: numberingReset,
              nextNumber: { ...nullable({ type: "integer", minimum: 1, maximum: 999999999 }), description: "Omitted or null keeps the counter." },
            },
            ["nextNumber"],
          ),
        ),
        responses: { 200: jsonResponse(ref("NumberingView")), ...errors(400, 401, 403, 409) },
      },
    },
    "/invoicing/fx-preview": {
      get: {
        tags,
        summary: "Preview the NBP rate for invoice dates",
        description: "The NBP table A mid rate the issue step would use: the last business day before the earlier of sale and issue date, or before saleDate for an income election. 503 `fx_unavailable` when NBP cannot answer.",
        operationId: "previewFx",
        parameters: [
          { ...query("currency", { type: "string", enum: INVOICE_CURRENCIES.filter((c) => c !== "PLN") }), required: true },
          { ...query("saleDate", ref("Date")), required: true },
          { ...query("issueDate", ref("Date")), required: true },
          query("vatMethod", vatMethod, "For periodic services only; saleDate is the period end."),
        ],
        responses: { 200: jsonResponse(ref("InvoiceFx")), ...errors(400, 401, 503) },
      },
    },
    "/invoicing/buyers": {
      get: {
        tags,
        summary: "List active buyers",
        operationId: "listBuyers",
        responses: { 200: jsonResponse(object({ buyers: arrayOf(ref("Buyer")) })), ...errors(401) },
      },
      post: {
        tags,
        summary: "Create a buyer",
        operationId: "createBuyer",
        requestBody: jsonBody(ref("BuyerInput")),
        responses: { 201: jsonResponse(ref("Buyer"), "Created"), ...errors(400, 401, 403) },
      },
    },
    "/invoicing/buyers/{id}": {
      put: {
        tags,
        summary: "Update a buyer",
        description: "Issued invoices keep their own buyer snapshot and do not change.",
        operationId: "updateBuyer",
        parameters: [pathId()],
        requestBody: jsonBody(ref("BuyerInput")),
        responses: { 200: jsonResponse(ref("Ok")), ...errors(400, 401, 403, 404) },
      },
    },
    "/invoicing/invoices": {
      get: {
        tags,
        summary: "List invoices with open receivables",
        description: "Newest first, at most 500. Deleted invoices are left out unless `deleted=true`, which lists only them. Receivables never count deleted invoices.",
        operationId: "listInvoices",
        parameters: [query("deleted", { type: "string", enum: ["true", "false"], default: "false" }, "`true`: only deleted invoices.")],
        responses: { 200: jsonResponse(object({ invoices: arrayOf(ref("Invoice")), openReceivables: ref("Receivables") })), ...errors(401) },
      },
      post: {
        tags,
        summary: "Create a draft VAT invoice",
        operationId: "createInvoiceDraft",
        requestBody: jsonBody(ref("InvoiceDraftInput")),
        responses: { 201: jsonResponse(ref("InvoiceDetail"), "Created"), ...errors(400, 401, 403, 422) },
      },
    },
    "/invoicing/invoices/{id}": {
      get: {
        tags,
        summary: "Get an invoice",
        operationId: "getInvoice",
        parameters: [pathId()],
        responses: { 200: jsonResponse(ref("InvoiceDetail")), ...errors(400, 401, 404) },
      },
      put: {
        tags,
        summary: "Update a draft invoice",
        description: "Only drafts can change. Issued invoices are frozen (409 `invoice_frozen`); create a correction instead. A correction draft keeps the currency and language of its original.",
        operationId: "updateInvoiceDraft",
        parameters: [pathId()],
        requestBody: jsonBody({ allOf: [ref("InvoiceDraftInput"), object({ version, correctionReason }, ["correctionReason"])] }),
        responses: { 200: jsonResponse(ref("InvoiceDetail")), ...errors(400, 401, 403, 404, 409, 422) },
      },
      delete: {
        tags,
        summary: "Delete an invoice",
        description:
          "A draft is removed for good (`mode: draft`). An issued invoice, made in the app or imported, is hidden instead (`mode: issued`): its number stays taken, its document, KSeF record and UPO are kept, the public link is dropped, payments stay attached, and a `deleted` event is recorded. Undo with `POST /invoicing/invoices/{id}/restore`. A queued KSeF submission the worker has not picked up is cancelled. Refused with 409 `ksef_in_flight` while KSeF delivery is under way or needs operator review, and 409 `invoice_has_corrections` while a correction of it (draft or issued) exists. Deleting an already deleted invoice changes nothing.",
        operationId: "deleteInvoice",
        parameters: [pathId()],
        responses: {
          200: jsonResponse(object({ ok: { type: "boolean", const: true }, mode: { type: "string", enum: ["draft", "issued"] } })),
          ...errors(400, 401, 403, 404, 409),
        },
      },
    },
    "/invoicing/invoices/{id}/restore": {
      post: {
        tags,
        summary: "Restore a deleted invoice",
        description:
          "Clears the delete and records a `restored` event. A cancelled KSeF submission resumes only if the environment, seller and tax decision allow it and it has no local FX repair; otherwise it stays cancelled until explicitly queued. A correction cannot be restored while the invoice it corrects is deleted (409 `invoice_deleted`). Restoring an invoice that is not deleted changes nothing.",
        operationId: "restoreInvoice",
        parameters: [pathId()],
        responses: { 200: jsonResponse(ref("InvoiceDetail")), ...errors(400, 401, 403, 404, 409) },
      },
    },
    "/invoicing/invoices/{id}/repair-fx": {
      post: {
        tags,
        summary: "Repair a hidden unsent USD correction without resuming delivery",
        description: "Review the cancelled XML digest, accepted original rate and invoice version. Confirm no upload, including manual. Supply buyerAccountsForTax only for unresolved np I. Archives the previous documents and restores the compatible correction locally. Stale proof, attempts or conflicting corrections block the repair.",
        operationId: "repairCorrectionFx",
        parameters: [pathId()],
        requestBody: jsonBody(object({ version, xmlSha256: str(44, { minLength: 44 }), originalRate: str(20), notSent: confirmed,
          buyerAccountsForTax: { type: "boolean" } }, ["buyerAccountsForTax"])),
        responses: { 200: jsonResponse(ref("InvoiceDetail")), ...errors(400, 401, 403, 404, 409, 422, 503) },
      },
    },
    "/invoicing/invoices/{id}/issued": {
      put: {
        tags,
        summary: "Edit an issued invoice not yet sent to KSeF",
        description:
          "Same body as the draft save. Allowed while `editable` is true: an invoice made in the app, with no KSeF submission or one still queued that the worker has not picked up, and no later issued correction. Otherwise 409 `invoice_frozen`; issue a correction instead. The number, issue time and seller snapshot stay; buyer, dates and lines come from the body. The document, its hash and a queued FA(3) XML are rebuilt and an `edited` event is recorded. An issue date in another numbering period than the number returns 400 (`field: issueDate`). Payments above the new amount due return 409 `over_allocation`.",
        operationId: "editIssuedInvoice",
        parameters: [pathId()],
        requestBody: jsonBody({ allOf: [ref("InvoiceDraftInput"), object({ version, correctionReason }, ["correctionReason"])] }),
        responses: { 200: jsonResponse(ref("InvoiceDetail")), ...errors(400, 401, 403, 404, 409, 422, 503) },
      },
    },
    "/invoicing/invoices/{id}/corrections": {
      post: {
        tags,
        summary: "Create a correction draft for an issued invoice",
        description:
          "The lines describe the full state after the correction; the document shows the difference against the latest issued state. Only an issued VAT invoice can be corrected, with the same buyer, currency and language. Answer np I separately. A change to a known prior P_18 can be corrected with zero monetary delta.",
        operationId: "createInvoiceCorrection",
        parameters: [pathId("id", "The original invoice.")],
        requestBody: jsonBody({ allOf: [ref("InvoiceDraftInput"), object({ correctionReason })] }),
        responses: { 201: jsonResponse(ref("InvoiceDetail"), "Created"), ...errors(400, 401, 403, 422) },
      },
    },
    "/invoicing/invoices/{id}/duplicate": {
      post: {
        tags,
        summary: "Create a draft like this invoice (Wystaw podobną)",
        description:
          "Copies buyer, lines, currency, language, payment method, place of issue, notes, template, document title, split payment and sale kind (not the transfer title or np I decision) into a new draft in the same environment. Refused with 403 outside the enabled environment. Issue and sale date are today; the due date keeps the original payment term in days. Corrections and imported invoices are refused with 409 `invoice_type_unsupported`.",
        operationId: "duplicateInvoice",
        parameters: [pathId("id", "The invoice to copy.")],
        responses: { 201: jsonResponse(ref("InvoiceDetail"), "Created"), ...errors(400, 401, 403, 404, 409) },
      },
    },
    "/invoicing/invoices/{id}/preview": {
      get: {
        tags,
        summary: "Render the invoice as HTML",
        description: "Drafts render live without a number; issued invoices return the stored document. Served with a restrictive document CSP.",
        operationId: "previewInvoice",
        parameters: [pathId()],
        responses: { 200: html(), ...errors(400, 401, 404, 503) },
      },
    },
    "/invoicing/invoices/{id}/document": {
      get: {
        tags,
        summary: "Download the issued HTML document",
        operationId: "downloadInvoiceDocument",
        parameters: [pathId()],
        responses: {
          200: {
            ...html("Issued document as an attachment"),
            headers: { "x-document-sha256": { description: "Hex SHA-256 of the body, as stored at issue.", schema: { type: "string" } } },
          },
          ...errors(400, 401, 404),
        },
      },
    },
    "/invoicing/invoices/{id}/pdf": {
      get: {
        tags,
        summary: "Render the invoice as PDF",
        description: "Issued invoices are rendered from the stored document, so the PDF matches it.",
        operationId: "getInvoicePdf",
        parameters: [pathId(), { name: "inline", in: "query", required: false, description: "`1` serves it inline instead of as an attachment.", schema: { type: "string", enum: ["1"] } }],
        responses: { 200: pdf(), ...errors(400, 401, 404, 503) },
      },
    },
    "/invoicing/invoices/{id}/attachments": {
      post: {
        tags,
        summary: "Attach a file to an invoice",
        description:
          "Any status. The raw request body is the file (PDF, JPEG, PNG or WebP, at most 20 MB, the same limits as received uploads); its type is sniffed from the bytes. Records `attachment_added`.",
        operationId: "addInvoiceAttachment",
        parameters: [pathId(), { name: "X-File-Name", in: "header", required: false, description: "URI-encoded original file name.", schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
        responses: { 201: jsonResponse(object({ attachment: ref("InvoiceAttachment") }), "Attached"), ...errors(400, 401, 403, 404, 413) },
      },
    },
    "/invoicing/invoices/{id}/attachments/{attachmentId}": {
      get: {
        tags,
        summary: "Download an attachment",
        description: "Served as an attachment with an RFC 5987 file name, `X-Content-Type-Options: nosniff` and a sandboxing CSP.",
        operationId: "getInvoiceAttachment",
        parameters: [pathId(), pathId("attachmentId")],
        responses: {
          200: { description: "The file", content: { "application/pdf": { schema: { type: "string", format: "binary" } }, "image/*": { schema: { type: "string", format: "binary" } } } },
          ...errors(400, 401, 404),
        },
      },
      delete: {
        tags,
        summary: "Delete an attachment",
        description: "Any status. Records `attachment_removed`.",
        operationId: "deleteInvoiceAttachment",
        parameters: [pathId(), pathId("attachmentId")],
        responses: { 200: jsonResponse(ref("Ok")), ...errors(400, 401, 403, 404) },
      },
    },
    "/invoicing/invoices/{id}/share": {
      post: {
        tags,
        summary: "Make or replace the public link",
        description:
          "Issued, app-made invoices only (409 otherwise). Returns the URL once; only the SHA-256 of its token is stored. Calling it again replaces the token, so the old link stops working. Records `share_enabled`.",
        operationId: "enableInvoiceShare",
        parameters: [pathId()],
        responses: { 201: jsonResponse(object({ url: { type: "string", format: "uri" } }), "Link made"), ...errors(400, 401, 403, 404, 409) },
      },
      delete: {
        tags,
        summary: "Turn the public link off",
        description: "Idempotent. Records `share_disabled` when a link existed.",
        operationId: "disableInvoiceShare",
        parameters: [pathId()],
        responses: { 200: jsonResponse(ref("Ok")), ...errors(400, 401, 403, 404) },
      },
    },
    "/public/invoices/{token}": {
      get: {
        ...PUBLIC,
        tags,
        summary: "Open a shared invoice",
        description:
          "No session. The stored HTML document with `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`, `Referrer-Policy: no-referrer` and a sandboxing CSP. Unknown, disabled, malformed and non-issued tokens all answer the same 404.",
        operationId: "getPublicInvoice",
        parameters: [{ name: "token", in: "path", required: true, schema: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" } }],
        responses: { 200: html(), ...errors(404) },
      },
    },
    "/public/invoices/{token}/pdf": {
      get: {
        ...PUBLIC,
        tags,
        summary: "Shared invoice as PDF",
        description: "No session. Same headers and 404 rules as the HTML.",
        operationId: "getPublicInvoicePdf",
        parameters: [{ name: "token", in: "path", required: true, schema: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" } }],
        responses: { 200: pdf(), ...errors(404, 503) },
      },
    },
    "/invoicing/invoices/{id}/income-fx": {
      post: {
        tags,
        summary: "Fill the missing NBP table for periodic income",
        description: "Issued accrual periods only. Idempotent. Does not edit the document, submission or ledger. 503 if the required table is unavailable. No client-supplied rate.",
        operationId: "fillIncomeFx",
        parameters: [pathId()],
        requestBody: jsonBody(object({ version })),
        responses: { 200: jsonResponse(ref("InvoiceDetail")), ...errors(400, 401, 403, 404, 409, 503) },
      },
    },
    "/invoicing/invoices/{id}/issue": {
      post: {
        tags,
        summary: "Issue a draft invoice",
        description:
          "Assigns the number, freezes seller, buyer and totals snapshots and stores the hashed HTML document. An undecided `np I` returns 400 (`field: buyerAccountsForTax`). Idempotent: an issued invoice returns `alreadyIssued: true`. Non-PLN invoices need an NBP rate; `fx` overrides the lookup (503 `fx_unavailable` when none is available). Missing separate income FX does not block issue; an elected common rate requires an NBP table and cannot be overridden manually. Production issuance needs a confirmed seller profile (403).",
        operationId: "issueInvoice",
        parameters: [pathId()],
        requestBody: {
          required: false,
          content: {
            "application/json": {
              schema: object(
                {
                  fx: object({
                    rate: { type: "string", pattern: "^\\d{1,6}([.,]\\d{1,6})?$", example: "3.9876" },
                    tableNo: str(40, { minLength: 1, example: "231/A/NBP/2026" }),
                    date: ref("Date"),
                  }),
                },
                ["fx"],
              ),
            },
          },
        },
        responses: {
          200: jsonResponse(object({ id: ref("Uuid"), number: { type: "string" }, alreadyIssued: { type: "boolean" }, invoice: ref("InvoiceDetail") })),
          ...errors(400, 401, 403, 404, 422, 503),
        },
      },
    },
    "/invoicing/invoices/{id}/payments": {
      post: {
        tags,
        summary: "Record a payment against an issued invoice",
        description:
          "Give either `transactionId` (link an existing income transaction) or `newTransaction` (create a business income entry). For non-PLN invoices `settledMinor` (invoice currency) is required, plus `amountMinor` when linking. Over-allocation returns 409 `over_allocation`.",
        operationId: "addInvoicePayment",
        parameters: [pathId()],
        requestBody: jsonBody(
          object(
            {
              transactionId: ref("Uuid"),
              amountMinor: { ...ref("AmountMinor"), description: "PLN to allocate from the transaction. Defaults to the lesser of its free amount and what is due." },
              newTransaction: object({ amountMinor: ref("AmountMinor"), occurredAt: ref("Instant"), description: str(500) }, ["description"]),
              settledMinor: { ...ref("AmountMinor"), description: "Invoice-currency amount settled. Must equal the payment for PLN invoices." },
            },
            ["transactionId", "amountMinor", "newTransaction", "settledMinor"],
          ),
        ),
        responses: {
          201: jsonResponse(
            object({
              paymentId: ref("Uuid"),
              transactionId: ref("Uuid"),
              amountMinor: ref("AmountMinor"),
              settledMinor: ref("AmountMinor"),
              createdTransaction: { type: "boolean" },
              settlement: ref("InvoiceSettlement"),
            }),
            "Created",
          ),
          ...errors(400, 401, 403, 404, 409),
        },
      },
    },
    "/invoicing/invoices/{id}/payments/{paymentId}": {
      delete: {
        tags,
        summary: "Remove a payment",
        description: "Unlinks the payment; the ledger transaction stays.",
        operationId: "removeInvoicePayment",
        parameters: [pathId(), pathId("paymentId")],
        responses: { 200: jsonResponse(object({ settlement: ref("InvoiceSettlement") })), ...errors(400, 401, 403, 404) },
      },
    },
    "/invoicing/invoices/{id}/ksef": {
      get: {
        tags,
        summary: "Get the KSeF submission state",
        description: "Returns only `{ state: \"not_sent\" }` when nothing was submitted.",
        operationId: "getInvoiceKsef",
        parameters: [pathId()],
        responses: { 200: jsonResponse(ref("KsefSubmission")), ...errors(400, 401) },
      },
      post: {
        tags,
        summary: "Queue the invoice for KSeF delivery",
        description: "Idempotent: 202 when a submission was created, 200 for an existing automatic submission, 409 for a manually confirmed invoice or one closed without acceptance. New delivery without an explicit `np I` decision is refused (422). Resumes a cancelled submission after a local restore only if delivery is authorized. A correction can be sent only after its original was accepted (409). Imported invoices are never sent (400).",
        operationId: "sendInvoiceToKsef",
        parameters: [pathId()],
        responses: {
          200: jsonResponse(object({ submissionId: ref("Uuid"), state: ksefState, created: { type: "boolean", const: false } }), "Already submitted"),
          202: jsonResponse(object({ submissionId: ref("Uuid"), state: ksefState, created: { type: "boolean", const: true } }), "Queued"),
          ...errors(400, 401, 403, 404, 409, 422),
        },
      },
    },
    "/invoicing/invoices/{id}/ksef/xml": {
      get: {
        tags,
        summary: "Download the FA(3) invoice XML for manual KSeF upload",
        description: "Returns the saved submission XML or builds it from the issued invoice snapshots. Without saved XML an undecided `np I` is refused (422). Does not queue, send or change delivery status. Refuses drafts and imports (400), deleted invoices or corrections missing the accepted base in InOut (409), and unsupported or invalid FA(3) data (422). Requires the offline XSD validator (503 if unavailable).",
        operationId: "downloadInvoiceKsefXml",
        parameters: [pathId()],
        responses: { 200: { description: "FA(3) XML as a UTF-8 attachment", content: { "application/xml": { schema: { type: "string" } } } }, ...errors(400, 401, 404, 409, 422, 503) },
      },
    },
    "/invoicing/invoices/{id}/ksef/manual/verify": {
      post: {
        tags,
        summary: "Verify a manual upload receipt offline without changing the invoice",
        description: "Checks the configured signer, signed environment and invoice identity against exact FA(3) bytes. A historical USD match or eligible later held correction requires additional review. No writes. Missing verifier or signer pin returns 503.",
        operationId: "verifyManualKsefReceipt",
        parameters: [pathId()],
        requestBody: jsonBody(object(receiptInput, ["buyerAccountsForTax"])),
        responses: { 200: jsonResponse(object({ ...receiptSummary, legacyUsd: confirmed, laterCorrection }, ["legacyUsd", "laterCorrection"])), ...errors(400, 401, 403, 404, 409, 413, 422, 503) },
      },
    },
    "/invoicing/invoices/{id}/ksef/manual/confirm": {
      post: {
        tags,
        summary: "Record a verified manual KSeF acceptance and freeze the invoice",
        description: "Rechecks the receipt, reviewed number and version. Idempotent for the same evidence. Echo legacyUsd only for an exact historical match. If laterCorrection was returned, provide laterReview only with independently documented non-acceptance; this closes that later job atomically. Search misses are insufficient. A stopped rejection, 440 duplicate or restored pre-send cancellation with a finished job may be resolved for identical frozen bytes. Active or ambiguous submissions, stale corrections and reused numbers return 409. Never queues a send.",
        operationId: "confirmManualKsefReceipt",
        parameters: [pathId()],
        requestBody: jsonBody(object({ ...receiptInput, ksefNumber: str(35, { minLength: 35 }), legacyUsd: confirmed, laterReview }, ["legacyUsd", "laterReview", "buyerAccountsForTax"])),
        responses: { 200: jsonResponse(object({ ...receiptSummary, state: { type: "string", const: "accepted" }, submissionId: ref("Uuid") })), ...errors(400, 401, 403, 404, 409, 413, 422, 503) },
      },
    },
    "/invoicing/invoices/{id}/ksef/upo": {
      get: {
        tags,
        summary: "Download the KSeF UPO receipt",
        operationId: "downloadInvoiceUpo",
        parameters: [pathId()],
        responses: { 200: { description: "UPO XML as an attachment", content: { "application/xml": { schema: { type: "string" } } } }, ...errors(400, 401, 404) },
      },
    },
    "/invoicing/invoices/{id}/ksef/operator": {
      post: {
        tags,
        summary: "Run a KSeF operator action",
        description:
          "For submissions stopped at `needs_reconciliation`. `retry_reconcile` looks up the remote state again and never resends. `mark_rejected_resend` records that the operator confirmed in KSeF nothing was accepted and allows one new send; it is also allowed from `rejected`. `confirm_queued_tax` reviews an undecided queued XML without a session or invoice reference. For either delivery action on unresolved np I, supply an explicit buyerAccountsForTax and the reviewed xmlSha256. A mismatched declaration is refused (422); a stale digest or invalid state returns 409. Confirmation can release an active job immediately; a cancelled job still requires explicit resumption.",
        operationId: "ksefOperatorAction",
        parameters: [pathId()],
        requestBody: jsonBody(object({
          action: { type: "string", enum: ["retry_reconcile", "mark_rejected_resend", "confirm_queued_tax"] },
          note: str(500, { minLength: 3 }),
          buyerAccountsForTax: { type: "boolean" },
          xmlSha256: { type: "string", description: "Base64 SHA-256 of the reviewed submission XML." },
        }, ["buyerAccountsForTax", "xmlSha256"])),
        responses: { 200: jsonResponse(object({ state: { type: "string", enum: ["submitted", "queued"] } })), ...errors(400, 401, 403, 404, 409, 422) },
      },
    },
    "/invoicing/templates": {
      get: {
        tags,
        summary: "List invoice templates",
        description: "Always includes the built-in Polish and English templates first.",
        operationId: "listInvoiceTemplates",
        responses: { 200: jsonResponse(object({ templates: arrayOf(ref("InvoiceTemplate")) })), ...errors(401) },
      },
      post: {
        tags,
        summary: "Create an invoice template",
        description: "The language is fixed at creation.",
        operationId: "createInvoiceTemplate",
        requestBody: jsonBody(object({ ...templateFields, language: { ...language, default: "pl" } }, ["language"])),
        responses: { 201: jsonResponse(ref("InvoiceTemplateDetail"), "Created"), ...errors(400, 401, 403, 409) },
      },
    },
    "/invoicing/templates/gallery": {
      get: {
        tags,
        summary: "List ready-made template designs",
        operationId: "listInvoiceTemplateGallery",
        responses: { 200: jsonResponse(object({ gallery: arrayOf(ref("GalleryTemplate")) })), ...errors(401) },
      },
    },
    "/invoicing/templates/gallery/{slug}": {
      get: {
        tags,
        summary: "Get a ready-made template design with its source",
        operationId: "getInvoiceTemplateGalleryItem",
        parameters: [gallerySlug],
        responses: { 200: jsonResponse({ allOf: [ref("GalleryTemplate"), object({ html: { type: "string" } })] }), ...errors(401, 404) },
      },
      post: {
        tags,
        summary: "Add a ready-made design to the owner's templates",
        description: "Creates a template named after the design, with ` (EN)` for English; a taken name gets ` 2`, ` 3`...",
        operationId: "installInvoiceTemplateGalleryItem",
        parameters: [gallerySlug],
        requestBody: jsonBody(object({ language: { ...language, default: "pl" } }, ["language"])),
        responses: { 201: jsonResponse(ref("InvoiceTemplateDetail"), "Created"), ...errors(400, 401, 403, 404, 409) },
      },
    },
    "/invoicing/templates/{id}": {
      get: {
        tags,
        summary: "Get an invoice template with its source",
        operationId: "getInvoiceTemplate",
        parameters: [templateId],
        responses: { 200: jsonResponse(ref("InvoiceTemplateDetail")), ...errors(400, 401, 404) },
      },
      put: {
        tags,
        summary: "Save an invoice template",
        description: "A changed source creates a new version; issued invoices keep the version they were rendered with. Built-in templates cannot be edited (409).",
        operationId: "updateInvoiceTemplate",
        parameters: [templateId],
        requestBody: jsonBody(object(templateFields)),
        responses: { 200: jsonResponse(ref("InvoiceTemplateDetail")), ...errors(400, 401, 403, 404, 409) },
      },
    },
    "/invoicing/templates/{id}/default": {
      post: {
        tags,
        summary: "Make a template the default for its language",
        operationId: "setDefaultInvoiceTemplate",
        parameters: [templateId],
        responses: { 200: jsonResponse(object({ templates: arrayOf(ref("InvoiceTemplate")) })), ...errors(400, 401, 403, 404) },
      },
    },
    "/invoicing/templates/preview": {
      post: {
        tags,
        summary: "Render a template source with sample data",
        description: "Never stored. `frameToken` loads the rendered sample once via GET /invoicing/templates/preview/{token} within 5 minutes.",
        operationId: "previewInvoiceTemplate",
        requestBody: jsonBody(object({ html: templateFields.html, language: { ...language, default: "pl" } }, ["language"])),
        responses: {
          200: jsonResponse(
            object({
              html: { type: "string" },
              missing: { ...arrayOf({ type: "string" }), description: "Labels of required fields the sample output does not show." },
              frameToken: { type: "string", format: "uuid" },
            }),
          ),
          ...errors(400, 401, 403),
        },
      },
    },
    "/invoicing/templates/preview/{token}": {
      get: {
        tags,
        summary: "Load a rendered template sample for the preview frame",
        description: "Single use; 404 once taken or expired.",
        operationId: "getInvoiceTemplatePreviewFrame",
        parameters: [{ name: "token", in: "path", required: true, schema: { type: "string" } }],
        responses: { 200: html(), ...errors(401, 404) },
      },
    },
    "/invoicing/templates/preview.pdf": {
      post: {
        tags,
        summary: "Render a template source with sample data as PDF",
        operationId: "previewInvoiceTemplatePdf",
        requestBody: jsonBody(object({ html: templateFields.html, language: { ...language, default: "pl" } }, ["language"])),
        responses: { 200: pdf(), ...errors(400, 401, 403, 503) },
      },
    },
  },
};
