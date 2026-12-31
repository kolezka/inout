import { describe, expect, test } from "bun:test";
import { bodyFromForm, formFromInvoice } from "../../apps/web/src/features/invoices/editor-form.ts";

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

  for (const choice of [null, false, true]) {
    test(`np I keeps the buyer tax decision (${choice}) when reopening the editor`, () => {
      const inv = { ...detail, currency: "USD", buyerAccountsForTax: choice, lines: [{ ...detail.lines[0], vatRate: "np I" }] };
      expect(formFromInvoice(inv).buyerAccountsForTax).toBe(choice);
    });
  }

  test("a missing historical answer is not a negative answer", () => {
    expect(formFromInvoice({ ...detail, lines: [{ ...detail.lines[0], vatRate: "np I" }] }).buyerAccountsForTax).toBeNull();
  });

  test("a correction keeps the answer even if only its before state has np I", () => {
    expect(formFromInvoice({ ...detail, kind: "correction", beforeHasNpI: true, buyerAccountsForTax: false }).buyerAccountsForTax).toBe(false);
  });

  test("np II alone clears a stale choice but does not hide a mixed invoice's np I answer", () => {
    const lines = [{ ...detail.lines[0], vatRate: "np II" }];
    expect(formFromInvoice({ ...detail, lines, buyerAccountsForTax: true }).buyerAccountsForTax).toBeNull();
    lines.push({ ...detail.lines[0], vatRate: "np I" });
    expect(formFromInvoice({ ...detail, lines, buyerAccountsForTax: false }).buyerAccountsForTax).toBe(false);
  });
});

const usd = { ...detail, kind: "vat", origin: "app", currency: "USD" };
const period = { from: "2026-05-01", to: usd.saleDate, incomeMethod: "accrual", vatMethod: "income" };

describe("service period in the invoice editor", () => {
  test("editing a periodic invoice restores the start and both explicit methods", () => {
    const form = formFromInvoice({ ...usd, servicePeriod: period });
    expect(form.servicePeriod).toEqual({ from: period.from, incomeMethod: "accrual", vatMethod: "income" });
  });

  test("a date in the line description never opts a legacy invoice or duplicate into a period", () => {
    const lines = [{ ...usd.lines[0], name: "Usługa 01.05.2026 do 10.05.2026" }];
    const form = formFromInvoice({ ...usd, lines, servicePeriod: null });
    expect(form.servicePeriod).toBeUndefined();
    expect(bodyFromForm(form, false)).not.toHaveProperty("servicePeriod");
  });

  test("the sale date always supplies the period end, including after an edit", () => {
    const form = formFromInvoice({ ...usd, servicePeriod: period });
    expect(bodyFromForm(form, false).servicePeriod).toEqual(period);
    form.saleDate = "2026-05-11";
    expect(bodyFromForm(form, false).servicePeriod).toEqual({ ...period, to: "2026-05-11" });
  });

  test("turning the period off or changing currency or sale kind clears it explicitly", () => {
    const form = formFromInvoice({ ...usd, servicePeriod: period });
    for (const change of [{ servicePeriod: null }, { currency: "PLN" }, { saleKind: "goods" }]) {
      expect(bodyFromForm({ ...form, ...change }, false).servicePeriod).toBeNull();
    }
  });

  test("only app-issued USD service originals can restore a period; corrections never send it", () => {
    for (const change of [{ origin: "imported" }, { kind: "correction" }, { currency: "PLN" }, { saleKind: "goods" }]) {
      expect(formFromInvoice({ ...usd, servicePeriod: period, ...change }).servicePeriod).toBeUndefined();
    }
    expect(bodyFromForm(formFromInvoice({ ...usd, servicePeriod: period }), true)).not.toHaveProperty("servicePeriod");
  });
});
