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
  month: string;
  previousMonth: string;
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
}
