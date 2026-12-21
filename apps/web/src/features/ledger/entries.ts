import { put } from "../../lib/api.ts";

export const SOURCE: Record<string, string> = { manual: "", shortcut: "Skrót iOS", invoice_payment: "Płatność faktury", bank: "Z banku" };
export const SCOPE_LABEL: Record<string, string> = { personal: "Prywatne", business: "Firma" };

export function entryTitle(t: any, categoryName?: string): string {
  return t.description || t.merchant || categoryName || "Bez opisu";
}

export const time = (iso: string) => new Intl.DateTimeFormat("pl-PL", { timeZone: "Europe/Warsaw", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

/** Sets only the category; every other field is sent back unchanged with the version the list was loaded at. */
export function assignCategory(t: any, categoryId: string) {
  return put(`/transactions/${t.id}`, {
    direction: t.direction,
    amountMinor: t.amountMinor,
    currency: t.currency ?? "PLN",
    occurredAt: t.occurredAt,
    categoryId: categoryId || undefined,
    scope: t.scope,
    description: t.description ?? "",
    version: t.version,
  });
}
