// Inputs covering every branch of the invoice document: draft, issued, test banner, exempt, correction, notes.
import type { DocumentInput } from "../../../apps/api/src/modules/invoices/document.ts";

const seller = { name: "Kamil <Kowalski> & Syn", nip: "5260250274", addressLine1: "ul. Mokotowska 12/4", addressLine2: "00-561 Warszawa", countryCode: "PL", bankAccount: "PL61 1090 1014 0000 0712 1981 2874", email: "k@example.test", vatStatus: "vat" as const, exemptionBasis: "" };
const buyer = { name: "Studio \"Kreska\" sp. z o.o.", nip: "7792512345", addressLine1: "ul. Półwiejska 2", addressLine2: "", countryCode: "PL" };
const lines = [
  { name: "Projekt identyfikacji wizualnej", unit: "szt.", quantity: "1", unitNetPrice: "1500.00", vatRate: "23" as const, netMinor: 150000 },
  { name: "Konsultacje", unit: "godz.", quantity: "4", unitNetPrice: "120.00", vatRate: "8" as const, netMinor: 48000 },
];
const totals = {
  lines,
  byRate: [{ vatRate: "23" as const, netMinor: 150000, vatMinor: 34500, grossMinor: 184500 }, { vatRate: "8" as const, netMinor: 48000, vatMinor: 3840, grossMinor: 51840 }],
  netMinor: 198000, vatMinor: 38340, grossMinor: 236340,
};
const base: DocumentInput = { kind: "vat", number: "FV/2026/11/3", issueDate: "2026-11-29", saleDate: "2026-11-28", dueDate: "2026-12-13", placeOfIssue: "Warszawa", paymentMethod: "transfer", notes: "", seller, buyer, totals, environment: "prod" };

export const SAMPLES: Record<string, DocumentInput> = {
  issued: base,
  draft: { ...base, number: null, notes: "Płatne w 14 dni" },
  test: { ...base, number: "TEST-FV/1/2026", environment: "test", paymentMethod: "cash" },
  exempt: { ...base, seller: { ...seller, vatStatus: "exempt", exemptionBasis: "art. 113 ust. 1 ustawy o VAT", bankAccount: "" }, totals: { ...totals, lines: totals.lines.map((l) => ({ ...l, vatRate: "zw" as const })), byRate: [{ vatRate: "zw" as const, netMinor: 198000, vatMinor: 0, grossMinor: 198000 }], vatMinor: 0, grossMinor: 198000 } },
  correction: {
    ...base, kind: "correction", number: "FV/2026/11/4",
    correction: { originalNumber: "FV/2026/11/3", originalIssueDate: "2026-11-20", reason: "rabat", before: totals,
      delta: { byRate: [{ vatRate: "23", netMinor: -50000, vatMinor: -11500, grossMinor: -61500 }], netMinor: -50000, vatMinor: -11500, grossMinor: -61500 } },
  },
};
