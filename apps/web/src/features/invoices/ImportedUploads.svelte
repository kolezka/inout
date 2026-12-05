<script lang="ts">
  import { upload, money, errorText, ApiFailure } from "../../lib/api.ts";
  import { MISC } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";
  import Chevron from "../../lib/Chevron.svelte";

  // Sales invoices issued outside the app: uploaded here, reviewed, then listed with the other issued invoices.
  let { list, go, reload, input = $bindable() }: { list: any[]; go: (hash: string) => void; reload: () => Promise<void>; input?: HTMLInputElement } = $props();

  const ACCEPT = "application/pdf,image/jpeg,image/png,image/webp";
  const MAX = 20 * 1024 * 1024;
  let error = $state("");
  let busy = $state(0);
  let over = $state(false);

  const pending = $derived(list.filter((i) => i.status !== "accepted"));
  const processing = $derived(list.filter((i) => i.status === "processing"));

  $effect(() => {
    if (!processing.length) return;
    const t = setInterval(() => void reload(), 2000);
    return () => clearInterval(t);
  });

  async function send(files: FileList | File[] | null | undefined) {
    error = "";
    const all = [...(files ?? [])];
    for (const file of all) {
      if (file.size > MAX) {
        error = `${file.name}: plik jest większy niż 20 MB.`;
        continue;
      }
      busy++;
      try {
        const r = await upload("/invoicing/issued-uploads", file);
        if (all.length === 1) go(`invoices/imported/${r.invoice.id}`);
      } catch (e) {
        error = `${file.name}: ${uploadError(e)}`;
      } finally {
        busy--;
      }
    }
    if (input) input.value = "";
    await reload();
  }
  function uploadError(e: unknown) {
    if (e instanceof ApiFailure && e.status === 409) return "ten plik już jest w aplikacji, jako faktura otrzymana albo wystawiona.";
    if (e instanceof ApiFailure && e.status === 413) return "plik jest większy niż 20 MB.";
    if (e instanceof ApiFailure && e.code === "validation_failed") return "obsługiwane są pliki PDF, JPG, PNG i WebP.";
    return errorText(e);
  }
  function drop(ev: DragEvent) {
    ev.preventDefault();
    over = false;
    void send(ev.dataTransfer?.files);
  }
  const lowLabel = (n: number) => (n === 1 ? "1 pole do sprawdzenia" : n < 5 ? `${n} pola do sprawdzenia` : `${n} pól do sprawdzenia`);
  function sub(i: any) {
    if (i.status === "processing") return "Odczytywanie, zwykle trwa kilka sekund";
    const head = [i.number, i.issueDate].filter(Boolean).join(" · ");
    const state = i.extractionError ? "Do uzupełnienia ręcznie" : i.lowFields.length ? lowLabel(i.lowFields.length) : `Odczytano ${i.fieldsRead} z ${i.fieldsTotal} pól`;
    return [head || i.fileName, state].join(" · ");
  }
</script>

<input bind:this={input} type="file" accept={ACCEPT} multiple hidden data-testid="imported-file" onchange={(e) => send(e.currentTarget.files)} />
{#if error}<p class="error" role="alert" data-testid="imported-error">{error}</p>{/if}
{#if pending.length || busy}
  <section
    class="card"
    class:over
    aria-label="Wczytane faktury wystawione do sprawdzenia"
    data-testid="imported-pending"
    style="margin-bottom:16px"
    ondragover={(e) => { e.preventDefault(); over = true; }}
    ondragleave={() => (over = false)}
    ondrop={drop}
  >
    <div class="group-h" style="padding:12px 16px 0">Wczytane, do sprawdzenia</div>
    {#if busy}<div class="row sec" aria-busy="true">Wysyłanie pliku…<span class="spin" aria-hidden="true"></span></div>{/if}
    {#each pending as i (i.id)}
      {#if i.status === "processing"}
        <div class="row" aria-busy="true">
          <Tile tile={MISC.draft} />
          <span class="grow">
            <span class="ellip" style="display:block">{i.fileName}</span>
            <span class="footnote sec ellip" style="display:block">{sub(i)}</span>
          </span>
          <span class="spin" aria-hidden="true"></span>
        </div>
      {:else}
        <button class="row" onclick={() => go(`invoices/imported/${i.id}`)}>
          <Tile tile={MISC.due} />
          <span class="grow">
            <span class="ellip" style="display:block">{i.buyerName ?? i.fileName}</span>
            <span class="footnote sec ellip" style="display:block">{sub(i)}</span>
          </span>
          <span style="display:flex;flex-direction:column;align-items:flex-end;gap:4px">
            {#if i.grossMinor != null}<span class="num">{money(i.grossMinor, i.currency)}</span>{/if}
            <span class="badge b-orange">Do sprawdzenia</span>
          </span>
          <Chevron />
        </button>
      {/if}
    {/each}
  </section>
{/if}
