import { describe, expect, test } from "bun:test";
import { linesMatch, normalizeBankAccount, normalizeExtraction, parseReadAmount, parseReadDate, parseReadCurrency } from "../../packages/domain/src/received.ts";

describe("parseReadAmount", () => {
  test.each([
    ["1 234,56", 123456],
    ["1.234,56 zł", 123456],
    ["1,234.56", 123456],
    ["0,00", 0],
    ["12", 1200],
    ["12,5", 1250],
    ["PLN 99.99", 9999],
  ])("%s", (s, v) => expect(parseReadAmount(s)).toBe(v));
  test.each(["", "abc", "1,2,3x", "-5,00", "1.234"])("rejects %s", (s) => {
    // "1.234" is ambiguous; a three-digit fraction is never an amount.
    expect(parseReadAmount(s)).toBeNull();
  });
});

describe("dates, currency, account", () => {
  test("dates", () => {
    expect(parseReadDate("2026-12-01")).toBe("2026-12-01");
    expect(parseReadDate("1.12.2026")).toBe("2026-12-01");
    expect(parseReadDate("31/02/2026")).toBeNull();
    expect(parseReadDate("2?.12.2026")).toBeNull();
  });
  test("currency", () => {
    expect(parseReadCurrency("zł")).toBe("PLN");
    expect(parseReadCurrency("€")).toBe("EUR");
    expect(parseReadCurrency("GBP")).toBeNull();
  });
  test("account: IBAN check and bare Polish account", () => {
    expect(normalizeBankAccount("PL61 1090 1014 0000 0712 1981 2874")).toEqual({ value: "PL61109010140000071219812874", valid: true });
    expect(normalizeBankAccount("61109010140000071219812874")!.valid).toBe(true);
    expect(normalizeBankAccount("PL61109010140000071219812875")!.valid).toBe(false);
  });
});

describe("normalizeExtraction", () => {
  test("missing required fields are low, missing optional fields are not", () => {
    const e = normalizeExtraction({ fields: {} });
    expect(e.fields.supplierName).toMatchObject({ value: null, confidence: "low" });
    expect(e.fields.grossMinor.confidence).toBe("low");
    expect(e.fields.bankAccount).toMatchObject({ value: null, confidence: "high" });
  });
  test("garbage input never throws", () => {
    for (const x of [null, 1, "x", [], { fields: [] }, { fields: { gross: { value: 5, confidence: "x" } }, lines: "no" }]) {
      expect(() => normalizeExtraction(x)).not.toThrow();
    }
  });
  test("a confident model is still overruled by the checks", () => {
    const e = normalizeExtraction({ fields: { gross: { value: "abc", confidence: 1, reason: "" } } });
    expect(e.fields.grossMinor).toMatchObject({ value: null, confidence: "low" });
  });
  test("due before issue is flagged", () => {
    const e = normalizeExtraction({
      fields: { issueDate: { value: "2026-12-10", confidence: 1, reason: "" }, dueDate: { value: "2026-12-01", confidence: 1, reason: "" } },
    });
    expect(e.fields.dueDate.confidence).toBe("low");
  });
  test("lines sum check", () => {
    expect(linesMatch([{ grossMinor: 100 }, { grossMinor: 23 }], 123)).toBe(true);
    expect(linesMatch([{ grossMinor: 100 }], 123)).toBe(false);
    expect(linesMatch([], 123)).toBeNull();
  });
});

describe("openai-compatible extract", () => {
  test("sends only the document, with the strict schema, and parses the answer", async () => {
    const { openAiCompatibleProvider } = await import("../../integrations/ai/openai-compatible.ts");
    const sent: any[] = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ fields: {}, lines: [] }) } }] }));
    }) as unknown as typeof fetch;
    const p = openAiCompatibleProvider({ baseUrl: "https://ai.invalid/v1", apiKey: "k", model: "m", fetch: fakeFetch });
    expect(await p.extract!({ kind: "image", mime: "image/png", base64: "AAAA" }, new AbortController().signal)).toEqual({ fields: {}, lines: [] });
    const body = sent[0];
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.messages).toHaveLength(2);
    expect(body.messages[1].content[1].image_url.url).toBe("data:image/png;base64,AAAA");
    await p.extract!({ kind: "text", text: "Faktura 1" }, new AbortController().signal);
    expect(sent[1].messages[1].content).toBe("Tekst faktury:\nFaktura 1");
  });
});
