<script lang="ts">
  import { get, post, money, currentMonth, shiftMonth, monthLabel, errorText } from "../../lib/api.ts";

  let month = $state(currentMonth());
  let ctx = $state<any>(null);
  let categories = $state<any[]>([]);
  let explanation = $state<any>(null);
  let status = $state("");
  let error = $state("");
  let busy = $state(false);

  async function load() {
    error = "";
    explanation = null;
    status = "";
    try {
      const [c, cats] = await Promise.all([get(`/insights/context?month=${month}`), categories.length ? null : get("/categories")]);
      ctx = c;
      if (cats) categories = cats.categories;
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    month;
    load();
  });

  async function explain() {
    busy = true;
    try {
      const r = await post("/insights/explain", { month });
      status = r.status;
      explanation = r.explanation;
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
    }
  }

  // Category names are resolved locally; the AI provider only ever sees codes and numbers.
  function label(m: any): string {
    if (m.kind === "total") return m.direction === "income" ? "Wpływy razem" : m.direction === "expense" ? "Wydatki razem" : "Bilans";
    return categories.find((c) => c.code === m.categoryCode)?.name ?? m.categoryCode ?? "Bez kategorii";
  }
  const metricLabel = (id: string) => {
    const m = ctx?.metrics.find((x: any) => x.id === id);
    return m ? label(m) : id;
  };
  const changes = $derived((ctx?.metrics ?? []).filter((m: any) => m.kind === "category" && m.deltaMinor !== 0).sort((a: any, b: any) => Math.abs(b.deltaMinor) - Math.abs(a.deltaMinor)));
  const STATUS: Record<string, string> = {
    disabled: "Objaśnienia AI są wyłączone. Liczby powyżej liczy aplikacja.",
    no_data: "Brak danych w tym miesiącu.",
    limited: "Miesięczny limit zapytań do AI został wykorzystany.",
    unavailable: "Usługa AI nie odpowiedziała. Liczby powyżej są nadal poprawne.",
  };
</script>

<div class="navbar">
  <button class="iconbtn" aria-label="Poprzedni miesiąc" onclick={() => (month = shiftMonth(month, -1))}>‹</button>
  <span class="headline">{monthLabel(month)}</span>
  <button class="iconbtn" aria-label="Następny miesiąc" onclick={() => (month = shiftMonth(month, 1))}>›</button>
</div>
<div class="wrap">
  <h1 class="large-title">Analiza</h1>
  <p class="footnote sec" style="margin-top:4px">Porównanie z poprzednim miesiącem. Kwoty liczy aplikacja; AI tylko je objaśnia i niczego nie zmienia.</p>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if ctx}
    <section>
      <div class="group-h">Zmiany w kategoriach</div>
      <div class="group" data-testid="changes">
        {#each changes as m}
          <div class="row">
            <span class="grow ellip">{label(m)}<span class="footnote sec" style="display:block">{money(m.previousMinor)} → {money(m.currentMinor)}</span></span>
            <span class="num" class:pos={m.direction === "income" ? m.deltaMinor > 0 : m.deltaMinor < 0}>{m.deltaMinor > 0 ? "+" : ""}{money(m.deltaMinor)}{m.deltaPercent == null ? " · nowa" : ` · ${m.deltaPercent > 0 ? "+" : ""}${m.deltaPercent}%`}</span>
          </div>
        {:else}
          <div class="row sec">Brak zmian względem poprzedniego miesiąca.</div>
        {/each}
      </div>
    </section>
    <section>
      <div class="group-h">Objaśnienie</div>
      {#if explanation}
        <div class="notice" data-testid="explanation">
          <p>{explanation.summary}</p>
          {#each explanation.observations as o}<p class="subhead" style="margin-top:8px"><span class="headline">{metricLabel(o.metricId)}:</span> {o.text}</p>{/each}
        </div>
      {:else if status}
        <p class="notice sec">{STATUS[status] ?? status}</p>
      {/if}
      {#if ctx.ai.enabled}
        <button class="btn secondary block" style="margin-top:12px" disabled={busy} onclick={explain}>{busy ? "Pytam…" : "Objaśnij zmiany"}</button>
        <p class="group-f">Wysyłane są tylko kody kategorii i kwoty. Bez opisów, sprzedawców i kontrahentów.</p>
      {:else}
        <p class="notice sec">{STATUS.disabled}</p>
      {/if}
    </section>
  {/if}
</div>
