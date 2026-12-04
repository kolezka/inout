<script lang="ts">
  import { ask, chat, metricName, STATUS_TEXT, SUGGESTIONS, valueText } from "./assistant.ts";
  import type { Period } from "./range.ts";

  // compact: the Pulpit and Analiza card shows the last exchange only.
  let { range, compact = false }: { range: Period; compact?: boolean } = $props();
  let draft = $state("");
  let list: HTMLElement | undefined = $state();

  const shown = $derived(compact ? $chat.messages.slice(-2) : $chat.messages);
  // The conversation's own range wins once it exists; before the first question it is the screen's.
  const period = $derived($chat.conversation ? { from: $chat.conversation.from, to: $chat.conversation.to } : range);

  async function send(text: string) {
    if (!text.trim()) return;
    draft = "";
    await ask(period, text);
  }

  $effect(() => {
    $chat.messages.length;
    if (list && !compact) list.scrollTop = list.scrollHeight;
  });
</script>

<div class="chat" class:compact>
  <div class="msgs" bind:this={list} aria-live="polite" data-testid="assistant-messages">
    {#each shown as m (m.id)}
      {#if m.role === "user"}
        <p class="msg q" data-testid="assistant-question">{m.text}</p>
      {:else if m.status === "ok"}
        <div class="msg a" data-testid="assistant-answer">
          <p>{#each m.parts ?? [] as p}{#if p.t === "text"}{p.v}{:else}<strong class="num val">{valueText(p)}</strong>{/if}{/each}</p>
          {#if m.metricIds?.length}
            <div class="basis"><span class="sec">Na podstawie:</span>{#each m.metricIds as id}<span class="badge">{metricName($chat, id)}</span>{/each}</div>
          {/if}
        </div>
      {:else}
        <p class="msg a sec" data-testid="assistant-status">{STATUS_TEXT[m.status] ?? m.status}</p>
      {/if}
    {:else}
      <p class="sec empty">Zapytaj o wydatki i wpływy w wybranym okresie. Kwoty w odpowiedziach liczy aplikacja.</p>
    {/each}
    {#if $chat.busy}<p class="msg a sec" data-testid="assistant-busy">Asystent odpowiada…</p>{/if}
  </div>

  {#if $chat.error}<p class="error" role="alert">{$chat.error}</p>{/if}

  {#if $chat.enabled === false}
    <p class="sec off" data-testid="assistant-disabled">{STATUS_TEXT.disabled}</p>
  {:else}
    {#if !compact || !$chat.messages.length}
      <div class="sugg">
        {#each compact ? SUGGESTIONS.slice(0, 2) : SUGGESTIONS as s}<button class="chip" disabled={$chat.busy} onclick={() => send(s)}>{s}</button>{/each}
      </div>
    {/if}
    <form
      class="ask"
      onsubmit={(e) => {
        e.preventDefault();
        send(draft);
      }}
    >
      <label class="vh" for={compact ? "assistant-input-compact" : "assistant-input"}>Pytanie do asystenta</label>
      <input id={compact ? "assistant-input-compact" : "assistant-input"} data-testid="assistant-input" maxlength="500" placeholder="Zapytaj o ten okres…" autocomplete="off" bind:value={draft} disabled={$chat.busy} />
      <button class="btn" type="submit" data-testid="assistant-send" disabled={$chat.busy || !draft.trim()}>Wyślij</button>
    </form>
  {/if}
</div>
