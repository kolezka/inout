<script lang="ts">
  import { get, money, moneyByCurrency, errorText } from "../../lib/api.ts";
  import { tileFor } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";
  import { periodGenitive, periodMonth, periodName, periodQuery, type Period } from "../../lib/range.ts";
  import ScopeSwitch from "../../lib/ScopeSwitch.svelte";
  import EntryList from "../ledger/EntryList.svelte";
  import TransactionSheet from "../ledger/TransactionSheet.svelte";
  import { buildTodos } from "./todo.ts";

  type Scope = "" | "personal" | "business";
  let { range, scope = $bindable(), go }: { range: Period; scope: Scope; go: (hash: string) => void } = $props();

  const CATS_SHOWN = 4;
  const RECENT = 6;

  let summary = $state<any>(null);
  let txns = $state<any[]>([]);
  let uncategorized = $state<any[]>([]);
  let invoices = $state<any[]>([]);
  let categories = $state<any[]>([]);
  let error = $state("");
  let allCats = $state(false);
  let editing = $state<any | null | undefined>(undefined); // undefined = closed, null = new

  async function load() {
    error = "";
    const q = `${periodQuery(range)}${scope ? `&scope=${scope}` : ""}`;
    try {
      const [s, t, u, inv, c] = await Promise.all([
        get(`/summary?${q}`),
        get(`/transactions?${q}`),
        get(`/transactions?${q}&uncategorized=1`),
        get("/invoicing/invoices"),
        get("/categories?includeArchived=1"),
      ]);
      summary = s;
      txns = t.transactions;
      uncategorized = u.transactions;
      invoices = inv.invoices;
      categories = c.categories;
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    range;
    scope;
    allCats = false;
    load();
  });

  const isMonth = $derived(!!periodMonth(range));
  const inThis = $derived(isMonth ? "w tym miesiącu" : "w tym okresie");
  // "październik 2026" for a month, "27 paź – 9 lis 2026" for any other range.
  const prevName = $derived(summary ? periodName({ from: summary.previousFrom, to: summary.previousTo }) : "");

  const todos = $derived(buildTodos(uncategorized, invoices, money));
  const expenses = $derived((summary?.byCategory ?? []).filter((c: any) => c.direction === "expense"));
  const maxExp = $derived(Math.max(1, ...expenses.map((c: any) => c.amountMinor)));
  const shownCats = $derived(allCats ? expenses : expenses.slice(0, CATS_SHOWN));
  const recent = $derived(txns.slice(0, RECENT));

  function change(c: any): string {
    if (c.previousMinor === 0) return `nowa kategoria ${inThis}`;
    if (c.deltaMinor === 0) return "bez zmian";
    const sign = c.deltaPercent > 0 ? "+" : c.deltaPercent < 0 ? "−" : "";
    return `${sign}${Math.abs(c.deltaPercent)}% vs ${prevName} (${money(c.previousMinor)})`;
  }
  const PLUS = "M12 5v14M5 12h14";
</script>

<div class="ph">
  <h1>Pulpit</h1>
  <ScopeSwitch bind:scope />
  <button class="btn hide-phone" data-testid="add" onclick={() => (editing = null)}>
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d={PLUS} /></svg>Dodaj wpis
  </button>
</div>
<div class="wrap">
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if summary}
    <div class="g2">
      <div>
        <section class="card" style="margin-top:0" data-testid="todo">
          <div class="card-h"><h2 class="title3">Do zrobienia</h2>{#if todos.length}<span class="badge b-orange">{todos.length}</span>{/if}</div>
          {#each todos as t (t.id)}
            <div class="todo">
              <span class="count {t.tone}" aria-hidden="true">{t.count}</span>
              <span class="grow"><span style="display:block">{t.title}</span><span class="footnote sec ellip" style="display:block">{t.detail}</span></span>
              <button class="btn secondary" onclick={() => go(t.href)} data-testid="todo-{t.id}">{t.action}</button>
            </div>
          {:else}
            <div class="todo"><span class="grow sec">Wszystko zrobione. Wpisy mają kategorie, faktury są w terminie.</span></div>
          {/each}
        </section>

        <div class="kpis mt">
          <div class="stat">
            <div class="l">Bilans {periodGenitive(range)}</div>
            <div class="v num" data-testid="net" class:pos={summary.netCashFlowMinor > 0} class:neg-red={summary.netCashFlowMinor < 0}>{summary.netCashFlowMinor > 0 ? "+" : ""}{money(summary.netCashFlowMinor)}</div>
            <div class="f">{summary.count} {summary.count === 1 ? "wpis" : "wpisów"} · strefa Europe/Warsaw</div>
          </div>
          {#if summary.openReceivables?.count > 0 || summary.openReceivables?.byCurrency?.some((r: any) => r.count > 0)}
            <button class="stat" data-testid="receivables" onclick={() => go("invoices?f=open")}>
              <span class="l" style="display:block">Należności z faktur</span>
              <span class="v num" style="display:block">{moneyByCurrency(summary.openReceivables.byCurrency ?? [{ currency: "PLN", remainingMinor: summary.openReceivables.remainingMinor }])}</span>
              <span class="f" style="display:block">Nie liczą się jako wpływ, dopóki nie wpłyną · <span class="link">Faktury ›</span></span>
            </button>
          {/if}
          <div class="stat"><div class="l">Wpływy</div><div class="v num" data-testid="income">{money(summary.incomeMinor)}</div></div>
          <div class="stat"><div class="l">Wydatki</div><div class="v num" data-testid="expense">{money(summary.expenseMinor)}</div></div>
        </div>

        <section class="card mt">
          <div class="card-h"><h2 class="title3">Ostatnie wpisy</h2><button class="textbtn" onclick={() => go("entries")}>Wszystkie ({txns.length}) ›</button></div>
          <div data-testid="txns">
            <EntryList txns={recent} {categories} empty={`Brak wpisów ${inThis}.`} showScope={!scope} onOpen={(t) => (editing = t)} onChanged={load} />
          </div>
        </section>
      </div>

      <div>
        <section class="card" style="margin-top:0">
          <div class="card-h"><h2 class="title3">Wydatki według kategorii</h2><button class="textbtn" onclick={() => go("insights")}>Analiza ›</button></div>
          {#each shownCats as c}
            <div class="row">
              <Tile tile={tileFor(c.categoryCode, "expense")} />
              <div class="grow">
                <div class="split"><span class="ellip">{c.categoryName ?? "Bez kategorii"}</span><span class="num">{money(c.amountMinor)}</span></div>
                <div class="bar"><i style="width:{Math.max(2, Math.round((c.amountMinor / maxExp) * 100))}%;background:{tileFor(c.categoryCode, 'expense').color}"></i></div>
                <div class="footnote sec" style="margin-top:4px">{change(c)}</div>
              </div>
            </div>
          {:else}
            <div class="row sec">Brak wydatków {inThis}.</div>
          {/each}
          {#if expenses.length > CATS_SHOWN}
            <button class="row textbtn" onclick={() => (allCats = !allCats)}>{allCats ? "Pokaż mniej" : `Pokaż wszystkie ${expenses.length} kategorii`}</button>
          {/if}
        </section>

        <section class="card mt">
          <div class="card-h"><h2 class="title3">Objaśnienie AI</h2></div>
          <div class="card-b">
            <p class="sec">Co zmieniło się względem {isMonth ? "poprzedniego miesiąca" : `okresu ${prevName}`}? Kwoty liczy aplikacja. Do AI trafiają tylko kody kategorii i kwoty.</p>
            <button class="btn secondary" style="margin-top:12px" onclick={() => go("insights")}>{isMonth ? "Porównaj z poprzednim miesiącem" : "Porównaj z poprzednim okresem"}</button>
          </div>
        </section>
        <p class="group-f">Dwa zakupy na tę samą kwotę to dwa wpisy. Ponowione wysłanie tego samego zdarzenia ze skrótu nie tworzy kopii.</p>
      </div>
    </div>
  {/if}
</div>

<button class="fab" aria-label="Dodaj wpis" data-testid="add" onclick={() => (editing = null)}>
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d={PLUS} /></svg>
</button>

{#if editing !== undefined}
  <TransactionSheet txn={editing} {categories} onClose={() => (editing = undefined)} onSaved={() => { editing = undefined; load(); }} />
{/if}
