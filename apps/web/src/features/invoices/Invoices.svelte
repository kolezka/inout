<script lang="ts">
  import { get, money, moneyByCurrency, sumByCurrency, errorText } from "../../lib/api.ts";
  import { MISC } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";
  import Chevron from "../../lib/Chevron.svelte";
  import InvoiceEditor from "./InvoiceEditor.svelte";
  import InvoiceDetail from "./InvoiceDetail.svelte";

  type Filter = "open" | "overdue" | "all" | "drafts";
  const FILTERS: { id: Filter; label: string }[] = [
    { id: "open", label: "Do zapłaty" },
    { id: "overdue", label: "Po terminie" },
    { id: "all", label: "Wszystkie" },
    { id: "drafts", label: "Szkice" },
  ];
  let { parts = [], filter: f = "", go }: { parts?: string[]; filter?: string; go: (hash: string) => void } = $props();

  let list = $state<any[]>([]);
  let receivables = $state<{ count: number; remainingMinor: number; byCurrency?: { currency: string; count: number; remainingMinor: number }[] } | null>(null);
  let env = $state("test");
  let error = $state("");
  // #invoices, #invoices/new, #invoices/<id>, #invoices/<id>/edit, #invoices/<id>/correct
  const view = $derived.by(() => {
    const [a, b] = parts;
    if (a === "new") return { kind: "new" as const };
    if (a && b === "edit") return { kind: "edit" as const, id: a };
    if (a && b === "correct") return { kind: "correct" as const, id: a };
    if (a) return { kind: "detail" as const, id: a };
    return { kind: "list" as const };
  });
  const filter = $derived<Filter>((FILTERS.some((x) => x.id === f) ? f : "all") as Filter);

  async function load() {
    try {
      const [l, s] = await Promise.all([get("/invoicing/invoices"), get("/invoicing/seller")]);
      list = l.invoices;
      receivables = l.openReceivables ?? null;
      env = s.environment;
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    if (view.kind === "list") load();
  });

  const isOpen = (i: any) => i.status === "issued" && (i.remainingMinor ?? 0) > 0;
  const shown = $derived(filter === "open" ? list.filter(isOpen) : filter === "overdue" ? list.filter(isOverdue) : filter === "drafts" ? list.filter((i) => i.status === "draft") : list);
  const SETTLE: Record<string, [string, string]> = { unpaid: ["Nieopłacona", "b-orange"], partially_paid: ["Częściowo", "b-blue"], paid: ["Opłacona", "b-green"], nothing_due: ["Brak należności", "b-gray"] };
  const KSEF: Record<string, [string, string]> = { not_sent: ["", ""], queued: ["KSeF: w kolejce", "b-blue"], submitted: ["KSeF: wysłana", "b-blue"], accepted: ["KSeF ✓", "b-green"], rejected: ["KSeF: odrzucona", "b-red"], needs_reconciliation: ["KSeF: wymaga uwagi", "b-orange"] };
  const tile = (i: any) => (i.status === "draft" ? MISC.draft : i.kind === "correction" ? MISC.correction : i.settlementStatus === "paid" ? MISC.paid : MISC.doc);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw" }).format(new Date());
  const isOverdue = (i: any) => isOpen(i) && !!i.dueDate && i.dueDate < today;
  const counts = $derived({ open: list.filter(isOpen).length, overdue: list.filter(isOverdue).length, drafts: list.filter((i) => i.status === "draft").length });
  const overdueByCurrency = $derived(sumByCurrency(list.filter(isOverdue)));
  const overdueAny = $derived(overdueByCurrency.some((r) => r.remainingMinor > 0));
  const EMPTY: Record<Filter, string> = { open: "Nic do zapłaty.", overdue: "Nic po terminie.", all: "Brak faktur.", drafts: "Brak szkiców." };
  const countOf = (id: Filter) => (id === "open" ? counts.open : id === "overdue" ? counts.overdue : id === "drafts" ? counts.drafts : list.length);
</script>

{#if view.kind === "new"}
  {#key "new"}<InvoiceEditor onDone={(id) => go(id ? `invoices/${id}` : "invoices")} />{/key}
{:else if view.kind === "edit"}
  {#key view.id}<InvoiceEditor id={view.id} onDone={(id) => go(id ? `invoices/${id}` : "invoices")} />{/key}
{:else if view.kind === "correct"}
  {#key view.id}<InvoiceDetail id={view.id} correcting {go} />{/key}
{:else if view.kind === "detail"}
  {#key view.id}<InvoiceDetail id={view.id} {go} />{/key}
{:else}
  <div class="ph">
    <h1>Faktury</h1>
    {#if env === "test"}<span class="badge b-blue">KSeF: testowy</span>{/if}
    <button class="btn" data-testid="new-invoice" onclick={() => go("invoices/new")}>
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>Wystaw fakturę
    </button>
  </div>
  <div class="wrap">
    {#if error}<p class="error" role="alert">{error}</p>{/if}

    <div class="kpis" style="margin-bottom:16px">
      <div class="stat"><div class="l">Do zapłaty od nabywców</div><div class="v num" data-testid="receivables-total">{moneyByCurrency(receivables?.byCurrency ?? [{ currency: "PLN", remainingMinor: receivables?.remainingMinor ?? 0 }])}</div><div class="f">{counts.open} {counts.open === 1 ? "faktura otwarta" : "faktur otwartych"}</div></div>
      <div class="stat"><div class="l">Po terminie</div><div class="v num" class:neg-red={overdueAny}>{moneyByCurrency(overdueByCurrency)}</div><div class="f">{counts.overdue ? `${counts.overdue} po terminie płatności` : "Wszystko w terminie"}</div></div>
      <div class="stat"><div class="l">Szkice</div><div class="v num">{counts.drafts}</div><div class="f">Szkic można zapisać i wystawić później</div></div>
    </div>
    <div class="chips" role="group" aria-label="Filtr faktur" data-testid="invoice-filter">
      {#each FILTERS as x}
        <button class="chip" class:on={filter === x.id} class:warn={x.id === "overdue" && counts.overdue > 0} aria-pressed={filter === x.id} onclick={() => go(x.id === "all" ? "invoices" : `invoices?f=${x.id}`)}>{x.label} · {countOf(x.id)}</button>
      {/each}
    </div>

    <section>
      <div class="group-h">{FILTERS.find((x) => x.id === filter)?.label}</div>
      <div class="group" data-testid="invoice-list">
        {#each shown as i (i.id)}
          <button class="row" onclick={() => go(`invoices/${i.id}`)}>
            <Tile tile={tile(i)} />
            <span class="grow">
              <span class="ellip" style="display:block">{i.number ?? "Szkic"}{i.kind === "correction" ? " (korekta)" : ""}</span>
              <span class="footnote sec ellip" style="display:block">{i.buyerName} · {i.issueDate}{isOpen(i) ? ` · termin ${i.dueDate}` : ""}</span>
              {#if isOverdue(i)}<span class="badge b-red" style="margin-top:4px;display:inline-block">po terminie</span>{/if}
            </span>
            <span style="display:flex;flex-direction:column;align-items:flex-end;gap:4px">
              <span class="num">{money(isOpen(i) ? i.remainingMinor : i.amountDueMinor, i.currency)}</span>
              {#if i.status === "draft"}<span class="badge b-gray">Szkic</span>
              {:else if i.settlementStatus}<span class="badge {SETTLE[i.settlementStatus]?.[1]}">{SETTLE[i.settlementStatus]?.[0]}</span>{/if}
              {#if KSEF[i.ksefState]?.[0]}<span class="badge {KSEF[i.ksefState]?.[1]}">{KSEF[i.ksefState]?.[0]}</span>{/if}
            </span>
            <Chevron />
          </button>
        {:else}
          <div class="row sec">{EMPTY[filter]}</div>
        {/each}
      </div>
      <div class="group-f">
        Faktura to należność, nie wpływ. Wpływ pojawia się dopiero po dodaniu płatności.
        {#if env === "test"} Środowisko testowe KSeF, numeracja z prefiksem TEST.{/if}
      </div>
    </section>

  </div>
{/if}
