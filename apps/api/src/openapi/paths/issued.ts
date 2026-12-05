import { ISSUED_FIELDS, ISSUED_VAT_RATES, RECEIVED_CURRENCIES } from "../../../../../packages/domain/src/received.ts";
import { arrayOf, errors, jsonBody, jsonResponse, noContent, nullable, object, pathId, ref, type ModuleSpec } from "../common.ts";

const minor = nullable({ type: "integer", minimum: 0, maximum: 10_000_000_000, description: "Minor units" });
const text = (maxLength: number) => nullable({ type: "string", maxLength });
const version = { type: "integer", description: "Current version. A stale value returns 409." };
const viewResponse = (description = "OK") => jsonResponse(object({ invoice: ref("IssuedUpload") }), description);
const TAG = "Imported issued invoices";

export const issued: ModuleSpec = {
  tag: { name: TAG, description: "Sales invoices issued outside the app, uploaded as PDF or image, read by AI, reviewed and recorded as receivables. Never sent to KSeF." },
  schemas: {
    IssuedLine: object({
      name: { type: "string", maxLength: 300 },
      netMinor: minor,
      vatRate: { ...nullable({ type: "string", enum: [...ISSUED_VAT_RATES] }), description: "A bare np may be saved in review; accept needs np I or np II." },
      grossMinor: minor,
    }),
    IssuedExtraction: object({
      fields: {
        type: "object",
        description: `One entry per field: ${ISSUED_FIELDS.join(", ")}.`,
        additionalProperties: object({
          value: { type: ["string", "number", "null"] },
          confidence: { type: "string", enum: ["high", "low"] },
          reason: nullable({ type: "string", description: "Why the field needs checking, in Polish." }),
        }),
      },
      lines: arrayOf(ref("IssuedLine")),
      buyerCountry: nullable({ type: "string" }),
      linesMatchTotal: nullable({ type: "boolean" }),
      sellerMismatch: { ...nullable({ type: "boolean" }), description: "True when the seller NIP read from the document is not the owner's; null when either is missing." },
    }),
    IssuedUpload: object({
      id: ref("Uuid"),
      status: { type: "string", enum: ["processing", "review", "accepted"] },
      fileName: { type: "string" },
      fileMime: { type: "string", enum: ["application/pdf", "image/jpeg", "image/png", "image/webp"] },
      fileSize: { type: "integer" },
      extraction: nullable(ref("IssuedExtraction")),
      extractionError: nullable({ type: "string" }),
      fieldsRead: { type: "integer" },
      fieldsTotal: { type: "integer" },
      lowFields: arrayOf({ type: "string", enum: [...ISSUED_FIELDS] }),
      sellerMismatch: nullable({ type: "boolean" }),
      buyerName: nullable({ type: "string" }),
      buyerTaxId: nullable({ type: "string" }),
      buyerCountry: nullable({ type: "string" }),
      buyerAddress: nullable({ type: "string" }),
      number: nullable({ type: "string" }),
      issueDate: nullable(ref("Date")),
      saleDate: nullable(ref("Date")),
      dueDate: nullable(ref("Date")),
      currency: { type: "string", enum: [...RECEIVED_CURRENCIES] },
      netMinor: nullable(ref("AmountMinor")),
      vatMinor: nullable(ref("AmountMinor")),
      grossMinor: nullable(ref("AmountMinor")),
      lines: arrayOf(ref("IssuedLine")),
      linesMatchTotal: nullable({ type: "boolean" }),
      invoiceId: { ...nullable(ref("Uuid")), description: "The issued invoice created on accept." },
      acceptedAt: nullable(ref("Instant")),
      version: { type: "integer" },
      createdAt: ref("Instant"),
    }),
    IssuedReviewInput: object(
      {
        version,
        buyerName: text(256),
        buyerTaxId: { ...text(60), description: "NIP, EU VAT number or a foreign tax id; normalized. Required to accept for a Polish buyer; optional for a buyer abroad." },
        buyerCountry: { ...text(2), description: "Country of a foreign tax id, read from its prefix when omitted. Required to accept a buyer without a tax id." },
        buyerAddress: text(512),
        number: text(100),
        issueDate: nullable(ref("Date")),
        saleDate: nullable(ref("Date")),
        dueDate: nullable(ref("Date")),
        currency: { type: "string", enum: [...RECEIVED_CURRENCIES], default: "PLN" },
        netMinor: minor,
        vatMinor: minor,
        grossMinor: minor,
        lines: { ...arrayOf(ref("IssuedLine")), maxItems: 100 },
      },
      ["buyerName", "buyerTaxId", "number", "issueDate", "saleDate", "dueDate", "currency", "netMinor", "vatMinor", "grossMinor", "lines"],
    ),
  },
  paths: {
    "/invoicing/issued-uploads": {
      get: {
        tags: [TAG],
        summary: "List uploaded issued invoices (newest first, up to 1000)",
        operationId: "listIssuedUploads",
        responses: { 200: jsonResponse(object({ invoices: arrayOf(ref("IssuedUpload")) })), ...errors(401) },
      },
      post: {
        tags: [TAG],
        summary: "Upload an issued invoice file",
        description:
          "The raw request body is the file (PDF, JPEG, PNG or WebP, at most 20 MB); its type is sniffed from the bytes. A file already uploaded as a received or issued invoice returns 409. AI extraction starts in the background.",
        operationId: "uploadIssued",
        parameters: [{ name: "X-File-Name", in: "header", required: false, description: "URI-encoded original file name.", schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
        responses: { 201: viewResponse("Created"), ...errors(400, 401, 403, 409, 413) },
      },
    },
    "/invoicing/issued-uploads/{id}": {
      get: {
        tags: [TAG],
        summary: "Get an uploaded issued invoice for review",
        operationId: "getIssuedUpload",
        parameters: [pathId()],
        responses: {
          200: jsonResponse(
            object({
              invoice: ref("IssuedUpload"),
              next: nullable(
                object({
                  id: ref("Uuid"),
                  buyerName: nullable({ type: "string" }),
                  fileName: { type: "string" },
                  grossMinor: nullable(ref("AmountMinor")),
                  currency: { type: "string" },
                }),
              ),
            }),
          ),
          ...errors(400, 401, 404),
        },
      },
      put: {
        tags: [TAG],
        summary: "Save review values without accepting",
        operationId: "saveIssuedReview",
        parameters: [pathId()],
        requestBody: jsonBody(ref("IssuedReviewInput")),
        responses: { 200: viewResponse(), ...errors(400, 401, 403, 404, 409) },
      },
      delete: {
        tags: [TAG],
        summary: "Delete an upload",
        description: "409 once accepted: the file is the original of an issued invoice.",
        operationId: "deleteIssuedUpload",
        parameters: [pathId()],
        responses: { 204: noContent, ...errors(400, 401, 403, 404, 409) },
      },
    },
    "/invoicing/issued-uploads/{id}/file": {
      get: {
        tags: [TAG],
        summary: "Download the stored file",
        operationId: "getIssuedUploadFile",
        parameters: [pathId()],
        responses: {
          200: {
            description: "The original file, served inline with a restrictive CSP.",
            content: Object.fromEntries(["application/pdf", "image/jpeg", "image/png", "image/webp"].map((m) => [m, { schema: { type: "string", format: "binary" } }])),
          },
          ...errors(400, 401, 404),
        },
      },
    },
    "/invoicing/issued-uploads/{id}/accept": {
      post: {
        tags: [TAG],
        summary: "Save, accept and record as an issued invoice",
        description:
          "buyerName, buyerTaxId, number, issueDate and a positive grossMinor are required. Creates an issued invoice with origin `imported` (no series, not sent to KSeF), reusing a buyer with the same tax id or creating one. A number already used returns 409.",
        operationId: "acceptIssuedUpload",
        parameters: [pathId()],
        requestBody: jsonBody(ref("IssuedReviewInput")),
        responses: { 200: viewResponse(), ...errors(400, 401, 403, 404, 409) },
      },
    },
    "/invoicing/issued-uploads/{id}/extract": {
      post: {
        tags: [TAG],
        summary: "Run AI extraction again",
        description: "Only for uploads in `review`.",
        operationId: "retryIssuedExtraction",
        parameters: [pathId()],
        responses: { 200: viewResponse(), ...errors(400, 401, 403, 404, 409) },
      },
    },
  },
};
