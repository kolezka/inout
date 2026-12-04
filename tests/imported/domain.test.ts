import { describe, expect, test } from "bun:test";
import { ISSUED_FIELDS, issuedLowFields, normalizeExtraction, normalizeIssuedExtraction, sellerMismatch } from "../../packages/domain/src/received.ts";
import { importedTotals } from "../../apps/api/src/modules/invoices/service.ts";

// Made-up identifiers with valid check digits.
const OWNER_NIP = "7422265291";
const BUYER_NIP = "1234567802";

const f = (value: string, confidence = 0.99, reason = "") => ({ value, confidence, reason });
const issuedRaw = (over: Record<string, ReturnType<typeof f>> = {}) => ({
  fields: {
    buyerName: f("Klient sp. z o.o."),
    buyerTaxId: f(`PL ${BUYER_NIP}`),
    buyerAddress: f("ul. Długa 1, 00-001 Warszawa"),
    sellerTaxId: f(OWNER_NIP),
    number: f("FV/7/2025"),
    issueDate: f("03.11.2025"),
    saleDate: f("31.10.2025"),
    dueDate: f("17.11.2025"),
    currency: f("zł"),
    net: f("1 000,00"),
    vat: f("230,00"),
    gross: f("1 230,00"),
    ...over,
  },
  lines: [{ name: "Usługa", net: "1000,00", vatRate: "23%", gross: "1230,00" }],
});

describe("normalizeIssuedExtraction", () => {
  test("reads buyer fields, sale date and amounts with high confidence", () => {
    const e = normalizeIssuedExtraction(issuedRaw(), OWNER_NIP);
    expect(Object.keys(e.fields)).toEqual([...ISSUED_FIELDS]);
    expect(e.fields.buyerName.value).toBe("Klient sp. z o.o.");
    expect(e.fields.buyerTaxId.value).toBe(BUYER_NIP);
    expect(e.fields.buyerAddress.value).toBe("ul. Długa 1, 00-001 Warszawa");
    expect(e.fields.saleDate.value).toBe("2025-10-31");
    expect([e.fields.netMinor.value, e.fields.vatMinor.value, e.fields.grossMinor.value]).toEqual([100000, 23000, 123000]);
    expect(e.buyerCountry).toBe("PL");
    expect(e.linesMatchTotal).toBe(true);
    expect(e.sellerMismatch).toBe(false);
    expect(issuedLowFields(e)).toEqual([]);
    // The seller tax id is only compared, never kept as a field.
    expect("sellerTaxId" in e.fields).toBe(false);
    expect("bankAccount" in e.fields).toBe(false);
  });

  test("missing required fields are low; missing optional ones are not", () => {
    const e = normalizeIssuedExtraction(issuedRaw({ buyerTaxId: f(""), buyerAddress: f(""), saleDate: f(""), number: f("") }), OWNER_NIP);
    expect(issuedLowFields(e).sort()).toEqual(["buyerTaxId", "number"]);
    expect(e.fields.buyerTaxId.reason).toBe("Nie znaleziono w dokumencie.");
    expect(e.fields.saleDate).toEqual({ value: null, confidence: "high", reason: null });
  });

  test("the same deterministic checks apply: dates, net + VAT = gross, tax id", () => {
    const e = normalizeIssuedExtraction(issuedRaw({ dueDate: f("01.10.2025"), gross: f("1 300,00"), buyerTaxId: f("1234567890") }), OWNER_NIP);
    expect(issuedLowFields(e).sort()).toEqual(["buyerTaxId", "dueDate", "grossMinor"]);
    expect(e.fields.grossMinor.reason).toContain("Netto + VAT");
  });

  test("a seller NIP other than the owner's is flagged; nothing to compare gives null", () => {
    expect(normalizeIssuedExtraction(issuedRaw({ sellerTaxId: f(BUYER_NIP) }), OWNER_NIP).sellerMismatch).toBe(true);
    expect(normalizeIssuedExtraction(issuedRaw({ sellerTaxId: f(`PL${OWNER_NIP}`) }), OWNER_NIP).sellerMismatch).toBe(false);
    expect(normalizeIssuedExtraction(issuedRaw({ sellerTaxId: f("") }), OWNER_NIP).sellerMismatch).toBeNull();
    expect(normalizeIssuedExtraction(issuedRaw(), null).sellerMismatch).toBeNull();
    // An unreadable id is compared by its digits.
    expect(sellerMismatch("742-226-52-9I", OWNER_NIP)).toBe(true);
  });
});

describe("received normalization is unchanged", () => {
  test("a fixture gives exactly the earlier output, key order included", () => {
    const raw = {
      fields: {
        supplierName: f("Dostawca"),
        supplierTaxId: f("DE 123456789"),
        number: f("FV/1"),
        issueDate: f("01.12.2026"),
        dueDate: f("15.11.2026", 0.5, "x"),
        currency: f("€"),
        net: f("1 000,00"),
        vat: f("230,00"),
        gross: f("1 300,00"),
        bankAccount: f("PL61109010140000071219812800"),
      },
      lines: [{ name: "A", net: "1000,00", vatRate: "23%", gross: "1230,00" }],
    };
    expect(JSON.stringify(normalizeExtraction(raw))).toBe(
      JSON.stringify({
        fields: {
          supplierName: { value: "Dostawca", confidence: "high", reason: null },
          supplierTaxId: { value: "DE123456789", confidence: "high", reason: null },
          number: { value: "FV/1", confidence: "high", reason: null },
          issueDate: { value: "2026-12-01", confidence: "high", reason: null },
          dueDate: { value: "2026-11-15", confidence: "low", reason: "x" },
          currency: { value: "EUR", confidence: "high", reason: null },
          netMinor: { value: 100000, confidence: "high", reason: null },
          vatMinor: { value: 23000, confidence: "high", reason: null },
          grossMinor: { value: 130000, confidence: "low", reason: "Netto + VAT nie równa się brutto." },
          bankAccount: { value: "PL61109010140000071219812800", confidence: "low", reason: "Numer rachunku nie przechodzi kontroli IBAN." },
        },
        lines: [{ name: "A", netMinor: 100000, vatRate: "23", grossMinor: 123000 }],
        supplierCountry: "DE",
        linesMatchTotal: false,
      }),
    );
  });
});

describe("importedTotals", () => {
  const line = (name: string, netMinor: number | null, vatRate: string | null, grossMinor: number | null) => ({ name, netMinor, vatRate, grossMinor });

  test("lines that add up give a split by rate", () => {
    const t = importedTotals({ lines: [line("A", 100000, "23", 123000), line("B", 10000, "8", 10800)], netMinor: 110000, vatMinor: 23800, grossMinor: 133800 });
    expect(t.byRate).toEqual([
      { vatRate: "23", netMinor: 100000, vatMinor: 23000, grossMinor: 123000 },
      { vatRate: "8", netMinor: 10000, vatMinor: 800, grossMinor: 10800 },
    ]);
    expect(t.lines.map((l) => [l.name, l.quantity, l.unitNetPrice, l.vatRate, l.netMinor])).toEqual([
      ["A", "1", "1000", "23", 100000],
      ["B", "1", "100", "8", 10000],
    ]);
    expect([t.netMinor, t.vatMinor, t.grossMinor]).toEqual([110000, 23800, 133800]);
  });

  test("lines that do not add up keep the document totals and no split", () => {
    const t = importedTotals({ lines: [line("A", 100000, "23", 123000), line("B", null, "np", 5000)], netMinor: 105000, vatMinor: 23000, grossMinor: 128000 });
    expect(t.byRate).toEqual([]);
    expect(t.lines).toHaveLength(1);
    expect([t.netMinor, t.vatMinor, t.grossMinor]).toEqual([105000, 23000, 128000]);
  });
});
