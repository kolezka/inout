// The Pulpit queue: what needs the owner now, derived from data the API already returns.
import { warsawDay } from "../../lib/route.ts";

export interface Todo {
  id: string;
  tone: "warn" | "bad" | "info";
  count: number;
  title: string;
  detail: string;
  action: string;
  href: string;
}

const isOpen = (i: any) => i.status === "issued" && (i.remainingMinor ?? 0) > 0;
const KSEF_ATTENTION = new Set(["rejected", "needs_reconciliation"]);

export function buildTodos(uncategorized: any[], invoices: any[], money: (m: number, currency?: string) => string, today = warsawDay(new Date())): Todo[] {
  const out: Todo[] = [];
  if (uncategorized.length) {
    const names = uncategorized.slice(0, 3).map((t) => t.merchant || t.description || "Bez opisu");
    const more = uncategorized.length > 3 ? ` i ${uncategorized.length - 3} inne` : "";
    out.push({
      id: "uncategorized",
      tone: "warn",
      count: uncategorized.length,
      title: uncategorized.length === 1 ? "Wpis bez kategorii" : "Wpisy bez kategorii",
      detail: `${names.join(", ")}${more}`,
      action: "Przypisz",
      href: "entries?f=uncategorized",
    });
  }
  const overdue = invoices.filter((i) => isOpen(i) && i.dueDate && i.dueDate < today);
  if (overdue.length) {
    const first = overdue[0];
    // One amount per currency; PLN and USD are never added together.
    const totals = new Map<string, number>();
    for (const i of overdue) totals.set(i.currency ?? "PLN", (totals.get(i.currency ?? "PLN") ?? 0) + (i.remainingMinor ?? 0));
    const total = [...totals].map(([c, m]) => money(m, c)).join(" · ");
    out.push({
      id: "overdue",
      tone: "bad",
      count: overdue.length,
      title: overdue.length === 1 ? "Faktura po terminie" : "Faktury po terminie",
      detail: overdue.length === 1 ? `${first.number} · ${first.buyerName} · ${total}` : `${total} do odzyskania`,
      action: overdue.length === 1 ? "Otwórz" : "Pokaż",
      href: overdue.length === 1 ? `invoices/${first.id}` : "invoices?f=overdue",
    });
  }
  const drafts = invoices.filter((i) => i.status === "draft");
  if (drafts.length) {
    out.push({
      id: "drafts",
      tone: "info",
      count: drafts.length,
      title: drafts.length === 1 ? "Szkic faktury do wystawienia" : "Szkice faktur do wystawienia",
      detail: [...new Set(drafts.map((d) => d.buyerName))].join(", "),
      action: "Otwórz",
      href: drafts.length === 1 ? `invoices/${drafts[0].id}` : "invoices?f=drafts",
    });
  }
  const ksef = invoices.filter((i) => KSEF_ATTENTION.has(i.ksefState));
  if (ksef.length) {
    out.push({
      id: "ksef",
      tone: "warn",
      count: ksef.length,
      title: "KSeF wymaga sprawdzenia",
      detail: ksef.map((i) => i.number).join(", "),
      action: "Sprawdź",
      href: `invoices/${ksef[0].id}`,
    });
  }
  return out;
}
