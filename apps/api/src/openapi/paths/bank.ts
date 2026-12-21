import { arrayOf, errors, jsonBody, jsonResponse, nullable, object, pathId, query, ref, type ModuleSpec } from "../common.ts";

const tags = ["Bank"];
const version = { type: "integer", minimum: 1, description: "Version of the bank row the owner saw. A stale value or a row already handled returns 409." };
const signed = { type: "integer", description: "Signed minor units: income positive, expense negative." };
const result = arrayOf(object({ id: ref("Uuid"), ok: { type: "boolean" }, error: { type: "string" }, message: { type: "string" } }, ["error", "message"]));
const items = (withTx: boolean) =>
  arrayOf(object({ id: ref("Uuid"), version, ...(withTx ? { transactionId: ref("Uuid") } : {}) }));
const createFields = {
  categoryId: ref("Uuid"),
  scope: { ...ref("Scope"), description: "Defaults to the account's scope." },
  description: { type: "string", maxLength: 500, description: "Defaults to the bank title." },
};
const confirm = (operationId: string, summary: string, description: string, body: Record<string, any>, optional: string[] = []) => ({
  post: {
    tags,
    summary,
    description,
    operationId,
    parameters: [pathId()],
    requestBody: jsonBody(object({ version, ...body }, optional)),
    responses: { 200: jsonResponse(ref("BankTransaction")), ...errors(400, 401, 403, 404, 409, 503) },
  },
});

export const bank: ModuleSpec = {
  tag: { name: "Bank", description: "Bank statement import and the review queue. Rows reach the ledger only when the owner confirms them." },
  schemas: {
    BankAccount: object({
      id: ref("Uuid"),
      name: { type: "string" },
      provider: { type: "string", enum: ["revolut", "wise", "millennium", "other"] },
      iban: nullable({ type: "string" }),
      currency: { type: "string", pattern: "^[A-Z]{3}$" },
      scope: ref("Scope"),
      connectionId: { ...nullable(ref("Uuid")), description: "Enable Banking connection that syncs this account, if any." },
      archivedAt: nullable(ref("Instant")),
    }),
    BankConnection: object({
      id: ref("Uuid"),
      aspspName: { type: "string" },
      aspspCountry: { type: "string", pattern: "^[A-Z]{2}$" },
      psuType: { type: "string", enum: ["personal", "business"] },
      status: {
        type: "string",
        enum: ["pending", "active", "reconnect_needed"],
        description: "`pending`: waiting for the bank's consent. `reconnect_needed`: consent ended or was revoked; connect the bank again.",
      },
      validUntil: { ...nullable(ref("Instant")), description: "When the bank consent ends." },
      lastSyncAt: nullable(ref("Instant")),
      lastSyncError: nullable({ type: "string" }),
      accounts: arrayOf(object({ id: ref("Uuid"), name: { type: "string" }, currency: { type: "string" }, syncedThrough: nullable(ref("Date")) })),
    }),
    BankTransaction: object({
      id: ref("Uuid"),
      accountId: ref("Uuid"),
      accountName: { type: "string", description: "Review queue only." },
      bookedOn: ref("Date"),
      amountMinor: signed,
      currency: { type: "string" },
      plnMinor: { ...nullable(signed), description: "Signed PLN. Null when the NBP rate for a foreign row could not be fetched; `reason` says why." },
      fx: nullable(object({ rate: { type: "string" }, tableNo: { type: "string" }, date: ref("Date") })),
      counterparty: { type: "string" },
      title: { type: "string" },
      status: { type: "string", enum: ["new", "matched", "created", "ignored", "transfer"] },
      reason: nullable({ type: "string" }),
      transactionId: nullable(ref("Uuid")),
      version: { type: "integer" },
    }, ["accountName"]),
    BankProposal: {
      oneOf: [
        object({ kind: { const: "match" }, transactionId: ref("Uuid"), occurredAt: ref("Instant"), description: { type: "string" }, source: { type: "string" } }),
        object({ kind: { const: "transfer" }, peerId: ref("Uuid") }),
        object({ kind: { const: "invoice" }, invoiceId: ref("Uuid"), number: { type: "string" }, remainingMinor: ref("AmountMinor") }),
      ],
    },
  },
  paths: {
    "/bank/connections": {
      get: {
        tags,
        summary: "List Enable Banking connections",
        description: "`configured` is false when the server has no Enable Banking app id and key; the list is then empty and connecting answers 503.",
        operationId: "listBankConnections",
        responses: { 200: jsonResponse(object({ configured: { type: "boolean" }, connections: arrayOf(ref("BankConnection")) })), ...errors(401) },
      },
      post: {
        tags,
        summary: "Start connecting a bank",
        description:
          "Checks the bank against Enable Banking's list, stores a pending connection with a hash of a fresh `state` and returns the bank's consent URL. The bank sends the browser back to `/bank/callback` on the web app, which calls the callback endpoint.",
        operationId: "startBankConnection",
        requestBody: jsonBody(
          object({ aspspName: { type: "string", minLength: 1, maxLength: 200 }, aspspCountry: { type: "string", pattern: "^[A-Za-z]{2}$" }, psuType: { type: "string", enum: ["personal", "business"], default: "personal" } }, ["psuType"]),
        ),
        responses: { 201: jsonResponse(object({ id: ref("Uuid"), url: { type: "string", format: "uri" } }), "Created"), ...errors(400, 401, 403, 503) },
      },
    },
    "/bank/aspsps": {
      get: {
        tags,
        summary: "Banks Enable Banking offers in a country",
        operationId: "listBankAspsps",
        parameters: [{ ...query("country", { type: "string", pattern: "^[A-Za-z]{2}$" }, "Two-letter country code."), required: true }],
        responses: {
          200: jsonResponse(object({ aspsps: arrayOf(object({ name: { type: "string" }, country: { type: "string" }, psuTypes: arrayOf({ type: "string" }), maximumConsentValidity: nullable({ type: "integer" }), beta: { type: "boolean" } })) })),
          ...errors(400, 401, 503),
        },
      },
    },
    "/bank/connections/callback": {
      post: {
        tags,
        summary: "Finish connecting a bank",
        description:
          "The query parameters the bank returned. An unknown, expired (30 minutes) or already used `state` is `bank_state_invalid` and nothing is sent to Enable Banking. `error` from the bank is `bank_auth_failed`. On success the accounts are attached to existing bank accounts by identification hash, then IBAN and currency, or created.",
        operationId: "finishBankConnection",
        requestBody: jsonBody(
          object({ state: { type: "string", maxLength: 200 }, code: { type: "string", maxLength: 2000 }, error: { type: "string", maxLength: 200 }, errorDescription: { type: "string", maxLength: 1000 } }, ["code", "error", "errorDescription"]),
        ),
        responses: { 200: jsonResponse(ref("BankConnection")), ...errors(400, 401, 403, 503) },
      },
    },
    "/bank/connections/{id}/sync": {
      post: {
        tags,
        summary: "Sync a connection now",
        description:
          "Fetches booked transactions from the last synced day minus 5 days (90 days on the first run), follows `continuation_key` and stores them like a file import: the bank's `entry_reference` is the row id, otherwise the same hash and position as files. Pending rows are skipped. Lapsed or revoked consent is 409 `bank_reconnect_needed` and the connection shows `reconnect_needed`. The worker also syncs active connections every 6 hours.",
        operationId: "syncBankConnection",
        parameters: [pathId()],
        responses: {
          200: jsonResponse(
            object({
              connection: ref("BankConnection"),
              accounts: arrayOf(object({ accountId: ref("Uuid"), name: { type: "string" }, imported: { type: "integer" }, alreadyImported: { type: "integer" }, fxMissing: { type: "integer" } })),
            }),
          ),
          ...errors(401, 403, 404, 409, 503),
        },
      },
    },
    "/bank/accounts": {
      get: { tags, summary: "List bank accounts", operationId: "listBankAccounts", responses: { 200: jsonResponse(object({ accounts: arrayOf(ref("BankAccount")) })), ...errors(401) } },
      post: {
        tags,
        summary: "Create a bank account",
        description: "One account per bank account and currency. `scope` is the default for entries created from its rows.",
        operationId: "createBankAccount",
        requestBody: jsonBody(
          object(
            {
              name: { type: "string", minLength: 1, maxLength: 80 },
              provider: { type: "string", enum: ["revolut", "wise", "millennium", "other"] },
              currency: { type: "string", pattern: "^[A-Za-z]{3}$" },
              scope: { ...ref("Scope"), default: "personal" },
              iban: { type: "string", maxLength: 40 },
            },
            ["scope", "iban"],
          ),
        ),
        responses: { 201: jsonResponse(ref("BankAccount"), "Created"), ...errors(400, 401, 403) },
      },
    },
    "/bank/accounts/{id}/imports": {
      post: {
        tags,
        summary: "Import or preview a bank statement",
        description:
          "The raw body is the file: Revolut CSV (personal or Business), Wise statement CSV, Millennium CSV or MT940, UTF-8 or windows-1250, at most 20 MB. The layout is detected from the content; an unknown layout or a bad line is `bank_file_invalid` with `details.line`. Rows in another currency than the account's are `currency_mismatch`. Rows already imported (same bank id, or the same date, amount, counterparty, title and position among identical rows that day) are skipped. A foreign row gets PLN at the NBP rate before its booking date; when NBP is unavailable it is imported without PLN and a reason. With `dryRun=1` nothing is written and the preview flags PLN rows that look like an existing entry.",
        operationId: "importBankStatement",
        parameters: [
          pathId(),
          query("dryRun", { type: "string", enum: ["1"] }, "Preview only."),
          { name: "X-File-Name", in: "header", required: false, description: "URI-encoded original file name.", schema: { type: "string" } },
        ],
        requestBody: { required: true, content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
        responses: {
          200: jsonResponse(
            object({
              format: { type: "string" },
              encoding: { type: "string", enum: ["utf-8", "windows-1250"] },
              newCount: { type: "integer" },
              alreadyImported: { type: "integer" },
              rows: arrayOf(
                object({
                  line: { type: "integer" },
                  bookedOn: ref("Date"),
                  amountMinor: signed,
                  currency: { type: "string" },
                  counterparty: { type: "string" },
                  title: { type: "string" },
                  state: { type: "string", enum: ["new", "already_imported"] },
                  likelyDuplicate: { type: "boolean" },
                }),
              ),
            }),
            "Preview (dryRun=1)",
          ),
          201: jsonResponse(object({ format: { type: "string" }, encoding: { type: "string" }, imported: { type: "integer" }, alreadyImported: { type: "integer" }, fxMissing: { type: "integer" } }), "Imported"),
          ...errors(400, 401, 403, 404, 413),
        },
      },
    },
    "/bank/review": {
      get: {
        tags,
        summary: "Bank rows waiting for review",
        description: `Open rows, newest first, at most 500. Each has at most one proposal (an invoice payment, a transfer between own accounts or a matching ledger entry within 3 days), proposed only when exactly one candidate exists, and defaults for creating an entry.`,
        operationId: "bankReviewQueue",
        responses: {
          200: jsonResponse(
            object({
              rows: arrayOf({ allOf: [ref("BankTransaction"), object({ proposal: nullable(ref("BankProposal")), defaults: object({ categoryId: nullable(ref("Uuid")), scope: ref("Scope") }) })] }),
              truncated: { type: "boolean" },
            }),
          ),
          ...errors(401),
        },
      },
    },
    "/bank/review/count": {
      get: { tags, summary: "Number of bank rows waiting for review", operationId: "bankReviewCount", responses: { 200: jsonResponse(object({ count: { type: "integer" } })), ...errors(401) } },
    },
    "/bank/transactions/{id}/match": confirm("matchBankTransaction", "Match to an existing entry", "The entry must have the same direction and PLN amount and lie within 3 days; otherwise 409 `match_mismatch`.", { transactionId: ref("Uuid") }),
    "/bank/transactions/{id}/create": confirm("createFromBankTransaction", "Create a ledger entry", "Creates a PLN entry with source `bank`. A foreign row without PLN fetches the NBP rate first; 503 `fx_unavailable` when there is still none.", createFields, ["categoryId", "scope", "description"]),
    "/bank/transactions/{id}/transfer": confirm("markBankTransfer", "Mark as a transfer between own accounts", "No ledger entry is created. With `peerId` the other side is closed too.", { peerId: ref("Uuid") }, ["peerId"]),
    "/bank/transactions/{id}/ignore": confirm("ignoreBankTransaction", "Ignore", "Closes the row without a ledger entry.", {}),
    "/bank/transactions/{id}/settle": {
      post: {
        ...confirm("settleInvoiceFromBank", "Record as an invoice payment", "Incoming rows only. Creates the income entry and the invoice payment in one transaction through the payments path; over-allocation is 409.", { invoiceId: ref("Uuid") }).post,
        responses: { 200: jsonResponse({ allOf: [ref("BankTransaction"), object({ paymentId: ref("Uuid"), settlement: { type: "object" } })] }), ...errors(400, 401, 403, 404, 409, 503) },
      },
    },
    "/bank/review/accept-matches": {
      post: {
        tags,
        summary: "Accept several proposed matches",
        description: "Each item runs on its own; one stale row does not undo the others.",
        operationId: "acceptBankMatches",
        requestBody: jsonBody(object({ items: { ...items(true), maxItems: 200 } })),
        responses: { 200: jsonResponse(object({ results: result })), ...errors(400, 401, 403) },
      },
    },
    "/bank/review/create-all": {
      post: {
        tags,
        summary: "Create entries for several rows with one category",
        description: "Each item runs on its own; one stale row does not undo the others.",
        operationId: "createAllFromBank",
        requestBody: jsonBody(object({ items: { ...items(false), maxItems: 200 }, ...createFields }, ["categoryId", "scope", "description"])),
        responses: { 200: jsonResponse(object({ results: result })), ...errors(400, 401, 403) },
      },
    },
  },
};
