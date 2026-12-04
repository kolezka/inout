<script lang="ts">
  import { get, post, money, errorText } from "../../lib/api.ts";
  import { periodMonth, periodName, periodQuery, type Period } from "../../lib/range.ts";
  import { tileFor, TOTAL } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";
  import AssistantPanel from "../../lib/AssistantPanel.svelte";

  let { range }: { range: Period } = $props();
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
      const [c, cats] = await Promise.all([get(`/insights/context?${periodQuery(range)}`), categories.length ? null : get("/categories?includeArchived=1")]);
      ctx = c;
      if (cats) categories = cats.categories;
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    range;
    load();
  });

  async function explain() {
    busy = true;
    try {
      const r = await post("/insights/explain", { from: range.from, to: range.to });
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
  // "poprzedni miesiąc" for a calendar month, otherwise the range it is compared with.
  const vs = $derived(ctx?.previousPeriod ? (periodMonth(range) ? "poprzedni miesiąc" : periodName(ctx.previousPeriod)) : "poprzedni okres");
  const STATUS: Record<string, string> = $derived({
    disabled: "Objaśnienia AI są wyłączone. Liczby powyżej liczy aplikacja.",
    no_data: periodMonth(range) ? "Brak danych w tym miesiącu." : "Brak danych w tym okresie.",
    limited: "Miesięczny limit zapytań do AI został wykorzystany.",
    unavailable: "Usługa AI nie odpowiedziała. Liczby powyżej są nadal poprawne.",
  });
  const total = (dir: string) => ctx?.metrics.find((m: any) => m.kind === "total" && m.direction === dir);
  const TOTAL_TILE: Record<string, any> = { income: TOTAL.income, expense: TOTAL.expense, net: TOTAL.insights };
  const good = (m: any) => (m.direction === "expense" ? m.deltaMinor < 0 : m.deltaMinor > 0);
  const delta = (m: any) => `${m.deltaMinor > 0 ? "+" : ""}${money(m.deltaMinor)}${m.deltaPercent == null ? " · nowa" : ` · ${m.deltaPercent > 0 ? "+" : ""}${m.deltaPercent}%`}`;
</script>

<div class="ph">
  <h1>Analiza</h1>
</div>
<div class="wrap">
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if ctx}
    {@const net = total("net")}
    <div class="hero">
      <div class="subhead sec">Bilans vs {vs}</div>
      <div class="amt num" class:pos={net && net.deltaMinor > 0} data-testid="net-delta">{net ? `${net.deltaMinor > 0 ? "+" : ""}${money(net.deltaMinor)}` : money(0)}</div>
    </div>

    <div class="cols">
      <div>
        <section>
          <div class="group-h">Razem</div>
          <div class="group" data-testid="totals">
            {#each ["income", "expense", "net"] as d}
              {@const m = total(d)}
              {#if m}
                <div class="row">
                  <Tile tile={TOTAL_TILE[d]} />
                  <span class="grow">{label(m)}<span class="footnote sec" style="display:block">{money(m.previousMinor)} → {money(m.currentMinor)}</span></span>
                  <span class="num" class:pos={good(m)} class:neg-red={m.deltaMinor !== 0 && !good(m)}>{delta(m)}</span>
                </div>
              {/if}
            {/each}
          </div>
          <div class="group-f">Kwoty liczy aplikacja. AI tylko je objaśnia i niczego nie zmienia.</div>
        </section>

        <section>
          <div class="group-h">Zmiany w kategoriach</div>
          <div class="group" data-testid="changes">
            {#each changes as m}
              <div class="row">
                <Tile tile={tileFor(m.categoryCode, m.direction)} />
                <span class="grow ellip">{label(m)}<span class="footnote sec" style="display:block">{money(m.previousMinor)} → {money(m.currentMinor)}</span></span>
                <span class="num" class:pos={good(m)} class:neg-red={!good(m)}>{delta(m)}</span>
              </div>
            {:else}
              <div class="row sec">Brak zmian względem {periodMonth(range) ? "poprzedniego miesiąca" : "poprzedniego okresu"}.</div>
            {/each}
          </div>
        </section>
      </div>

      <div>
        <AssistantPanel {range} title="Zapytaj o ten okres" from="insights" />
        <section>
          <div class="group-h">Objaśnienie AI</div>
          <div class="group">
            {#if explanation}
              <div class="row" data-testid="explanation" style="display:block">
                <p>{explanation.summary}</p>
                {#each explanation.observations as o}<p class="subhead" style="margin-top:8px"><span class="headline">{metricLabel(o.metricId)}:</span> {o.text}</p>{/each}
              </div>
            {:else if status && status !== "ok"}
              <div class="row sec">{STATUS[status] ?? status}</div>
            {/if}
            {#if ctx.ai.enabled}
              <button class="row" disabled={busy} onclick={explain}><Tile tile={TOTAL.insights} /><span class="grow link">{busy ? "Pytam…" : "Objaśnij zmiany"}</span></button>
            {:else}
              <div class="row"><Tile tile={TOTAL.insights} /><span class="grow sec">{STATUS.disabled}</span></div>
            {/if}
          </div>
          <div class="group-f">Wysyłane są tylko kody kategorii i kwoty. Bez opisów, sprzedawców i kontrahentów.</div>
        </section>
      </div>
    </div>
  {/if}
</div>
