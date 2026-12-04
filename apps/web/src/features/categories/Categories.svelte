<script lang="ts">
  import { get, post, put, errorText, ApiFailure } from "../../lib/api.ts";
  import { ask } from "../../lib/confirm.ts";

  let { onBack }: { onBack: () => void } = $props();

  type Tab = "expense" | "income" | "archived";
  const TABS: { id: Tab; label: string }[] = [
    { id: "expense", label: "Wydatki" },
    { id: "income", label: "Wpływy" },
    { id: "archived", label: "Archiwum" },
  ];

  let all = $state<any[]>([]);
  let tab = $state<Tab>("expense");
  let error = $state("");
  let busy = $state(false);
  // undefined = form closed, null = new category
  let editing = $state<any | null | undefined>(undefined);
  let form = $state({ name: "", direction: "expense" as "income" | "expense" });
  let formError = $state("");

  // Category conflicts are field-specific; the generic text would be the English server message.
  function categoryError(e: unknown): string {
    if (e instanceof ApiFailure && e.code === "conflict") {
      const d = (e.details ?? {}) as { field?: string; usageCount?: number };
      if (d.field === "name") return "Aktywna kategoria o tej nazwie już istnieje.";
      if (d.field === "direction") return "Rodzaju nie można zmienić, bo kategoria ma wpisy albo jest wbudowana.";
    }
    return errorText(e);
  }

  async function load() {
    try {
      all = (await get("/categories?includeArchived=1")).categories;
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    load();
  });

  const shown = $derived(tab === "archived" ? all.filter((c) => c.archivedAt) : all.filter((c) => !c.archivedAt && c.direction === tab));
  const count = (t: Tab) => (t === "archived" ? all.filter((c) => c.archivedAt).length : all.filter((c) => !c.archivedAt && c.direction === t).length);
  const directionLocked = $derived(!!editing && (editing.builtin || editing.usageCount > 0));
  const entries = (n: number) => (n === 1 ? "1 wpis" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? `${n} wpisy` : `${n} wpisów`);

  function open(c: any | null) {
    editing = c;
    formError = "";
    form = c ? { name: c.name, direction: c.direction } : { name: "", direction: tab === "income" ? "income" : "expense" };
  }

  async function run(fn: () => Promise<unknown>) {
    busy = true;
    error = "";
    try {
      await fn();
      await load();
    } catch (e) {
      error = categoryError(e);
    } finally {
      busy = false;
    }
  }

  async function save(e: Event) {
    e.preventDefault();
    busy = true;
    formError = "";
    try {
      if (editing) await put(`/categories/${editing.id}`, { name: form.name, ...(directionLocked ? {} : { direction: form.direction }) });
      else await post("/categories", form);
      editing = undefined;
      await load();
    } catch (err) {
      formError = categoryError(err);
    } finally {
      busy = false;
    }
  }

  const archive = async (c: any) => {
    if (!(await ask({ title: `Zarchiwizować „${c.name}”?`, body: "Zniknie z wyboru przy nowych wpisach. Stare wpisy ją zachowają. Możesz ją przywrócić z Archiwum.", ok: "Archiwizuj", danger: true }))) return;
    run(() => post(`/categories/${c.id}/archive`));
  };
  const restore = (c: any) => run(() => post(`/categories/${c.id}/restore`));
</script>

<div class="ph">
  <div class="back-row"><button class="textbtn back" onclick={onBack}>‹ Ustawienia</button></div>
  <h1>Kategorie</h1>
  <button class="btn" data-testid="new-category" onclick={() => open(null)}>
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>Nowa kategoria
  </button>
</div>
<div class="wrap">
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  <div class="seg-pill" role="group" aria-label="Rodzaj kategorii" data-testid="category-tabs">
    {#each TABS as t}
      <button class:on={tab === t.id} aria-pressed={tab === t.id} onclick={() => (tab = t.id)}>{t.label}<span class="cnt">{count(t.id)}</span></button>
    {/each}
  </div>

  <section>
    <div class="group" data-testid="category-list">
      {#each shown as c (c.id)}
        <div class="row">
          <span class="grow">
            <span class="ellip" style="display:block" class:sec={!!c.archivedAt}>{c.name}</span>
            <span class="footnote sec">{entries(c.usageCount)}{c.builtin ? " · wbudowana" : ""}{tab === "archived" ? ` · ${c.direction === "income" ? "Wpływ" : "Wydatek"}` : ""}</span>
          </span>
          {#if c.archivedAt}
            <button class="textbtn" disabled={busy} onclick={() => restore(c)}>Przywróć</button>
          {:else}
            <button class="textbtn" onclick={() => open(c)} data-testid="edit-category">Edytuj</button>
            <button class="textbtn" style="color:var(--bad)" disabled={busy} onclick={() => archive(c)} data-testid="archive-category">Archiwizuj</button>
          {/if}
        </div>
      {:else}
        <div class="row sec">{tab === "archived" ? "Brak zarchiwizowanych kategorii." : "Brak kategorii."}</div>
      {/each}
    </div>
    <div class="group-f">Zarchiwizowana kategoria znika z wyboru przy nowych wpisach. Stare wpisy i podsumowania ją zachowują. Nazwy kategorii nie trafiają do AI.</div>
  </section>
</div>

{#if editing !== undefined}
  <div class="sheet-bg" role="presentation" onclick={(e) => e.target === e.currentTarget && (editing = undefined)}>
    <div class="sheet" role="dialog" aria-modal="true" aria-label={editing ? "Edytuj kategorię" : "Nowa kategoria"}>
      <form onsubmit={save}>
        <div class="navbar">
          <button type="button" class="textbtn" onclick={() => (editing = undefined)}>Anuluj</button>
          <span class="headline">{editing ? "Edytuj kategorię" : "Nowa kategoria"}</span>
          <button type="submit" class="textbtn headline" disabled={busy} data-testid="save-category">Zapisz</button>
        </div>
        <div class="seg" style="margin:12px 0 4px" role="group" aria-label="Rodzaj">
          <button type="button" disabled={directionLocked} class:on={form.direction === "expense"} aria-pressed={form.direction === "expense"} onclick={() => (form.direction = "expense")}>Wydatek</button>
          <button type="button" disabled={directionLocked} class:on={form.direction === "income"} aria-pressed={form.direction === "income"} onclick={() => (form.direction = "income")}>Wpływ</button>
        </div>
        {#if directionLocked}
          <p class="group-f" style="padding-top:0">{editing.builtin ? "Wbudowana kategoria ma stały rodzaj." : `Rodzaju nie można zmienić, bo kategoria ma ${entries(editing.usageCount)}.`}</p>
        {/if}
        <div class="group" style="margin-top:16px">
          <div class="row"><label for="cn">Nazwa</label><input id="cn" maxlength="60" required bind:value={form.name} data-testid="category-name" /></div>
          {#if editing}<div class="row"><span class="grow sec">Kod</span><span class="footnote sec token">{editing.code}</span></div>{/if}
        </div>
        {#if !editing}<p class="group-f">Kod nadaje aplikacja na podstawie nazwy. Potem się nie zmienia.</p>{/if}
        {#if formError}<p class="error" role="alert">{formError}</p>{/if}
      </form>
    </div>
  </div>
{/if}
