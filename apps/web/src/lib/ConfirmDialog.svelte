<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { setConfirmHost, type ConfirmRequest } from "./confirm.ts";

  let req = $state<ConfirmRequest | null>(null);
  let resolve: ((v: boolean) => void) | null = null;
  let okBtn = $state<HTMLButtonElement | null>(null);
  let dialog = $state<HTMLDivElement | null>(null);
  let opener: HTMLElement | null = null;

  // Leaving the screen cancels: confirming later would act on a record that is no longer shown.
  const cancelOnNavigate = () => close(false);
  onMount(() => {
    setConfirmHost(
      (r) =>
        new Promise<boolean>((res) => {
          resolve?.(false);
          resolve = res;
          opener = document.activeElement as HTMLElement | null;
          req = r;
        }),
    );
    window.addEventListener("hashchange", cancelOnNavigate);
  });
  onDestroy(() => {
    window.removeEventListener("hashchange", cancelOnNavigate);
    setConfirmHost(null);
    close(false);
  });

  function close(v: boolean) {
    if (!req) return;
    resolve?.(v);
    resolve = null;
    req = null;
    opener?.focus?.();
    opener = null;
  }

  function onKey(e: KeyboardEvent) {
    if (!req) return;
    if (e.key === "Escape") close(false);
    else if (e.key === "Tab" && dialog) {
      const f = [...dialog.querySelectorAll<HTMLElement>("button")];
      const i = f.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length]?.focus();
    }
  }
  $effect(() => {
    if (req && okBtn) okBtn.focus();
  });
</script>

<svelte:window onkeydown={onKey} />

{#if req}
  <div class="modal-bg" role="presentation" onclick={(e) => e.target === e.currentTarget && close(false)}>
    <div class="modal" bind:this={dialog} role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-body" data-testid="confirm">
      <p class="title3" id="confirm-title">{req.title}</p>
      <p class="sec" id="confirm-body">{req.body}</p>
      <div class="actions">
        <button class="btn secondary" onclick={() => close(false)}>Anuluj</button>
        <button class="btn" class:danger={req.danger} bind:this={okBtn} onclick={() => close(true)} data-testid="confirm-ok">{req.ok}</button>
      </div>
    </div>
  </div>
{/if}
