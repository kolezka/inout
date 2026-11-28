<script lang="ts">
  import { get, money, currentMonth, shiftMonth, monthLabel, dateTime, errorText } from "../../lib/api.ts";
  import TransactionSheet from "./TransactionSheet.svelte";

  let month = $state(currentMonth());
  let summary = $state<any>(null);
  let txns = $state<any[]>([]);
  let categories = $state<any[]>([]);
  let error = $state("");
  let editing = $state<any | null | undefined>(undefined); // undefined = closed, null = new

  async function load() {
    error = "";
    try {
      const [s, t, c] = await Promise.all([get(`/summary?month=${month}`), get(`/transactions?month=${month}`), categories.length ? null : get("/categories")]);
      summary = s;
      txns = t.transactions;
      if (c) categories = c.categories;
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    month;
    load();
  });

  const catName = (id: string | null) => categories.find((c) => c.id === id)?.name ?? "Bez kategorii";
  const expenses = $derived((summary?.byCategory ?? []).filter((c: any) => c.direction === "expense").sort((a: any, b: any) => b.amountMinor - a.amountMinor));
  const maxExp = $derived(Math.max(1, ...expenses.map((c: any) => c.amountMinor)));
  const SOURCE: Record<string, string> = { manual: "", shortcut: "Skrót iOS", invoice_payment: "Płatność faktury" };
</script>

<div class="navbar">
  <button class="iconbtn" aria-label="Poprzedni miesiąc" onclick={() => (month = shiftMonth(month, -1))}>‹</button>
  <span class="headline">{monthLabel(month)}</span>
  <button class="iconbtn" aria-label="Następny miesiąc" onclick={() => (month = shiftMonth(month, 1))}>›</button>
</div>
<div class="wrap">
  <h1 class="large-title" style="margin-top:4px">Miesiąc</h1>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if summary}
    <div class="hero">
      <div class="sec subhead">Bilans</div>
      <div class="amt num" data-testid="net" class:pos={summary.netCashFlowMinor > 0}>{money(summary.netCashFlowMinor)}</div>
    </div>
    <div class="group">
      <div class="row"><span class="grow">Wpływy</span><span class="num pos" data-testid="income">{money(summary.incomeMinor)}</span></div>
      <div class="row"><span class="grow">Wydatki</span><span class="num" data-testid="expense">{money(summary.expenseMinor)}</span></div>
      <div class="row"><span class="grow sec">Liczba wpisów</span><span class="num sec">{summary.count}</span></div>
    </div>
    <button class="btn block" style="margin-top:16px" data-testid="add" onclick={() => (editing = null)}>Dodaj wpis</button>

    <div class="cols">
      {#if expenses.length}
        <section>
          <div class="group-h">Wydatki wg kategorii</div>
          <div class="group">
            {#each expenses as c}
              <div class="row" style="flex-direction:column;align-items:stretch;gap:0">
                <div style="display:flex;justify-content:space-between;gap:8px"><span class="ellip">{c.categoryName ?? "Bez kategorii"}</span><span class="num">{money(c.amountMinor)}</span></div>
                <div class="bar"><i style="width:{Math.round((c.amountMinor / maxExp) * 100)}%"></i></div>
              </div>
            {/each}
          </div>
        </section>
      {/if}
      <section>
        <div class="group-h">Wpisy</div>
        <div class="group" data-testid="txns">
          {#each txns as t (t.id)}
            <button class="row" onclick={() => (editing = t)}>
              <span class="grow">
                <span class="ellip" style="display:block">{t.description || t.merchant || catName(t.categoryId)}</span>
                <span class="footnote sec">{dateTime(t.occurredAt)} · {catName(t.categoryId)}{SOURCE[t.source] ? ` · ${SOURCE[t.source]}` : ""}{t.scope === "business" ? " · Firma" : ""}</span>
              </span>
              <span class="num" class:pos={t.direction === "income"}>{t.direction === "income" ? "+" : "−"}{money(t.amountMinor)}</span>
            </button>
          {:else}
            <div class="row sec">Brak wpisów w tym miesiącu.</div>
          {/each}
        </div>
      </section>
    </div>
  {/if}
</div>

{#if editing !== undefined}
  <TransactionSheet txn={editing} {categories} onClose={() => (editing = undefined)} onSaved={() => { editing = undefined; load(); }} />
{/if}
