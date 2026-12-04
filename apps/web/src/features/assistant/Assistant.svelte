<script lang="ts">
  import { chat, morph, openConversation, remove, returnHash, startNew, syncRange } from "../../lib/assistant.ts";
  import ChatThread from "../../lib/ChatThread.svelte";
  import { ask as confirm } from "../../lib/confirm.ts";
  import { periodName, rangeLabel, type Period } from "../../lib/range.ts";

  let { range, parts }: { range: Period; parts: string[] } = $props();

  // Plain variable: a failed load must not retrigger the effect that started it.
  let requested: string | null = null;
  $effect(() => {
    const id = parts[0] ?? null;
    if (id === requested && id !== null) return;
    requested = id;
    if (id) openConversation(id);
    else syncRange({ from: range.from, to: range.to });
  });

  const conv = $derived($chat.conversation);
  const period = $derived(conv ? { from: conv.from, to: conv.to } : range);
  const prev = $derived($chat.context?.previousPeriod);
  const when = (iso: string) => new Intl.DateTimeFormat("pl-PL", { day: "numeric", month: "short", timeZone: "Europe/Warsaw" }).format(new Date(iso));

  function fresh() {
    startNew();
    if (parts.length) location.hash = "assistant";
  }
  async function drop(id: string) {
    if (!(await confirm({ title: "Usunąć rozmowę?", body: "Rozmowa zniknie z historii. Liczb w aplikacji to nie zmienia.", ok: "Usuń", danger: true }))) return;
    await remove(id);
    if (parts[0] === id) location.hash = "assistant";
  }
</script>

<div class="ph">
  <h1>Asystent AI</h1>
  {#if $chat.enabled}<span class="badge on">AI włączone</span>{/if}
  <button class="btn secondary" data-testid="assistant-collapse" onclick={() => morph(returnHash())}>Zwiń</button>
</div>
<div class="wrap">
  <div class="ai-full">
    <aside class="ai-history" aria-label="Ostatnie rozmowy">
      <button class="btn block" data-testid="assistant-new" onclick={fresh}>Nowa rozmowa</button>
      <div class="group-h">Ostatnie rozmowy</div>
      <div class="group" data-testid="assistant-history">
        {#each $chat.recent as c (c.id)}
          <div class="row hist" class:on={conv?.id === c.id}>
            <a class="grow ellip" href={`#assistant/${c.id}`}>{c.title}<span class="footnote sec" style="display:block">{rangeLabel(c)} · {when(c.updatedAt)}</span></a>
            <button class="textbtn" aria-label={`Usuń rozmowę ${c.title}`} onclick={() => drop(c.id)}>Usuń</button>
          </div>
        {:else}
          <div class="row sec">Brak zapisanych rozmów.</div>
        {/each}
      </div>
      <div class="group-f">Rozmowy są przechowywane przez {$chat.retentionDays} dni.</div>
    </aside>

    <section class="ai-panel ai-main" data-testid="assistant-full">
      <div class="ai-head">
        <div class="grow">
          <div class="headline">{conv?.title ?? "Nowa rozmowa"}</div>
          <div class="footnote sec" data-testid="assistant-context">Kontekst: {rangeLabel(period)}{#if prev}{" vs "}{periodName(prev)}{/if} · wydatki, wpływy i zmiany w kategoriach</div>
        </div>
      </div>
      <ChatThread range={period} />
      <div class="group-f">Wysyłane są tylko kody kategorii i kwoty. Bez opisów, sprzedawców i kontrahentów. Kwoty liczy aplikacja, AI ich nie zmienia.</div>
    </section>
  </div>
</div>
