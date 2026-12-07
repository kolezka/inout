<script lang="ts">
  import { get, post, money, errorText, plDate } from "../../lib/api.ts";

  // limit: the Pulpit card shows the first few rows and hides itself when nothing waits.
  let { limit = 0, go, onCount }: { limit?: number; go: (hash: string) => void; onCount?: (n: number) => void } = $props();

  let rows = $state<any[]>([]);
  let truncated = $state(false);
  let categories = $state<any[]>([]);
  let chosen = $state<Record<string, string>>({});
  let bulkCategory = $state("");
  let busy = $state(false);
  let error = $state("");
  let note = $state("");
  let loaded = $state(false);

  async function load() {
    error = "";
    try {
      const [q, c] = await Promise.all([get("/bank/review"), get("/categories")]);
      rows = q.rows;
      truncated = !!q.truncated;
      categories = c.categories.filter((x: any) => !x.archivedAt);
      chosen = Object.fromEntries(rows.map((r) => [r.id, chosen[r.id] ?? r.defaults?.categoryId ?? ""]));
      onCount?.(rows.length);
    } catch (e) {
      error = errorText(e);
    } finally {
      loaded = true;
    }
  }
  $effect(() => {
    load();
  });

  const shown = $derived(limit ? rows.slice(0, limit) : rows);
  const matches = $derived(rows.filter((r) => r.proposal?.kind === "match"));
  const plain = $derived(rows.filter((r) => !r.proposal && r.plnMinor != null));
  const catsFor = (r: any) => categories.filter((c) => c.direction === ((r.plnMinor ?? r.amountMinor) > 0 ? "income" : "expense"));
  const byId = (id: string) => rows.find((x) => x.id === id);

  async function act(path: string, body: unknown, done: string) {
    busy = true;
    error = "";
    note = "";
    try {
      await post(path, body);
      note = done;
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
      await load();
    }
  }
  const create = (r: any) => act(`/bank/transactions/${r.id}/create`, { version: r.version, ...(chosen[r.id] ? { categoryId: chosen[r.id] } : {}) }, "Utworzono wpis.");
  const accept = (r: any) => act(`/bank/transactions/${r.id}/match`, { version: r.version, transactionId: r.proposal.transactionId }, "Połączono z istniejącym wpisem.");
  const transfer = (r: any) => act(`/bank/transactions/${r.id}/transfer`, { version: r.version, ...(r.proposal?.kind === "transfer" ? { peerId: r.proposal.peerId } : {}) }, "Oznaczono jako przelew własny.");
  const settle = (r: any) => act(`/bank/transactions/${r.id}/settle`, { version: r.version, invoiceId: r.proposal.invoiceId }, `Zapisano wpłatę za ${r.proposal.number}.`);
  const ignore = (r: any) => act(`/bank/transactions/${r.id}/ignore`, { version: r.version }, "Pominięto.");

  async function bulk(path: string, body: unknown) {
    busy = true;
    error = "";
    note = "";
    try {
      const res = await post(path, body);
      const ok = res.results.filter((x: any) => x.ok).length;
      const bad = res.results.length - ok;
      note = bad ? `Gotowe: ${ok}. Nie udało się: ${bad} (odśwież i sprawdź).` : `Gotowe: ${ok}.`;
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
      await load();
    }
  }
  const acceptAll = () => bulk("/bank/review/accept-matches", { items: matches.map((r) => ({ id: r.id, version: r.version, transactionId: r.proposal.transactionId })) });
  const createAll = () => bulk("/bank/review/create-all", { items: plain.map((r) => ({ id: r.id, version: r.version })), ...(bulkCategory ? { categoryId: bulkCategory } : {}) });

  function proposalText(r: any): string {
    const p = r.proposal;
    if (!p) return "";
    if (p.kind === "match") return `Pasuje do wpisu „${p.description || "bez opisu"}” z ${plDate(p.occurredAt.slice(0, 10))}`;
    if (p.kind === "transfer") {
      const o = byId(p.peerId);
      return `Przelew własny${o ? ` z/na ${o.accountName}` : ""}`;
    }
    return `Wpłata za fakturę ${p.number} (do zapłaty ${money(p.remainingMinor, r.currency)})`;
  }
</script>

{#if !limit || rows.length > 0 || error}
  <section class="card" class:mt={!!limit} style={limit ? "" : "margin-top:0"} data-testid="bank-review">
    <div class="card-h">
      <h2 class="title3">Transakcje z banku do przejrzenia</h2>
      {#if rows.length}<span class="badge b-orange" data-testid="bank-review-count">{rows.length}{truncated ? "+" : ""}</span>{/if}
      {#if limit && rows.length > limit}<button class="textbtn" onclick={() => go("entries/bank")} data-testid="bank-review-all">Wszystkie ›</button>{/if}
    </div>
    {#if error}<p class="error" role="alert" style="margin:8px 16px" data-testid="bank-error">{error}</p>{/if}
    {#if note}<p class="footnote sec" role="status" style="margin:8px 16px" data-testid="bank-note">{note}</p>{/if}
    {#if !limit && rows.length}
      <div class="toolbar bank-bulk">
        <button class="btn secondary" disabled={busy || !matches.length} onclick={acceptAll} data-testid="bank-accept-all">Akceptuj dopasowania ({matches.length})</button>
        <span class="bank-bulk-create">
          <select aria-label="Kategoria dla wszystkich" bind:value={bulkCategory} data-testid="bank-create-all-category">
            <option value="">Bez kategorii</option>
            {#each categories as c}<option value={c.id}>{c.name} ({c.direction === "income" ? "wpływ" : "wydatek"})</option>{/each}
          </select>
          <button class="btn secondary" disabled={busy || !plain.length} onclick={createAll} data-testid="bank-create-all">Utwórz wszystkie bez propozycji ({plain.length})</button>
        </span>
      </div>
    {/if}
    {#each shown as r (r.id)}
      <div class="bank-row" data-testid="bank-row" data-title={r.title}>
        <div class="bank-main">
          <span class="grow">
            <span class="ellip" style="display:block">{r.counterparty || r.title || "Bez opisu"}</span>
            <span class="footnote sec" style="display:block">{plDate(r.bookedOn)} · {r.accountName}{r.counterparty && r.title ? ` · ${r.title}` : ""}</span>
            {#if r.reason}<span class="footnote warn-text" style="display:block" data-testid="bank-reason">{r.reason}</span>{/if}
            {#if r.proposal}<span class="footnote" style="display:block" data-testid="bank-proposal">{proposalText(r)}</span>{/if}
          </span>
          <span class="num amt" class:pos={r.amountMinor > 0}>
            {money(r.amountMinor, r.currency)}
            {#if r.currency !== "PLN" && r.plnMinor != null}<span class="footnote sec" style="display:block">{money(r.plnMinor)}</span>{/if}
          </span>
        </div>
        <div class="bank-actions">
          {#if r.proposal?.kind === "match"}<button class="btn" disabled={busy} onclick={() => accept(r)} data-testid="bank-accept">Połącz</button>{/if}
          {#if r.proposal?.kind === "invoice"}<button class="btn" disabled={busy} onclick={() => settle(r)} data-testid="bank-settle">Rozlicz fakturę</button>{/if}
          {#if r.proposal?.kind === "transfer"}<button class="btn" disabled={busy} onclick={() => transfer(r)} data-testid="bank-transfer">Przelew własny</button>{/if}
          <select aria-label="Kategoria dla: {r.title}" bind:value={chosen[r.id]} data-testid="bank-category">
            <option value="">Bez kategorii</option>
            {#each catsFor(r) as c}<option value={c.id}>{c.name}</option>{/each}
          </select>
          <button class="btn secondary" disabled={busy} onclick={() => create(r)} data-testid="bank-create">Utwórz wpis</button>
          {#if r.proposal?.kind !== "transfer"}<button class="textbtn" disabled={busy} onclick={() => transfer(r)} data-testid="bank-transfer-manual">Przelew własny</button>{/if}
          <button class="textbtn" disabled={busy} onclick={() => ignore(r)} data-testid="bank-ignore">Pomiń</button>
        </div>
      </div>
    {:else}
      {#if loaded}<div class="row sec" data-testid="bank-empty">Nic nie czeka na przejrzenie.</div>{/if}
    {/each}
  </section>
{/if}
