<script lang="ts">
  import { get, post, errorText, dateTime, plDate } from "../../lib/api.ts";

  let { callback = null, onChange }: { callback?: string | null; onChange: () => void } = $props();

  const COUNTRIES = [
    { id: "PL", label: "Polska" },
    { id: "LT", label: "Litwa (Revolut)" },
    { id: "BE", label: "Belgia (Wise)" },
  ];
  const STATUS: Record<string, string> = { active: "Aktywne", pending: "Czeka na zgodę banku", reconnect_needed: "Połącz ponownie" };

  let configured = $state<boolean | null>(null);
  let connections = $state<any[]>([]);
  let country = $state("PL");
  let aspsps = $state<any[]>([]);
  let aspsp = $state("");
  let psuType = $state<"personal" | "business">("personal");
  let busy = $state(false);
  let error = $state("");
  let note = $state("");

  async function load() {
    try {
      const r = await get("/bank/connections");
      configured = r.configured;
      connections = r.connections;
    } catch (e) {
      error = errorText(e);
    }
  }

  async function loadAspsps() {
    aspsps = [];
    aspsp = "";
    try {
      aspsps = (await get(`/bank/aspsps?country=${country}`)).aspsps;
      aspsp = aspsps[0]?.name ?? "";
    } catch (e) {
      error = errorText(e);
    }
  }

  async function connect(name: string, ctry: string, psu: string) {
    busy = true;
    error = "";
    try {
      const r = await post("/bank/connections", { aspspName: name, aspspCountry: ctry, psuType: psu });
      location.href = r.url;
    } catch (e) {
      error = errorText(e);
      busy = false;
    }
  }

  async function sync(c: any) {
    busy = true;
    error = "";
    note = "";
    try {
      const r = await post(`/bank/connections/${c.id}/sync`);
      const n = r.accounts.reduce((s: number, a: any) => s + a.imported, 0);
      note = `${c.aspspName}: nowe transakcje ${n}.`;
      onChange();
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
      await load();
    }
  }

  async function finish(search: string) {
    const q = new URLSearchParams(search);
    busy = true;
    try {
      const r = await post("/bank/connections/callback", {
        state: q.get("state") ?? "",
        code: q.get("code") || undefined,
        error: q.get("error") || undefined,
        errorDescription: q.get("error_description") || undefined,
      });
      note = `Połączono ${r.aspspName}: konta ${r.accounts.length}. Kliknij Synchronizuj, aby pobrać transakcje.`;
      onChange();
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
    }
  }

  let started = false;
  $effect(() => {
    if (started) return;
    started = true;
    (callback ? finish(callback) : Promise.resolve()).then(load);
  });
  $effect(() => {
    if (configured) loadAspsps();
  });
</script>

<section class="card" data-testid="bank-connect">
  <div class="card-h"><h2 class="title3">Połącz bank</h2></div>
  {#if error}<p class="error" role="alert" style="margin:8px 16px" data-testid="bank-connect-error">{error}</p>{/if}
  {#if note}<p style="margin:8px 16px" data-testid="bank-connect-note">{note}</p>{/if}
  {#if configured === false}
    <p class="footnote sec" style="margin:8px 16px 12px" data-testid="bank-sync-not-configured">
      Synchronizacja z bankiem nie jest skonfigurowana. Na serwerze ustaw ENABLE_BANKING_APP_ID oraz ENABLE_BANKING_PRIVATE_KEY. Import plików działa bez tego.
    </p>
  {:else if configured}
    {#each connections as c}
      <div class="row bank-conn" data-testid="bank-connection">
        <div class="grow">
          <div>{c.aspspName} <span class="badge" class:b-orange={c.status !== "active"} data-testid="bank-connection-status">{STATUS[c.status] ?? c.status}</span></div>
          <div class="footnote sec">
            {#if c.validUntil}Zgoda do {plDate(c.validUntil.slice(0, 10))}. {/if}
            Ostatnia synchronizacja: {c.lastSyncAt ? dateTime(c.lastSyncAt) : "jeszcze nie"}.
            {#if c.accounts.length}Konta: {c.accounts.map((a: any) => a.name).join(", ")}.{/if}
          </div>
          {#if c.lastSyncError}<div class="footnote error">{c.lastSyncError}</div>{/if}
        </div>
        {#if c.status === "active"}
          <button class="btn" disabled={busy} onclick={() => sync(c)} data-testid="bank-sync">Synchronizuj</button>
        {:else if c.status === "reconnect_needed"}
          <button class="btn" disabled={busy} onclick={() => connect(c.aspspName, c.aspspCountry, c.psuType)} data-testid="bank-reconnect">Połącz ponownie</button>
        {/if}
      </div>
    {/each}
    <form class="bank-new" onsubmit={(e) => { e.preventDefault(); connect(aspsp, country, psuType); }}>
      <label>Kraj banku<select bind:value={country} onchange={loadAspsps} data-testid="bank-connect-country">{#each COUNTRIES as k}<option value={k.id}>{k.label}</option>{/each}</select></label>
      <label>Bank<select bind:value={aspsp} data-testid="bank-connect-aspsp">{#each aspsps as a}<option value={a.name}>{a.name}</option>{/each}</select></label>
      <label>Dostęp<select bind:value={psuType} data-testid="bank-connect-psu"><option value="personal">Prywatny</option><option value="business">Firmowy</option></select></label>
      <button class="btn" disabled={busy || !aspsp} data-testid="bank-connect-start">Połącz bank</button>
    </form>
    <p class="footnote sec" style="margin:0 16px 12px">Zgoda trwa do 180 dni. Wise udostępnia pełną historię tylko przez 90 dni od nowej zgody. Synchronizacja co 6 godzin pobiera tylko zaksięgowane transakcje.</p>
  {/if}
</section>
