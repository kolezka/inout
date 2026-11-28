<script lang="ts">
  import { get, money, currentMonth, shiftMonth, monthLabel, dateTime, errorText } from "../../lib/api.ts";
  import { tileFor, TOTAL } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";
  import Chevron from "../../lib/Chevron.svelte";
  import TransactionSheet from "./TransactionSheet.svelte";

  let { onNavigate = () => {} }: { onNavigate?: (tab: "invoices" | "insights") => void } = $props();

  type Scope = "" | "personal" | "business";
  const SCOPES: { id: Scope; label: string }[] = [
    { id: "", label: "Wszystko" },
    { id: "personal", label: "Prywatne" },
    { id: "business", label: "Firma" },
  ];
  const CATS_SHOWN = 4;
  const TXNS_SHOWN = 6;

  let month = $state(currentMonth());
  let scope = $state<Scope>("");
  let summary = $state<any>(null);
  let txns = $state<any[]>([]);
  let categories = $state<any[]>([]);
  let error = $state("");
  let allCats = $state(false);
  let allTxns = $state(false);
  let editing = $state<any | null | undefined>(undefined); // undefined = closed, null = new

  async function load() {
    error = "";
    const q = `month=${month}${scope ? `&scope=${scope}` : ""}`;
    try {
      const [s, t, c] = await Promise.all([get(`/summary?${q}`), get(`/transactions?${q}`), categories.length ? null : get("/categories")]);
      summary = s;
      txns = t.transactions;
      if (c) categories = c.categories;
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    month;
    scope;
    allCats = false;
    allTxns = false;
    load();
  });

  // Polish month names: nominative ("październik") and genitive ("listopada").
  const ymd = (m: string) => {
    const [y, mo] = m.split("-").map(Number) as [number, number];
    return new Date(Date.UTC(y, mo - 1, 15));
  };
  const nominative = (m: string) => new Intl.DateTimeFormat("pl-PL", { month: "long", timeZone: "UTC" }).format(ymd(m));
  const genitive = (m: string) => new Intl.DateTimeFormat("pl-PL", { day: "numeric", month: "long", timeZone: "UTC" }).format(ymd(m)).replace(/^\d+\s*/, "");
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

  const cat = (id: string | null) => categories.find((c) => c.id === id);
  const expenses = $derived((summary?.byCategory ?? []).filter((c: any) => c.direction === "expense"));
  const maxExp = $derived(Math.max(1, ...expenses.map((c: any) => c.amountMinor)));
  const shownCats = $derived(allCats ? expenses : expenses.slice(0, CATS_SHOWN));
  const shownTxns = $derived(allTxns ? txns : txns.slice(0, TXNS_SHOWN));
  const SOURCE: Record<string, string> = { manual: "", shortcut: "Skrót iOS", invoice_payment: "Płatność faktury" };
  const SCOPE_LABEL: Record<string, string> = { personal: "Prywatne", business: "Firma" };

  function change(c: any): string {
    if (c.previousMinor === 0) return "nowa kategoria w tym miesiącu";
    if (c.deltaMinor === 0) return "bez zmian";
    const sign = c.deltaPercent > 0 ? "+" : c.deltaPercent < 0 ? "−" : "";
    return `${sign}${Math.abs(c.deltaPercent)}% vs ${nominative(summary.previousMonth)} (${money(c.previousMinor)})`;
  }
</script>

<header class="navbar">
  <button class="textbtn" aria-label="Poprzedni miesiąc" onclick={() => (month = shiftMonth(month, -1))}>‹ {cap(nominative(shiftMonth(month, -1)))}</button>
  <span class="headline ellip">{monthLabel(month)}</span>
  <span style="display:flex">
    <button class="iconbtn" aria-label="Następny miesiąc" onclick={() => (month = shiftMonth(month, 1))}>›</button>
    <button class="iconbtn" aria-label="Dodaj wpis" data-testid="add" onclick={() => (editing = null)}>
      <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
    </button>
  </span>
</header>
<div class="wrap">
  <h1 class="large-title" style="padding:4px 0 2px">Miesiąc</h1>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if summary}
    <div class="hero">
      <div class="subhead sec">Bilans {genitive(month)}</div>
      <div class="amt num" data-testid="net" class:pos={summary.netCashFlowMinor > 0}>{summary.netCashFlowMinor > 0 ? "+" : ""}{money(summary.netCashFlowMinor)}</div>
    </div>
    <div class="seg" role="group" aria-label="Zakres">
      {#each SCOPES as s}
        <button class:on={scope === s.id} aria-pressed={scope === s.id} onclick={() => (scope = s.id)}>{s.label}</button>
      {/each}
    </div>

    <div class="cols">
      <div>
        <section>
          <div class="group-h">Podsumowanie</div>
          <div class="group">
            <div class="row"><Tile tile={TOTAL.income} /><span class="grow">Wpływy</span><span class="num pos" data-testid="income">{money(summary.incomeMinor)}</span></div>
            <div class="row"><Tile tile={TOTAL.expense} /><span class="grow">Wydatki</span><span class="num" data-testid="expense">{money(summary.expenseMinor)}</span></div>
            {#if summary.openReceivables?.count > 0}
              <button class="row" data-testid="receivables" onclick={() => onNavigate("invoices")}>
                <Tile tile={TOTAL.receivables} />
                <span class="grow">Należności z faktur<span class="footnote sec" style="display:block">Nie liczą się jako wpływ, dopóki nie wpłyną</span></span>
                <span class="num">{money(summary.openReceivables.remainingMinor)}</span><Chevron />
              </button>
            {/if}
          </div>
          <div class="group-f">{summary.count} {summary.count === 1 ? "wpis" : "wpisów"}. Miesiąc liczony w strefie Europe/Warsaw.</div>
        </section>

        {#if expenses.length}
          <section>
            <div class="group-h">Wydatki według kategorii</div>
            <div class="group">
              {#each shownCats as c}
                <div class="row">
                  <Tile tile={tileFor(c.categoryCode, "expense")} />
                  <div class="grow">
                    <div class="split"><span class="ellip">{c.categoryName ?? "Bez kategorii"}</span><span class="num">{money(c.amountMinor)}</span></div>
                    <div class="bar"><i style="width:{Math.max(2, Math.round((c.amountMinor / maxExp) * 100))}%;background:{tileFor(c.categoryCode, 'expense').color}"></i></div>
                    <div class="footnote sec" style="margin-top:4px">{change(c)}</div>
                  </div>
                </div>
              {/each}
              {#if expenses.length > CATS_SHOWN}
                <button class="row" onclick={() => (allCats = !allCats)}><span class="grow sec">{allCats ? "Pokaż mniej" : `Pokaż wszystkie ${expenses.length} kategorii`}</span><Chevron /></button>
              {/if}
            </div>
          </section>
        {/if}
      </div>

      <div>
        <section>
          <div class="group-h">{allTxns ? "Wszystkie wpisy" : "Ostatnie wpisy"}</div>
          <div class="group" data-testid="txns">
            {#each shownTxns as t (t.id)}
              {@const c = cat(t.categoryId)}
              <button class="row" onclick={() => (editing = t)}>
                <Tile tile={tileFor(c?.code ?? t.categoryCode, t.direction)} />
                <span class="grow">
                  <span class="ellip" style="display:block">{t.description || t.merchant || c?.name || "Bez opisu"}</span>
                  <span class="footnote sec">{dateTime(t.occurredAt)} · {c?.name ?? "Bez kategorii"}{SOURCE[t.source] ? ` · ${SOURCE[t.source]}` : ""}{scope ? "" : ` · ${SCOPE_LABEL[t.scope] ?? ""}`}</span>
                </span>
                <span class="num" class:pos={t.direction === "income"}>{t.direction === "income" ? "+" : "−"}{money(t.amountMinor)}</span>
              </button>
            {:else}
              <div class="row sec">Brak wpisów w tym miesiącu.</div>
            {/each}
            {#if txns.length > TXNS_SHOWN}
              <button class="row" onclick={() => (allTxns = !allTxns)}><span class="grow link">{allTxns ? "Pokaż mniej" : `Wszystkie wpisy (${txns.length})`}</span><Chevron /></button>
            {/if}
          </div>
          <div class="group-f">Dwa zakupy na tę samą kwotę to dwa wpisy. Ponowione wysłanie tego samego zdarzenia ze skrótu nie tworzy kopii.</div>
        </section>

        <section>
          <div class="group-h">Analiza</div>
          <div class="group">
            <button class="row" onclick={() => onNavigate("insights")}>
              <Tile tile={TOTAL.insights} />
              <span class="grow">Porównanie z poprzednim miesiącem<span class="footnote sec" style="display:block">Kwoty liczy aplikacja. AI może je tylko objaśnić.</span></span>
              <Chevron />
            </button>
          </div>
        </section>
      </div>
    </div>
  {/if}
</div>

{#if editing !== undefined}
  <TransactionSheet txn={editing} {categories} onClose={() => (editing = undefined)} onSaved={() => { editing = undefined; load(); }} />
{/if}
