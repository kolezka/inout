<script lang="ts">
  import { onMount, tick } from "svelte";
  import { ApiFailure, errorText, get, post, put } from "../../lib/api.ts";
  import { MISC } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";

  const TAX_FORMS: Record<string, string> = { none: "Nie podano", lump_sum: "Ryczałt", scale: "Skala podatkowa", linear: "Podatek liniowy" };
  const LUMP_SUM_RATES = ["17", "15", "14", "12.5", "12", "10", "8.5", "5.5", "3", "2"];
  const EMPTY = { name: "", nip: "", addressLine1: "", addressLine2: "", bankAccount: "", bankName: "", swift: "", signatoryName: "", incomeTaxForm: "none", lumpSumRate: "", email: "", vatStatus: "vat", exemptionBasis: "", logo: "" };
  type Profile = {
    seller: (Omit<typeof EMPTY, "lumpSumRate"> & { lumpSumRate: string | null; confirmedAt: string | null }) | null;
    revision: string | null;
    environment: "test" | "demo" | "prod";
  };

  // Review only the GET result, never the editable copy or the PUT body.
  let profile = $state<Profile | null>(null);
  let draft = $state<typeof EMPTY | null>(null);
  let reviewed = $state(false);
  let busy = $state(false);
  let error = $state("");
  let saved = $state(false);
  let readingLogo = $state(false);
  let logoError = $state("");
  // Base64 grows the file by 4/3; this keeps the data URI under the server limit of 200000 characters.
  const LOGO_MAX_BYTES = 140_000;
  function pickLogo(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    logoError = "";
    if (!file || !draft) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      logoError = "Logo musi być plikiem PNG, JPEG lub WebP.";
      return;
    }
    if (file.size > LOGO_MAX_BYTES) {
      logoError = `Logo jest za duże (${Math.round(file.size / 1024)} KB). Maksymalnie 140 KB.`;
      return;
    }
    const seller = draft;
    const reader = new FileReader();
    readingLogo = true;
    reader.onloadend = () => (readingLogo = false);
    reader.onload = () => (seller.logo = String(reader.result));
    reader.onerror = () => (logoError = "Nie udało się wczytać pliku.");
    reader.readAsDataURL(file);
  }

  async function load() {
    profile = null;
    draft = null;
    reviewed = false;
    error = "";
    saved = false;
    try {
      const current = await get<Profile>("/invoicing/seller");
      if (current.seller && !current.revision) {
        error = "Nie udało się ustalić wersji zapisanych danych. Wczytaj dane ponownie.";
        return;
      }
      profile = current;
      if (!profile.seller) draft = { ...EMPTY };
    } catch (e) {
      error = `Nie udało się wczytać danych sprzedawcy. ${errorText(e)}`;
    }
  }
  onMount(load);

  async function showReview() {
    await tick();
    document.getElementById("seller-heading")?.focus({ preventScroll: true });
    document.getElementById("s-firma")?.scrollIntoView({ block: "start" });
  }

  async function edit() {
    if (!profile?.seller || busy) return;
    const { confirmedAt, lumpSumRate, ...fields } = profile.seller;
    draft = { ...fields, lumpSumRate: lumpSumRate ?? "" };
    reviewed = false;
    saved = false;
    error = "";
    logoError = "";
    await tick();
    document.getElementById("sn")?.focus();
  }

  async function save(e: Event) {
    e.preventDefault();
    if (!draft || busy || readingLogo) return;
    busy = true;
    error = "";
    try {
      await put("/invoicing/seller", draft);
      await load();
      saved = !!profile?.seller;
      await showReview();
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
    }
  }

  async function confirmSeller() {
    if (busy || draft || !reviewed || !profile?.revision || !profile.seller || profile.seller.confirmedAt) return;
    const { revision, environment } = profile;
    busy = true;
    error = "";
    saved = false;
    try {
      await post("/invoicing/seller/confirm", { revision, environment, confirmed: true });
      await load();
      await showReview();
    } catch (e) {
      if (e instanceof ApiFailure && e.status === 409) {
        profile = null;
        error = "Dane sprzedawcy lub środowisko zmieniły się. Wczytaj dane ponownie i sprawdź je przed potwierdzeniem.";
        await showReview();
      } else {
        error = errorText(e);
      }
    } finally {
      busy = false;
    }
  }
</script>

{#if !profile}
  {#if error}
    <p class="error" role="alert" id="seller-heading" tabindex="-1" data-testid="seller-error">{error}</p>
    <button type="button" class="btn secondary" onclick={async () => { await load(); await showReview(); }} data-testid="seller-reload">Wczytaj ponownie</button>
  {:else}
    <p class="sec" role="status">Wczytywanie danych sprzedawcy…</p>
  {/if}
{:else}
  {@const env = profile.environment.toUpperCase()}
  <div class="card sform">
    <div class="sform-top">
      <Tile tile={MISC.seller} />
      <div class="grow">
        <h4 class="headline" id="seller-heading" tabindex="-1">{draft ? "Dane sprzedawcy" : "Zapisane dane sprzedawcy"}</h4>
        <span class="footnote sec" data-testid="seller-environment">KSeF {env}</span>
      </div>
      {#if !draft}
        <span class="badge {profile.seller?.confirmedAt ? 'b-green' : 'b-orange'}" role="status" data-testid="seller-status">{profile.seller?.confirmedAt ? "Potwierdzone" : "Do sprawdzenia"}</span>
      {/if}
    </div>
    {#if draft}
      {@const seller = draft}
      <form onsubmit={save}>
        <fieldset class="sgrid" disabled={busy || readingLogo} style="border:0;min-width:0">
          <div class="sf full"><label for="sn">Nazwa</label><input id="sn" bind:value={seller.name} required /></div>
          <div class="sf"><label for="snip">NIP</label><input id="snip" inputmode="numeric" bind:value={seller.nip} required /></div>
          <div class="sf">
            <label for="sv">VAT</label>
            <select id="sv" bind:value={seller.vatStatus}><option value="vat">Czynny podatnik VAT</option><option value="exempt">Zwolniony</option></select>
          </div>
          {#if seller.vatStatus === "exempt"}<div class="sf full"><label for="se">Podstawa zwolnienia</label><input id="se" bind:value={seller.exemptionBasis} required /></div>{/if}
          <div class="sf"><label for="sa1">Adres</label><input id="sa1" bind:value={seller.addressLine1} required /></div>
          <div class="sf"><label for="sa2">Adres c.d.</label><input id="sa2" bind:value={seller.addressLine2} /></div>
          <div class="sf full"><label for="semail">E-mail</label><input id="semail" type="email" bind:value={seller.email} maxlength="200" /></div>
          <div class="sf full"><label for="sb">Konto bankowe</label><input id="sb" bind:value={seller.bankAccount} /></div>
          <div class="sf"><label for="sbn">Nazwa banku</label><input id="sbn" bind:value={seller.bankName} maxlength="100" data-testid="seller-bank-name" /></div>
          <div class="sf"><label for="ssw">SWIFT</label><input id="ssw" bind:value={seller.swift} maxlength="11" autocapitalize="characters" data-testid="seller-swift" /></div>
          <div class="sf">
            <label for="stf">Forma opodatkowania</label>
            <select id="stf" bind:value={seller.incomeTaxForm} data-testid="seller-tax-form">
              {#each Object.entries(TAX_FORMS) as [value, label]}<option {value}>{label}</option>{/each}
            </select>
          </div>
          {#if seller.incomeTaxForm === "lump_sum"}
            <div class="sf">
              <label for="slr">Domyślna stawka ryczałtu</label>
              <select id="slr" bind:value={seller.lumpSumRate} data-testid="seller-lump-sum-rate"><option value="">Brak</option>{#each LUMP_SUM_RATES as r}<option value={r}>{r.replace(".", ",")}%</option>{/each}</select>
            </div>
          {/if}
          <div class="sf full"><label for="ssig">Osoba upoważniona do wystawienia</label><input id="ssig" bind:value={seller.signatoryName} maxlength="100" data-testid="seller-signatory" /></div>
          <div class="sf full">
            <label for="slogo">Logo</label>
            {#if seller.logo}
              <div class="split" style="align-items:center"><img src={seller.logo} alt="Logo firmy" style="max-height:40px;max-width:160px;object-fit:contain" data-testid="seller-logo-preview" /><button type="button" class="textbtn" onclick={() => (seller.logo = "")}>Usuń logo</button></div>
            {/if}
            <input id="slogo" type="file" accept="image/png,image/jpeg,image/webp" onchange={pickLogo} data-testid="seller-logo" />
            {#if logoError}<p class="error" role="alert">{logoError}</p>{:else}<span class="footnote sec">PNG, JPEG lub WebP do 140 KB. Pokazują je szablony z galerii; zapisz dane, aby zmiana trafiła na nowe faktury.</span>{/if}
          </div>
        </fieldset>
        {#if error}<p class="error" role="alert">{error}</p>{/if}
        <div class="sform-f">
          <span class="footnote sec">Zapisanie zmian unieważnia potwierdzenia we wszystkich środowiskach. Nie zmienia wystawionych faktur.</span>
          {#if profile.seller}
            <button type="button" class="btn secondary" disabled={busy || readingLogo} onclick={() => { draft = null; error = ""; showReview(); }}>Anuluj</button>
          {/if}
          <button type="submit" class="btn" disabled={busy || readingLogo}>{busy ? "Zapisywanie…" : "Zapisz dane sprzedawcy"}</button>
        </div>
      </form>
    {:else if profile.seller}
      {@const s = profile.seller}
      <dl class="desc" style="border:0;border-radius:0" data-testid="seller-review">
        <div><dt>Nazwa</dt><dd class="headline">{s.name}</dd></div>
        <div><dt>NIP</dt><dd class="num">{s.nip}</dd></div>
        <div><dt>Adres</dt><dd>{s.addressLine1}{#if s.addressLine2}<br />{s.addressLine2}{/if}</dd></div>
        {#if s.email}<div><dt>E-mail</dt><dd>{s.email}</dd></div>{/if}
        <div><dt>VAT</dt><dd>{s.vatStatus === "exempt" ? "Zwolniony" : "Czynny podatnik VAT"}</dd></div>
        {#if s.exemptionBasis}<div><dt>Podstawa zwolnienia</dt><dd>{s.exemptionBasis}</dd></div>{/if}
        <div><dt>Forma opodatkowania</dt><dd>{TAX_FORMS[s.incomeTaxForm]}{#if s.lumpSumRate} · {s.lumpSumRate.replace(".", ",")}%{/if}</dd></div>
        <div><dt>Konto bankowe</dt><dd class="num">{s.bankAccount || "Nie podano"}</dd></div>
        {#if s.bankName}<div><dt>Nazwa banku</dt><dd>{s.bankName}</dd></div>{/if}
        {#if s.swift}<div><dt>SWIFT</dt><dd>{s.swift}</dd></div>{/if}
        {#if s.signatoryName}<div><dt>Osoba upoważniona</dt><dd>{s.signatoryName}</dd></div>{/if}
        {#if s.logo}<div><dt>Logo</dt><dd><img src={s.logo} alt="Logo firmy" style="max-height:40px;max-width:100%;object-fit:contain" /></dd></div>{/if}
      </dl>
      <div class="sform-f">
        <div>
          {#if saved}<p class="headline" role="status">Zapisano dane sprzedawcy.</p>{/if}
          {#if profile.environment === "prod"}
            <p>Potwierdzasz dane dla PROD. Jeśli wysyłka jest włączona, faktury już w kolejce z tymi danymi mogą zostać wysłane automatycznie.</p>
          {:else}
            <p>Potwierdzenie dotyczy tylko środowiska {env}. Nie włącza wysyłki do KSeF. Produkcja wymaga osobnej zgody.</p>
          {/if}
          <p class="footnote sec">Zapisanie zmian unieważnia potwierdzenia we wszystkich środowiskach.</p>
          {#if error}<p class="error" role="alert">{error}</p>{/if}
        </div>
        {#if !s.confirmedAt}
          <label class="sf" style="flex-direction:row;align-items:center"><input type="checkbox" style="width:auto" bind:checked={reviewed} disabled={busy} data-testid="seller-reviewed" /> Zapisane dane są poprawne</label>
        {/if}
        <div class="split" style="flex-wrap:wrap">
          <button type="button" class="btn secondary" onclick={edit} disabled={busy} data-testid="seller-edit">Edytuj dane</button>
          {#if !s.confirmedAt}
            <button type="button" class="btn" onclick={confirmSeller} disabled={!reviewed || busy} data-testid="seller-confirm">{busy ? "Potwierdzanie…" : `Potwierdź dane dla ${env}`}</button>
          {/if}
        </div>
      </div>
    {/if}
  </div>
{/if}
