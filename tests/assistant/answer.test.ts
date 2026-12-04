import { describe, expect, test } from "bun:test";
import { redactQuestion, renderAnswer } from "../../apps/api/src/modules/assistant/answer.ts";
import type { InsightsMetric } from "../../integrations/ai/provider.ts";

const m = (id: string, code: string | null, cur: number, prev: number): InsightsMetric => ({
  id, kind: "category", direction: "expense", categoryCode: code, currentMinor: cur, previousMinor: prev, deltaMinor: cur - prev, deltaPercent: prev ? Math.round(((cur - prev) / prev) * 1000) / 10 : null,
});

describe("redactQuestion", () => {
  test("long digit runs and e-mails are replaced, short numbers stay", () => {
    expect(redactQuestion("NIP 526-104-08-28 i konto PL61 1090 1014 0000 0712 1981 2874")).toBe("NIP [numer] i konto [numer]");
    expect(redactQuestion("napisz do jan.kowalski@firma.pl")).toBe("napisz do [e-mail]");
    expect(redactQuestion("ostatnie 90 dni, rok 2026")).toBe("ostatnie 90 dni, rok 2026");
  });
});

describe("renderAnswer", () => {
  const metrics = [m("expense.food", "food", 14000, 10000), m("expense.rent_jan", "rent_jan", 300000, 300000), m("expense.new", "health", 5000, 0)];
  const toLocal = new Map([["expense.food", "expense.food"], ["expense.custom_1", "expense.rent_jan"], ["expense.new", "expense.new"]]);

  test("aliased custom codes map back to local metric ids", () => {
    const r = renderAnswer("Czynsz: {{expense.custom_1:current}}", ["expense.custom_1"], metrics, toLocal);
    expect(r.parts).toEqual([{ t: "text", v: "Czynsz: " }, { t: "value", metricId: "expense.rent_jan", field: "current", minor: 300000 }]);
    expect(r.metricIds).toEqual(["expense.rent_jan"]);
  });

  test("local ids that were aliased are not accepted from the model", () => {
    const r = renderAnswer("{{expense.rent_jan:current}}", ["expense.rent_jan"], metrics, toLocal);
    expect(r.parts).toEqual([]);
    expect(r.metricIds).toEqual([]);
  });

  test("percent of a new category is null, not infinity", () => {
    expect(renderAnswer("{{expense.new:percent}}", [], metrics, toLocal).parts).toEqual([{ t: "value", metricId: "expense.new", field: "percent", minor: null }]);
  });

  test("numbers written by the model are removed with their units", () => {
    const r = renderAnswer("Wzrost o 1 299,00 zł (45,5%) w 4,3 tygodnia.", [], metrics, toLocal);
    expect(r.parts).toEqual([{ t: "text", v: "Wzrost o w tygodnia." }]);
  });
});
