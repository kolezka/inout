<script lang="ts">
  import { onMount } from "svelte";
  import { get, post, put, errorText } from "../../lib/api.ts";
  import { MISC } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";
  import Chevron from "../../lib/Chevron.svelte";
  import Categories from "../categories/Categories.svelte";
  import Templates from "../invoices/Templates.svelte";
  import { ask } from "../../lib/confirm.ts";
  import SystemSettings from "./SystemSettings.svelte";
  import AgentTokens from "./AgentTokens.svelte";
  import NumberingSettings from "./NumberingSettings.svelte";
  let { parts = [], go, onLogout }: { parts?: string[]; go: (hash: string) => void; onLogout: () => void } = $props();
  const showCategories = $derived(parts[0] === "categories");
  const showTemplates = $derived(parts[0] === "templates");

  let devices = $state<any[]>([]);
  let shortcut = $state<{ url: string | null; host: string }>({ url: null, host: "" });
  let label = $state("iPhone");
  let shownToken = $state<{ label: string; token: string } | null>(null);
  const LUMP_SUM_RATES = ["17", "15", "14", "12.5", "12", "10", "8.5", "5.5", "3", "2"];
  let seller = $state<any>({ name: "", nip: "", addressLine1: "", addressLine2: "", bankAccount: "", bankName: "", swift: "", signatoryName: "", incomeTaxForm: "none", lumpSumRate: "", email: "", vatStatus: "vat", exemptionBasis: "", logo: "" });
  let logoError = $state("");
  // Base64 grows the file by 4/3; this keeps the data URI under the server limit of 200000 characters.
  const LOGO_MAX_BYTES = 140_000;
  function pickLogo(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    logoError = "";
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      logoError = "Logo musi być plikiem PNG, JPEG lub WebP.";
      return;
    }
    if (file.size > LOGO_MAX_BYTES) {
      logoError = `Logo jest za duże (${Math.round(file.size / 1024)} KB). Maksymalnie 140 KB.`;
      return;
    }
    const reader = new FileReader();
    reader.onload = () => (seller.logo = String(reader.result));
    reader.onerror = () => (logoError = "Nie udało się wczytać pliku.");
    reader.readAsDataURL(file);
  }
  let sellerConfirmed = $state<string | null>(null);
  let env = $state("test");
  let error = $state("");
  let saved = $state("");

  async function load() {
    try {
      const [d, s] = await Promise.all([get("/devices"), get("/invoicing/seller")]);
      devices = d.devices;
      if (d.shortcut) shortcut = d.shortcut;
      env = s.environment;
      if (s.seller) {
        seller = { ...seller, ...Object.fromEntries(Object.entries(s.seller).map(([k, v]) => [k, v ?? ""])) };
        sellerConfirmed = s.seller.confirmedAt;
      }
    } catch (e) {
      error = errorText(e);
    }
  }
  onMount(load);

  async function run(f: () => Promise<unknown>, ok = "") {
    error = "";
    saved = "";
    try {
      await f();
      saved = ok;
      await load();
    } catch (e) {
      error = errorText(e);
    }
  }

  const addDevice = () =>
    run(async () => {
      const r = await post("/devices", { label });
      shownToken = { label: r.device.label, token: r.token };
    });
  const rotate = (d: any) =>
    run(async () => {
      const r = await post(`/devices/${d.id}/rotate`);
      shownToken = { label: d.label, token: r.token };
    });
  const revoke = async (d: any) => {
    if (!(await ask({ title: `Odwołać „${d.label}”?`, body: "Skrót na tym urządzeniu przestanie działać. Tego nie można cofnąć.", ok: "Odwołaj", danger: true }))) return;
    run(() => post(`/devices/${d.id}/revoke`));
  };
  const saveSeller = (e: Event) => {
    e.preventDefault();
    run(() => put("/invoicing/seller", seller), "Zapisano dane sprzedawcy.");
  };
  // Side nav scrolls within the page; the hash stays #settings so routing is untouched.
  function jump(e: Event, id: string) {
    e.preventDefault();
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  const revokeOthers = () => run(() => post("/auth/sessions/revoke-others"), "Wylogowano inne sesje.");
</script>

{#if showCategories}
<Categories onBack={() => go("settings")} />
{:else if showTemplates}
<Templates onBack={() => go("settings")} />
{:else}
<div class="ph"><h1>Ustawienia</h1></div>
<div class="wrap">
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if saved}<p class="notice" role="status" style="margin-top:12px">{saved}</p>{/if}

  <div class="slayout">
    <nav class="snav" aria-label="Sekcje ustawień">
      <span class="snav-h">Firma</span>
      <a href="#settings" onclick={(e) => jump(e, "s-firma")}>Sprzedawca i faktury</a>
      <a href="#settings" onclick={(e) => jump(e, "s-numeracja")}>Numeracja faktur</a>
      <span class="snav-h">Aplikacja</span>
      <a href="#settings" onclick={(e) => jump(e, "s-wpisy")}>Wpisy</a>
      <a href="#settings" onclick={(e) => jump(e, "s-urzadzenia")}>Urządzenia</a>
      <a href="#settings" onclick={(e) => jump(e, "s-agenci")}>Agenci AI</a>
      <a href="#settings" onclick={(e) => jump(e, "s-konto")}>Konto</a>
      <span class="snav-h">System</span>
      <a href="#settings" onclick={(e) => jump(e, "s-ai")}>Połączenie z AI</a>
      <a href="#settings" onclick={(e) => jump(e, "s-system")}>Sesje i dane</a>
      <a href="#settings" onclick={(e) => jump(e, "s-serwer")}>Serwer</a>
    </nav>

    <div class="scontent">
      <h2 class="sgroup-h">Firma</h2>
      <section class="sset" id="s-firma">
        <h3 class="title3">Sprzedawca i faktury</h3>
        <p class="footnote sec">Dane na fakturach i w KSeF.</p>
        <form class="card sform" onsubmit={saveSeller}>
          <div class="sform-top">
            <Tile tile={MISC.seller} />
            <span class="grow">{seller.name || "Dane sprzedawcy"}<span class="footnote sec" style="display:block">KSeF {env === "test" ? "testowy" : "produkcyjny"}</span></span>
            <span class="badge {sellerConfirmed ? 'b-green' : 'b-orange'}">{sellerConfirmed ? "Potwierdzone" : "Niepotwierdzone"}</span>
          </div>
          <div class="sgrid">
            <div class="sf full"><label for="sn">Nazwa</label><input id="sn" bind:value={seller.name} required /></div>
            <div class="sf"><label for="snip">NIP</label><input id="snip" inputmode="numeric" bind:value={seller.nip} required /></div>
            <div class="sf">
              <label for="sv">VAT</label>
              <select id="sv" bind:value={seller.vatStatus}><option value="vat">Czynny podatnik VAT</option><option value="exempt">Zwolniony</option></select>
            </div>
            {#if seller.vatStatus === "exempt"}<div class="sf full"><label for="se">Podstawa zwolnienia</label><input id="se" bind:value={seller.exemptionBasis} required /></div>{/if}
            <div class="sf"><label for="sa1">Adres</label><input id="sa1" bind:value={seller.addressLine1} required /></div>
            <div class="sf"><label for="sa2">Adres c.d.</label><input id="sa2" bind:value={seller.addressLine2} /></div>
            <div class="sf full"><label for="sb">Konto bankowe</label><input id="sb" bind:value={seller.bankAccount} /></div>
            <div class="sf"><label for="sbn">Nazwa banku</label><input id="sbn" bind:value={seller.bankName} maxlength="100" data-testid="seller-bank-name" /></div>
            <div class="sf"><label for="ssw">SWIFT</label><input id="ssw" bind:value={seller.swift} maxlength="11" autocapitalize="characters" data-testid="seller-swift" /></div>
            <div class="sf">
              <label for="stf">Forma opodatkowania</label>
              <select id="stf" bind:value={seller.incomeTaxForm} data-testid="seller-tax-form">
                <option value="none">Nie podano</option><option value="lump_sum">Ryczałt</option><option value="scale">Skala podatkowa</option><option value="linear">Podatek liniowy</option>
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
          </div>
          <div class="sform-f">
            <span class="footnote sec">{sellerConfirmed ? "Dane potwierdzone." : "Produkcja KSeF jest zablokowana do czasu potwierdzenia danych."} Zmiana danych nie zmienia wystawionych faktur.</span>
            <button class="btn" type="submit">Zapisz dane sprzedawcy</button>
          </div>
        </form>
        <div class="group mt">
          <button class="row" onclick={() => go("settings/templates")} data-testid="open-templates"><Tile tile={MISC.doc} /><span class="grow">Szablony faktur<span class="footnote sec" style="display:block">Wygląd dokumentu i PDF</span></span><Chevron /></button>
        </div>
      </section>

      <NumberingSettings />

      <h2 class="sgroup-h">Aplikacja</h2>
      <section class="sset" id="s-wpisy">
        <h3 class="title3">Wpisy</h3>
        <div class="group">
          <button class="row" onclick={() => go("settings/categories")} data-testid="open-categories"><Tile tile={MISC.doc} /><span class="grow">Kategorie<span class="footnote sec" style="display:block">Dodawanie, zmiana nazw, archiwum</span></span><Chevron /></button>
        </div>
      </section>

      <section class="sset" id="s-urzadzenia">
        <h3 class="title3">Urządzenia</h3>
        <p class="footnote sec">Skrót iOS dodaje wpisy z Apple Wallet.</p>
        <ol class="dsteps">
          <li><b>Dodaj urządzenie</b><span class="footnote sec">Dostaniesz jednorazowy token.</span></li>
          <li><b>Zainstaluj skrót</b><span class="footnote sec">Otwórz link na iPhonie, wklej adres i token.</span></li>
          <li><b>Włącz automatyzację</b><span class="footnote sec">Skróty: Automatyzacja → + → Transakcja → InOut.</span></li>
        </ol>
        {#if shownToken}
          <div class="notice" data-testid="device-token" style="margin-bottom:8px">
            <p class="headline">Token dla „{shownToken.label}”</p>
            <p class="footnote sec" style="margin:4px 0 8px">Pokazujemy go tylko raz. Wklej go do skrótu na iPhonie.</p>
            <p class="token">{shownToken.token}</p>
            <button class="textbtn" onclick={() => navigator.clipboard?.writeText(shownToken!.token)}>Kopiuj</button>
            {#if shortcut.url}<a class="textbtn" href={shortcut.url} target="_blank" rel="noopener" data-testid="shortcut-link-token">Dodaj skrót na iPhone'a</a>{/if}
            <button class="textbtn" onclick={() => (shownToken = null)}>Gotowe</button>
          </div>
        {/if}
        <div class="group">
          {#each devices as d (d.id)}
            <div class="row">
              <Tile tile={MISC.phone} />
              <span class="grow ellip">{d.label}<span class="footnote sec" style="display:block">{d.revokedAt ? "Odwołane" : `Token …${d.credentials[0]?.hint ?? ""}`}</span></span>
              {#if !d.revokedAt}
                <button class="textbtn" onclick={() => rotate(d)}>Nowy token</button>
                <button class="textbtn" style="color:var(--bad)" onclick={() => revoke(d)}>Odwołaj</button>
              {/if}
            </div>
          {/each}
          <div class="row"><label for="dl">Nazwa</label><input id="dl" bind:value={label} maxlength="60" /></div>
          <button class="row" onclick={addDevice} data-testid="add-device"><span class="grow link">Dodaj urządzenie</span></button>
        </div>
        <div class="group mt">
          {#if shortcut.url}
            <a class="row" href={shortcut.url} target="_blank" rel="noopener" data-testid="shortcut-link"><Tile tile={MISC.phone} /><span class="grow link">Dodaj skrót na iPhone'a<span class="footnote sec" style="display:block">Otwórz na iPhonie. Skróty zapytają o adres i token.</span></span><Chevron /></a>
          {:else}
            <div class="row" data-testid="shortcut-link-missing"><Tile tile={MISC.phone} /><span class="grow">Link do skrótu nie jest ustawiony<span class="footnote sec" style="display:block">Wklej link iCloud ze Skrótów w sekcji System poniżej.</span></span></div>
          {/if}
          <a class="row" href="/api/v1/devices/shortcut-file" download="InOut.shortcut" data-testid="shortcut-file"><Tile tile={MISC.doc} /><span class="grow link">Pobierz plik skrótu (do podpisania na Macu)<span class="footnote sec" style="display:block">shortcuts sign --mode anyone --input InOut.shortcut --output InOut-signed.shortcut</span></span></a>
          <div class="row"><span class="grow ellip">Adres<span class="footnote sec" style="display:block">{shortcut.host}</span></span><button class="textbtn" onclick={() => navigator.clipboard?.writeText(shortcut.host)}>Kopiuj</button></div>
        </div>
        <p class="group-f">Instrukcja: ios/README.md.</p>
      </section>

      <AgentTokens />

      <section class="sset" id="s-konto">
        <h3 class="title3">Konto</h3>
        <div class="group">
          <button class="row" onclick={revokeOthers}><Tile tile={MISC.lock} /><span class="grow">Wyloguj inne sesje</span></button>
          <button class="row" onclick={onLogout} data-testid="logout"><Tile tile={MISC.person} /><span class="grow" style="color:var(--bad)">Wyloguj</span></button>
        </div>
      </section>

      <h2 class="sgroup-h">System</h2>
      <SystemSettings onChange={load} />
    </div>
  </div>
</div>
{/if}
