import type { RawExtraction } from "../../packages/domain/src/received.ts";
export type { RawExtraction };

// The model only ever sees this shape: fixed metric ids, category codes and numbers.
export interface InsightsMetric {
  id: string; // e.g. "expense.food"
  kind: "total" | "category";
  direction: "income" | "expense" | "net";
  categoryCode: string | null;
  currentMinor: number;
  previousMinor: number;
  deltaMinor: number;
  /** null when previous is zero, so a change from nothing is never reported as infinite growth. */
  deltaPercent: number | null;
}

export interface InsightsRequest {
  question: "why_spending_changed" | "month_overview";
  /** Inclusive YYYY-MM-DD bounds of the period being explained. */
  period: { from: string; to: string };
  /** The period it is compared with: the previous month, or the same number of days right before. */
  previousPeriod: { from: string; to: string };
  currency: "PLN";
  hasPreviousData: boolean;
  metrics: InsightsMetric[];
}

export interface InsightsObservation {
  metricId: string;
  text: string;
}

export interface InsightsResponse {
  summary: string;
  observations: InsightsObservation[];
}

export interface InsightsProvider {
  name: string;
  explain(req: InsightsRequest, signal: AbortSignal): Promise<InsightsResponse>;
  chat(req: ChatRequest, signal: AbortSignal): Promise<ChatResponse>;
  /** Read the fields of one received or issued invoice. Absent on providers that cannot do it. */
  extract?(req: ExtractRequest, signal: AbortSignal): Promise<RawExtraction>;
}

/**
 * One uploaded document and nothing else: its text layer, or the image itself for a photo or scan.
 * No ledger data, categories or earlier invoices are sent with it.
 */
export type ExtractRequest = ({ kind: "text"; text: string } | { kind: "image"; mime: string; base64: string }) & {
  /** Omitted for a received (cost) invoice; "issued" for a sales invoice the owner made elsewhere. */
  direction?: "received" | "issued";
};

/** One earlier turn. Assistant turns are the provider's own answer templates, never rendered numbers. */
export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  context: InsightsRequest;
  history: ChatTurn[];
  /** The owner's question with long numbers and e-mail addresses already redacted. */
  question: string;
}

/**
 * `answer` holds no digits of its own: amounts appear only as {{metricId:field}} placeholders
 * that the app fills with the numbers it computed.
 */
export interface ChatResponse {
  answer: string;
  metricIds: string[];
}
