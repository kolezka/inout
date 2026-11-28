<script lang="ts">
  import { get, money, errorText } from "../../lib/api.ts";
  import InvoiceEditor from "./InvoiceEditor.svelte";
  import InvoiceDetail from "./InvoiceDetail.svelte";

  let list = $state<any[]>([]);
  let env = $state("test");
  let error = $state("");
  let view = $state<{ kind: "list" } | { kind: "new" } | { kind: "edit"; id: string } | { kind: "detail"; id: string }>({ kind: "list" });

  async function load() {
    try {
      const [l, s] = await Promise.all([get("/invoicing/invoices"), get("/invoicing/seller")]);
      list = l.invoices;
      env = s.environment;
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    if (view.kind === "list") load();
  });

  const SETTLE: Record<string, [string, string]> = { unpaid: ["Nieopłacona", "b-orange"], partially_paid: ["Częściowo", "b-blue"], paid: ["Opłacona", "b-green"], nothing_due: ["Brak należności", "b-gray"] };
  const KSEF: Record<string, [string, string]> = { not_sent: ["", ""], queued: ["KSeF: w kolejce", "b-blue"], submitted: ["KSeF: wysłana", "b-blue"], accepted: ["KSeF ✓", "b-green"], rejected: ["KSeF: odrzucona", "b-red"], needs_reconciliation: ["KSeF: wymaga uwagi", "b-orange"] };
</script>

{#if view.kind === "new"}
  <InvoiceEditor onDone={(id) => (view = id ? { kind: "detail", id } : { kind: "list" })} />
{:else if view.kind === "edit"}
  <InvoiceEditor id={view.id} onDone={(id) => (view = id ? { kind: "detail", id } : { kind: "list" })} />
{:else if view.kind === "detail"}
  <InvoiceDetail id={view.id} onBack={() => (view = { kind: "list" })} onEdit={(id) => (view = { kind: "edit", id })} onOpen={(id) => (view = { kind: "detail", id })} />
{:else}
  <div class="navbar"><span></span><span class="headline">Faktury</span><button class="iconbtn" aria-label="Nowa faktura" data-testid="new-invoice" onclick={() => (view = { kind: "new" })}>＋</button></div>
  <div class="wrap">
    <h1 class="large-title">Faktury</h1>
    {#if env === "test"}<p class="footnote sec" style="margin-top:4px">Środowisko testowe KSeF. Numeracja z prefiksem TEST.</p>{/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <p class="footnote sec" style="margin-top:8px">Faktura to należność, nie wpływ. Wpływ pojawia się dopiero po dodaniu płatności.</p>
    <section>
      <div class="group">
        {#each list as i (i.id)}
          <button class="row" onclick={() => (view = { kind: "detail", id: i.id })}>
            <span class="grow">
              <span class="ellip headline" style="display:block">{i.number ?? "Szkic"}{i.kind === "correction" ? " (korekta)" : ""}</span>
              <span class="footnote sec ellip" style="display:block">{i.buyerName} · {i.issueDate}</span>
            </span>
            <span style="display:flex;flex-direction:column;align-items:flex-end;gap:4px">
              <span class="num">{money(i.amountDueMinor)}</span>
              {#if i.status === "draft"}<span class="badge b-gray">Szkic</span>
              {:else if i.settlementStatus}<span class="badge {SETTLE[i.settlementStatus]?.[1]}">{SETTLE[i.settlementStatus]?.[0]}</span>{/if}
              {#if KSEF[i.ksefState]?.[0]}<span class="badge {KSEF[i.ksefState]?.[1]}">{KSEF[i.ksefState]?.[0]}</span>{/if}
            </span>
          </button>
        {:else}
          <div class="row sec">Brak faktur.</div>
        {/each}
      </div>
    </section>
  </div>
{/if}
