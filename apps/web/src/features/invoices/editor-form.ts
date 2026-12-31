/** A correction covers both states, even if the last np I line was removed. */
export function hasNpI(lines: readonly { vatRate: string }[], beforeHasNpI = false) {
  return beforeHasNpI || lines.some((line) => line.vatRate === "np I");
}

export function isUsdService(d: { currency: string; saleKind: string }) {
  return d.currency === "USD" && d.saleKind === "service";
}

/** The editor's form state for an existing invoice, as loaded from the invoice detail. */
export function formFromInvoice(inv: any) {
  const buyerAccountsForTax: boolean | null = hasNpI(inv.lines, inv.beforeHasNpI) ? inv.buyerAccountsForTax ?? null : null;
  const period = inv.kind === "vat" && inv.origin === "app" && isUsdService(inv) ? inv.servicePeriod : null;
  // The sale date is the only editable period end. Omission leaves a non-periodic invoice untouched.
  const servicePeriod = period ? { from: period.from, incomeMethod: period.incomeMethod, vatMethod: period.vatMethod } : undefined;
  return { servicePeriod, buyerAccountsForTax, buyerId: inv.buyerId, currency: inv.currency ?? "PLN", language: inv.language ?? "", issueDate: inv.issueDate, saleDate: inv.saleDate, dueDate: inv.dueDate, placeOfIssue: inv.placeOfIssue ?? "", paymentMethod: inv.paymentMethod, notes: inv.notes ?? "", correctionReason: inv.correctionReason ?? "", splitPayment: !!inv.splitPayment, saleKind: inv.saleKind ?? "service", lines: inv.lines.map((l: any) => ({ ...l, lumpSumRate: l.lumpSumRate ?? "" })), templateId: inv.templateId ?? "", documentTitle: inv.documentTitle ?? "", transferTitle: inv.transferTitle ?? "" };
}

/** Corrections inherit their terms. Explicitly clearing a period is different from omitting it. */
export function bodyFromForm(d: any, isCorrection: boolean) {
  const { currency, language, splitPayment, saleKind, servicePeriod, ...rest } = d;
  if (isCorrection) return rest;
  const body = { ...rest, currency, splitPayment, saleKind, ...(language ? { language } : {}) };
  if (servicePeriod !== undefined) body.servicePeriod = servicePeriod && isUsdService(d) ? { ...servicePeriod, to: d.saleDate } : null;
  return body;
}
