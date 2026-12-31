<script lang="ts">
  import { get, post, put, errorText, ApiFailure } from "../../lib/api.ts";

  let { onBack }: { onBack: () => void } = $props();

  let list = $state<any[]>([]);
  let error = $state("");
  let busy = $state(false);
  // Editor state; undefined = list view.
  let editing = $state<{ id: string | null; name: string; html: string; builtin: boolean; version: number; language: string } | undefined>(undefined);
  const LANG: Record<string, string> = { pl: "polski", en: "angielski" };
  let previewToken = $state("");
  let missing = $state<string[]>([]);
  let syntax = $state("");
  let saved = $state("");

  async function load() {
    try {
      list = (await get("/invoicing/templates")).templates;
    } catch (e) {
      error = errorText(e);
    }
  }

  // Gallery: ready-made designs, each previewed with the sample invoice through the editor's preview flow.
  let gallery = $state<{ slug: string; name: string; description: string; token: string }[]>([]);
  let added = $state("");
  async function loadGallery() {
    try {
      const items = (await get("/invoicing/templates/gallery")).gallery;
      gallery = items.map((g: any) => ({ ...g, token: "" }));
      for (const g of gallery) {
        const full = await get(`/invoicing/templates/gallery/${g.slug}`);
        g.token = (await post("/invoicing/templates/preview", { html: full.html, language: "pl" })).frameToken;
      }
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    loadGallery();
  });

  async function addFromGallery(g: { slug: string }, language: "pl" | "en") {
    busy = true;
    error = "";
    added = "";
    try {
      const t = await post(`/invoicing/templates/gallery/${g.slug}`, { language });
      added = `Dodano szablon „${t.name}”.`;
      await load();
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
    }
  }
  $effect(() => {
    load();
  });

  async function open(t: any, copy = false) {
    error = "";
    saved = "";
    const full = await get(`/invoicing/templates/${t.id}`);
    editing = copy
      ? { id: null, name: `${full.builtin ? "Mój szablon" : full.name} (kopia)`, html: full.html, builtin: false, version: 0, language: full.language ?? "pl" }
      : { id: full.id, name: full.name, html: full.html, builtin: full.builtin, version: full.version, language: full.language ?? "pl" };
  }

  // Live preview: debounce the source and ask the server to render it with sample data.
  let timer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const src = editing?.html;
    const language = editing?.language ?? "pl";
    if (src === undefined) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        const r = await post("/invoicing/templates/preview", { html: src, language });
        missing = r.missing;
        syntax = "";
        // The frame loads the rendered sample from the server, so it gets the document CSP that allows
        // the template's inline styles. srcdoc would inherit the app's CSP and drop them.
        previewToken = r.frameToken;
      } catch (e) {
        syntax = e instanceof ApiFailure && e.code === "validation_failed" ? e.message : errorText(e);
      }
    }, 300);
  });

  async function save() {
    if (!editing) return;
    busy = true;
    error = "";
    saved = "";
    try {
      const body = { name: editing.name, html: editing.html };
      const r = editing.id ? await put(`/invoicing/templates/${editing.id}`, body) : await post("/invoicing/templates", { ...body, language: editing.language });
      editing = { id: r.id, name: r.name, html: r.html, builtin: false, version: r.version, language: r.language ?? editing.language };
      saved = `Zapisano wersję ${r.version}.`;
      await load();
    } catch (e) {
      error = e instanceof ApiFailure && e.code === "conflict" && (e.details as any)?.field === "name" ? "Szablon o tej nazwie już istnieje." : errorText(e);
    } finally {
      busy = false;
    }
  }

  async function makeDefault(t: any) {
    busy = true;
    try {
      list = (await post(`/invoicing/templates/${t.id}/default`)).templates;
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
    }
  }

  async function previewPdf() {
    if (!editing) return;
    try {
      const res = await fetch("/api/v1/invoicing/templates/preview.pdf", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ html: editing.html, language: editing.language }) });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message ?? `HTTP ${res.status}`);
      window.open(URL.createObjectURL(await res.blob()), "_blank", "noopener");
    } catch (e) {
      error = e instanceof Error ? e.message : errorText(e);
    }
  }

  const FIELDS = [
    ["{{number}}", "numer faktury"], ["{{title}}", "tytuł z faktury albo Faktura VAT / korygująca"], ["{{#transferTitle}}{{transferTitle}}{{/transferTitle}}", "tytuł przelewu (z faktury albo jej numer)"], ["{{issueDate}} {{saleDate}} {{dueDate}}", "daty"],
    ["{{placeOfIssue}} {{paymentMethod}} {{notes}}", "miejsce, płatność, uwagi"], ["{{seller.name}} {{seller.nip}} {{seller.addressLine1}} {{seller.addressLine2}} {{seller.bankAccount}} {{seller.bankName}} {{seller.swift}} {{seller.email}}", "sprzedawca"],
    ["{{buyer.name}} {{buyer.nip}} {{buyer.addressLine1}} {{buyer.addressLine2}}", "nabywca"], ["{{#lines}}{{@index}} {{name}} {{quantity}} {{unit}} {{unitNetPrice}} {{vatRate}} {{net}} {{lumpSumRate}}{{/lines}}", "pozycje (pętla); lumpSumRate tylko przy ryczałcie"],
    ["{{#rates}}{{rate}} {{net}} {{vat}} {{gross}}{{/rates}}", "sumy według stawek"], ["{{totals.net}} {{totals.vat}} {{totals.gross}}", "sumy"], ["{{amountDue.label}}: {{amountDue.value}}", "do zapłaty / do zwrotu"], ["{{amountInWords}}", "kwota słownie"], ["{{#splitPayment}}{{splitPayment}}{{/splitPayment}}", "mechanizm podzielonej płatności"],
    ["{{#banner}}{{banner}}{{/banner}}", "baner szkicu lub środowiska testowego"], ["{{#correction}}{{originalNumber}} {{reason}}{{/correction}}", "korekta"],
    ["{{#reverseCharge}}{{reverseCharge}}{{/reverseCharge}}", "adnotacja „odwrotne obciążenie” dla np II lub gdy nabywca rozlicza podatek dla np I"],
    ["{{{tables.lines}}} {{{tables.rates}}} {{{tables.before}}} {{{tables.delta}}}", "gotowe tabele HTML"], ["{{#seller.exempt}}{{seller.exemptionBasis}}{{/seller.exempt}}", "zwolnienie z VAT"],
  ];
</script>

{#if editing}
  <header class="navbar">
    <button class="textbtn" onclick={() => { editing = undefined; load(); }}>‹ Szablony</button>
    <span class="headline ellip">{editing.builtin ? "Szablon wbudowany" : editing.id ? `Edycja: wersja ${editing.version}` : "Nowy szablon"}</span>
    {#if !editing.builtin}<button class="btn" disabled={busy || !!syntax || missing.length > 0} onclick={save} data-testid="save-template">Zapisz</button>{:else}<span></span>{/if}
  </header>
  <div class="wrap">
    <h1 class="large-title">Szablon faktury</h1>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if saved}<p class="notice" role="status">{saved}</p>{/if}
    {#if editing.builtin}<p class="notice">Szablonu wbudowanego nie można zmienić. <button class="textbtn" onclick={() => open({ id: editing!.id }, true)}>Utwórz kopię</button></p>{/if}
    <div class="field" style="margin-top:16px"><label for="tn">Nazwa</label><input id="tn" maxlength="80" bind:value={editing.name} disabled={editing.builtin} data-testid="template-name" /></div>
    <div class="field">
      <label for="tl">Język</label>
      <select id="tl" bind:value={editing.language} disabled={editing.builtin || !!editing.id} data-testid="template-language">
        <option value="pl">polski</option>
        <option value="en">angielski</option>
      </select>
      {#if !editing.builtin && !editing.id}<p class="footnote sec" style="margin-top:4px">Języka nie można zmienić po zapisaniu. Szablon jest używany dla faktur w tym języku.</p>{/if}
    </div>
    <div class="tpl-split">
      <div>
        <label for="tsrc" class="footnote sec">HTML i CSS. Wartości wstawiasz jako {"{{pole}}"}, pętle jako {"{{#lines}}…{{/lines}}"}. Skrypty i zewnętrzne pliki nie działają; obrazy i czcionki tylko jako data: URI.</label>
        <textarea id="tsrc" class="code" spellcheck="false" bind:value={editing.html} readonly={editing.builtin} data-testid="template-source"></textarea>
        {#if syntax}<p class="error" role="alert" data-testid="template-syntax">{syntax}</p>
        {:else if missing.length}<p class="error" role="alert" data-testid="template-missing">Brakuje pól wymaganych na fakturze: {missing.join(", ")}.</p>
        {:else}<p class="footnote pos" data-testid="template-ok">Wszystkie wymagane pola są widoczne.</p>{/if}
        <details class="fields"><summary>Dostępne pola</summary>
          <dl>{#each FIELDS as [code, label]}<dt><code>{code}</code></dt><dd>{label}</dd>{/each}</dl>
        </details>
      </div>
      <div>
        <div class="split" style="align-items:center;margin-bottom:8px"><span class="footnote sec">Podgląd na przykładowej fakturze</span><button class="btn secondary" onclick={previewPdf}>Podgląd PDF</button></div>
        <!-- A fresh frame per render, so changing the source adds no browser history entries. -->
        {#key previewToken}<iframe class="tpl-preview" name="tpl-preview" title="Podgląd szablonu" sandbox="" src={previewToken ? `/api/v1/invoicing/templates/preview/${previewToken}` : "about:blank"} data-testid="template-preview"></iframe>{/key}
      </div>
    </div>
  </div>
{:else}
  <header class="navbar">
    <button class="textbtn" onclick={onBack}>‹ Ustawienia</button>
    <span class="headline">Szablony faktur</span>
    <button class="btn" onclick={() => open({ id: "builtin" }, true)} data-testid="new-template">Nowy szablon</button>
  </header>
  <div class="wrap">
    <h1 class="large-title">Szablony faktur</h1>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if added}<p class="notice" role="status">{added}</p>{/if}
    <section>
      <div class="group" data-testid="template-list">
        {#each list as t (t.id)}
          <div class="row">
            <span class="grow">
              <span class="ellip" style="display:block">{t.name}</span>
              <span class="footnote sec" data-testid="template-language-label">{LANG[t.language] ?? "polski"} · {t.builtin ? "wbudowany, tylko do odczytu" : `wersja ${t.version}`}</span>
            </span>
            {#if t.isDefault}<span class="badge b-green">Domyślny</span>{:else}<button class="textbtn" disabled={busy} onclick={() => makeDefault(t)}>Ustaw jako domyślny</button>{/if}
            <button class="textbtn" onclick={() => open(t)} data-testid="edit-template">{t.builtin ? "Pokaż" : "Edytuj"}</button>
            <button class="textbtn" onclick={() => open(t, true)}>Kopiuj</button>
          </div>
        {/each}
      </div>
      <div class="group-f">Każdy język ma własny domyślny szablon, używany przy wystawianiu faktur w tym języku. Wystawiona faktura zachowuje wygląd z dnia wystawienia, nawet gdy szablon się zmieni.</div>
    </section>
    {#if gallery.length}
      <section class="mt">
        <h2 class="title3">Galeria</h2>
        <p class="footnote sec">Gotowe wzory. Dodany wzór trafia na listę jako Twój szablon: możesz go edytować i ustawić jako domyślny.</p>
        <div class="tpl-gallery" data-testid="template-gallery">
          {#each gallery as g (g.slug)}
            <div class="card tpl-card">
              <!-- Scaled-down A4 sample; sandboxed like the editor preview. -->
              <div class="tpl-thumb">{#if g.token}<iframe title="Podgląd: {g.name}" sandbox="" tabindex="-1" src="/api/v1/invoicing/templates/preview/{g.token}"></iframe>{/if}</div>
              <div class="tpl-card-b">
                <strong>{g.name}</strong>
                <span class="footnote sec">{g.description}</span>
                <div class="actions">
                  <button class="btn secondary" disabled={busy} onclick={() => addFromGallery(g, "pl")} data-testid="gallery-add-pl">Dodaj (PL)</button>
                  <button class="btn secondary" disabled={busy} onclick={() => addFromGallery(g, "en")} data-testid="gallery-add-en">Dodaj (EN)</button>
                </div>
              </div>
            </div>
          {/each}
        </div>
      </section>
    {/if}
  </div>
{/if}
