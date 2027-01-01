// Thin fetch wrapper. Same-origin cookies; the server checks Origin on writes.
export class ApiFailure extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

export async function api<T = any>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    method,
    signal,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ct = res.headers.get("content-type") ?? "";
  const data = ct.includes("json") ? await res.json() : await res.text();
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/auth/login")) onUnauthorized();
    const e = (data as any)?.error;
    throw new ApiFailure(res.status, e?.code ?? "http_error", e?.message ?? `HTTP ${res.status}`, e?.details);
  }
  return data as T;
}

/** Sends a file as the raw request body; the name travels URI-encoded in X-File-Name. */
export async function upload<T = any>(path: string, file: File): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": file.type || "application/octet-stream", "x-file-name": encodeURIComponent(file.name) },
    body: file,
  });
  const data = (res.headers.get("content-type") ?? "").includes("json") ? await res.json() : null;
  if (!res.ok) {
    if (res.status === 401) onUnauthorized();
    const e = (data as any)?.error;
    throw new ApiFailure(res.status, e?.code ?? "http_error", e?.message ?? `HTTP ${res.status}`, e?.details);
  }
  return data as T;
}

export const get = <T = any>(p: string) => api<T>("GET", p);
export const post = <T = any>(p: string, b: unknown = {}) => api<T>("POST", p, b);
export const put = <T = any>(p: string, b: unknown) => api<T>("PUT", p, b);
export const del = <T = any>(p: string) => api<T>("DELETE", p);

const fmt = new Intl.NumberFormat("pl-PL", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Display only. Amounts are always integers in minor units; this never feeds back into arithmetic. */
export function money(minor: number | null | undefined, currency = "PLN"): string {
  if (minor == null) return "—";
  return `${fmt.format(minor / 100)} ${currency === "PLN" ? "zł" : currency}`;
}

/** Per-currency totals, one amount per currency and never summed across currencies: "12 400,00 zł · 3 000,00 USD". */
export function moneyByCurrency(rows: { currency: string; remainingMinor: number }[] | null | undefined): string {
  const shown = (rows ?? []).filter((r) => r.remainingMinor !== 0);
  return shown.length ? shown.map((r) => money(r.remainingMinor, r.currency)).join(" · ") : money(0);
}

/** Sums remainingMinor per currency, PLN first. */
export function sumByCurrency(items: { currency?: string; remainingMinor?: number | null }[]): { currency: string; remainingMinor: number }[] {
  const m = new Map<string, number>();
  for (const i of items) m.set(i.currency ?? "PLN", (m.get(i.currency ?? "PLN") ?? 0) + (i.remainingMinor ?? 0));
  return [...m].map(([currency, remainingMinor]) => ({ currency, remainingMinor })).sort((a, b) => (a.currency === "PLN" ? -1 : b.currency === "PLN" ? 1 : a.currency.localeCompare(b.currency)));
}

/** Parses "12,34" / "12.34" / "1 234,5" into grosze. Rejects more than 2 decimals. */
export function parseMoney(input: string): number | null {
  const s = input.trim().replace(/[\s\u00a0]/g, "").replace(/zł$/i, "").replace(",", ".");
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) return null;
  const [i, f = ""] = s.split(".");
  return Number(i) * 100 + Number((f + "00").slice(0, 2));
}

export function currentMonth(d = new Date()): string {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw", year: "numeric", month: "2-digit" }).formatToParts(d);
  return `${p.find((x) => x.type === "year")!.value}-${p.find((x) => x.type === "month")!.value}`;
}

export function shiftMonth(m: string, delta: number): string {
  const [y, mo] = m.split("-").map(Number) as [number, number];
  const t = y * 12 + (mo - 1) + delta;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}

export function monthLabel(m: string): string {
  const [y, mo] = m.split("-").map(Number) as [number, number];
  const s = new Intl.DateTimeFormat("pl-PL", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, mo - 1, 15)));
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "YYYY-MM-DDTHH:mm" in Warsaw local time, for datetime-local inputs. */
export function localNow(d = new Date()): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** Converts a Warsaw wall-clock "YYYY-MM-DDTHH:mm" to an ISO instant with the correct offset. */
export function warsawToIso(local: string): string {
  const guess = new Date(`${local}:00Z`);
  for (const off of [1, 2]) {
    const cand = new Date(guess.getTime() - off * 3600_000);
    if (localNow(cand) === local) return `${local}:00+0${off}:00`;
  }
  return `${local}:00+01:00`;
}

export function dateTime(iso: string): string {
  return new Intl.DateTimeFormat("pl-PL", { timeZone: "Europe/Warsaw", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
}

export function errorText(e: unknown): string {
  if (e instanceof ApiFailure && e.code === "conflict") {
    switch ((e.details as { field?: string } | undefined)?.field) {
      case "correctionBase": return "Korekta nie odpowiada ostatniemu stanowi w KSeF. Sprawdź wcześniejsze korekty i ich wysyłki.";
      case "closedCorrection": return "Korekta zamknięta bez przyjęcia nadal wpływa na saldo. Ukryj ją przed wystawieniem kolejnej korekty.";
      case "hiddenCorrection": return "Wśród usuniętych faktur jest korekta przyjęta w KSeF. Przywróć ją przed wystawieniem kolejnej korekty.";
      case "laterCorrection": return "Najpierw ukryj późniejsze korekty tej faktury.";
    }
  }
  if (e instanceof ApiFailure && (e.details as any)?.field === "templateId" && e.status === 503)
    return "Nie udało się sprawdzić wydruku. Spróbuj ponownie albo wybierz szablon wbudowany.";
  if (e instanceof ApiFailure && e.code === "validation_failed" && (e.details as any)?.field === "buyerAccountsForTax")
    return "Sprawdź w edytorze faktury, czy nabywca musi rozliczyć VAT lub podobny podatek od pozycji np I. Wybierz „Tak” lub „Nie”.";
  if (e instanceof ApiFailure) return MESSAGES[e.code] ?? e.message;
  return "Coś poszło nie tak. Spróbuj ponownie.";
}

const MESSAGES: Record<string, string> = {
  invalid_credentials: "Nieprawidłowy login lub hasło.",
  rate_limited: "Za dużo prób. Spróbuj za kilka minut.",
  invalid_amount: "Nieprawidłowa kwota.",
  version_conflict: "Ten wpis zmienił się w międzyczasie. Odśwież i spróbuj ponownie.",
  linked_to_invoice: "Ta płatność jest powiązana z fakturą. Najpierw odłącz ją od faktury.",
  over_allocation: "Kwota przekracza pozostałą należność lub wolną część płatności.",
  invoice_frozen: "Wystawionej faktury nie można zmienić. Użyj korekty.",
  seller_not_configured: "Uzupełnij dane sprzedawcy w Ustawieniach.",
  fx_unavailable: "Nie udało się pobrać kursu NBP. Wpisz kurs ręcznie i spróbuj ponownie.",
  bank_sync_not_configured: "Synchronizacja z bankiem nie jest skonfigurowana na serwerze.",
  bank_state_invalid: "Link powrotny z banku jest nieznany, wygasł albo został już użyty. Połącz bank jeszcze raz.",
  bank_auth_failed: "Bank nie udzielił dostępu. Połącz bank jeszcze raz.",
  bank_reconnect_needed: "Zgoda banku wygasła albo została cofnięta. Połącz bank ponownie.",
  bank_provider_error: "Enable Banking nie odpowiada poprawnie. Spróbuj później.",
  ksef_original_not_accepted: "Najpierw wyślij do KSeF fakturę korygowaną i poczekaj na jej przyjęcie.",
  ksef_in_flight: "Faktura jest właśnie wysyłana do KSeF albo wymaga sprawdzenia wysyłki. Poczekaj na wynik i spróbuj ponownie.",
  invoice_has_corrections: "Najpierw usuń korekty tej faktury.",
  invoice_deleted: "Ta faktura jest usunięta. Najpierw ją przywróć.",
};

/** NBP rate with the Polish decimal comma: "4.0176" gives "4,0176". */
export const fxRateText = (rate: string): string => rate.replace(".", ",");

/** "2026-11-27" gives "27.11.2026". */
export const plDate = (iso: string): string => iso.split("-").reverse().join(".");
