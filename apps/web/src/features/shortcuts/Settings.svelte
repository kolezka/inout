<script lang="ts">
  import { onMount } from "svelte";
  import { get, post, put, errorText } from "../../lib/api.ts";
  let { onLogout }: { onLogout: () => void } = $props();

  let devices = $state<any[]>([]);
  let label = $state("iPhone");
  let shownToken = $state<{ label: string; token: string } | null>(null);
  let seller = $state<any>({ name: "", nip: "", addressLine1: "", addressLine2: "", bankAccount: "", email: "", vatStatus: "vat", exemptionBasis: "" });
  let sellerConfirmed = $state<string | null>(null);
  let env = $state("test");
  let error = $state("");
  let saved = $state("");

  async function load() {
    try {
      const [d, s] = await Promise.all([get("/devices"), get("/invoicing/seller")]);
      devices = d.devices;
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
  const revoke = (d: any) => run(() => post(`/devices/${d.id}/revoke`));
  const saveSeller = (e: Event) => {
    e.preventDefault();
    run(() => put("/invoicing/seller", seller), "Zapisano dane sprzedawcy.");
  };
  const revokeOthers = () => run(() => post("/auth/sessions/revoke-others"), "Wylogowano inne sesje.");
</script>

<div class="navbar"><span></span><span class="headline">Ustawienia</span><span></span></div>
<div class="wrap">
  <h1 class="large-title">Ustawienia</h1>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if saved}<p class="notice" role="status" style="margin-top:12px">{saved}</p>{/if}

  <section>
    <div class="group-h">Skróty iOS (Apple Wallet)</div>
    {#if shownToken}
      <div class="notice" data-testid="device-token">
        <p class="headline">Token dla „{shownToken.label}”</p>
        <p class="footnote sec" style="margin:4px 0 8px">Pokazujemy go tylko raz. Wklej go do skrótu na iPhonie.</p>
        <p class="token">{shownToken.token}</p>
        <button class="textbtn" onclick={() => navigator.clipboard?.writeText(shownToken!.token)}>Kopiuj</button>
        <button class="textbtn" onclick={() => (shownToken = null)}>Gotowe</button>
      </div>
    {/if}
    <div class="group" style="margin-top:8px">
      {#each devices as d (d.id)}
        <div class="row">
          <span class="grow">{d.label}<span class="footnote sec" style="display:block">{d.revokedAt ? "Odwołane" : `…${d.credentials[0]?.hint ?? ""}`}</span></span>
          {#if !d.revokedAt}
            <button class="textbtn" onclick={() => rotate(d)}>Nowy token</button>
            <button class="textbtn" style="color:var(--red)" onclick={() => revoke(d)}>Odwołaj</button>
          {/if}
        </div>
      {/each}
      <div class="row"><label for="dl">Nazwa</label><input id="dl" bind:value={label} maxlength="60" /></div>
      <button class="row textbtn" onclick={addDevice} data-testid="add-device">Dodaj urządzenie</button>
    </div>
    <p class="group-f">Instrukcja: ios/README.md w repozytorium.</p>
  </section>

  <section>
    <div class="group-h">Sprzedawca (faktury)</div>
    <form onsubmit={saveSeller}>
      <div class="group">
        <div class="row"><label for="sn">Nazwa</label><input id="sn" bind:value={seller.name} required /></div>
        <div class="row"><label for="snip">NIP</label><input id="snip" inputmode="numeric" bind:value={seller.nip} required /></div>
        <div class="row"><label for="sa1">Adres</label><input id="sa1" bind:value={seller.addressLine1} required /></div>
        <div class="row"><label for="sa2">Adres c.d.</label><input id="sa2" bind:value={seller.addressLine2} /></div>
        <div class="row"><label for="sb">Konto</label><input id="sb" bind:value={seller.bankAccount} /></div>
        <div class="row">
          <label for="sv">VAT</label>
          <select id="sv" bind:value={seller.vatStatus}><option value="vat">Czynny podatnik VAT</option><option value="exempt">Zwolniony</option></select>
        </div>
        {#if seller.vatStatus === "exempt"}<div class="row"><label for="se">Podstawa</label><input id="se" bind:value={seller.exemptionBasis} required /></div>{/if}
      </div>
      <p class="group-f">Środowisko KSeF: {env === "test" ? "testowe" : "produkcyjne"}. {sellerConfirmed ? "Dane potwierdzone." : "Dane niepotwierdzone. Produkcja jest zablokowana do czasu potwierdzenia."}</p>
      <button class="btn block" style="margin-top:12px" type="submit">Zapisz dane sprzedawcy</button>
    </form>
  </section>

  <section>
    <div class="group-h">Konto</div>
    <div class="group">
      <button class="row textbtn" onclick={revokeOthers}>Wyloguj inne sesje</button>
      <button class="row textbtn" style="color:var(--red)" onclick={onLogout} data-testid="logout">Wyloguj</button>
    </div>
  </section>
</div>
