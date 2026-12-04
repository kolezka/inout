// Hash routes, so back, refresh and links reach every screen: #invoices/<id>, #entries?f=uncategorized.
// "assistant" is the full AI chat view; it has no nav button and opens from the Pulpit and Analiza panels.
export type Tab = "home" | "entries" | "invoices" | "insights" | "settings" | "assistant";
const TABS: Tab[] = ["home", "entries", "invoices", "insights", "settings", "assistant"];
// Links saved before the inbox layout.
const LEGACY: Record<string, Tab> = { month: "home" };

export interface Route {
  tab: Tab;
  parts: string[];
  query: Record<string, string>;
}

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, "");
  const [path = "", qs = ""] = raw.split("?", 2);
  const [head = "", ...parts] = path.split("/").filter(Boolean).map(decodeURIComponent);
  const tab = (TABS as string[]).includes(head) ? (head as Tab) : (LEGACY[head] ?? "home");
  const query = Object.fromEntries(new URLSearchParams(qs));
  return { tab, parts: tab === head ? parts : [], query };
}

/** Warsaw calendar day of an instant, "YYYY-MM-DD". */
export function warsawDay(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw" }).format(d);
}

/** Whole days from a to b, both "YYYY-MM-DD". */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
}

export function dayLabel(day: string, today: string): string {
  const diff = daysBetween(day, today);
  const long = new Intl.DateTimeFormat("pl-PL", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));
  if (diff === 0) return `Dziś, ${long.replace(/^\S+\s/, "")}`;
  if (diff === 1) return `Wczoraj, ${long.replace(/^\S+\s/, "")}`;
  return long.charAt(0).toUpperCase() + long.slice(1);
}

/** Groups items already sorted newest first into consecutive Warsaw days. */
export function byDay<T>(items: T[], at: (t: T) => string): { day: string; items: T[] }[] {
  const out: { day: string; items: T[] }[] = [];
  for (const t of items) {
    const day = warsawDay(new Date(at(t)));
    const last = out[out.length - 1];
    if (last && last.day === day) last.items.push(t);
    else out.push({ day, items: [t] });
  }
  return out;
}
