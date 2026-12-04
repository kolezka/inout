// One conversation shared by the Pulpit and Analiza panels and the full assistant view.
import { tick } from "svelte";
import { get as read, writable } from "svelte/store";
import { del, errorText, get, money, post } from "./api.ts";
import type { Period } from "./range.ts";

export interface Conversation {
  id: string;
  title: string;
  from: string;
  to: string;
  updatedAt: string;
  messageCount?: number;
}

export type Part = { t: "text"; v: string } | { t: "value"; metricId: string; field: "current" | "previous" | "delta" | "percent"; minor: number | null };

export interface Message {
  id: string;
  role: "user" | "assistant";
  status: "ok" | "limited" | "unavailable" | "no_data";
  text?: string;
  parts?: Part[];
  metricIds?: string[];
}

export interface ChatState {
  /** Null until the first question; the conversation is created with the range in force then. */
  conversation: Conversation | null;
  messages: Message[];
  /** Insights context of the conversation's range: metric ids, codes and previous period. */
  context: any | null;
  enabled: boolean | null;
  categories: { code: string; name: string }[];
  recent: Conversation[];
  retentionDays: number;
  busy: boolean;
  error: string;
}

const KEY = "inout.assistant.conversation";
const initial = (): ChatState => ({ conversation: null, messages: [], context: null, enabled: null, categories: [], recent: [], retentionDays: 30, busy: false, error: "" });
export const chat = writable<ChatState>(initial());

export const SUGGESTIONS = ["Co mogę ograniczyć?", "Które kategorie wzrosły najbardziej?", "Jak wypada bilans?", "Pokaż największe wydatki"];

export const STATUS_TEXT: Record<string, string> = {
  disabled: "Asystent AI jest wyłączony. Liczby w aplikacji są nadal poprawne.",
  no_data: "Brak danych w tym okresie, więc nie ma czego omawiać.",
  limited: "Miesięczny limit zapytań do AI został wykorzystany.",
  unavailable: "Usługa AI nie odpowiedziała. Spróbuj ponownie za chwilę.",
};

function remember(id: string | null) {
  try {
    if (id) localStorage.setItem(KEY, id);
    else localStorage.removeItem(KEY);
  } catch {
    // Storage can be blocked; the conversation is still on the server and in the recent list.
  }
}

function remembered(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

const same = (c: { from: string; to: string } | null | undefined, p: Period) => !!c && c.from === p.from && c.to === p.to;

async function refreshList() {
  const [list, cats] = await Promise.all([get("/assistant/conversations"), read(chat).categories.length ? null : get("/categories?includeArchived=1")]);
  chat.update((s) => ({ ...s, enabled: list.ai.enabled, recent: list.conversations, retentionDays: list.retentionDays, categories: cats ? cats.categories : s.categories }));
  return list.conversations as Conversation[];
}

/** Loads a stored conversation with its messages and the context of its range. */
export async function openConversation(id: string) {
  chat.update((s) => ({ ...s, error: "" }));
  try {
    const r = await get(`/assistant/conversations/${encodeURIComponent(id)}`);
    remember(r.conversation.id);
    chat.update((s) => ({ ...s, conversation: r.conversation, messages: r.messages, context: r.context, enabled: r.ai.enabled }));
  } catch (e) {
    remember(null);
    chat.update((s) => ({ ...s, conversation: null, messages: [], error: errorText(e) }));
  }
}

/**
 * Brings the shared conversation in line with the screen's range: keeps the current one when the
 * range matches, else reopens the latest conversation about that range, else starts empty.
 */
export async function syncRange(range: Period) {
  try {
    const recent = await refreshList();
    const s = read(chat);
    if (same(s.conversation, range)) return;
    const saved = remembered();
    const match = recent.find((c) => c.id === saved && same(c, range)) ?? recent.find((c) => same(c, range));
    if (match) await openConversation(match.id);
    else chat.update((x) => ({ ...x, conversation: null, messages: [], context: null }));
  } catch (e) {
    chat.update((x) => ({ ...x, error: errorText(e) }));
  }
}

export function startNew() {
  remember(null);
  chat.update((s) => ({ ...s, conversation: null, messages: [], context: null, error: "" }));
}

export async function ask(range: Period, question: string) {
  const text = question.trim();
  const s = read(chat);
  if (!text || s.busy) return;
  chat.update((x) => ({ ...x, busy: true, error: "" }));
  try {
    let conv = s.conversation;
    if (!conv) {
      conv = (await post("/assistant/conversations", { from: range.from, to: range.to })).conversation as Conversation;
      remember(conv.id);
    }
    const r = await post(`/assistant/conversations/${conv.id}/messages`, { text });
    if (r.status === "disabled") {
      chat.update((x) => ({ ...x, enabled: false }));
      return;
    }
    // Reload so the context, title and stored turns are the server's.
    await openConversation(conv.id);
    await refreshList();
  } catch (e) {
    chat.update((x) => ({ ...x, error: errorText(e) }));
  } finally {
    chat.update((x) => ({ ...x, busy: false }));
  }
}

export async function remove(id: string) {
  await del(`/assistant/conversations/${encodeURIComponent(id)}`);
  if (read(chat).conversation?.id === id) startNew();
  await refreshList();
}

/** Category names are resolved here; the AI provider only ever sees codes and numbers. */
export function metricName(s: ChatState, id: string): string {
  const m = s.context?.metrics?.find((x: any) => x.id === id);
  if (!m) return id;
  if (m.kind === "total") return m.direction === "income" ? "Wpływy razem" : m.direction === "expense" ? "Wydatki razem" : "Bilans";
  return s.categories.find((c) => c.code === m.categoryCode)?.name ?? m.categoryCode ?? "Bez kategorii";
}

export function valueText(p: Extract<Part, { t: "value" }>): string {
  if (p.field === "percent") return p.minor == null ? "nowa pozycja" : `${p.minor > 0 ? "+" : ""}${p.minor}%`;
  if (p.minor == null) return "brak";
  return p.field === "delta" ? `${p.minor > 0 ? "+" : ""}${money(p.minor)}` : money(p.minor);
}

let origin = "insights";
/** Where Zwiń goes back to: the screen the full view was opened from. */
export const returnHash = () => origin;

/**
 * Expands or collapses with a same-document View Transition; panel and full view share
 * view-transition-name ai-chat. Skipped when the browser lacks it or reduced motion is on.
 */
export function morph(hash: string, from?: string) {
  if (from) origin = from;
  const go = () => {
    if (location.hash !== `#${hash}`) location.hash = hash;
  };
  type VT = { finished: Promise<void>; ready: Promise<void>; updateCallbackDone: Promise<void> };
  const d = document as Document & { startViewTransition?: (cb: () => Promise<void>) => VT };
  if (!d.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) return go();
  // Rendering is paused during the callback, so wait for the hashchange task and Svelte's flush, not a frame.
  const vt = d.startViewTransition(async () => {
    const changed = location.hash !== `#${hash}`;
    await new Promise<void>((resolve) => {
      if (!changed) return resolve();
      const t = setTimeout(resolve, 300);
      window.addEventListener("hashchange", () => (clearTimeout(t), resolve()), { once: true });
      go();
    });
    await tick();
  });
  // A skipped or interrupted transition still navigates; only the animation is lost.
  for (const p of [vt.finished, vt.ready, vt.updateCallbackDone]) p.catch(() => {});
}
