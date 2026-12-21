import type { Deps } from "../../context.ts";
import { fail, uuid } from "../../../../../packages/contracts/src/index.ts";
import { periodMonth } from "../../../../../packages/domain/src/period.ts";
import { listCategories } from "../ledger/categories.ts";
import { periodQuery } from "../ledger/period-query.ts";
import { listTransactions, openReceivables, summaryWithComparison, transactionDetail } from "../ledger/service.ts";
import { invoiceDetail, listInvoices } from "../invoices/service.ts";
import { getReceived, listReceived } from "../received/service.ts";

type Args = Record<string, unknown>;

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
  run: (deps: Deps, args: Args) => Promise<Record<string, unknown>>;
}

const MONEY_NOTE = "Amounts are integers in minor units (grosze for PLN): 4200 means 42.00. The app computes every total; do not re-add amounts yourself.";

const PERIOD_PROPS = {
  month: { type: "string", pattern: "^\\d{4}-\\d{2}$", description: "Calendar month YYYY-MM. Do not combine with from/to." },
  from: { type: "string", format: "date", description: "First day YYYY-MM-DD, inclusive. Needs `to`." },
  to: { type: "string", format: "date", description: "Last day YYYY-MM-DD, inclusive. At most 731 days after `from`." },
};

const SCOPE = { type: "string", enum: ["personal", "business"] };

function text(a: Args, k: string): string | undefined {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw fail("validation_failed", `${k} must be a string`, 400, { field: k });
  return v;
}

function choice<T extends string>(a: Args, k: string, values: readonly T[]): T | undefined {
  const v = text(a, k);
  if (v === undefined) return undefined;
  if (!(values as readonly string[]).includes(v)) throw fail("validation_failed", `${k} must be one of ${values.join(", ")}`, 400, { field: k });
  return v as T;
}

function flag(a: Args, k: string): boolean {
  const v = a[k];
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") throw fail("validation_failed", `${k} must be true or false`, 400, { field: k });
  return v;
}

function period(deps: Deps, a: Args) {
  return periodQuery({ month: text(a, "month"), from: text(a, "from"), to: text(a, "to") }, deps.config.now?.() ?? new Date());
}

const SCOPES = ["personal", "business"] as const;

/** Read-only by design: every tool maps to a GET the owner UI already serves. */
export const TOOLS: Tool[] = [
  {
    name: "get_summary",
    title: "Cash-flow summary",
    description: `Income, expenses and net cash flow for a period, per category and per scope, compared with the previous period of the same length, plus open receivables from issued invoices. Without a period it uses the current month. ${MONEY_NOTE}`,
    inputSchema: { type: "object", properties: { ...PERIOD_PROPS, scope: { ...SCOPE, description: "Only personal or only business entries. Omit for both." } }, additionalProperties: false },
    run: async (deps, a) => summaryWithComparison(deps.db, period(deps, a), choice(a, "scope", SCOPES)),
  },
  {
    name: "list_transactions",
    title: "List ledger entries",
    description: `Ledger entries (income and expenses) in a period, newest first, at most 1000 (then \`truncated\` is true). Without a period it uses the current month. Voided entries are hidden unless includeVoided is true. ${MONEY_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        ...PERIOD_PROPS,
        direction: { type: "string", enum: ["income", "expense"] },
        scope: SCOPE,
        categoryId: { type: "string", format: "uuid", description: "Id from list_categories." },
        uncategorized: { type: "boolean", description: "Only entries without a category." },
        includeVoided: { type: "boolean" },
      },
      additionalProperties: false,
    },
    run: async (deps, a) => {
      const p = period(deps, a);
      const categoryId = text(a, "categoryId");
      const { transactions, truncated } = await listTransactions(deps.db, {
        period: p,
        direction: choice(a, "direction", ["income", "expense"] as const),
        scope: choice(a, "scope", SCOPES),
        categoryId: categoryId === undefined ? undefined : uuid(categoryId, "categoryId"),
        includeVoided: flag(a, "includeVoided"),
        uncategorized: flag(a, "uncategorized"),
      });
      return { from: p.from, to: p.to, month: periodMonth(p), transactions, truncated };
    },
  },
  {
    name: "get_transaction",
    title: "Ledger entry details",
    description: `One ledger entry with its category, the amount allocated to invoice payments and its change history. ${MONEY_NOTE}`,
    inputSchema: { type: "object", properties: { id: { type: "string", format: "uuid" } }, required: ["id"], additionalProperties: false },
    run: async (deps, a) => transactionDetail(deps.db, uuid(a.id, "id")),
  },
  {
    name: "list_categories",
    title: "List categories",
    description: "Income and expense categories with their ids and codes, for filtering list_transactions.",
    inputSchema: { type: "object", properties: { includeArchived: { type: "boolean" } }, additionalProperties: false },
    run: async (deps, a) => ({ categories: await listCategories(deps.db, flag(a, "includeArchived")) }),
  },
  {
    name: "list_invoices",
    title: "List sales invoices",
    description: `Sales invoices issued by the owner (drafts, issued, corrections, imported), newest first, at most 500, with payment status and KSeF state, plus the total still owed. An invoice is a receivable, not income: cash counts only when a payment is recorded. ${MONEY_NOTE}`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async (deps) => {
      const [invoices, receivables] = await Promise.all([listInvoices(deps.db), openReceivables(deps.db)]);
      return { invoices, openReceivables: receivables };
    },
  },
  {
    name: "get_invoice",
    title: "Sales invoice details",
    description: `One sales invoice with lines, totals, buyer and seller details, payments, corrections and KSeF status. ${MONEY_NOTE}`,
    inputSchema: { type: "object", properties: { id: { type: "string", format: "uuid" } }, required: ["id"], additionalProperties: false },
    run: async (deps, a) => invoiceDetail(deps.db, uuid(a.id, "id")),
  },
  {
    name: "list_received_invoices",
    title: "List received invoices",
    description: `Cost invoices the owner received and uploaded, newest first, with supplier, totals, due date and paid date. Status is processing, review (values still to confirm) or accepted. ${MONEY_NOTE}`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    // The raw extraction is large and only useful on the detail view.
    run: async (deps) => ({ invoices: (await listReceived(deps.db)).map(({ extraction: _, ...v }) => v) }),
  },
  {
    name: "get_received_invoice",
    title: "Received invoice details",
    description: `One received invoice with lines, totals and what was read from the uploaded file with per-field confidence. ${MONEY_NOTE}`,
    inputSchema: { type: "object", properties: { id: { type: "string", format: "uuid" } }, required: ["id"], additionalProperties: false },
    run: async (deps, a) => getReceived(deps.db, uuid(a.id, "id")),
  },
];
