<script lang="ts">
  import { get, post, put, del, money, parseMoney, errorText, ApiFailure } from "../../lib/api.ts";
  import { EU_VAT_PREFIXES } from "../../../../../packages/domain/src/parties.ts";

  // "issued": a sales invoice made outside the app; the counterparty is the buyer and accept records a receivable.
  let { id, go, direction = "received" }: { id: string; go: (hash: string) => void; direction?: "received" | "issued" } = $props();
  const issued = $derived(direction === "issued");
  const api = $derived(issued ? "/invoicing/issued-uploads" : "/invoicing/received");
  const home = $derived(issued ? "invoices" : "invoices/received");
  const route = $derived(issued ? "invoices/imported" : "invoices/received");
  // Server field names of the counterparty.
  const nameKey = $derived(issued ? "buyerName" : "supplierName");
  const taxKey = $derived(issued ? "buyerTaxId" : "supplierTaxId");
  const countryKey = $derived(issued ? "buyerCountry" : "supplierCountry");

  type Line = { name: string; net: string; vatRate: string; gross: string };
  type Form = {
    supplierName: string; supplierTaxId: string; country: string; address: string; number: string; issueDate: string; saleDate: string; dueDate: string; currency: string;
    net: string; vat: string; gross: string; bankAccount: string; categoryId: string; scope: string; lines: Line[];
  };
  const LABELS: Record<string, string> = {
    supplierName: "Nazwa", supplierTaxId: "NIP / VAT ID", number: "Numer faktury", issueDate: "Data wystawienia", dueDate: "Termin płatności",
    currency: "Waluta", netMinor: "Netto", vatMinor: "VAT", grossMinor: "Do zapłaty", bankAccount: "Rachunek dostawcy", categoryId: "Kategoria", scope: "Zakres", lines: "Pozycje",
    supplierCountry: "Kraj dostawcy", buyerName: "Nazwa nabywcy", buyerTaxId: "NIP nabywcy", buyerCountry: "Kraj nabywcy", buyerAddress: "Adres", saleDate: "Data sprzedaży",
  };
  const ERRORS: Record<string, string> = {
    ai_disabled: "Odczyt AI jest wyłączony. Uzupełnij pola na podstawie dokumentu.",
    ai_limit: "Wyczerpano miesięczny limit zapytań AI. Uzupełnij pola ręcznie.",
    ai_unavailable: "Nie udało się odczytać pliku. Spróbuj ponownie albo uzupełnij pola ręcznie.",
    no_text: "PDF nie ma warstwy tekstowej, na przykład jest skanem. Wgraj zdjęcie albo uzupełnij pola ręcznie.",
    interrupted: "Odczyt został przerwany. Spróbuj ponownie albo uzupełnij pola ręcznie.",
  };
  const VAT_RATES = $derived(issued ? ["23", "8", "5", "0", "zw", "np I", "np II"] : ["23", "8", "5", "0", "zw", "np"]);

  let inv = $state<any>(null);
  let history = $state<{ count: number; lastIssueDate: string | null; categoryId: string | null } | null>(null);
  let next = $state<any>(null);
  let categories = $state<any[]>([]);
  let form = $state<Form | null>(null);
  let paid = $state(false);
  let paidOn = $state("");
  let error = $state("");
  let badField = $state("");
  let busy = $state(false);
  let zoom = $state(100);

  const amount = (m: number | null | undefined) => (m == null ? "" : (m / 100).toFixed(2).replace(".", ","));
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw" }).format(new Date());

  function fill(i: any) {
    inv = i;
    form = {
      supplierName: i[nameKey] ?? "", supplierTaxId: i[taxKey] ?? "", country: i[countryKey] ?? "", address: i.buyerAddress ?? "", number: i.number ?? "", issueDate: i.issueDate ?? "", saleDate: i.saleDate ?? "", dueDate: i.dueDate ?? "",
      currency: i.currency ?? "PLN", net: amount(i.netMinor), vat: amount(i.vatMinor), gross: amount(i.grossMinor), bankAccount: i.bankAccount ?? "",
      categoryId: i.categoryId ?? "", scope: i.scope ?? "business",
      lines: (i.lines ?? []).map((l: any) => ({ name: l.name ?? "", net: amount(l.netMinor), vatRate: l.vatRate ?? "", gross: amount(l.grossMinor) })),
    };
    paid = !!i.paidOn;
    paidOn = i.paidOn ?? today;
  }
  async function load() {
    try {
      const [r, c] = await Promise.all([get(`${api}/${id}`), categories.length || issued ? null : get("/categories")]);
      if (c) categories = c.categories.filter((x: any) => x.direction === "expense" && !x.archivedAt);
      history = r.supplierHistory ?? null;
      next = r.next;
      // Keep the owner's edits when a poll finds nothing new.
      if (!inv || inv.version !== r.invoice.version || inv.status !== r.invoice.status) fill(r.invoice);
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    void id;
    inv = null;
    form = null;
    load();
  });
  $effect(() => {
    if (inv?.status !== "processing") return;
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  });

  const low = $derived(new Set<string>(inv?.lowFields ?? []));
  const reason = (k: string) => (low.has(k) ? inv?.extraction?.fields?.[k]?.reason || "Odczytano z niską pewnością." : "");
  const minor = (s: string) => (s.trim() === "" ? null : parseMoney(s));
  const linesGross = $derived(form?.lines.reduce((a, l) => a + (minor(l.gross) ?? 0), 0) ?? 0);
  const linesOk = $derived(form && form.lines.length && minor(form.gross) !== null ? linesGross === minor(form.gross) : null);
  const category = $derived(categories.find((c) => c.id === history?.categoryId));
  const isPdf = $derived(inv?.fileMime === "application/pdf");
  const fileUrl = $derived(`/api/v1${api}/${id}/file`);
  // A NIP or an EU VAT number carries its country; any other tax id (e.g. a US EIN), or none for a buyer abroad, needs one typed in.
  // A received invoice may have no supplier tax id at all, so only a foreign id asks for the country there.
  const needsCountry = $derived.by(() => {
    if (!form) return false;
    if (badField === countryKey) return true;
    const t = form.supplierTaxId.replace(/[\s-]/g, "").toUpperCase();
    if (!t) return issued;
    if (/^(PL)?\d{10}$/.test(t)) return false;
    return !(EU_VAT_PREFIXES as readonly string[]).includes(t.slice(0, 2));
  });
  const foreign = $derived(/^[A-Z]{2}/.test(form?.supplierTaxId.trim().toUpperCase() ?? "") && !form!.supplierTaxId.trim().toUpperCase().startsWith("PL"));

  function body() {
    const f = form!;
    const m = (s: string, field: string) => {
      const v = minor(s);
      if (s.trim() !== "" && v === null) throw new ApiFailure(400, "validation_failed", "", { field });
      return v;
    };
    const amounts = {
      number: f.number.trim() || null,
      issueDate: f.issueDate || null,
      dueDate: f.dueDate || null,
      currency: f.currency,
      netMinor: m(f.net, "netMinor"),
      vatMinor: m(f.vat, "vatMinor"),
      grossMinor: m(f.gross, "grossMinor"),
      lines: f.lines.map((l, i) => ({ name: l.name.trim(), netMinor: m(l.net, `lines.${i}.netMinor`), vatRate: l.vatRate || null, grossMinor: m(l.gross, `lines.${i}.grossMinor`) })),
    };
    if (issued) {
      return { version: inv.version, buyerName: f.supplierName.trim() || null, buyerTaxId: f.supplierTaxId.trim() || null, buyerCountry: needsCountry ? f.country.trim().toUpperCase() || null : null, buyerAddress: f.address.trim() || null, saleDate: f.saleDate || null, ...amounts };
    }
    return {
      version: inv.version,
      supplierName: f.supplierName.trim() || null,
      supplierTaxId: f.supplierTaxId.trim() || null,
      supplierCountry: needsCountry ? f.country.trim().toUpperCase() || null : null,
      number: f.number.trim() || null,
      issueDate: f.issueDate || null,
      dueDate: f.dueDate || null,
      currency: f.currency,
      netMinor: m(f.net, "netMinor"),
      vatMinor: m(f.vat, "vatMinor"),
      grossMinor: m(f.gross, "grossMinor"),
      lines: f.lines.map((l, i) => ({ name: l.name.trim(), netMinor: m(l.net, `lines.${i}.netMinor`), vatRate: l.vatRate || null, grossMinor: m(l.gross, `lines.${i}.grossMinor`) })),
      bankAccount: f.bankAccount.trim() || null,
      categoryId: f.categoryId || null,
      scope: f.scope,
    };
  }
  function failed(e: unknown) {
    const field = e instanceof ApiFailure ? String((e.details as any)?.field ?? "") : "";
    badField = field;
    if (e instanceof ApiFailure && e.status === 409 && field === "number") error = "Faktura o tym numerze już jest na liście wystawionych.";
    else if (e instanceof ApiFailure && e.status === 409) error = "Faktura zmieniła się w międzyczasie. Odśwież stronę i spróbuj ponownie.";
    else if (field) error = `Sprawdź pole „${LABELS[field.split(".")[0]!] ?? field}”.`;
    else error = errorText(e);
  }
  async function save(accept: boolean) {
    error = badField = "";
    busy = true;
    try {
      const r = accept ? await post(`${api}/${id}/accept`, body()) : await put(`${api}/${id}`, body());
      let saved = r.invoice;
      if (issued && saved.invoiceId) return go(`invoices/${saved.invoiceId}`);
      if (saved.status === "accepted" && (paid ? paidOn : null) !== saved.paidOn) {
        saved = (await post(`/invoicing/received/${id}/paid`, { version: saved.version, paidOn: paid ? paidOn : null })).invoice;
      }
      if (accept && inv.status === "review") go(next ? `${route}/${next.id}` : home);
      else fill(saved);
    } catch (e) {
      failed(e);
    } finally {
      busy = false;
    }
  }
  async function retry() {
    error = "";
    try {
      fill((await post(`${api}/${id}/extract`)).invoice);
    } catch (e) {
      failed(e);
    }
  }
  async function remove() {
    if (!confirm("Usunąć tę fakturę i jej plik?")) return;
    try {
      await del(`${api}/${id}`);
      go(home);
    } catch (e) {
      failed(e);
    }
  }
  const addLine = () => form!.lines.push({ name: "", net: "", vatRate: "23", gross: "" });
  const fileSize = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1).replace(".", ",")} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
</script>

<div class="ph">
  <h1>{inv?.status === "accepted" ? (inv[nameKey] ?? "Faktura otrzymana") : issued ? "Sprawdź fakturę wystawioną" : "Sprawdź fakturę"}</h1>
  {#if inv?.status === "review" && !inv.extractionError}<span class="badge b-blue">Odczytano automatycznie</span>{/if}
  {#if issued && inv?.invoiceId}
    <button class="btn" onclick={() => go(`invoices/${inv.invoiceId}`)} data-testid="imported-open-invoice">Otwórz fakturę</button>
  {:else if inv?.status === "accepted"}<span class="badge {inv.paidOn ? 'b-green' : 'b-blue'}">{inv.paidOn ? "Opłacona" : "Do zapłaty"}</span>{/if}
  {#if inv && inv.status !== "processing" && !(issued && inv.invoiceId)}
    <button class="btn danger" disabled={busy} onclick={remove} data-testid="received-delete">{inv.status === "review" ? "Odrzuć plik" : "Usuń"}</button>
    <button class="btn" disabled={busy} onclick={() => save(true)} data-testid="received-accept">{inv.status === "review" ? "Zatwierdź" : "Zapisz"}</button>
  {/if}
</div>
<div class="wrap">
  {#if error}<p class="error" role="alert" data-testid="received-error">{error}</p>{/if}
  {#if issued && inv?.sellerMismatch && inv.status === "review"}
    <p class="notice warn-box" role="alert" data-testid="imported-seller-mismatch">NIP sprzedawcy na dokumencie nie jest Twoim NIP-em. To może być faktura otrzymana, nie wystawiona. Jeśli tak, odrzuć plik i dodaj go w zakładce Otrzymane.</p>
  {:else if issued && inv && inv.sellerMismatch === null && inv.status === "review" && !inv.extractionError}
    <p class="notice" data-testid="imported-seller-unknown">Nie odczytano NIP sprzedawcy. Sprawdź, czy to faktura wystawiona przez Ciebie.</p>
  {/if}
  {#if issued && inv?.invoiceId}
    <p class="notice" data-testid="imported-accepted">Faktura jest już na liście wystawionych. Plik zostaje jako jej oryginał.</p>
  {/if}
  {#if !inv}
    <p class="sec">Ładowanie…</p>
  {:else if inv.status === "processing"}
    <p class="notice" aria-busy="true">Odczytywanie: {inv.fileName}. Zwykle trwa kilka sekund.</p>
  {:else if form}
    <div class="rv">
      <section class="rv-doc" aria-label="Dokument">
        <div class="rv-doc-h">
          <span class="grow ellip"><span class="ellip" style="display:block">{inv.fileName}</span><span class="footnote sec">{fileSize(inv.fileSize)}</span></span>
          {#if !isPdf}
            <span class="zoom" role="group" aria-label="Powiększenie">
              <button class="pg" aria-label="Pomniejsz" disabled={zoom <= 50} onclick={() => (zoom -= 25)}>−</button>
              <span class="num footnote">{zoom}%</span>
              <button class="pg" aria-label="Powiększ" disabled={zoom >= 300} onclick={() => (zoom += 25)}>+</button>
            </span>
          {/if}
          <a class="textbtn" href={fileUrl} target="_blank" rel="noopener">Otwórz</a>
        </div>
        <div class="rv-view">
          {#if isPdf}
            <iframe title="Podgląd faktury" src={fileUrl} data-testid="received-preview"></iframe>
          {:else}
            <img src={fileUrl} alt="Skan faktury {inv.fileName}" style="width:{zoom}%" data-testid="received-preview" />
          {/if}
        </div>
        {#if inv.extractionError}
          <p class="rv-note warn-box">
            {ERRORS[inv.extractionError] ?? ERRORS.ai_unavailable}
            {#if inv.status === "review" && inv.extractionError !== "ai_disabled" && inv.extractionError !== "no_text"}<button class="textbtn" onclick={retry} data-testid="received-retry">Odczytaj ponownie</button>{/if}
          </p>
        {:else if inv.status === "review" && low.size}
          <p class="rv-note warn-box" data-testid="received-low-note">Sprawdź {low.size === 1 ? "1 pole zaznaczone" : `${low.size} pola zaznaczone`} na żółto. Reszta odczytana z wysoką pewnością.</p>
        {:else if inv.status === "review"}
          <p class="rv-note footnote sec">Wszystkie pola odczytane z wysoką pewnością. Sprawdź je z dokumentem i zatwierdź.</p>
        {/if}
      </section>

      <div class="rv-form">
        <section>
          <div class="group-h">{issued ? "Nabywca" : "Dostawca"}</div>
          <div class="group">
            <div class="row" class:low={low.has(nameKey)} class:bad={badField === nameKey}><label for="rs-name">Nazwa</label><input id="rs-name" bind:value={form.supplierName} data-testid="rs-supplierName" /></div>
            {#if reason(nameKey)}<p class="why">{reason(nameKey)}</p>{/if}
            <div class="row" class:low={low.has(taxKey)} class:bad={badField === taxKey || badField === countryKey}><label for="rs-nip">{issued ? "NIP nabywcy" : "NIP / VAT ID"}</label><input id="rs-nip" bind:value={form.supplierTaxId} placeholder="np. 1234567890, DE123456789" data-testid="rs-supplierTaxId" />{#if foreign}<span class="badge b-gray">Zagraniczny</span>{/if}</div>
            {#if reason(taxKey)}<p class="why">{reason(taxKey)}</p>{/if}
            {#if needsCountry}
              <div class="row" class:bad={badField === countryKey}><label for="rs-country">{issued ? "Kraj nabywcy" : "Kraj dostawcy"}</label><input id="rs-country" bind:value={form.country} maxlength="2" placeholder="np. US" autocapitalize="characters" data-testid={`rs-${countryKey}`} /></div>
              <p class="why hint">Dwuliterowy kod kraju, potrzebny dla numeru spoza UE.</p>
            {/if}
            {#if issued}
              <div class="row" class:low={low.has("buyerAddress")} class:bad={badField === "buyerAddress"}><label for="rs-addr">Adres</label><input id="rs-addr" bind:value={form.address} data-testid="rs-buyerAddress" /></div>
              {#if reason("buyerAddress")}<p class="why">{reason("buyerAddress")}</p>{/if}
              <p class="why hint">Nabywcę o tym NIP-ie dopasujemy do listy nabywców albo dodamy nowego.</p>
            {:else}
            <div class="row" class:bad={badField === "categoryId"}>
              <label for="rs-cat">Kategoria</label>
              <select id="rs-cat" bind:value={form.categoryId} data-testid="rs-category">
                <option value="">Bez kategorii</option>
                {#each categories as c}<option value={c.id}>{c.name}</option>{/each}
              </select>
            </div>
            {#if history}
              <p class="why ok-t" data-testid="received-history">Znany dostawca: {history.count} {history.count === 1 ? "wcześniejsza faktura" : history.count < 5 ? "wcześniejsze faktury" : "wcześniejszych faktur"}{history.lastIssueDate ? ` · ostatnia ${history.lastIssueDate}` : ""}{category ? ` · zwykle ${category.name}` : ""}</p>
            {/if}
            {/if}
          </div>
        </section>

        <section>
          <div class="group-h">Dokument</div>
          <div class="group">
            <div class="row" class:low={low.has("number")} class:bad={badField === "number"}><label for="rs-no">Numer faktury</label><input id="rs-no" bind:value={form.number} data-testid="rs-number" /></div>
            {#if reason("number")}<p class="why">{reason("number")}</p>{/if}
            <div class="row" class:low={low.has("issueDate")} class:bad={badField === "issueDate"}><label for="rs-issue">Data wystawienia</label><input id="rs-issue" type="date" bind:value={form.issueDate} data-testid="rs-issueDate" /></div>
            {#if reason("issueDate")}<p class="why">{reason("issueDate")}</p>{/if}
            {#if issued}
              <div class="row" class:low={low.has("saleDate")} class:bad={badField === "saleDate"}><label for="rs-sale">Data sprzedaży</label><input id="rs-sale" type="date" bind:value={form.saleDate} data-testid="rs-saleDate" /></div>
              {#if reason("saleDate")}<p class="why">{reason("saleDate")}</p>{/if}
            {/if}
            <div class="row" class:low={low.has("dueDate")} class:bad={badField === "dueDate"}><label for="rs-due">Termin płatności</label><input id="rs-due" type="date" bind:value={form.dueDate} data-testid="rs-dueDate" /></div>
            {#if reason("dueDate")}<p class="why" data-testid="rs-dueDate-why">{reason("dueDate")}</p>{/if}
            <div class="row" class:low={low.has("currency")} class:bad={badField === "currency"}>
              <label for="rs-cur">Waluta</label>
              <select id="rs-cur" bind:value={form.currency}><option>PLN</option><option>EUR</option><option>USD</option></select>
            </div>
            {#if reason("currency")}<p class="why">{reason("currency")}</p>{/if}
          </div>
        </section>

        <section>
          <div class="group-h">Pozycje</div>
          <div class="group">
            {#each form.lines as l, i}
              <div class="row rv-line" class:low={issued && l.vatRate === "np"} class:bad={badField.startsWith(`lines.${i}.`)}>
                <input aria-label="Nazwa pozycji {i + 1}" class="ln-name" placeholder="Nazwa" bind:value={l.name} />
                <input aria-label="Netto pozycji {i + 1}" class="num" inputmode="decimal" placeholder="Netto" bind:value={l.net} />
                <select aria-label="VAT pozycji {i + 1}" bind:value={l.vatRate}>{#each VAT_RATES as r}<option value={r}>{r.match(/^\d/) ? `${r}%` : r}</option>{/each}</select>
                <input aria-label="Brutto pozycji {i + 1}" class="num" inputmode="decimal" placeholder="Brutto" bind:value={l.gross} />
                <button class="pg" aria-label="Usuń pozycję {i + 1}" onclick={() => form!.lines.splice(i, 1)}>×</button>
              </div>
              {#if issued && l.vatRate === "np"}<p class="why" data-testid="rs-line-np">Pozycja {i + 1}: wybierz „np I” (art. 100 ust. 1 pkt 4) albo „np II” (pozostałe poza terytorium kraju).</p>{/if}
            {/each}
            <div class="row"><button class="textbtn" onclick={addLine}>+ Dodaj pozycję</button></div>
            <div class="row" class:low={low.has("netMinor")} class:bad={badField === "netMinor"}><label for="rs-net">Netto</label><input id="rs-net" class="num" inputmode="decimal" bind:value={form.net} /></div>
            {#if reason("netMinor")}<p class="why">{reason("netMinor")}</p>{/if}
            <div class="row" class:low={low.has("vatMinor")} class:bad={badField === "vatMinor"}><label for="rs-vat">VAT</label><input id="rs-vat" class="num" inputmode="decimal" bind:value={form.vat} /></div>
            {#if reason("vatMinor")}<p class="why">{reason("vatMinor")}</p>{/if}
            <div class="row" class:low={low.has("grossMinor")} class:bad={badField === "grossMinor"}><label for="rs-gross"><b>Do zapłaty</b></label><input id="rs-gross" class="num" inputmode="decimal" bind:value={form.gross} data-testid="rs-gross" /></div>
            {#if reason("grossMinor")}<p class="why">{reason("grossMinor")}</p>{/if}
            {#if linesOk === true}<p class="why ok-t" data-testid="received-lines-ok">✓ Suma pozycji zgadza się z kwotą do zapłaty</p>
            {:else if linesOk === false}<p class="why" data-testid="received-lines-off">Suma pozycji ({money(linesGross, form.currency)}) różni się od kwoty do zapłaty.</p>{/if}
          </div>
        </section>

        {#if !issued}
        <section>
          <div class="group-h">Płatność</div>
          <div class="group">
            <div class="row" class:low={low.has("bankAccount")} class:bad={badField === "bankAccount"}><label for="rs-acct">Rachunek dostawcy</label><input id="rs-acct" class="num" bind:value={form.bankAccount} data-testid="rs-bankAccount" /></div>
            {#if reason("bankAccount")}<p class="why">{reason("bankAccount")}</p>{/if}
            <div class="row">
              <span class="lbl">Status</span>
              <div class="seg inline" role="group" aria-label="Status płatności">
                <button class:on={!paid} aria-pressed={!paid} onclick={() => (paid = false)}>Do zapłaty</button>
                <button class:on={paid} aria-pressed={paid} onclick={() => (paid = true)} data-testid="rs-paid">Opłacona</button>
              </div>
            </div>
            {#if paid}<div class="row"><label for="rs-paidon">Data zapłaty</label><input id="rs-paidon" type="date" bind:value={paidOn} /></div>{/if}
            <div class="row">
              <span class="lbl">Zakres</span>
              <div class="seg inline" role="group" aria-label="Zakres">
                <button class:on={form.scope === "business"} aria-pressed={form.scope === "business"} onclick={() => (form!.scope = "business")}>Firma</button>
                <button class:on={form.scope === "personal"} aria-pressed={form.scope === "personal"} onclick={() => (form!.scope = "personal")}>Prywatne</button>
              </div>
            </div>
          </div>
        </section>
        {/if}

        <div class="rv-foot">
          <p class="footnote sec">{issued ? "Po zatwierdzeniu faktura trafi do wystawionych jako należność. Nie jest wysyłana do KSeF. Do AI trafia tylko ten dokument." : "Plik zostaje zapisany jako załącznik faktury. Do AI trafia tylko ten dokument."}</p>
          {#if !(issued && inv.invoiceId)}
          <span class="rv-acts">
            {#if inv.status === "review"}<button class="btn secondary" disabled={busy} onclick={() => save(false)} data-testid="received-draft">Zapisz szkic</button>{/if}
            <button class="btn" disabled={busy} onclick={() => save(true)}>{inv.status === "review" ? "Zatwierdź" : "Zapisz"}</button>
          </span>
          {/if}
          {#if next && inv.status === "review"}
            <p class="footnote sec rv-next">
              Następna do sprawdzenia: {next[nameKey] ?? next.fileName}{next.grossMinor != null ? ` · ${money(next.grossMinor, next.currency)}` : ""}
              <button class="textbtn" onclick={() => go(`${route}/${next.id}`)}>Pomiń i przejdź ›</button>
            </p>
          {/if}
        </div>
      </div>
    </div>
  {/if}
</div>
