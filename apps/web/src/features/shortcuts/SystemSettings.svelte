<script lang="ts">
  import { onMount } from "svelte";
  import { get, post, put, errorText, ApiFailure } from "../../lib/api.ts";
  import { MISC, TOTAL } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";

  let { onChange }: { onChange?: () => void } = $props();

  type Mode = "server" | "custom" | "off";
  let s = $state<any>(null);
  let mode = $state<Mode>("off");
  let baseUrl = $state("");
  let model = $state("");
  let apiKey = $state("");
  let clearKey = $state(false);
  let limit = $state("");
  let timeoutSec = $state("");
  let ttl = $state("");
  let retention = $state("");
  let ios = $state("");
  let testMarking = $state(true);
  let error = $state("");
  let saved = $state("");
  let test = $state<{ ok: boolean; text: string } | null>(null);
  let testing = $state(false);

  const str = (v: number | string | null | undefined) => (v === null || v === undefined ? "" : String(v));

  function fill(v: any) {
    s = v;
    mode = v.ai.mode;
    baseUrl = v.ai.custom.baseUrl ?? "";
    model = v.ai.custom.model ?? "";
    apiKey = "";
    clearKey = false;
    limit = str(v.ai.monthlyLimit);
    timeoutSec = str(Math.round(v.ai.timeoutMs / 1000));
    ttl = str(v.app.sessionTtlHours);
    retention = str(v.app.assistantRetentionDays);
    ios = v.app.iosShortcutUrl ?? "";
    testMarking = v.app.invoiceTestMarking;
  }

  async function load() {
    try {
      fill(await get("/settings"));
    } catch (e) {
      error = errorText(e);
    }
  }
  onMount(load);

  // Empty means "back to the default"; anything else must be a whole number.
  function num(v: string, label: string): number | null {
    const t = v.trim();
    if (!t) return null;
    if (!/^\d+$/.test(t)) throw new Error(`${label}: podaj liczbę całkowitą.`);
    return Number(t);
  }

  async function save(f: () => Promise<any>, ok: string) {
    error = "";
    saved = "";
    test = null;
    try {
      fill(await f());
      saved = ok;
      onChange?.();
    } catch (e) {
      error = e instanceof ApiFailure ? (FIELD[(e.details as any)?.field] ?? errorText(e)) : e instanceof Error ? e.message : errorText(e);
    }
  }

  const saveAi = (e: Event) => {
    e.preventDefault();
    save(() => {
      const t = num(timeoutSec, "Limit czasu");
      const body: Record<string, unknown> = { mode, monthlyLimit: num(limit, "Limit miesięczny"), timeoutMs: t === null ? null : t * 1000 };
      if (mode === "custom") {
        body.baseUrl = baseUrl;
        body.model = model;
        if (apiKey) body.apiKey = apiKey;
        if (clearKey) body.clearKey = true;
      }
      return put("/settings/ai", body);
    }, "Zapisano połączenie z AI.");
  };

  const saveApp = (e: Event) => {
    e.preventDefault();
    save(
      () =>
        put("/settings/app", {
          sessionTtlHours: num(ttl, "Długość sesji"),
          assistantRetentionDays: num(retention, "Przechowywanie rozmów"),
          iosShortcutUrl: ios.trim() || null,
          ...(s.server.ksefEnvironment !== "prod" ? { invoiceTestMarking: testMarking } : {}),
        }),
      "Zapisano ustawienia systemu.",
    );
  };

  const FIELD: Record<string, string> = {
    mode: "Serwer nie ma skonfigurowanego AI.",
    baseUrl: "Podaj poprawny adres http(s) bez loginu, parametrów i #.",
    model: "Podaj nazwę modelu.",
    apiKey: "Klucz API: do 500 znaków bez spacji. Zapis wymaga INOUT_SECRET_KEY na serwerze.",
    monthlyLimit: "Limit zapytań: liczba od 0 do 10000.",
    timeoutMs: "Limit czasu: od 1 do 120 sekund.",
    sessionTtlHours: "Długość sesji: od 1 do 2160 godzin.",
    assistantRetentionDays: "Przechowywanie rozmów: od 1 do 365 dni.",
    iosShortcutUrl: "Link do skrótu musi być linkiem iCloud (https://www.icloud.com/shortcuts/…).",
    invoiceTestMarking: "Oznaczanie faktur: wybierz tak lub nie.",
  };
  const ERRORS: Record<string, string> = {
    disabled: "AI jest wyłączone.",
    timeout: "Brak odpowiedzi w limicie czasu.",
    unreachable: "Nie można połączyć się z serwerem AI.",
    bad_response: "Serwer odpowiedział, ale nie w oczekiwanym formacie.",
  };
  async function runTest() {
    testing = true;
    test = null;
    error = "";
    try {
      const r = await post("/settings/ai/test");
      if (r.ok) test = { ok: true, text: `Połączenie działa (${r.ms} ms).` };
      else {
        const m = /^status_(\d+)$/.exec(r.error);
        test = { ok: false, text: m ? `Serwer AI zwrócił błąd ${m[1]}.` : (ERRORS[r.error] ?? r.error) };
      }
    } catch (e) {
      error = errorText(e);
    } finally {
      testing = false;
    }
  }

  const dirtyAi = $derived(
    !!s &&
      (mode !== s.ai.mode ||
        (mode === "custom" && (baseUrl !== (s.ai.custom.baseUrl ?? "") || model !== (s.ai.custom.model ?? "") || !!apiKey || clearKey)) ||
        limit !== str(s.ai.monthlyLimit) ||
        timeoutSec !== str(Math.round(s.ai.timeoutMs / 1000))),
  );
</script>

{#if error}<p class="error" role="alert">{error}</p>{/if}
{#if saved}<p class="notice" role="status" style="margin-bottom:12px">{saved}</p>{/if}

{#if s}
  <section class="sset" id="s-ai">
    <h3 class="title3">Połączenie z AI</h3>
    <p class="footnote sec">Asystent i objaśnienia widzą tylko kody kategorii i kwoty. Opisy, kontrahenci i NIP nie są wysyłane.</p>
    <form class="card sform" onsubmit={saveAi} data-testid="ai-settings">
      <div class="sform-top">
        <Tile tile={TOTAL.insights} />
        <span class="grow">
          {s.ai.mode === "server" ? "Konfiguracja serwera" : s.ai.mode === "custom" ? "Własny dostawca" : "AI wyłączone"}
          <span class="footnote sec" style="display:block">Wykorzystano {s.ai.usedThisMonth} z {s.ai.monthlyLimit} zapytań w tym miesiącu</span>
        </span>
        <span class="badge {s.ai.enabled ? 'b-green' : ''}" data-testid="ai-status">{s.ai.enabled ? "Włączone" : "Wyłączone"}</span>
      </div>
      <div class="sgrid">
        <div class="sf full">
          <span class="footnote sec" id="ai-mode-l">Źródło</span>
          <div class="seg" role="group" aria-labelledby="ai-mode-l">
            <button type="button" class:on={mode === "server"} aria-pressed={mode === "server"} disabled={!s.ai.server} onclick={() => (mode = "server")} data-testid="ai-mode-server">Serwer</button>
            <button type="button" class:on={mode === "custom"} aria-pressed={mode === "custom"} onclick={() => (mode = "custom")} data-testid="ai-mode-custom">Własne</button>
            <button type="button" class:on={mode === "off"} aria-pressed={mode === "off"} onclick={() => (mode = "off")} data-testid="ai-mode-off">Wyłączone</button>
          </div>
          {#if mode === "server"}
            <span class="footnote sec">{[s.ai.server?.model, s.ai.server?.baseUrl].filter(Boolean).join(" · ") || "Dostawca z konfiguracji serwera"} (zmienne AI_* na serwerze)</span>
          {:else if !s.ai.server}
            <span class="footnote sec">Serwer nie ma ustawionego AI_PROVIDER.</span>
          {/if}
        </div>
        {#if mode === "custom"}
          <div class="sf full"><label for="ai-url">Adres API (zgodny z OpenAI)</label><input id="ai-url" type="url" placeholder="https://api.example.com/v1" bind:value={baseUrl} required data-testid="ai-base-url" /></div>
          <div class="sf"><label for="ai-model">Model</label><input id="ai-model" bind:value={model} required data-testid="ai-model" /></div>
          <div class="sf">
            <label for="ai-key">Klucz API</label>
            <input
              id="ai-key"
              type="password"
              autocomplete="off"
              bind:value={apiKey}
              disabled={!s.ai.canStoreKey}
              placeholder={s.ai.custom.hasKey ? `Zapisany klucz ${s.ai.custom.keyHint ?? ""}` : s.ai.canStoreKey ? "Puste: bez klucza" : "Niedostępne"}
              data-testid="ai-key"
            />
          </div>
          {#if !s.ai.canStoreKey}
            <p class="sf full footnote sec">Aby zapisać klucz, ustaw INOUT_SECRET_KEY (co najmniej 32 znaki) na serwerze. Klucz jest szyfrowany w bazie.</p>
          {:else if s.ai.custom.keyUnreadable}
            <p class="sf full footnote" style="color:var(--bad)">Zapisanego klucza nie da się odczytać (zmieniono INOUT_SECRET_KEY). Wpisz go ponownie.</p>
          {/if}
          {#if s.ai.custom.hasKey}
            <label class="sf full" style="flex-direction:row;align-items:center;gap:8px"><input type="checkbox" style="width:auto;min-height:0" bind:checked={clearKey} /> Usuń zapisany klucz</label>
          {/if}
        {/if}
        {#if mode !== "off"}
          <div class="sf"><label for="ai-limit">Limit zapytań na miesiąc</label><input id="ai-limit" inputmode="numeric" bind:value={limit} placeholder="50" data-testid="ai-limit" /></div>
          <div class="sf"><label for="ai-timeout">Limit czasu (s)</label><input id="ai-timeout" inputmode="numeric" bind:value={timeoutSec} placeholder="15" /></div>
        {/if}
      </div>
      <div class="sform-f">
        <span class="footnote sec" role="status" data-testid="ai-test-result" style={test && !test.ok ? "color:var(--bad)" : ""}>
          {test ? test.text : "Test wysyła jedno zapytanie z przykładowymi liczbami, bez Twoich danych."}
        </span>
        <button class="btn secondary" type="button" onclick={runTest} disabled={testing || dirtyAi || !s.ai.enabled} data-testid="ai-test">{testing ? "Sprawdzam…" : "Sprawdź połączenie"}</button>
        <button class="btn" type="submit" disabled={!dirtyAi} data-testid="ai-save">Zapisz</button>
      </div>
    </form>
  </section>

  <section class="sset" id="s-system">
    <h3 class="title3">System</h3>
    <p class="footnote sec">Puste pole przywraca wartość domyślną serwera. Zmiany działają od razu.</p>
    <form class="card sform" onsubmit={saveApp} data-testid="app-settings">
      <div class="sgrid">
        <div class="sf">
          <label for="sys-ttl">Długość sesji (godziny)</label>
          <input id="sys-ttl" inputmode="numeric" bind:value={ttl} placeholder={str(s.app.defaults.sessionTtlHours)} data-testid="sys-ttl" />
          <span class="footnote sec">Dotyczy nowych logowań. Domyślnie {s.app.defaults.sessionTtlHours} h.</span>
        </div>
        <div class="sf">
          <label for="sys-ret">Przechowywanie rozmów z AI (dni)</label>
          <input id="sys-ret" inputmode="numeric" bind:value={retention} placeholder={str(s.app.defaults.assistantRetentionDays)} data-testid="sys-retention" />
          <span class="footnote sec">Starsze rozmowy są usuwane. Domyślnie {s.app.defaults.assistantRetentionDays} dni.</span>
        </div>
        <div class="sf full">
          <label for="sys-ios">Link do skrótu iOS (iCloud)</label>
          <input id="sys-ios" type="url" bind:value={ios} placeholder={s.app.defaults.iosShortcutUrl ?? "https://www.icloud.com/shortcuts/…"} data-testid="sys-ios" />
        </div>
        {#if s.server.ksefEnvironment !== "prod"}
          <div class="sf full">
            <label style="flex-direction:row;align-items:center;gap:8px;display:flex"><input type="checkbox" role="switch" style="width:auto;min-height:0" bind:checked={testMarking} data-testid="sys-test-marking" /> Oznaczaj faktury jako testowe</label>
            <span class="footnote sec">Wyłączenie usuwa baner środowiska testowego z nowo wystawianych faktur i podglądów (baner „PODGLĄD SZKICU” zostaje). Wystawione faktury się nie zmieniają. Faktury nadal trafiają do KSeF {s.server.ksefEnvironment === "demo" ? "demo" : "testowego"}; numerację ustawisz w sekcji Numeracja faktur.</span>
          </div>
        {/if}
      </div>
      <div class="sform-f">
        <span class="footnote sec">{s.updatedAt ? `Ostatnia zmiana: ${new Date(s.updatedAt).toLocaleString("pl-PL")}` : "Używane są wartości domyślne."}</span>
        <button class="btn" type="submit" data-testid="sys-save">Zapisz</button>
      </div>
    </form>
  </section>

  <section class="sset" id="s-serwer">
    <h3 class="title3">Serwer</h3>
    <div class="group">
      <div class="row"><Tile tile={MISC.lock} /><span class="grow ellip">Adres publiczny<span class="footnote sec" style="display:block">{s.server.publicOrigin}</span></span></div>
      <div class="row"><Tile tile={MISC.ksef} /><span class="grow">KSeF<span class="footnote sec" style="display:block">{s.server.ksefEnvironment === "prod" ? "Produkcyjny" : s.server.ksefEnvironment === "demo" ? "Demo" : "Testowy"}</span></span></div>
      <div class="row"><Tile tile={MISC.phone} /><span class="grow">Za proxy<span class="footnote sec" style="display:block">{s.server.trustProxy ? "Tak (X-Forwarded-*)" : "Nie"}</span></span></div>
    </div>
    <p class="group-f">Te wartości ustawia się w zmiennych środowiskowych serwera (.env) i wymagają restartu.</p>
  </section>
{/if}
