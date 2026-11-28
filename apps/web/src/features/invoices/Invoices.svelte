<script lang="ts">
  import { get, money, errorText } from "../../lib/api.ts";
  import { MISC, TOTAL } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";
  import Chevron from "../../lib/Chevron.svelte";
  import InvoiceEditor from "./InvoiceEditor.svelte";
  import InvoiceDetail from "./InvoiceDetail.svelte";

  type Filter = "open" | "all" | "drafts";
  const FILTERS: { id: Filter; label: string }[] = [
    { id: "open", label: "Do zapłaty" },
    { id: "all", label: "Wszystkie" },
    { id: "drafts", label: "Szkice" },
  ];

  let list = $state<any[]>([]);
  let receivables = $state<{ count: number; remainingMinor: number } | null>(null);
  let env = $state("test");
  let error = $state("");
  let filter = $state<Filter>("all");
  let view = $state<{ kind: "list" } | { kind: "new" } | { kind: "edit"; id: string } | { kind: "detail"; id: string }>({ kind: "list" });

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
  const shown = $derived(filter === "open" ? list.filter(isOpen) : filter === "drafts" ? list.filter((i) => i.status === "draft") : list);
  const SETTLE: Record<string, [string, string]> = { unpaid: ["Nieopłacona", "b-orange"], partially_paid: ["Częściowo", "b-blue"], paid: ["Opłacona", "b-green"], nothing_due: ["Brak należności", "b-gray"] };
  const KSEF: Record<string, [string, string]> = { not_sent: ["", ""], queued: ["KSeF: w kolejce", "b-blue"], submitted: ["KSeF: wysłana", "b-blue"], accepted: ["KSeF ✓", "b-green"], rejected: ["KSeF: odrzucona", "b-red"], needs_reconciliation: ["KSeF: wymaga uwagi", "b-orange"] };
  const tile = (i: any) => (i.status === "draft" ? MISC.draft : i.kind === "correction" ? MISC.correction : i.settlementStatus === "paid" ? MISC.paid : MISC.doc);
  const EMPTY: Record<Filter, string> = { open: "Nic do zapłaty.", all: "Brak faktur.", drafts: "Brak szkiców." };
</script>

{#if view.kind === "new"}
  <InvoiceEditor onDone={(id) => (view = id ? { kind: "detail", id } : { kind: "list" })} />
{:else if view.kind === "edit"}
  <InvoiceEditor id={view.id} onDone={(id) => (view = id ? { kind: "detail", id } : { kind: "list" })} />
{:else if view.kind === "detail"}
  <InvoiceDetail id={view.id} onBack={() => (view = { kind: "list" })} onEdit={(id) => (view = { kind: "edit", id })} onOpen={(id) => (view = { kind: "detail", id })} />
{:else}
  <header class="navbar">
    <span></span>
    <span class="headline">Faktury</span>
    <button class="iconbtn" aria-label="Nowa faktura" data-testid="new-invoice" onclick={() => (view = { kind: "new" })}>
      <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
    </button>
  </header>
  <div class="wrap">
    <h1 class="large-title" style="padding:4px 0 2px">Faktury</h1>
    {#if error}<p class="error" role="alert">{error}</p>{/if}

    <div class="hero">
      <div class="subhead sec">Do zapłaty od nabywców</div>
      <div class="amt num" data-testid="receivables-total">{money(receivables?.remainingMinor ?? 0)}</div>
    </div>
    <div class="seg" role="group" aria-label="Filtr faktur">
      {#each FILTERS as f}
        <button class:on={filter === f.id} aria-pressed={filter === f.id} onclick={() => (filter = f.id)}>{f.label}</button>
      {/each}
    </div>

    <section>
      <div class="group-h">{FILTERS.find((f) => f.id === filter)?.label}</div>
      <div class="group" data-testid="invoice-list">
        {#each shown as i (i.id)}
          <button class="row" onclick={() => (view = { kind: "detail", id: i.id })}>
            <Tile tile={tile(i)} />
            <span class="grow">
              <span class="ellip" style="display:block">{i.number ?? "Szkic"}{i.kind === "correction" ? " (korekta)" : ""}</span>
              <span class="footnote sec ellip" style="display:block">{i.buyerName} · {i.issueDate}{isOpen(i) ? ` · termin ${i.dueDate}` : ""}</span>
            </span>
            <span style="display:flex;flex-direction:column;align-items:flex-end;gap:4px">
              <span class="num">{money(isOpen(i) ? i.remainingMinor : i.amountDueMinor)}</span>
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

    <section>
      <div class="group-h">Nowa</div>
      <div class="group">
        <button class="row" onclick={() => (view = { kind: "new" })}>
          <Tile tile={TOTAL.receivables} />
          <span class="grow">Wystaw fakturę<span class="footnote sec" style="display:block">Szkic można zapisać i wystawić później</span></span>
          <Chevron />
        </button>
      </div>
    </section>
  </div>
{/if}
