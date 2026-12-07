<script lang="ts">
  import { get, post, upload, money, errorText, plDate } from "../../lib/api.ts";
  import BankConnect from "./BankConnect.svelte";

  let { go, takeBankCallback }: { go: (hash: string) => void; takeBankCallback: () => string | null } = $props();

  const PROVIDERS = [
    { id: "revolut", label: "Revolut" },
    { id: "wise", label: "Wise" },
    { id: "millennium", label: "Bank Millennium" },
    { id: "other", label: "Inny" },
  ];
  const FORMAT: Record<string, string> = {
    revolut_personal: "Revolut (konto osobiste)",
    revolut_business: "Revolut Business",
    wise: "Wise",
    millennium_csv: "Millennium CSV",
    mt940: "MT940",
  };

  let accounts = $state<any[]>([]);
  let accountId = $state("");
  let adding = $state(false);
  let form = $state({ name: "", provider: "revolut", currency: "PLN", scope: "personal" });
  let file = $state<File | null>(null);
  let preview = $state<any | null>(null);
  let result = $state<any | null>(null);
  let busy = $state(false);
  let over = $state(false);
  let error = $state("");
  let input: HTMLInputElement;

  async function loadAccounts() {
    try {
      accounts = (await get("/bank/accounts")).accounts;
      if (!accountId && accounts.length) accountId = accounts[0].id;
      adding = accounts.length === 0;
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    loadAccounts();
  });

  async function addAccount() {
    busy = true;
    error = "";
    try {
      const a = await post("/bank/accounts", form);
      accounts = [...accounts, a];
      accountId = a.id;
      adding = false;
      form = { name: "", provider: "revolut", currency: "PLN", scope: "personal" };
      if (file) await check(file);
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
    }
  }

  async function check(f: File) {
    file = f;
    preview = null;
    result = null;
    error = "";
    if (!accountId) return;
    busy = true;
    try {
      preview = await upload(`/bank/accounts/${accountId}/imports?dryRun=1`, f);
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
    }
  }

  async function confirm() {
    if (!file || !accountId) return;
    busy = true;
    error = "";
    try {
      result = await upload(`/bank/accounts/${accountId}/imports`, file);
      preview = null;
      file = null;
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
    }
  }

  function picked(list: FileList | null | undefined) {
    const f = list?.[0];
    if (f) check(f);
  }
  function drop(ev: DragEvent) {
    ev.preventDefault();
    over = false;
    picked(ev.dataTransfer?.files);
  }
  const duplicates = $derived(preview ? preview.rows.filter((r: any) => r.likelyDuplicate).length : 0);
</script>

<div class="ph">
  <h1>Import z banku</h1>
  <button class="textbtn" onclick={() => go("entries")}>‹ Wpisy</button>
</div>
<div class="wrap">
  {#if error}<p class="error" role="alert" data-testid="bank-import-error">{error}</p>{/if}
  <section class="card" style="margin-top:0">
    <div class="card-h"><h2 class="title3">Konto</h2></div>
    <div class="toolbar bank-acc">
      {#if accounts.length}
        <select aria-label="Konto bankowe" bind:value={accountId} onchange={() => file && check(file)} data-testid="bank-account">
          {#each accounts as a}<option value={a.id}>{a.name} · {a.currency}</option>{/each}
        </select>
      {/if}
      {#if !adding}<button class="textbtn" onclick={() => (adding = true)} data-testid="bank-account-add">Nowe konto</button>{/if}
    </div>
    {#if adding}
      <form class="bank-new" onsubmit={(e) => { e.preventDefault(); addAccount(); }}>
        <label>Nazwa<input required maxlength="80" bind:value={form.name} data-testid="bank-new-name" /></label>
        <label>Bank<select bind:value={form.provider} data-testid="bank-new-provider">{#each PROVIDERS as p}<option value={p.id}>{p.label}</option>{/each}</select></label>
        <label>Waluta<input required maxlength="3" bind:value={form.currency} data-testid="bank-new-currency" /></label>
        <label>Domyślnie<select bind:value={form.scope} data-testid="bank-new-scope"><option value="personal">Prywatne</option><option value="business">Firmowe</option></select></label>
        <button class="btn" disabled={busy} data-testid="bank-new-create">Dodaj konto</button>
      </form>
    {/if}
  </section>

  <BankConnect callback={takeBankCallback()} onChange={loadAccounts} />

  <input bind:this={input} type="file" accept=".csv,.txt,.sta,.mt940,text/csv,text/plain" hidden data-testid="bank-file" onchange={(e) => picked(e.currentTarget.files)} />
  <button
    class="dropzone mt"
    class:over
    disabled={!accountId || busy}
    onclick={() => input.click()}
    ondragover={(e) => { e.preventDefault(); over = true; }}
    ondragleave={() => (over = false)}
    ondrop={drop}
    data-testid="bank-drop"
  >
    <strong>{file ? file.name : "Upuść wyciąg albo wybierz plik"}</strong>
    <span class="footnote">Revolut CSV, Wise CSV, Millennium CSV lub MT940, do 20 MB</span>
  </button>

  {#if preview}
    <section class="card" data-testid="bank-preview">
      <div class="card-h"><h2 class="title3">Podgląd: {FORMAT[preview.format] ?? preview.format}</h2></div>
      <p class="footnote sec" style="margin:8px 16px" data-testid="bank-preview-summary">
        Nowe: {preview.newCount}. Już zaimportowane (pominięte): {preview.alreadyImported}.{duplicates ? ` Możliwe duplikaty istniejących wpisów: ${duplicates}.` : ""}
      </p>
      {#each preview.rows as r}
        <div class="row bank-prev" class:sec={r.state !== "new"}>
          <span class="grow ellip">{plDate(r.bookedOn)} · {r.counterparty || r.title}</span>
          {#if r.state !== "new"}<span class="badge">już jest</span>{:else if r.likelyDuplicate}<span class="badge b-orange">możliwy duplikat</span>{/if}
          <span class="num" class:pos={r.amountMinor > 0}>{money(r.amountMinor, r.currency)}</span>
        </div>
      {/each}
      <div class="toolbar" style="border-bottom:0;border-top:1px solid var(--split)">
        <button class="btn" disabled={busy || preview.newCount === 0} onclick={confirm} data-testid="bank-confirm">Importuj {preview.newCount}</button>
      </div>
    </section>
  {/if}

  {#if result}
    <section class="card" data-testid="bank-result">
      <p style="margin:12px 16px">Zaimportowano {result.imported}, pominięto {result.alreadyImported}.{result.fxMissing ? ` Bez kursu NBP: ${result.fxMissing}.` : ""}</p>
      <div class="toolbar" style="border-bottom:0"><button class="btn" onclick={() => go("entries/bank")} data-testid="bank-go-review">Przejrzyj transakcje</button></div>
    </section>
  {/if}
  <p class="group-f">Nic nie trafia do wpisów bez Twojego potwierdzenia. Kwoty w walutach są przeliczane po kursie średnim NBP z ostatniego dnia roboczego przed księgowaniem.</p>
</div>
