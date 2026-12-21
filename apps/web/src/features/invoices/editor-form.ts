/** The editor's form state for an existing invoice, as loaded from the invoice detail. */
export function formFromInvoice(inv: any) {
  return { buyerId: inv.buyerId, currency: inv.currency ?? "PLN", language: inv.language ?? "", issueDate: inv.issueDate, saleDate: inv.saleDate, dueDate: inv.dueDate, placeOfIssue: inv.placeOfIssue ?? "", paymentMethod: inv.paymentMethod, notes: inv.notes ?? "", correctionReason: inv.correctionReason ?? "", splitPayment: !!inv.splitPayment, saleKind: inv.saleKind ?? "service", lines: inv.lines.map((l: any) => ({ ...l, lumpSumRate: l.lumpSumRate ?? "" })), templateId: inv.templateId ?? "", documentTitle: inv.documentTitle ?? "", transferTitle: inv.transferTitle ?? "" };
}
