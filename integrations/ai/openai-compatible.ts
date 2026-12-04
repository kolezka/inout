// Adapter for any OpenAI-compatible chat completions endpoint with JSON schema output.
// It receives only the InsightsRequest aggregate shape; nothing else is reachable from here.
import type { ChatRequest, ChatResponse, InsightsProvider, InsightsRequest, InsightsResponse } from "./provider.ts";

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

const CHAT_SYSTEM = `Jesteś asystentem budżetu domowego w aplikacji InOut. Dostajesz wyłącznie zagregowane metryki dwóch okresów (context: period i previousPeriod, kwoty w groszach, kody kategorii) oraz pytanie właściciela.
Odpowiadaj po polsku, krótko, najwyżej cztery zdania. Nie pisz żadnych cyfr. Każdą kwotę lub zmianę wstaw jako znacznik {{metricId:pole}}, gdzie pole to current, previous, delta albo percent, a metricId pochodzi z listy metrics. Aplikacja podstawi wartości.
W metricIds podaj metryki, na których opierasz odpowiedź. Nie znasz opisów wpisów, sprzedawców ani kontrahentów i nie możesz niczego zmieniać w danych.
Gdy pytanie wykracza poza te metryki, powiedz to wprost. Nie zgaduj przyczyn spoza danych. Gdy hasPreviousData jest false, nie porównuj z poprzednim okresem.`;

const CHAT_SCHEMA = {
  name: "budget_chat_answer",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["answer", "metricIds"],
    properties: { answer: { type: "string" }, metricIds: { type: "array", items: { type: "string" } } },
  },
};

export function buildChatAnswerBody(model: string, req: ChatRequest) {
  return {
    model,
    temperature: 0.2,
    max_tokens: 500,
    response_format: { type: "json_schema", json_schema: CHAT_SCHEMA },
    messages: [
      { role: "system", content: CHAT_SYSTEM },
      { role: "user", content: JSON.stringify({ context: req.context }) },
      ...req.history.map((t) => ({ role: t.role, content: t.content })),
      { role: "user", content: req.question },
    ],
  };
}

export function openAiCompatibleProvider(opts: { baseUrl: string; apiKey: string; model: string; fetch?: typeof fetch }): InsightsProvider {
  const f = opts.fetch ?? fetch;
  async function complete(body: unknown, signal: AbortSignal): Promise<any> {
    const res = await f(`${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      // A local server may need no key; sending "Bearer " would be refused by some of them.
      headers: opts.apiKey ? { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` } : { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw new Error(`provider status ${res.status}`);
    const j: any = await res.json();
    const content = j?.choices?.[0]?.message?.content;
    return JSON.parse(typeof content === "string" ? content : "{}");
  }
  return {
    name: `openai-compatible:${opts.model}`,
    explain: (req, signal): Promise<InsightsResponse> => complete(buildChatBody(opts.model, req), signal),
    chat: (req, signal): Promise<ChatResponse> => complete(buildChatAnswerBody(opts.model, req), signal),
  };
}
