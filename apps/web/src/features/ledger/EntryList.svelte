<script lang="ts">
  import { money, errorText } from "../../lib/api.ts";
  import { tileFor } from "../../lib/icons.ts";
  import { byDay, dayLabel, warsawDay } from "../../lib/route.ts";
  import Tile from "../../lib/Tile.svelte";
  import { SOURCE, SCOPE_LABEL, entryTitle, time, assignCategory } from "./entries.ts";

  let {
    txns,
    categories,
    showScope = true,
    empty = "Brak wpisów w tym miesiącu.",
    onOpen,
    onChanged,
  }: { txns: any[]; categories: any[]; showScope?: boolean; empty?: string; onOpen: (t: any) => void; onChanged: () => void } = $props();

  let busyId = $state("");
  let error = $state("");
  const today = warsawDay(new Date());
  const cat = (id: string | null) => categories.find((c) => c.id === id);
  const choices = (dir: string) => categories.filter((c) => c.direction === dir && !c.archivedAt);
  const groups = $derived(byDay(txns, (t) => t.occurredAt));

  async function assign(t: any, el: HTMLSelectElement) {
    const categoryId = el.value;
    if (!categoryId) return;
    busyId = t.id;
    error = "";
    try {
      await assignCategory(t, categoryId);
      onChanged();
    } catch (e) {
      // Nothing was saved, so the picker must not show a category.
      el.value = "";
      error = errorText(e);
    } finally {
      busyId = "";
    }
  }
</script>

{#if error}<p class="error" role="alert" style="margin:8px 16px">{error}</p>{/if}
{#each groups as g (g.day)}
  <div class="day">{dayLabel(g.day, today)}</div>
  {#each g.items as t (t.id)}
    {@const c = cat(t.categoryId)}
    <div class="row entry" data-id={t.id}>
      <button class="entry-open" onclick={() => onOpen(t)} aria-label="Edytuj: {entryTitle(t, c?.name)}, {money(t.amountMinor)}">
        <Tile tile={tileFor(c?.code ?? t.categoryCode, t.direction)} />
        <span class="grow">
          <span class="ellip" style="display:block">{entryTitle(t, c?.name)}</span>
          <span class="footnote sec">{time(t.occurredAt)}{c ? ` · ${c.name}` : ""}{SOURCE[t.source] ? ` · ${SOURCE[t.source]}` : ""}{showScope ? ` · ${SCOPE_LABEL[t.scope] ?? ""}` : ""}</span>
        </span>
      </button>
      {#if !t.categoryId}
        <select class="inline-cat" aria-label="Kategoria dla: {entryTitle(t)}" disabled={busyId === t.id} onchange={(e) => assign(t, e.currentTarget)} data-testid="inline-category">
          <option value="">Kategoria…</option>
          {#each choices(t.direction) as o}<option value={o.id}>{o.name}</option>{/each}
        </select>
      {/if}
      <span class="num amt" class:pos={t.direction === "income"}>{t.direction === "income" ? "+" : "−"}{money(t.amountMinor)}</span>
    </div>
  {/each}
{:else}
  <div class="row sec">{empty}</div>
{/each}
