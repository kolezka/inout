<script lang="ts">
  import { post, put, money, parseMoney, localNow, warsawToIso, errorText } from "../../lib/api.ts";
  let { txn, categories, onClose, onSaved }: { txn: any | null; categories: any[]; onClose: () => void; onSaved: () => void } = $props();

  // svelte-ignore state_referenced_locally
  const initial = txn;
  let direction = $state<"expense" | "income">(initial?.direction ?? "expense");
  let amount = $state(initial ? (initial.amountMinor / 100).toFixed(2).replace(".", ",") : "");
  let when = $state(initial ? localNow(new Date(initial.occurredAt)) : localNow());
  let categoryId = $state<string>(initial?.categoryId ?? "");
  let scope = $state<"personal" | "business">(initial?.scope ?? "personal");
  let description = $state(initial?.description ?? "");
  let error = $state("");
  let busy = $state(false);
  // Archived categories are offered only to the entry that already uses one.
  const cats = $derived(categories.filter((c) => c.direction === direction && (!c.archivedAt || c.id === initial?.categoryId)));
  const linked = (initial?.allocatedMinor ?? 0) > 0;

  async function save(e: Event) {
    e.preventDefault();
    const amountMinor = parseMoney(amount);
    if (amountMinor == null || amountMinor <= 0) {
      error = "Podaj kwotę, np. 12,34.";
      return;
    }
    busy = true;
    error = "";
    const body = { direction, amountMinor, currency: "PLN", occurredAt: warsawToIso(when), categoryId: categoryId || undefined, scope, description };
    try {
      if (initial) await put(`/transactions/${initial.id}`, { ...body, version: initial.version });
      else await post("/transactions", body);
      onSaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function voidIt() {
    busy = true;
    try {
      await post(`/transactions/${initial.id}/void`, { version: initial.version, reason: "Usunięte w aplikacji" });
      onSaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class="sheet-bg" role="presentation" onclick={(e) => e.target === e.currentTarget && onClose()}>
  <div class="sheet" role="dialog" aria-modal="true" aria-label={initial ? "Edytuj wpis" : "Nowy wpis"}>
    <form onsubmit={save}>
      <div class="navbar">
        <button type="button" class="textbtn" onclick={onClose}>Anuluj</button>
        <span class="headline">{initial ? "Edytuj wpis" : "Nowy wpis"}</span>
        <button type="submit" class="textbtn headline" disabled={busy} data-testid="save">Zapisz</button>
      </div>
      <div class="seg" style="margin:12px 0 20px" role="group" aria-label="Rodzaj">
        <button type="button" class:on={direction === "expense"} aria-pressed={direction === "expense"} onclick={() => { direction = "expense"; categoryId = ""; }}>Wydatek</button>
        <button type="button" class:on={direction === "income"} aria-pressed={direction === "income"} onclick={() => { direction = "income"; categoryId = ""; }}>Wpływ</button>
      </div>
      <div class="group">
        <div class="row"><label for="amt">Kwota</label><input id="amt" inputmode="decimal" placeholder="0,00 zł" bind:value={amount} data-testid="amount" required /></div>
        <div class="row"><label for="when">Kiedy</label><input id="when" type="datetime-local" bind:value={when} required /></div>
        <div class="row">
          <label for="cat">Kategoria</label>
          <select id="cat" bind:value={categoryId} data-testid="category">
            <option value="">Bez kategorii</option>
            {#each cats as c}<option value={c.id}>{c.name}</option>{/each}
          </select>
        </div>
        <div class="row">
          <label for="scope">Zakres</label>
          <select id="scope" bind:value={scope}><option value="personal">Prywatne</option><option value="business">Firma</option></select>
        </div>
        <div class="row"><label for="desc">Opis</label><input id="desc" maxlength="500" bind:value={description} data-testid="description" /></div>
      </div>
      {#if linked}<p class="group-f">Powiązane z fakturą: {money(initial.allocatedMinor)}. Kwoty nie można zmniejszyć poniżej tej wartości.</p>{/if}
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      {#if initial}
        <button type="button" class="btn danger block" style="margin-top:24px" disabled={busy || linked} onclick={voidIt}>Usuń wpis</button>
      {/if}
    </form>
  </div>
</div>
