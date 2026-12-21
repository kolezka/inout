<script lang="ts">
  import { get, errorText } from "../../lib/api.ts";
  import { periodMonth, periodQuery, type Period } from "../../lib/range.ts";
  import ScopeSwitch from "../../lib/ScopeSwitch.svelte";
  import EntryList from "./EntryList.svelte";
  import TransactionSheet from "./TransactionSheet.svelte";

  type Scope = "" | "personal" | "business";
  type Filter = "" | "expense" | "income" | "uncategorized" | "shortcut";
  let { range, scope = $bindable(), go, filter = "" }: { range: Period; scope: Scope; go: (hash: string) => void; filter?: string } = $props();

  const PAGE = 50;
  let txns = $state<any[]>([]);
  let truncated = $state(false);
  let categories = $state<any[]>([]);
  let error = $state("");
  let query = $state("");
  let limit = $state(PAGE);
  let editing = $state<any | null | undefined>(undefined);
  const f = $derived((["expense", "income", "uncategorized", "shortcut"].includes(filter) ? filter : "") as Filter);

  async function load() {
    error = "";
    try {
      const [t, c] = await Promise.all([get(`/transactions?${periodQuery(range)}${scope ? `&scope=${scope}` : ""}`), get("/categories?includeArchived=1")]);
      txns = t.transactions;
      truncated = !!t.truncated;
      categories = c.categories;
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    range;
    scope;
    limit = PAGE;
    load();
  });

  const FILTERS: { id: Filter; label: string; test: (t: any) => boolean }[] = [
    { id: "", label: "Wszystkie", test: () => true },
    { id: "expense", label: "Wydatki", test: (t) => t.direction === "expense" },
    { id: "income", label: "Wpływy", test: (t) => t.direction === "income" },
    { id: "uncategorized", label: "Bez kategorii", test: (t) => !t.categoryId },
    { id: "shortcut", label: "Skrót iOS", test: (t) => t.source === "shortcut" },
  ];
  const count = (id: Filter) => txns.filter(FILTERS.find((x) => x.id === id)!.test).length;
  const needle = $derived(query.trim().toLocaleLowerCase("pl"));
  const shown = $derived(
    txns.filter(FILTERS.find((x) => x.id === f)!.test).filter((t) => !needle || `${t.description ?? ""} ${t.merchant ?? ""}`.toLocaleLowerCase("pl").includes(needle)),
  );
  const setFilter = (id: Filter) => go(id ? `entries?f=${id}` : "entries");
  const inThis = $derived(periodMonth(range) ? "w tym miesiącu" : "w tym okresie");
  const EMPTY: Record<Filter, string> = $derived({
    "": `Brak wpisów ${inThis}.`,
    expense: `Brak wydatków ${inThis}.`,
    income: `Brak wpływów ${inThis}.`,
    uncategorized: "Każdy wpis ma kategorię.",
    shortcut: "Brak wpisów ze skrótu iOS.",
  });
  const PLUS = "M12 5v14M5 12h14";
</script>

<div class="ph">
  <h1>Wpisy</h1>
  <ScopeSwitch bind:scope />
  <button class="btn secondary" data-testid="bank-import" onclick={() => go("entries/import")}>Import z banku</button>
  <button class="btn hide-phone" data-testid="add" onclick={() => (editing = null)}>
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d={PLUS} /></svg>Dodaj wpis
  </button>
</div>
<div class="wrap">
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  <section class="card" style="margin-top:0">
    <div class="toolbar">
      <input type="search" placeholder="Szukaj w opisie i sprzedawcy" aria-label="Szukaj wpisów" bind:value={query} data-testid="search" />
      <div class="chips" role="group" aria-label="Filtr wpisów">
        {#each FILTERS as x}
          <button class="chip" class:on={f === x.id} class:warn={x.id === "uncategorized" && count(x.id) > 0} aria-pressed={f === x.id} onclick={() => setFilter(x.id)}>{x.label} · {count(x.id)}</button>
        {/each}
      </div>
    </div>
    <div data-testid="txns">
      <EntryList
        txns={shown.slice(0, limit)}
        {categories}
        showScope={!scope}
        empty={needle ? `Nic nie pasuje do „${query.trim()}”.` : EMPTY[f]}
        onOpen={(t) => (editing = t)}
        onChanged={load}
      />
    </div>
    <div class="toolbar" style="border-bottom:0;border-top:1px solid var(--split);justify-content:space-between">
      <span class="footnote sec">Pokazano {Math.min(limit, shown.length)} z {shown.length}{truncated ? " (pierwsze 1000, zawęź okres)" : ""} · strefa Europe/Warsaw</span>
      {#if shown.length > limit}<button class="textbtn" onclick={() => (limit += PAGE)}>Pokaż kolejne {Math.min(PAGE, shown.length - limit)}</button>{/if}
    </div>
  </section>
  <p class="group-f">Dwa zakupy na tę samą kwotę to dwa wpisy. Ponowione wysłanie tego samego zdarzenia ze skrótu nie tworzy kopii.</p>
</div>

<button class="fab" aria-label="Dodaj wpis" data-testid="add" onclick={() => (editing = null)}>
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d={PLUS} /></svg>
</button>

{#if editing !== undefined}
  <TransactionSheet txn={editing} {categories} onClose={() => (editing = undefined)} onSaved={() => { editing = undefined; load(); }} />
{/if}
