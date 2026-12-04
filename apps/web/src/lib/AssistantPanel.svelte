<script lang="ts">
  import { chat, morph, startNew, syncRange } from "./assistant.ts";
  import ChatThread from "./ChatThread.svelte";
  import { periodName, rangeLabel, type Period } from "./range.ts";

  // from: the hash Zwiń returns to after "Rozszerz".
  let { range, title, from }: { range: Period; title: string; from: string } = $props();

  $effect(() => {
    syncRange({ from: range.from, to: range.to });
  });

  const prev = $derived($chat.context?.previousPeriod);
  const count = $derived($chat.messages.length);
  function expand() {
    morph(`assistant${$chat.conversation ? `/${$chat.conversation.id}` : ""}`, from);
  }
</script>

<section class="ai-panel" data-testid="assistant-panel">
  <div class="ai-head">
    <div class="grow">
      <div class="headline">{title}</div>
      <div class="footnote sec">
        {#if $chat.conversation}{$chat.conversation.title} · {count} {count === 1 ? "wiadomość" : "wiadomości"}
        {:else}{rangeLabel(range)}{#if prev}{" vs "}{periodName(prev)}{/if}{/if}
      </div>
    </div>
    {#if $chat.enabled}<span class="badge on">AI włączone</span>{/if}
    <button class="textbtn" data-testid="assistant-expand" onclick={expand}>Rozszerz</button>
  </div>
  <ChatThread {range} compact />
  <div class="ai-foot">
    <span class="footnote sec">Wysyłane są tylko kody kategorii i kwoty.</span>
    {#if $chat.conversation}<button class="textbtn" onclick={startNew}>Nowa rozmowa</button>{/if}
  </div>
</section>
