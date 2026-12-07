import { arrayOf, errors, jsonBody, jsonResponse, nullable, object, pathId, query, ref, type ModuleSpec } from "../common.ts";

const period = [
  query("month", ref("Month"), "Calendar month. Mutually exclusive with from/to. Neither means the current month (Europe/Warsaw)."),
  query("from", ref("Date"), "First day, inclusive. Needs `to`."),
  query("to", ref("Date"), "Last day, inclusive. Range is capped."),
];

const flag = (name: string, description: string) => query(name, { type: "string", enum: ["1"] }, description);
const version = { type: "integer", minimum: 1, description: "Current version, for optimistic locking. A stale value returns 409." };

const transactionInput = object(
  {
    direction: ref("Direction"),
    amountMinor: ref("AmountMinor"),
    currency: { type: "string", enum: ["PLN"], default: "PLN" },
    occurredAt: ref("Instant"),
    categoryId: ref("Uuid"),
    scope: { ...ref("Scope"), default: "personal" },
    description: { type: "string", maxLength: 500 },
    merchant: { type: "string", maxLength: 200 },
  },
  ["currency", "categoryId", "scope", "description", "merchant"],
);

export const ledger: ModuleSpec = {
  tag: { name: "Ledger", description: "Categories, transactions and period summaries." },
  schemas: {
    Category: object({
      id: ref("Uuid"),
      code: { type: "string" },
      name: { type: "string" },
      direction: ref("Direction"),
      builtin: { type: "boolean" },
      archivedAt: nullable(ref("Instant")),
      usageCount: { type: "integer", description: "Non-voided transactions using it." },
    }),
    TransactionInput: transactionInput,
    Transaction: object({
      id: ref("Uuid"),
      direction: ref("Direction"),
      amountMinor: ref("AmountMinor"),
      currency: { type: "string" },
      occurredAt: ref("Instant"),
      source: { type: "string", enum: ["manual", "shortcut", "invoice_payment", "bank"] },
      categoryId: nullable(ref("Uuid")),
      categoryCode: nullable({ type: "string" }),
      scope: ref("Scope"),
      description: { type: "string" },
      merchant: nullable({ type: "string" }),
      cardAlias: nullable({ type: "string" }),
      version: { type: "integer" },
      voidedAt: nullable(ref("Instant")),
      voidReason: nullable({ type: "string" }),
      allocatedMinor: { ...ref("AmountMinor"), description: "Part already allocated to invoice payments." },
    }),
    Receivables: object({
      count: { type: "integer", description: "PLN invoices only." },
      remainingMinor: ref("AmountMinor"),
      byCurrency: arrayOf(object({ currency: { type: "string" }, count: { type: "integer" }, remainingMinor: ref("AmountMinor") })),
    }),
    Summary: object({
      from: ref("Date"),
      to: ref("Date"),
      month: nullable(ref("Month")),
      timeZone: { type: "string", example: "Europe/Warsaw" },
      currency: { type: "string", enum: ["PLN"] },
      incomeMinor: ref("AmountMinor"),
      expenseMinor: ref("AmountMinor"),
      netCashFlowMinor: ref("AmountMinor"),
      count: { type: "integer" },
      uncategorizedCount: { type: "integer" },
      scope: nullable(ref("Scope")),
      previousFrom: ref("Date"),
      previousTo: ref("Date"),
      previousMonth: nullable(ref("Month")),
      byCategory: arrayOf(
        object({
          categoryCode: nullable({ type: "string" }),
          categoryName: nullable({ type: "string" }),
          direction: ref("Direction"),
          amountMinor: ref("AmountMinor"),
          count: { type: "integer" },
          previousMinor: ref("AmountMinor"),
          deltaMinor: { type: "integer" },
          deltaPercent: nullable({ type: "integer" }),
        }),
      ),
      byScope: arrayOf(object({ scope: ref("Scope"), direction: ref("Direction"), amountMinor: ref("AmountMinor") })),
      openReceivables: ref("Receivables"),
    }),
  },
  paths: {
    "/categories": {
      get: {
        tags: ["Ledger"],
        summary: "List categories",
        operationId: "listCategories",
        parameters: [flag("includeArchived", "Include archived categories.")],
        responses: { 200: jsonResponse(object({ categories: arrayOf(ref("Category")) })), ...errors(401) },
      },
      post: {
        tags: ["Ledger"],
        summary: "Create a category",
        operationId: "createCategory",
        requestBody: jsonBody(
          object(
            {
              name: { type: "string", minLength: 1, maxLength: 60 },
              direction: ref("Direction"),
              code: { type: "string", maxLength: 32, pattern: "^[a-z0-9_]+$", description: "Derived from the name when omitted." },
            },
            ["code"],
          ),
        ),
        responses: { 201: jsonResponse(ref("Category"), "Created"), ...errors(400, 401, 403, 409) },
      },
    },
    "/categories/{id}": {
      put: {
        tags: ["Ledger"],
        summary: "Rename a category or change its direction",
        operationId: "updateCategory",
        parameters: [pathId()],
        requestBody: jsonBody(object({ name: { type: "string", minLength: 1, maxLength: 60 }, direction: ref("Direction") }, ["direction"])),
        responses: { 200: jsonResponse(ref("Category")), ...errors(400, 401, 403, 404, 409) },
      },
    },
    "/categories/{id}/archive": {
      post: {
        tags: ["Ledger"],
        summary: "Archive a category",
        operationId: "archiveCategory",
        parameters: [pathId()],
        responses: { 200: jsonResponse(ref("Category")), ...errors(401, 403, 404, 409) },
      },
    },
    "/categories/{id}/restore": {
      post: {
        tags: ["Ledger"],
        summary: "Restore an archived category",
        operationId: "restoreCategory",
        parameters: [pathId()],
        responses: { 200: jsonResponse(ref("Category")), ...errors(401, 403, 404, 409) },
      },
    },
    "/transactions": {
      get: {
        tags: ["Ledger"],
        summary: "List transactions in a period",
        operationId: "listTransactions",
        parameters: [
          ...period,
          query("direction", ref("Direction")),
          query("scope", ref("Scope")),
          query("categoryId", ref("Uuid")),
          flag("includeVoided", "Include voided entries."),
          flag("uncategorized", "Only entries without a category."),
        ],
        responses: {
          200: jsonResponse(
            object({
              from: ref("Date"),
              to: ref("Date"),
              month: nullable(ref("Month")),
              transactions: arrayOf(ref("Transaction")),
              truncated: { type: "boolean", description: "True when the list hit the server limit." },
            }),
          ),
          ...errors(400, 401),
        },
      },
      post: {
        tags: ["Ledger"],
        summary: "Create a manual transaction",
        operationId: "createTransaction",
        requestBody: jsonBody(ref("TransactionInput")),
        responses: { 201: jsonResponse(ref("Transaction"), "Created"), ...errors(400, 401, 403, 409) },
      },
    },
    "/transactions/{id}": {
      get: {
        tags: ["Ledger"],
        summary: "Get a transaction with its audit trail",
        operationId: "getTransaction",
        parameters: [pathId()],
        responses: {
          200: jsonResponse({
            allOf: [
              ref("Transaction"),
              object({
                audit: arrayOf(
                  object({
                    action: { type: "string" },
                    before: nullable({ type: "object", additionalProperties: true }),
                    after: nullable({ type: "object", additionalProperties: true }),
                    at: ref("Instant"),
                  }),
                ),
              }),
            ],
          }),
          ...errors(400, 401, 404),
        },
      },
      put: {
        tags: ["Ledger"],
        summary: "Update a transaction",
        operationId: "updateTransaction",
        parameters: [pathId()],
        requestBody: jsonBody({ allOf: [ref("TransactionInput"), object({ version })] }),
        responses: { 200: jsonResponse(ref("Transaction")), ...errors(400, 401, 403, 404, 409) },
      },
    },
    "/transactions/{id}/void": {
      post: {
        tags: ["Ledger"],
        summary: "Void a transaction",
        description: "Entries are never deleted; voiding keeps them in the audit trail.",
        operationId: "voidTransaction",
        parameters: [pathId()],
        requestBody: jsonBody(object({ version, reason: { type: "string", maxLength: 200 } }, ["reason"])),
        responses: { 200: jsonResponse(ref("Transaction")), ...errors(400, 401, 403, 404, 409) },
      },
    },
    "/summary": {
      get: {
        tags: ["Ledger"],
        summary: "Period summary with comparison to the previous period",
        operationId: "getSummary",
        parameters: [...period, query("scope", ref("Scope"))],
        responses: { 200: jsonResponse(ref("Summary")), ...errors(400, 401) },
      },
    },
  },
};
