import { RECEIVED_CURRENCIES, RECEIVED_FIELDS, RECEIVED_VAT_RATES } from "../../../../../packages/domain/src/received.ts";
import { arrayOf, errors, jsonBody, jsonResponse, noContent, nullable, object, pathId, ref, type ModuleSpec } from "../common.ts";

const minor = nullable({ type: "integer", minimum: 0, maximum: 10_000_000_000, description: "Minor units" });
const text = (maxLength: number) => nullable({ type: "string", maxLength });
const version = { type: "integer", description: "Current version. A stale value returns 409." };
const viewResponse = (description = "OK") => jsonResponse(object({ invoice: ref("ReceivedInvoice") }), description);

const line = object({
  name: { type: "string", maxLength: 300 },
  netMinor: minor,
  vatRate: nullable({ type: "string", enum: [...RECEIVED_VAT_RATES] }),
  grossMinor: minor,
});

export const received: ModuleSpec = {
  tag: { name: "Received invoices", description: "Cost invoices uploaded as PDF or image, read by AI and reviewed by the owner." },
  schemas: {
    ReceivedLine: line,
    ReceivedExtraction: object({
      fields: {
        type: "object",
        description: `One entry per field: ${RECEIVED_FIELDS.join(", ")}.`,
        additionalProperties: object({
          value: { type: ["string", "number", "null"] },
          confidence: { type: "string", enum: ["high", "low"] },
          reason: nullable({ type: "string", description: "Why the field needs checking, in Polish." }),
        }),
      },
      lines: arrayOf(ref("ReceivedLine")),
      supplierCountry: nullable({ type: "string" }),
      linesMatchTotal: nullable({ type: "boolean" }),
    }),
    ReceivedInvoice: object({
      id: ref("Uuid"),
      status: { type: "string", enum: ["processing", "review", "accepted"] },
      fileName: { type: "string" },
      fileMime: { type: "string", enum: ["application/pdf", "image/jpeg", "image/png", "image/webp"] },
      fileSize: { type: "integer" },
      extraction: nullable(ref("ReceivedExtraction")),
      extractionError: nullable({ type: "string" }),
      fieldsRead: { type: "integer" },
      fieldsTotal: { type: "integer" },
      lowFields: arrayOf({ type: "string", enum: [...RECEIVED_FIELDS] }),
      supplierName: nullable({ type: "string" }),
      supplierTaxId: nullable({ type: "string" }),
      supplierCountry: nullable({ type: "string" }),
      number: nullable({ type: "string" }),
      issueDate: nullable(ref("Date")),
      dueDate: nullable(ref("Date")),
      currency: { type: "string", enum: [...RECEIVED_CURRENCIES] },
      netMinor: nullable(ref("AmountMinor")),
      vatMinor: nullable(ref("AmountMinor")),
      grossMinor: nullable(ref("AmountMinor")),
      lines: arrayOf(ref("ReceivedLine")),
      linesMatchTotal: nullable({ type: "boolean" }),
      bankAccount: nullable({ type: "string" }),
      categoryId: nullable(ref("Uuid")),
      scope: ref("Scope"),
      paidOn: nullable(ref("Date")),
      acceptedAt: nullable(ref("Instant")),
      version: { type: "integer" },
      createdAt: ref("Instant"),
    }),
    ReceivedReviewInput: object(
      {
        version,
        supplierName: text(256),
        supplierTaxId: { ...text(60), description: "NIP, EU VAT number, or another tax id together with supplierCountry; normalized." },
        supplierCountry: { ...text(2), description: "ISO country code. Required when supplierTaxId is neither a NIP nor an EU VAT number (e.g. a US EIN)." },
        number: text(100),
        issueDate: nullable(ref("Date")),
        dueDate: nullable(ref("Date")),
        currency: { type: "string", enum: [...RECEIVED_CURRENCIES], default: "PLN" },
        netMinor: minor,
        vatMinor: minor,
        grossMinor: minor,
        lines: { ...arrayOf(ref("ReceivedLine")), maxItems: 100 },
        bankAccount: { ...text(60), description: "IBAN or Polish account number; validated." },
        categoryId: nullable({ ...ref("Uuid"), description: "Must be an expense category." }),
        scope: { ...ref("Scope"), default: "business" },
        paidOn: nullable(ref("Date")),
      },
      ["supplierName", "supplierTaxId", "number", "issueDate", "dueDate", "currency", "netMinor", "vatMinor", "grossMinor", "lines", "bankAccount", "categoryId", "scope", "paidOn"],
    ),
  },
  paths: {
    "/invoicing/received": {
      get: {
        tags: ["Received invoices"],
        summary: "List received invoices (newest first, up to 1000)",
        operationId: "listReceived",
        responses: { 200: jsonResponse(object({ invoices: arrayOf(ref("ReceivedInvoice")) })), ...errors(401) },
      },
      post: {
        tags: ["Received invoices"],
        summary: "Upload an invoice file",
        description:
          "The raw request body is the file (PDF, JPEG, PNG or WebP, at most 20 MB); its type is sniffed from the bytes. AI extraction starts in the background, so the invoice comes back as `processing`.",
        operationId: "uploadReceived",
        parameters: [{ name: "X-File-Name", in: "header", required: false, description: "URI-encoded original file name.", schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
        responses: { 201: viewResponse("Created"), ...errors(400, 401, 403, 409, 413) },
      },
    },
    "/invoicing/received/{id}": {
      get: {
        tags: ["Received invoices"],
        summary: "Get a received invoice for review",
        operationId: "getReceived",
        parameters: [pathId()],
        responses: {
          200: jsonResponse(
            object({
              invoice: ref("ReceivedInvoice"),
              supplierHistory: nullable(object({ count: { type: "integer" }, lastIssueDate: ref("Date"), categoryId: nullable(ref("Uuid")) })),
              next: nullable(
                object({
                  id: ref("Uuid"),
                  supplierName: nullable({ type: "string" }),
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
        tags: ["Received invoices"],
        summary: "Save review values without accepting",
        operationId: "saveReceivedReview",
        parameters: [pathId()],
        requestBody: jsonBody(ref("ReceivedReviewInput")),
        responses: { 200: viewResponse(), ...errors(400, 401, 403, 404, 409) },
      },
      delete: {
        tags: ["Received invoices"],
        summary: "Delete a received invoice",
        operationId: "deleteReceived",
        parameters: [pathId()],
        responses: { 204: noContent, ...errors(400, 401, 403, 404, 409) },
      },
    },
    "/invoicing/received/{id}/file": {
      get: {
        tags: ["Received invoices"],
        summary: "Download the stored file",
        operationId: "getReceivedFile",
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
    "/invoicing/received/{id}/accept": {
      post: {
        tags: ["Received invoices"],
        summary: "Save and accept",
        description: "supplierName, number, issueDate and a positive grossMinor are required to accept.",
        operationId: "acceptReceived",
        parameters: [pathId()],
        requestBody: jsonBody(ref("ReceivedReviewInput")),
        responses: { 200: viewResponse(), ...errors(400, 401, 403, 404, 409) },
      },
    },
    "/invoicing/received/{id}/paid": {
      post: {
        tags: ["Received invoices"],
        summary: "Mark an accepted invoice paid or unpaid",
        operationId: "setReceivedPaid",
        parameters: [pathId()],
        requestBody: jsonBody(object({ version, paidOn: nullable({ ...ref("Date"), description: "null marks it unpaid." }) }, ["paidOn"])),
        responses: { 200: viewResponse(), ...errors(400, 401, 403, 404, 409) },
      },
    },
    "/invoicing/received/{id}/extract": {
      post: {
        tags: ["Received invoices"],
        summary: "Run AI extraction again",
        description: "Only for invoices in `review`.",
        operationId: "retryReceivedExtraction",
        parameters: [pathId()],
        responses: { 200: viewResponse(), ...errors(400, 401, 403, 404, 409) },
      },
    },
  },
};
