import { describe, expect, test } from "bun:test";
import { formFromInvoice } from "../../apps/web/src/features/invoices/editor-form.ts";

const detail = {
  buyerId: "b",
  currency: "PLN",
  language: "pl",
  issueDate: "2026-05-10",
  saleDate: "2026-05-10",
  dueDate: "2026-05-24",
  placeOfIssue: "Kraków",
  paymentMethod: "transfer",
  notes: "n",
  correctionReason: null,
  splitPayment: false,
  saleKind: "service",
  templateId: null,
  lines: [{ name: "Usługa", unit: "szt.", quantity: "1", unitNetPrice: "100", vatRate: "23" }],
};

describe("invoice editor form", () => {
  test("saving an existing invoice sends back its place of issue", () => {
    expect(formFromInvoice(detail).placeOfIssue).toBe("Kraków");
  });

  test("every field the draft body takes survives the round trip", () => {
    const f = formFromInvoice(detail);
    for (const k of ["buyerId", "currency", "issueDate", "saleDate", "dueDate", "placeOfIssue", "paymentMethod", "notes", "splitPayment", "saleKind"]) expect({ k, v: (f as any)[k] }).toEqual({ k, v: (detail as any)[k] });
  });

  test("the titles survive the round trip; none becomes an empty input", () => {
    expect(formFromInvoice({ ...detail, documentTitle: "Rachunek", transferTitle: "Zamówienie 7" })).toMatchObject({ documentTitle: "Rachunek", transferTitle: "Zamówienie 7" });
    expect(formFromInvoice({ ...detail, documentTitle: null, transferTitle: null })).toMatchObject({ documentTitle: "", transferTitle: "" });
  });
});
