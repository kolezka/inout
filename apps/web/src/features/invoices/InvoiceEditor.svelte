<script lang="ts">
  import { onMount } from "svelte";
  import { get, post, put, del, money, errorText, ApiFailure, fxRateText, plDate } from "../../lib/api.ts";
  import { ask } from "../../lib/confirm.ts";
  import { parseTaxId } from "../../../../../packages/domain/src/parties.ts";
  import { bodyFromForm, formFromInvoice, hasNpI, isUsdService } from "./editor-form.ts";
  let { id, correctionOf, onDone }: { id?: string; correctionOf?: any; onDone: (id?: string) => void } = $props();

  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw" }).format(new Date());
  const plus14 = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw" }).format(new Date(Date.now() + 14 * 864e5));
  const RATES = ["23", "8", "5", "0", "zw", "np I", "np II"];
  // A foreign-currency invoice may only use the out-of-scope rates.
  const FOREIGN_RATES = ["np I", "np II"];
  const rateLabel = (r: string) => (r === "zw" ? "zw." : r.startsWith("np") ? r : `${r}%`);

  let buyers = $state<any[]>([]);
  let seller = $state<any>(null);
  const LUMP_SUM_RATES = ["17", "15", "14", "12.5", "12", "10", "8.5", "5.5", "3", "2"];
  // Also shown when a line already has a rate, so it stays editable after the seller changes tax form.
  const showLumpSum = $derived(seller?.incomeTaxForm === "lump_sum" || d.lines.some((l: any) => l.lumpSumRate));
  let d = $state<any>({ buyerId: "", buyerAccountsForTax: null, currency: "PLN", language: "", issueDate: today, saleDate: today, dueDate: plus14, paymentMethod: "transfer", notes: "", correctionReason: "", splitPayment: false, saleKind: "service", documentTitle: "", transferTitle: "", lines: [{ name: "", unit: "szt.", quantity: "1", unitNetPrice: "", vatRate: "23" }] });
  let version = $state(0);
  let preview = $state<any>(null);
  let error = $state("");
  let busy = $state(false);
  let templates = $state<any[]>([]);
  let newBuyer = $state<{ name: string; taxId: string; countryCode: string; language: string; addressLine1: string } | null>(null);
  let isCorrection = $state(false);
  let appOriginal = $state(false);
  const canSetPeriod = $derived((id ? appOriginal : !correctionOf) && isUsdService(d));
  const period = $derived(canSetPeriod ? d.servicePeriod : null);
  // Editing an issued invoice that has not gone to KSeF yet: same form, it keeps its number.
  let issuedNumber = $state<string | null>(null);
  let pendingDelivery = $state(false);
  let beforeHasNpI = $state(false);
  const askBuyerTax = $derived(hasNpI(d.lines, beforeHasNpI));
  const missingIssuedAnswer = $derived(!!issuedNumber && askBuyerTax && d.buyerAccountsForTax == null);
  $effect(() => {
    if (!askBuyerTax) d.buyerAccountsForTax = null;
  });

  function selectBuyer(id: string) {
    if (id !== d.buyerId) d.buyerAccountsForTax = null;
    d.buyerId = id;
  }

  // Live recognition of the tax id, before saving; the server parses it again.
  const TAX_ERRORS: Record<string, string> = {
    "Invalid NIP checksum": "Nieprawidłowa suma kontrolna NIP.",
    "A Polish buyer needs a valid NIP": "Polski nabywca potrzebuje prawidłowego NIP.",
    "Choose the buyer's country": "Wybierz kraj nabywcy (kod ISO, np. US).",
    "Country must be a two-letter ISO code": "Kraj to dwuliterowy kod ISO, np. US.",
  };
  const recognised = $derived.by(() => {
    if (!newBuyer || !newBuyer.taxId.trim()) return null;
    try {
      const t = parseTaxId(newBuyer.taxId, newBuyer.countryCode || undefined);
      return { ok: true, kind: t.kind, text: t.kind === "domestic" ? "Polski NIP" : t.kind === "eu" ? `VAT UE ${t.vatPrefix}` : `Identyfikator zagraniczny (${t.countryCode})` };
    } catch (e) {
      const m = e instanceof Error ? e.message : "";
      return { ok: false, kind: null, text: TAX_ERRORS[m] ?? (m.startsWith("Invalid") ? "Nieprawidłowy numer VAT UE." : m || "Nieprawidłowy identyfikator.") };
    }
  });
  const buyerLanguage = $derived(buyers.find((b) => b.id === d.buyerId)?.language ?? "pl");
  const rates = $derived(d.currency === "PLN" ? RATES : FOREIGN_RATES);
  // Placeholders show what the document prints when a title is left empty.
  const docLanguage = $derived(correctionOf?.language ?? (d.language || buyerLanguage));
  const defaultTitle = $derived(docLanguage === "en" ? (isCorrection ? "Corrective invoice" : "Invoice") : isCorrection ? "Faktura korygująca" : "Faktura VAT");
  const TITLE_MAX = 120;
  $effect(() => {
    // Switching to a foreign currency drops rates it cannot use.
    if (d.currency !== "PLN") for (const l of d.lines) if (!FOREIGN_RATES.includes(l.vatRate)) l.vatRate = "np I";
  });

  // The rate the issue step would freeze for these dates. Corrections repeat the original rate, so no preview.
  let fxPreview = $state<{ rate: string; tableNo: string; date: string } | null>(null);
  let fxPreviewFailed = $state(false);
  $effect(() => {
    const { currency, saleDate, issueDate } = d;
    const vatMethod = period?.vatMethod;
    fxPreview = null;
    fxPreviewFailed = false;
    if (isCorrection || currency === "PLN" || !saleDate || !issueDate || (period && !vatMethod)) return;
    const methodQuery = vatMethod ? `&vatMethod=${vatMethod}` : "";
    let stale = false;
    const t = setTimeout(async () => {
      try {
        const r = await get(`/invoicing/fx-preview?currency=${encodeURIComponent(currency)}&saleDate=${saleDate}&issueDate=${issueDate}${methodQuery}`);
        if (!stale) fxPreview = r;
      } catch {
        if (!stale) fxPreviewFailed = true;
      }
    }, 400);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  });

  onMount(async () => {
    try {
      const [b, s, t] = await Promise.all([get("/invoicing/buyers"), get("/invoicing/seller"), get("/invoicing/templates")]);
      buyers = b.buyers;
      templates = t.templates.filter((x: any) => !x.builtin);
      seller = s.seller;
      // A new draft starts with the seller's default ryczałt rate; the editor then always sends the rate it shows.
      if (!id && !correctionOf && seller?.incomeTaxForm === "lump_sum") d.lines = d.lines.map((l: any) => ({ ...l, lumpSumRate: seller.lumpSumRate ?? "" }));
      if (id) {
        const inv = await get(`/invoicing/invoices/${id}`);
        version = inv.version;
        isCorrection = inv.kind === "correction";
        appOriginal = inv.kind === "vat" && inv.origin === "app";
        beforeHasNpI = inv.beforeHasNpI;
        if (inv.status === "issued") {
          issuedNumber = inv.number;
          pendingDelivery = inv.ksef?.state === "queued" && !inv.ksef.cancelled;
          if (!inv.editable) error = "Tej faktury nie można już edytować, bo trafiła do KSeF albo ma korektę. Wystaw korektę.";
        }
        d = formFromInvoice(inv);
      } else if (correctionOf) {
        isCorrection = true;
        beforeHasNpI = correctionOf.correctionBaseHasNpI;
        d = { ...d, buyerId: correctionOf.buyerId, buyerAccountsForTax: null, currency: correctionOf.currency ?? "PLN", language: correctionOf.language ?? "", saleDate: correctionOf.saleDate, lines: correctionOf.lines.map((l: any) => ({ name: l.name, unit: l.unit, quantity: l.quantity, unitNetPrice: l.unitNetPrice, vatRate: l.vatRate, lumpSumRate: l.lumpSumRate ?? "" })) };
      }
    } catch (e) {
      error = errorText(e);
    }
  });

  // Totals always come from the server; the browser never does invoice arithmetic.
  let timer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const snapshot = JSON.stringify(d.lines);
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        const r = await post("/invoicing/totals", { lines: JSON.parse(snapshot) });
        preview = r;
      } catch {
        preview = null;
      }
    }, 250);
  });

  async function addBuyer() {
    try {
      const nb = newBuyer!;
      const body = { name: nb.name, taxId: nb.taxId, addressLine1: nb.addressLine1, ...(nb.countryCode ? { countryCode: nb.countryCode.toUpperCase() } : {}), ...(nb.language ? { language: nb.language } : {}) };
      const b = await post("/invoicing/buyers", body);
      buyers = [...buyers, b];
      selectBuyer(b.id);
      newBuyer = null;
    } catch (e) {
      error = e instanceof ApiFailure && (e.details as any)?.field === "taxId" ? `Identyfikator podatkowy: ${recognised && !recognised.ok ? recognised.text : e.message}` : errorText(e);
    }
  }

  async function save(e: Event) {
    e.preventDefault();
    if (missingIssuedAnswer) return;
    busy = true;
    error = "";
    const body = bodyFromForm(d, isCorrection);
    try {
      if (id && issuedNumber) {
        if (!(await ask({ title: `Zapisać zmiany w fakturze ${issuedNumber}?`, body: pendingDelivery ? "Faktura zachowa numer. Zapis zastąpi dokument i XML w kolejce. Wysyłka do KSeF może ruszyć od razu." : "Faktura zachowa numer. Dokument zostanie wygenerowany ponownie.", ok: "Zapisz zmiany" }))) return;
        await put(`/invoicing/invoices/${id}/issued`, { ...body, version });
        onDone(id);
      } else if (id) {
        await put(`/invoicing/invoices/${id}`, { ...body, version });
        onDone(id);
      } else if (correctionOf) {
        const r = await post(`/invoicing/invoices/${correctionOf.id}/corrections`, body);
        onDone(r.id);
      } else {
        const r = await post("/invoicing/invoices", body);
        onDone(r.id);
      }
    } catch (err) {
      const field = err instanceof ApiFailure ? (err.details as any)?.field : null;
      if (issuedNumber && field === "issueDate") error = `Data wystawienia musi zostać w okresie numeracji faktury ${issuedNumber}. Aby ją zmienić, wystaw korektę.`;
      else if (field === "servicePeriod") error = "Sprawdź daty okresu rozliczeniowego. Usługę trzeba rozliczać co najmniej raz w roku.";
      else if (err instanceof ApiFailure && err.code === "fx_unavailable") error = "Nie udało się pobrać kursu NBP do dokumentu. Spróbuj ponownie później.";
      else error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function remove() {
    if (!id || !(await ask({ title: "Usunąć szkic?", body: "Tego nie można cofnąć.", ok: "Usuń szkic", danger: true }))) return;
    try {
      await del(`/invoicing/invoices/${id}`);
      onDone();
    } catch (e) {
      error = errorText(e);
    }
  }
</script>

<form onsubmit={save}>
  <div class="ph">
    <h1>{correctionOf ? `Korekta ${correctionOf.number}` : issuedNumber ? `Edytuj fakturę ${issuedNumber}` : id ? "Edytuj szkic" : "Nowa faktura"}</h1>
    <button type="button" class="btn secondary" onclick={() => onDone(correctionOf ? correctionOf.id : id)} data-testid="cancel-invoice">Anuluj</button>
    <button type="submit" class="btn" disabled={busy || missingIssuedAnswer} data-testid="save-invoice">{issuedNumber ? "Zapisz zmiany" : "Zapisz szkic"}</button>
  </div>
  <div class="wrap">
    {#if !seller}<p class="notice" style="margin-top:12px">Uzupełnij dane sprzedawcy w Ustawieniach, zanim wystawisz fakturę.</p>{/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if issuedNumber}<p class="notice" style="margin-top:12px" data-testid="issued-edit-note">Faktura zachowa numer. Dokument zostanie wygenerowany ponownie. {#if missingIssuedAnswer}Przed zapisem uzupełnij odpowiedź o podatku dla np I pod pozycjami faktury.{/if}</p>{/if}
    <section>
      <div class="group-h">Nabywca</div>
      <div class="group">
        <div class="row">
          <label for="buyer">Nabywca</label>
          <select id="buyer" bind:value={() => d.buyerId, selectBuyer} data-testid="buyer">
            <option value="">Wybierz…</option>
            {#each buyers as b}<option value={b.id}>{b.name}{b.kind && b.kind !== "domestic" ? ` (${b.countryCode})` : ""}</option>{/each}
          </select>
        </div>
        {#if newBuyer}
          <div class="row"><label for="bn">Nazwa</label><input id="bn" bind:value={newBuyer.name} data-testid="buyer-name" /></div>
          <div class="row"><label for="bnip">NIP / VAT ID</label><input id="bnip" placeholder="np. 7422265291, DE123456789" bind:value={newBuyer.taxId} data-testid="buyer-nip" /></div>
          <div class="row"><label for="bc">Kraj</label><input id="bc" maxlength="2" placeholder="z prefiksu lub np. US" bind:value={newBuyer.countryCode} data-testid="buyer-country" /></div>
          {#if recognised}<div class="row footnote" class:sec={recognised.ok} class:error={!recognised.ok} data-testid="buyer-taxid-kind">{recognised.text}</div>{/if}
          <div class="row">
            <label for="bl">Język faktur</label>
            <select id="bl" bind:value={newBuyer.language} data-testid="buyer-language">
              <option value="">Automatycznie</option>
              <option value="pl">polski</option>
              <option value="en">angielski</option>
            </select>
          </div>
          <div class="row"><label for="ba">Adres</label><input id="ba" bind:value={newBuyer.addressLine1} data-testid="buyer-address" /></div>
          <button type="button" class="row textbtn" onclick={addBuyer} data-testid="buyer-add">Dodaj nabywcę</button>
        {:else}
          <button type="button" class="row textbtn" onclick={() => (newBuyer = { name: "", taxId: "", countryCode: "", language: "", addressLine1: "" })}>Nowy nabywca…</button>
        {/if}
      </div>
    </section>
    {#if !isCorrection}
      <section>
        <div class="group-h">Waluta i język</div>
        <div class="group">
          <div class="row">
            <label for="cur">Waluta</label>
            <select id="cur" bind:value={d.currency} data-testid="invoice-currency"><option value="PLN">PLN</option><option value="USD">USD</option></select>
          </div>
          <div class="row">
            <label for="lang">Język faktury</label>
            <select id="lang" bind:value={d.language} data-testid="invoice-language">
              <option value="">Jak u nabywcy ({buyerLanguage === "en" ? "angielski" : "polski"})</option>
              <option value="pl">polski</option>
              <option value="en">angielski</option>
            </select>
          </div>
        </div>
        {#if d.currency !== "PLN"}<p class="group-f">Na fakturze w {d.currency} możesz użyć tylko oznaczeń np I lub np II.</p>{/if}
      </section>
    {/if}
    <section>
      <div class="group-h">Daty</div>
      <div class="group">
        <div class="row"><label for="id">Wystawienia</label><input id="id" type="date" bind:value={d.issueDate} data-testid="invoice-issue-date" /></div>
        {#if canSetPeriod}
          <div class="row">
            <label for="period">Usługa okresowa</label>
            <input id="period" type="checkbox" checked={!!period} aria-describedby="period-help" data-testid="service-period"
              onchange={(e) => (d.servicePeriod = e.currentTarget.checked ? { from: "", incomeMethod: "", vatMethod: "" } : null)} />
          </div>
          <div class="row footnote sec" id="period-help">Zaznacz, jeśli umowa określa okresy rozliczeniowe i kolejne terminy płatności lub rozliczeń, a nabywca nie wpłacił zaliczki.</div>
        {:else if d.servicePeriod}
          <div class="row footnote sec" role="status">Zmiana waluty lub rodzaju sprzedaży usunie okres rozliczeniowy przy zapisie.</div>
        {/if}
        {#if period}
          <div class="row"><label for="period-from">Początek okresu</label><input id="period-from" type="date" bind:value={period.from} required data-testid="service-period-from" /></div>
        {/if}
        <div class="row"><label for="sd">{period ? "Koniec okresu (data sprzedaży)" : "Sprzedaży"}</label><input id="sd" type="date" bind:value={d.saleDate} min={period?.from} required={!!period} data-testid="invoice-sale-date" /></div>
        <div class="row"><label for="dd">Termin płatności</label><input id="dd" type="date" bind:value={d.dueDate} data-testid="invoice-due-date" /></div>
        {#if templates.length}
          <div class="row">
            <label for="tpl">Szablon</label>
            <select id="tpl" bind:value={d.templateId} data-testid="invoice-template">
              <option value="">Domyślny</option>
              {#each templates as t}<option value={t.id}>{t.name}{t.language === "en" ? " (EN)" : ""}</option>{/each}
            </select>
          </div>
        {/if}
      </div>
    </section>
    {#if period}
      <section>
        <div class="group-h">Rozliczenie usługi</div>
        <div class="group">
          <div class="row">
            <label for="income-method">Metoda PIT</label>
            <select id="income-method" bind:value={period.incomeMethod} required data-testid="income-method"
              onchange={(e) => { if (e.currentTarget.value !== "accrual" && period.vatMethod === "income") period.vatMethod = ""; }}>
              <option value="">Wybierz…</option>
              <option value="accrual">Memoriałowa</option>
              <option value="cash">Kasowa</option>
              <option value="unknown">Nie wiem</option>
            </select>
          </div>
          {#if period.incomeMethod && period.incomeMethod !== "accrual"}
            <div class="row footnote sec" role="status" data-testid="income-review">Rozlicz PIT osobno. Nie wyliczymy przychodu w PLN ani ryczałtu. Po rozpoczęciu wysyłki do KSeF nie zmienisz tu metody.</div>
          {/if}
          <div class="row">
            <label for="vat-method">Kurs dokumentu</label>
            <select id="vat-method" bind:value={period.vatMethod} required aria-describedby="vat-method-help" data-testid="vat-method">
              <option value="">Wybierz…</option>
              <option value="nbp">NBP (zasady ogólne)</option>
              <option value="income" disabled={period.incomeMethod !== "accrual"}>Według PIT</option>
            </select>
          </div>
        </div>
        <p class="group-f" id="vat-method-help">NBP: zasady ogólne (art. 31a ust. 1 i 2 ustawy o VAT). „Według PIT” oznacza, że stosujesz już tę metodę (art. 31a ust. 2a). Wybór obowiązuje przez co najmniej 12 miesięcy, nie tylko dla jednej faktury.</p>
        {#if period.vatMethod === "income"}<p class="group-f">Do wystawienia faktury potrzebna jest już opublikowana tabela NBP dla przychodu.</p>{/if}
      </section>
    {/if}
    {#if fxPreview}<p class="group-f" data-testid="fx-preview">Kurs NBP do dokumentu: 1 {d.currency} = {fxRateText(fxPreview.rate)} PLN (tabela {fxPreview.tableNo} z {plDate(fxPreview.date)})</p>
    {:else if fxPreviewFailed}<p class="group-f" data-testid="fx-preview-failed">Nie udało się pobrać kursu NBP do dokumentu. Spróbujemy ponownie przy {issuedNumber ? "zapisie zmian" : "wystawieniu"}.</p>{/if}
    {#if !isCorrection}
      <section>
        <div class="group-h">Inne</div>
        <div class="group">
          <div class="row"><label for="mpp">Mechanizm podzielonej płatności</label><input id="mpp" type="checkbox" bind:checked={d.splitPayment} data-testid="invoice-split-payment" /></div>
          <div class="row">
            <label for="sk">Rodzaj sprzedaży</label>
            <select id="sk" bind:value={d.saleKind} data-testid="invoice-sale-kind"><option value="service">Usługa</option><option value="goods">Towar</option></select>
          </div>
        </div>
      </section>
    {/if}
    <section>
      <div class="group-h">Tytuły</div>
      <div class="group">
        <div class="row"><label for="dt">Tytuł dokumentu</label><input id="dt" maxlength={TITLE_MAX} placeholder={defaultTitle} bind:value={d.documentTitle} data-testid="invoice-document-title" /></div>
        <div class="row"><label for="tt">Tytuł przelewu</label><input id="tt" maxlength={TITLE_MAX} placeholder={issuedNumber ?? "numer faktury"} bind:value={d.transferTitle} data-testid="invoice-transfer-title" /></div>
      </div>
      <p class="group-f">Puste pola: domyślny tytuł i numer faktury. Tytuł przelewu jest drukowany przy płatności przelewem na konto sprzedawcy, w szablonach, które go pokazują. Do KSeF trafiają bez zmian dane faktury, nie te tytuły.</p>
    </section>
    {#if correctionOf || d.correctionReason}
      <section>
        <div class="group-h">Przyczyna korekty</div>
        <div class="group"><div class="row"><input style="text-align:left" bind:value={d.correctionReason} placeholder="np. rabat" required /></div></div>
        <p class="group-f">Pozycje poniżej to stan po korekcie.</p>
      </section>
    {/if}
    {#each d.lines as l, i}
      <section>
        <div class="group-h">Pozycja {i + 1}</div>
        <div class="group">
          <div class="row"><label for="n{i}">Nazwa</label><input id="n{i}" bind:value={l.name} data-testid="line-name" /></div>
          <div class="row"><label for="q{i}">Ilość</label><input id="q{i}" inputmode="decimal" bind:value={l.quantity} data-testid="line-qty" /></div>
          <div class="row"><label for="u{i}">Jedn.</label><input id="u{i}" bind:value={l.unit} /></div>
          <div class="row"><label for="p{i}">Cena netto</label><input id="p{i}" inputmode="decimal" placeholder="0.00" bind:value={l.unitNetPrice} data-testid="line-price" /></div>
          <div class="row">
            <label for="v{i}">VAT</label>
            <select id="v{i}" bind:value={l.vatRate} data-testid="line-rate">{#each rates as r}<option value={r}>{rateLabel(r)}</option>{/each}</select>
          </div>
          {#if showLumpSum}
            <div class="row">
              <label for="lr{i}">Ryczałt</label>
              <select id="lr{i}" bind:value={l.lumpSumRate} data-testid="line-lump-sum-rate"><option value="">Brak</option>{#each LUMP_SUM_RATES as r}<option value={r}>{r.replace(".", ",")}%</option>{/each}</select>
            </div>
          {/if}
          {#if d.lines.length > 1}<button type="button" class="row textbtn" style="color:var(--bad)" onclick={() => d.lines.splice(i, 1)}>Usuń pozycję</button>{/if}
        </div>
      </section>
    {/each}
    <button type="button" class="btn secondary block dashed" style="margin-top:16px" onclick={() => d.lines.push({ name: "", unit: "szt.", quantity: "1", unitNetPrice: "", vatRate: d.currency === "PLN" ? "23" : "np I", ...(seller?.incomeTaxForm === "lump_sum" ? { lumpSumRate: seller.lumpSumRate ?? "" } : {}) })}>Dodaj pozycję</button>
    {#if askBuyerTax}
      <fieldset class="mt" style="border:0;padding:0;min-width:0" aria-describedby="buyer-tax-help" data-testid="buyer-tax">
        <legend class="group-h">Czy nabywca musi rozliczyć VAT lub podobny podatek od pozycji np I?</legend>
        <div class="group">
          <div class="row" style="flex-wrap:wrap">
            <label class="split" style="width:auto;align-items:center;cursor:pointer"><input type="radio" name="buyerAccountsForTax" value={true} bind:group={d.buyerAccountsForTax} required={!!issuedNumber} data-testid="buyer-tax-yes" />Tak</label>
            <label class="split" style="width:auto;align-items:center;cursor:pointer"><input type="radio" name="buyerAccountsForTax" value={false} bind:group={d.buyerAccountsForTax} required={!!issuedNumber} data-testid="buyer-tax-no" />Nie</label>
            {#if d.buyerAccountsForTax != null}<button type="button" class="textbtn" onclick={() => (d.buyerAccountsForTax = null)} data-testid="buyer-tax-reset">Wyczyść wybór</button>{/if}
          </div>
        </div>
        <p id="buyer-tax-help" class="group-f">
          {#if beforeHasNpI}Odpowiedź dotyczy także pozycji np I sprzed korekty.{/if}
          {#if d.buyerAccountsForTax == null}{issuedNumber ? "Wybierz odpowiedź przed zapisem." : "Możesz zapisać szkic bez odpowiedzi. Wybierz ją przed wystawieniem faktury."}{/if}
          „Tak” dodaje adnotację „odwrotne obciążenie”. Dla np II adnotacja pojawia się zawsze.
        </p>
      </fieldset>
    {/if}
    <section>
      <div class="group-h">Podsumowanie (liczone przez serwer)</div>
      <div class="group" data-testid="preview">
        {#if preview}
          <div class="row"><span class="grow">Netto</span><span class="num">{money(preview.totals.netMinor, d.currency)}</span></div>
          <div class="row"><span class="grow">VAT</span><span class="num">{d.lines.every((l: any) => l.vatRate.startsWith("np")) ? "Nie podlega" : money(preview.totals.vatMinor, d.currency)}</span></div>
          <div class="row headline"><span class="grow">Brutto</span><span class="num" data-testid="gross">{money(preview.totals.grossMinor, d.currency)}</span></div>
        {:else}
          <div class="row sec">Uzupełnij pozycje, aby zobaczyć sumy.</div>
        {/if}
      </div>
    </section>
    {#if id && !issuedNumber}<button type="button" class="btn danger block" style="margin-top:24px" onclick={remove}>Usuń szkic</button>{/if}
  </div>
</form>
