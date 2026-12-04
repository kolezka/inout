// Adapter for any OpenAI-compatible chat completions endpoint with JSON schema output.
// It receives only the InsightsRequest aggregate shape; nothing else is reachable from here.
import type { InsightsProvider, InsightsRequest, InsightsResponse } from "./provider.ts";

const SYSTEM = `Jesteś asystentem budżetu domowego. Dostajesz wyłącznie zagregowane metryki (kwoty w groszach, kody kategorii).
Wyjaśnij po polsku, krótko i rzeczowo, co się zmieniło między okresem period a okresem previousPeriod. Każda obserwacja musi wskazywać metricId z listy.
Nie podawaj własnych liczb ani wyliczeń: kwoty pokaże aplikacja. Gdy deltaPercent jest null, poprzednia wartość wynosiła zero.
Gdy hasPreviousData jest false, nie porównuj z poprzednim okresem. Nie zgaduj przyczyn spoza danych.`;

const SCHEMA = {
  name: "budget_explanation",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["summary", "observations"],
    properties: {
      summary: { type: "string" },
      observations: {
        type: "array",
        items: { type: "object", additionalProperties: false, required: ["metricId", "text"], properties: { metricId: { type: "string" }, text: { type: "string" } } },
      },
    },
  },
};

export function buildChatBody(model: string, req: InsightsRequest) {
  return {
    model,
    temperature: 0.2,
    max_tokens: 600,
    response_format: { type: "json_schema", json_schema: SCHEMA },
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: JSON.stringify(req) },
    ],
  };
}

export function openAiCompatibleProvider(opts: { baseUrl: string; apiKey: string; model: string; fetch?: typeof fetch }): InsightsProvider {
  const f = opts.fetch ?? fetch;
  return {
    name: `openai-compatible:${opts.model}`,
    async explain(req, signal): Promise<InsightsResponse> {
      const res = await f(`${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
        body: JSON.stringify(buildChatBody(opts.model, req)),
        signal,
      });
      if (!res.ok) throw new Error(`provider status ${res.status}`);
      const j: any = await res.json();
      const content = j?.choices?.[0]?.message?.content;
      return JSON.parse(typeof content === "string" ? content : "{}");
    },
  };
}
