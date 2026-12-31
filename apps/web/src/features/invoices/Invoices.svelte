<script lang="ts">
  import { get, post, money, moneyByCurrency, sumByCurrency, errorText } from "../../lib/api.ts";
  import { MISC } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";
  import Chevron from "../../lib/Chevron.svelte";
  import { confirmRestore, environment, environments, envLabel, statusEnvironment, type Environment } from "./ksef-environment.ts";
  import InvoiceEditor from "./InvoiceEditor.svelte";
  import InvoiceDetail from "./InvoiceDetail.svelte";
  import Received from "./Received.svelte";
  import ReceivedReview from "./ReceivedReview.svelte";
  import ImportedUploads from "./ImportedUploads.svelte";
  import { rangeLabel, type Period } from "../../lib/range.ts";

  type Filter = "open" | "overdue" | "all" | "drafts" | "deleted";
  const FILTERS: { id: Filter; label: string }[] = [
    { id: "open", label: "Do zapłaty" },
    { id: "overdue", label: "Po terminie" },
    { id: "all", label: "Wszystkie" },
    { id: "drafts", label: "Szkice" },
    { id: "deleted", label: "Usunięte" },
  ];
  let { range, parts = [], filter: f = "", go }: { range: Period; parts?: string[]; filter?: string; go: (hash: string) => void } = $props();

  let list = $state<any[]>([]);
  // Deleted issued invoices come from their own query; nothing else on this page counts them.
  let deletedList = $state<any[]>([]);
  let received = $state<any[]>([]);
  let imported = $state<any[]>([]);
  let importInput = $state<HTMLInputElement>();
  let loaded = $state(false);
  let partial = $state(false);
  let env = $state<Environment | null>(null);
  let loadId = 0;
  let error = $state("");
  // #invoices, #invoices/new, #invoices/<id>, #invoices/<id>/edit, #invoices/<id>/correct, #invoices/received, #invoices/received/<id>, #invoices/imported/<id>
  const view = $derived.by(() => {
    const [a, b] = parts;
    if (a === "received") return b ? { kind: "receivedDetail" as const, id: b } : { kind: "received" as const };
    if (a === "imported" && b) return { kind: "importedDetail" as const, id: b };
    if (a === "new") return { kind: "new" as const };
    if (a && b === "edit") return { kind: "edit" as const, id: a };
    if (a && b === "correct") return { kind: "correct" as const, id: a };
    if (a) return { kind: "detail" as const, id: a };
    return { kind: "list" as const };
  });
  const filter = $derived<Filter>((FILTERS.some((x) => x.id === f) ? f : "all") as Filter);

  // Filters run locally. A page of recent TEST drafts must not hide an older PROD receipt.
  async function allInvoices(deleted = false) {
    const path = `/invoicing/invoices?deleted=${deleted}`;
    const first = await get(path);
    let cursor = first.nextBefore;
    while (cursor) {
      const next = await get(`${path}&before=${encodeURIComponent(cursor)}`).catch((e) => ({ problem: errorText(e) }));
      if (next.problem) return { ...first, problem: next.problem };
      if (next.activeKsefEnvironment !== first.activeKsefEnvironment) throw new Error("KSeF environment changed");
      first.invoices.push(...next.invoices);
      cursor = next.nextBefore;
    }
    return first;
  }

  async function load() {
    const request = ++loadId;
    error = "";
    try {
      const [l, r, u, dl] = await Promise.all([allInvoices(), get("/invoicing/received"), get("/invoicing/issued-uploads"), allInvoices(true)]);
      if (request !== loadId) return;
      if (l.activeKsefEnvironment !== dl.activeKsefEnvironment) throw new Error("KSeF environment changed");
      list = l.invoices;
      deletedList = dl.invoices;
      received = r.invoices;
      imported = u.invoices;
      loaded = true;
      partial = !!(l.problem || dl.problem);
      if (partial) error = `Lista niepełna. ${l.problem || dl.problem} Odśwież listę przed sprawdzeniem należności.`;
      env = environment(l.activeKsefEnvironment);
    } catch (e) {
      if (request !== loadId) return;
      env = null;
      error = `${errorText(e)} Odśwież listę faktur.`;
    }
  }
  $effect(() => {
    if (view.kind === "list" || view.kind === "received") load();
  });

  const isOpen = (i: any) => i.status === "issued" && (i.remainingMinor ?? 0) > 0;
  // The header range filters by issue date. A draft without one stays visible. The tiles above count every invoice.
  const inRange = (i: any) => !i.issueDate || (i.issueDate >= range.from && i.issueDate <= range.to);
  const ranged = $derived(list.filter(inRange));
  const rangedDeleted = $derived(deletedList.filter(inRange));
  const shown = $derived(filter === "deleted" ? rangedDeleted : filter === "open" ? ranged.filter(isOpen) : filter === "overdue" ? ranged.filter(isOverdue) : filter === "drafts" ? ranged.filter((i) => i.status === "draft") : ranged);
  async function restore(i: any) {
    error = "";
    try {
      if (i.ksefCancelled) {
        const delivery = await get(`/invoicing/invoices/${i.id}/ksef`);
        if (!delivery.cancelledAt) {
          error = "Zmieniono stan wysyłki. Odśwież listę faktur.";
          return;
        }
        if (!(await confirmRestore(environment(delivery.environment)))) return;
      }
      await post(`/invoicing/invoices/${i.id}/restore`, {});
      await load();
    } catch (e) {
      error = errorText(e);
    }
  }
  const SETTLE: Record<string, [string, string]> = { unpaid: ["Nieopłacona", "b-orange"], partially_paid: ["Częściowo", "b-blue"], paid: ["Opłacona", "b-green"], nothing_due: ["Brak należności", "b-gray"] };
  const KSEF: Record<string, [string, string]> = {
    not_sent: ["niewysłana", "b-gray"],
    queued: ["w kolejce", "b-blue"],
    paused: ["wstrzymana", "b-orange"],
    submitted: ["wysłana", "b-blue"],
    accepted: ["przyjęta", "b-green"],
    rejected: ["odrzucona", "b-red"],
    needs_reconciliation: ["do sprawdzenia", "b-orange"],
  };
  const rowEnv = (i: any) => statusEnvironment(i.ksefState, i.environment, i.ksefEnvironment);
  const rowState = (i: any) => i.ksefState === "queued" && (i.ksefCancelled || i.ksefHeld) ? "paused" : i.ksefState;
  const upoHeld = (i: any) => i.ksefState === "accepted" && i.ksefHeld && !i.ksefUpoAvailable;
  const tile = (i: any) => (i.status === "draft" ? MISC.draft : i.kind === "correction" ? MISC.correction : i.settlementStatus === "paid" ? MISC.paid : MISC.doc);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw" }).format(new Date());
  const isOverdue = (i: any) => isOpen(i) && !!i.dueDate && i.dueDate < today;
  const counts = $derived({ open: list.filter(isOpen).length, overdue: list.filter(isOverdue).length, drafts: list.filter((i) => i.status === "draft").length });
  // Use exactly the open rows we display, not an earlier summary captured before the last page.
  const openByCurrency = $derived(sumByCurrency(list.filter(isOpen)));
  const overdueByCurrency = $derived(sumByCurrency(list.filter(isOverdue)));
  const overdueAny = $derived(overdueByCurrency.some((r) => r.remainingMinor > 0));
  const EMPTY: Record<Filter, string> = { open: "Nic do zapłaty.", overdue: "Nic po terminie.", all: "Brak faktur.", drafts: "Brak szkiców.", deleted: "Brak usuniętych faktur." };
  const rangedCounts = $derived({ open: ranged.filter(isOpen).length, overdue: ranged.filter(isOverdue).length, drafts: ranged.filter((i) => i.status === "draft").length, all: ranged.length, deleted: rangedDeleted.length });
  const countOf = (id: Filter) => rangedCounts[id];

  // Search, filters, sort and display paging run on the client.
  type Sort = "newest" | "oldest" | "due" | "amount";
  const SORTS: { id: Sort; label: string }[] = [
    { id: "newest", label: "Najnowsze" },
    { id: "oldest", label: "Najstarsze" },
    { id: "due", label: "Termin płatności" },
    { id: "amount", label: "Kwota malejąco" },
  ];
  const KSEF_FILTER: { id: string; label: string }[] = [
    { id: "accepted", label: "Przyjęte" },
    { id: "pending", label: "W drodze" },
    { id: "paused", label: "Wstrzymane" },
    { id: "problem", label: "Wymaga uwagi" },
    { id: "not_sent", label: "Niewysłane" },
  ];
  function ksefGroup(state: string) {
    if (state === "queued" || state === "submitted") return "pending";
    if (state === "rejected" || state === "needs_reconciliation") return "problem";
    return state;
  }
  const PAGE_SIZES = [10, 20, 50];
  let q = $state("");
  let buyer = $state("");
  let currency = $state("");
  let ksef = $state("");
  let scope = $state<Environment | "">("");
  let sort = $state<Sort>("newest");
  let pageSize = $state(10);
  let page = $state(1);
  const buyers = $derived([...new Set(list.map((i) => i.buyerName).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pl")));
  const currencies = $derived([...new Set(list.map((i) => i.currency).filter(Boolean))].sort());
  const norm = (v: unknown) => String(v ?? "").toLocaleLowerCase("pl");
  const amountOf = (i: any) => (isOpen(i) ? i.remainingMinor : i.amountDueMinor) ?? 0;
  const filtered = $derived.by(() => {
    const needle = norm(q.trim());
    const out = shown.filter((i) =>
      (!needle || norm(i.number).includes(needle) || norm(i.buyerName).includes(needle)) &&
      (!buyer || i.buyerName === buyer) &&
      (!currency || i.currency === currency) &&
      (!scope || (i.origin !== "imported" && rowEnv(i) === scope)) &&
      (!ksef || (i.origin !== "imported" && (ksefGroup(rowState(i)) === ksef || (ksef === "problem" && upoHeld(i))))));
    const by = (a: any, b: any) =>
      sort === "oldest" ? String(a.issueDate ?? "").localeCompare(String(b.issueDate ?? "")) :
      sort === "due" ? String(a.dueDate ?? "9999").localeCompare(String(b.dueDate ?? "9999")) :
      sort === "amount" ? amountOf(b) - amountOf(a) :
      String(b.issueDate ?? "").localeCompare(String(a.issueDate ?? ""));
    return out.sort(by);
  });
  const pages = $derived(Math.max(1, Math.ceil(filtered.length / pageSize)));
  const current = $derived(Math.min(page, pages));
  const visible = $derived(filtered.slice((current - 1) * pageSize, current * pageSize));
  const active = $derived([
    q.trim() && { label: `„${q.trim()}”`, clear: () => (q = "") },
    buyer && { label: `Nabywca: ${buyer}`, clear: () => (buyer = "") },
    currency && { label: `Waluta: ${currency}`, clear: () => (currency = "") },
    scope && { label: `Środowisko: ${scope.toUpperCase()}`, clear: () => (scope = "") },
    ksef && { label: `KSeF: ${KSEF_FILTER.find((x) => x.id === ksef)?.label}`, clear: () => (ksef = "") },
  ].filter(Boolean) as { label: string; clear: () => void }[]);
  function clearAll() {
    q = buyer = currency = ksef = "";
    scope = "";
  }
  // Any change to what is listed starts again from the first page.
  $effect(() => {
    void [q, buyer, currency, scope, ksef, sort, pageSize, filter, range];
    page = 1;
  });
</script>

{#snippet status(i: any)}
  {#if i.origin === "imported"}
    <span class="badge b-gray" data-testid="imported-badge">Wczytana</span>
  {:else}
    {@const target = rowEnv(i)}
    {@const state = rowState(i)}
    {@const [text, tone] = KSEF[state] ?? ["do sprawdzenia", "b-orange"]}
    <span class="badge ksef-status {state === 'accepted' && target !== 'prod' ? 'b-blue' : tone}" data-testid="ksef-status">KSeF {envLabel(target)}{i.status === "draft" ? "" : ` · ${text}`}</span>
    {#if upoHeld(i)}<span class="badge b-orange">Brak UPO</span>{/if}
  {/if}
{/snippet}

{#if view.kind === "new"}
  {#key "new"}<InvoiceEditor onDone={(id) => go(id ? `invoices/${id}` : "invoices")} />{/key}
{:else if view.kind === "edit"}
  {#key view.id}<InvoiceEditor id={view.id} onDone={(id) => go(id ? `invoices/${id}` : "invoices")} />{/key}
{:else if view.kind === "correct"}
  {#key view.id}<InvoiceDetail id={view.id} correcting {go} />{/key}
{:else if view.kind === "detail"}
  {#key view.id}<InvoiceDetail id={view.id} {go} />{/key}
{:else if view.kind === "receivedDetail"}
  {#key view.id}<ReceivedReview id={view.id} {go} />{/key}
{:else if view.kind === "importedDetail"}
  {#key view.id}<ReceivedReview id={view.id} {go} direction="issued" />{/key}
{:else}
  <div class="ph">
    <h1>Faktury</h1>
    {#if env && view.kind === "list"}<span class="badge b-blue" data-testid="active-ksef">Aktywne: KSeF {envLabel(env)}</span>{/if}
    {#if view.kind === "list"}<button class="btn secondary" data-testid="add-imported" onclick={() => importInput?.click()}>Wczytaj wystawioną</button>{/if}
    <button class="btn secondary" data-testid="add-received" onclick={() => (view.kind === "received" ? document.querySelector<HTMLInputElement>("[data-testid=received-file]")?.click() : go("invoices/received"))}>Dodaj otrzymaną</button>
    <button class="btn" data-testid="new-invoice" onclick={() => go("invoices/new")}>
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>Wystaw fakturę
    </button>
  </div>
  <div class="wrap">
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <div class="seg-pill" role="group" aria-label="Rodzaj faktur" data-testid="invoice-tabs">
      <button class:on={view.kind === "list"} aria-pressed={view.kind === "list"} onclick={() => go("invoices")}>Wystawione<span class="cnt">{list.length}</span></button>
      <button class:on={view.kind === "received"} aria-pressed={view.kind === "received"} onclick={() => go("invoices/received")} data-testid="tab-received">Otrzymane<span class="cnt">{received.length}</span></button>
    </div>
    {#if view.kind === "received"}
      <Received {range} list={received} filter={f} {go} reload={load} />
    {:else}

    <ImportedUploads list={imported} {go} reload={load} bind:input={importInput} />
    {#if !loaded}
      {#if !error}<p role="status">Wczytywanie faktur…</p>{/if}
    {:else}
    {#if !partial}
    <div class="kpis" style="margin-bottom:16px">
      <div class="stat"><div class="l">Do zapłaty od nabywców</div><div class="v num" data-testid="receivables-total">{moneyByCurrency(openByCurrency)}</div><div class="f">Otwarte: {counts.open} · wszystkie środowiska</div></div>
      <div class="stat"><div class="l">Po terminie</div><div class="v num" class:neg-red={overdueAny}>{moneyByCurrency(overdueByCurrency)}</div><div class="f">{counts.overdue ? `${counts.overdue} po terminie płatności` : "Wszystko w terminie"}</div></div>
      <div class="stat"><div class="l">Szkice</div><div class="v num">{counts.drafts}</div><div class="f">Szkic można zapisać i wystawić później</div></div>
    </div>
    {/if}
    <section class="card" aria-label="Lista faktur">
      <div class="toolbar">
        <input type="search" placeholder="Szukaj: numer, nabywca" aria-label="Szukaj faktur" data-testid="invoice-search" bind:value={q} />
        <div class="chips" role="group" aria-label="Filtr faktur" data-testid="invoice-filter">
          {#each FILTERS as x}
            <button class="chip" class:on={filter === x.id} class:warn={x.id === "overdue" && counts.overdue > 0} aria-pressed={filter === x.id} onclick={() => go(x.id === "all" ? "invoices" : `invoices?f=${x.id}`)}>{x.label} · {countOf(x.id)}</button>
          {/each}
        </div>
      </div>
      <div class="toolbar filters">
        <label class="fl">Nabywca
          <select bind:value={buyer} data-testid="invoice-buyer"><option value="">Wszyscy</option>{#each buyers as b}<option value={b}>{b}</option>{/each}</select>
        </label>
        <label class="fl">Waluta
          <select bind:value={currency}><option value="">Wszystkie</option>{#each currencies as c}<option value={c}>{c}</option>{/each}</select>
        </label>
        <label class="fl">Środowisko KSeF
          <select bind:value={scope} data-testid="invoice-environment"><option value="">Wszystkie</option>{#each environments as e}<option value={e}>{envLabel(e)}</option>{/each}</select>
        </label>
        <label class="fl">Status KSeF
          <select bind:value={ksef} data-testid="invoice-ksef"><option value="">Dowolny</option>{#each KSEF_FILTER as k}<option value={k.id}>{k.label}</option>{/each}</select>
        </label>
        <label class="fl">Sortuj
          <select bind:value={sort} data-testid="invoice-sort">{#each SORTS as o}<option value={o.id}>{o.label}</option>{/each}</select>
        </label>
      </div>
      {#if ranged.length < list.length}
        <p class="footnote sec range-note" data-testid="invoice-range-note">{ranged.length} z {list.length} faktur w okresie {rangeLabel(range)}</p>
      {/if}
      {#if active.length}
        <div class="active-f">
          <span class="footnote sec">{filtered.length} z {shown.length} faktur</span>
          {#each active as a}
            <span class="tagx">{a.label}<button aria-label="Usuń filtr {a.label}" onclick={a.clear}>×</button></span>
          {/each}
          <button class="textbtn" onclick={clearAll}>Wyczyść filtry</button>
        </div>
      {/if}
      <div data-testid="invoice-list">
        {#each visible as i (i.id)}
          {#if filter === "deleted"}
            <div class="row" data-testid="deleted-row">
              <Tile tile={tile(i)} />
              <button class="grow textbtn" style="text-align:left" onclick={() => go(`invoices/${i.id}`)}>
                <span class="invoice-number">{i.number}{i.kind === "correction" ? " (korekta)" : ""}</span>
                <span class="footnote sec ellip" style="display:block">{i.buyerName} · {i.issueDate}</span>
                {@render status(i)}
              </button>
              <span class="num">{money(i.amountDueMinor ?? 0, i.currency)}</span>
              <button class="btn secondary" disabled={partial} onclick={() => restore(i)} data-testid="restore-row">Przywróć</button>
            </div>
          {:else}
          <button class="row" onclick={() => go(`invoices/${i.id}`)}>
            <Tile tile={tile(i)} />
            <span class="grow">
              <span class="invoice-number">{i.number ?? "Szkic"}{i.kind === "correction" ? " (korekta)" : ""}</span>
              <span class="footnote sec ellip" style="display:block">{i.buyerName} · {i.issueDate}{isOpen(i) ? ` · termin ${i.dueDate}` : ""}</span>
              {@render status(i)}
              {#if isOverdue(i)}<span class="badge b-red" style="margin-top:4px;display:inline-block">po terminie</span>{/if}
            </span>
            <span style="display:flex;flex-direction:column;align-items:flex-end;gap:4px">
              <span class="num">{money(amountOf(i), i.currency)}</span>
              {#if i.status === "draft"}<span class="badge b-gray">Szkic</span>
              {:else if i.settlementStatus}<span class="badge {SETTLE[i.settlementStatus]?.[1]}">{SETTLE[i.settlementStatus]?.[0]}</span>{/if}
            </span>
            <Chevron />
          </button>
          {/if}
        {:else}
          <div class="row sec">{partial ? "Brak dopasowań w pobranej części listy." : shown.length && active.length ? "Brak faktur dla tych filtrów." : !shown.length && (filter === "deleted" ? deletedList.length > rangedDeleted.length : list.length > ranged.length) ? "Brak faktur w tym okresie." : EMPTY[filter]}</div>
        {/each}
      </div>
      {#if filtered.length > PAGE_SIZES[0]}
        <nav class="pager" aria-label="Strony faktur">
          <span class="footnote sec">{(current - 1) * pageSize + 1}–{Math.min(current * pageSize, filtered.length)} z {filtered.length}</span>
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
    <p class="group-f">
      Faktura to należność, nie wpływ. Wpływ pojawia się dopiero po dodaniu płatności.
      Przyjęcie w TEST lub DEMO nie potwierdza przyjęcia w PROD.
    </p>
    {/if}
    {/if}

  </div>
{/if}
