import { arrayOf, errors, jsonBody, jsonResponse, nullable, object, query, ref, type ModuleSpec } from "../common.ts";

const tags = ["Insights"];
const range = object({ from: ref("Date"), to: ref("Date") });

export const insights: ModuleSpec = {
  tag: { name: "Insights", description: "Period metrics computed by the app and optional AI explanations of them." },
  schemas: {
    InsightsMetric: object({
      id: { type: "string", example: "expense.food", description: "`total.income`, `total.expense`, `total.net` or `<direction>.<categoryCode|uncategorized>`." },
      kind: { type: "string", enum: ["total", "category"] },
      direction: { type: "string", enum: ["income", "expense", "net"] },
      categoryCode: nullable({ type: "string" }),
      currentMinor: ref("AmountMinor"),
      previousMinor: ref("AmountMinor"),
      deltaMinor: { type: "integer" },
      deltaPercent: nullable({ type: "number", description: "One decimal place. null when the previous value is zero." }),
    }),
    InsightsContext: object({
      question: { type: "string", enum: ["why_spending_changed", "month_overview"] },
      period: range,
      previousPeriod: { ...range, description: "The previous month, or the same number of days right before." },
      currency: { type: "string", enum: ["PLN"] },
      hasPreviousData: { type: "boolean" },
      metrics: arrayOf(ref("InsightsMetric")),
    }),
    InsightsExplanation: object({
      summary: { type: "string", maxLength: 600 },
      observations: arrayOf(object({ metricId: { type: "string" }, text: { type: "string", maxLength: 600 } })),
    }),
    InsightsExplainResult: object({
      status: {
        type: "string",
        enum: ["ok", "disabled", "no_data", "limited", "unavailable"],
        description: "`limited`: monthly AI limit reached. `unavailable`: the provider failed or timed out. Only `ok` carries an explanation.",
      },
      context: ref("InsightsContext"),
      explanation: nullable(ref("InsightsExplanation")),
    }),
  },
  paths: {
    "/insights/context": {
      get: {
        tags,
        summary: "Metrics for a period and its previous period",
        operationId: "getInsightsContext",
        parameters: [
          query("month", ref("Month"), "Calendar month. Mutually exclusive with from/to. Neither means the current month (Europe/Warsaw)."),
          query("from", ref("Date"), "First day, inclusive. Needs `to`."),
          query("to", ref("Date"), "Last day, inclusive. At most 731 days."),
        ],
        responses: {
          200: jsonResponse({
            allOf: [ref("InsightsContext"), object({ ai: object({ enabled: { type: "boolean" }, provider: nullable({ type: "string" }) }) })],
          }),
          ...errors(400, 401),
        },
      },
    },
    "/insights/explain": {
      post: {
        tags,
        summary: "Explain a period with AI",
        operationId: "explainPeriod",
        description:
          "AI outcomes are reported in `status` with HTTP 200, never as an error status. Only metric ids, category codes and amounts reach the provider; owner-made category codes are aliased. Observations that cite unknown metrics are dropped (at most 8).",
        requestBody: jsonBody(
          object(
            {
              month: ref("Month"),
              from: ref("Date"),
              to: { ...ref("Date"), description: "Inclusive. At most 731 days after `from`." },
            },
            ["month", "from", "to"],
          ),
          "Either `month` or `from` and `to`; one of them is required.",
        ),
        responses: { 200: jsonResponse(ref("InsightsExplainResult")), ...errors(400, 401, 403) },
      },
    },
  },
};
