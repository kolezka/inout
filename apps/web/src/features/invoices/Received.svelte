<script lang="ts">
  import { get, upload, money, moneyByCurrency, errorText, ApiFailure } from "../../lib/api.ts";
  import { MISC } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";
  import Chevron from "../../lib/Chevron.svelte";
  import { rangeLabel, type Period } from "../../lib/range.ts";

  let { range, list, filter: f = "", go, reload }: { range: Period; list: any[]; filter?: string; go: (hash: string) => void; reload: () => Promise<void> } = $props();

  type Filter = "all" | "review" | "open" | "paid";
  const FILTERS: { id: Filter; label: string }[] = [
    { id: "all", label: "Wszystkie" },
    { id: "review", label: "Do sprawdzenia" },
    { id: "open", label: "Do zapłaty" },
    { id: "paid", label: "Opłacone" },
  ];
  const filter = $derived<Filter>((FILTERS.some((x) => x.id === f) ? f : "all") as Filter);
  const ACCEPT = "application/pdf,image/jpeg,image/png,image/webp";
  const MAX = 20 * 1024 * 1024;

  let error = $state("");
  let busy = $state(0);
  let over = $state(false);
  let input: HTMLInputElement | undefined = $state();

  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw" }).format(new Date());
  const isReview = (i: any) => i.status === "review";
  const isOpen = (i: any) => i.status === "accepted" && !i.paidOn;
  const isPaid = (i: any) => i.status === "accepted" && !!i.paidOn;
  const isOverdue = (i: any) => isOpen(i) && !!i.dueDate && i.dueDate < today;
  // Invoices still being read or waiting for review have no trusted date yet, so the range never hides them.
  const inRange = (i: any) => i.status !== "accepted" || !i.issueDate || (i.issueDate >= range.from && i.issueDate <= range.to);
  const ranged = $derived(list.filter(inRange));
  const shown = $derived(filter === "review" ? ranged.filter(isReview) : filter === "open" ? ranged.filter(isOpen) : filter === "paid" ? ranged.filter(isPaid) : ranged);
  const countOf = (id: Filter) => (id === "review" ? ranged.filter(isReview).length : id === "open" ? ranged.filter(isOpen).length : id === "paid" ? ranged.filter(isPaid).length : ranged.length);
  const processing = $derived(list.filter((i) => i.status === "processing"));

  const sums = (rows: any[], key: "grossMinor" | "netMinor" | "vatMinor") => {
    const m = new Map<string, number>();
    for (const i of rows) m.set(i.currency, (m.get(i.currency) ?? 0) + (i[key] ?? 0));
    return [...m].map(([currency, remainingMinor]) => ({ currency, remainingMinor })).sort((a, b) => (a.currency === "PLN" ? -1 : b.currency === "PLN" ? 1 : a.currency.localeCompare(b.currency)));
  };
  const open = $derived(list.filter(isOpen));
  const costs = $derived(list.filter((i) => i.status === "accepted" && i.issueDate && i.issueDate >= range.from && i.issueDate <= range.to));
  const reviewCount = $derived(list.filter(isReview).length);
  const EMPTY: Record<Filter, string> = { all: "Brak faktur otrzymanych.", review: "Nic do sprawdzenia.", open: "Nic do zapłaty.", paid: "Brak opłaconych." };

  const PAGE_SIZES = [10, 20, 50];
  let pageSize = $state(10);
  let page = $state(1);
  const pages = $derived(Math.max(1, Math.ceil(shown.length / pageSize)));
  const current = $derived(Math.min(page, pages));
  const visible = $derived(shown.slice((current - 1) * pageSize, current * pageSize));
  $effect(() => {
    void [filter, pageSize, range];
    page = 1;
  });

  // Reading runs in the background on the server; poll while anything is still being read.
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
        const r = await upload("/invoicing/received", file);
        if (all.length === 1) go(`invoices/received/${r.invoice.id}`);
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
    if (e instanceof ApiFailure && e.status === 409) return "ten plik już jest na liście.";
    if (e instanceof ApiFailure && e.status === 413) return "plik jest większy niż 20 MB.";
    if (e instanceof ApiFailure && e.code === "validation_failed") return "obsługiwane są pliki PDF, JPG, PNG i WebP.";
    return errorText(e);
  }
  function drop(ev: DragEvent) {
    ev.preventDefault();
    over = false;
    void send(ev.dataTransfer?.files);
  }

  const fileSize = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1).replace(".", ",")} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const lowLabel = (n: number) => (n === 1 ? "1 pole do sprawdzenia" : n < 5 ? `${n} pola do sprawdzenia` : `${n} pól do sprawdzenia`);
  const facturas = (n: number) => (n === 1 ? "faktura otwarta" : n > 1 && n < 5 ? "faktury otwarte" : "faktur otwartych");
  function sub(i: any) {
    if (i.status === "processing") return `${fileSize(i.fileSize)} · Zwykle trwa kilka sekund`;
    const head = [i.number, i.issueDate].filter(Boolean).join(" · ");
    if (i.status === "review") {
      const state = i.extractionError ? "Do uzupełnienia ręcznie" : i.lowFields.length ? lowLabel(i.lowFields.length) : `Odczytano ${i.fieldsRead} z ${i.fieldsTotal} pól`;
      return [head || i.fileName, state].join(" · ");
    }
    return [head, isOpen(i) && i.dueDate ? `termin ${i.dueDate}` : ""].filter(Boolean).join(" · ");
  }
  const tile = (i: any) => (i.status === "processing" ? MISC.draft : isPaid(i) ? MISC.paid : isReview(i) ? MISC.due : MISC.doc);
</script>

{#if error}<p class="error" role="alert">{error}</p>{/if}

<div class="kpis kpis3" style="margin-bottom:16px">
  <div class="stat"><div class="l">Do zapłaty dostawcom</div><div class="v num" data-testid="payables-total">{moneyByCurrency(sums(open, "grossMinor"))}</div><div class="f">{open.length} {facturas(open.length)}</div></div>
  <button class="stat" onclick={() => go("invoices/received?f=review")} data-testid="received-review-kpi">
    <div class="l">Do sprawdzenia</div><div class="v num" class:warn-t={reviewCount > 0}>{reviewCount}</div><div class="f">Odczytane automatycznie, czekają na akceptację</div>
  </button>
  <div class="stat"><div class="l">Koszty w okresie</div><div class="v num">{moneyByCurrency(sums(costs, "grossMinor"))}</div><div class="f">netto {moneyByCurrency(sums(costs, "netMinor"))} · VAT {moneyByCurrency(sums(costs, "vatMinor"))}</div></div>
</div>

<section class="card" aria-label="Faktury otrzymane">
  <div
    class="dropzone"
    class:over
    role="group"
    aria-label="Dodaj plik faktury"
    data-testid="received-dropzone"
    ondragover={(e) => { e.preventDefault(); over = true; }}
    ondragleave={() => (over = false)}
    ondrop={drop}
  >
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4m0 0-4 4m4-4 4 4M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" /></svg>
    <span class="grow">
      <span style="display:block">Upuść PDF lub zdjęcie faktury albo wybierz plik.</span>
      <span class="footnote sec" style="display:block">PDF, JPG, PNG, WebP do 20 MB. Pola wypełnią się same, Ty tylko sprawdzasz.</span>
    </span>
    <button class="btn secondary" disabled={busy > 0} onclick={() => input?.click()}>{busy ? "Wysyłanie…" : "Wybierz plik"}</button>
    <input bind:this={input} type="file" accept={ACCEPT} multiple hidden data-testid="received-file" onchange={(e) => send(e.currentTarget.files)} />
  </div>
  <div class="toolbar">
    <div class="chips" role="group" aria-label="Filtr faktur otrzymanych" data-testid="received-filter">
      {#each FILTERS as x}
        <button class="chip" class:on={filter === x.id} class:warn={x.id === "review" && reviewCount > 0} aria-pressed={filter === x.id} onclick={() => go(x.id === "all" ? "invoices/received" : `invoices/received?f=${x.id}`)}>{x.label} · {countOf(x.id)}</button>
      {/each}
    </div>
  </div>
  {#if ranged.length < list.length}
    <p class="footnote sec range-note">{ranged.length} z {list.length} faktur w okresie {rangeLabel(range)}</p>
  {/if}
  <div data-testid="received-list">
    {#each visible as i (i.id)}
      {#if i.status === "processing"}
        <div class="row" aria-busy="true">
          <Tile tile={tile(i)} />
          <span class="grow">
            <span class="ellip" style="display:block">Odczytywanie: {i.fileName}</span>
            <span class="footnote sec ellip" style="display:block">{sub(i)}</span>
          </span>
          <span class="spin" aria-hidden="true"></span>
        </div>
      {:else}
        <button class="row" onclick={() => go(`invoices/received/${i.id}`)}>
          <Tile tile={tile(i)} />
          <span class="grow">
            <span class="ellip" style="display:block">{i.supplierName ?? i.fileName}</span>
            <span class="footnote sec ellip" style="display:block">{sub(i)}</span>
            {#if isOverdue(i)}<span class="badge b-red" style="margin-top:4px;display:inline-block">po terminie</span>{/if}
          </span>
          <span style="display:flex;flex-direction:column;align-items:flex-end;gap:4px">
            <span class="num">{money(i.grossMinor, i.currency)}</span>
            {#if isReview(i)}<span class="badge b-orange">Do sprawdzenia</span>
            {:else if isPaid(i)}<span class="badge b-green">Opłacona</span>
            {:else}<span class="badge b-blue">Do zapłaty</span>{/if}
          </span>
          <Chevron />
        </button>
      {/if}
    {:else}
      <div class="row sec">{list.length && !ranged.length ? "Brak faktur w tym okresie." : EMPTY[filter]}</div>
    {/each}
  </div>
  {#if shown.length > PAGE_SIZES[0]}
    <nav class="pager" aria-label="Strony faktur otrzymanych">
      <span class="footnote sec">{(current - 1) * pageSize + 1}–{Math.min(current * pageSize, shown.length)} z {shown.length}</span>
      <span class="pgs">
        <button class="pg" aria-label="Poprzednia strona" disabled={current === 1} onclick={() => (page = current - 1)}>‹</button>
        {#each Array.from({ length: pages }, (_, n) => n + 1) as n}
          <button class="pg" class:on={n === current} aria-current={n === current ? "page" : undefined} onclick={() => (page = n)}>{n}</button>
        {/each}
        <button class="pg" aria-label="Następna strona" disabled={current === pages} onclick={() => (page = current + 1)}>›</button>
      </span>
      <select bind:value={pageSize} aria-label="Faktur na stronę">{#each PAGE_SIZES as n}<option value={n}>{n} / stronę</option>{/each}</select>
    </nav>
  {/if}
</section>
<p class="group-f">Faktura otrzymana to koszt. Plik zostaje zapisany jako załącznik. Pola odczytuje AI, a do kosztów faktura trafia dopiero po Twojej akceptacji.</p>
