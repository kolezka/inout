<script module lang="ts">
  export type Receipt = { ksefNumber: string; environment: string; acceptedAt: string };
  export const environmentName = (env: string) => env === "prod" ? "produkcyjne" : env === "demo" ? "demonstracyjne" : "testowe";
  export const ORIGINAL_REQUIRED = "Do korekty potrzebny jest numer KSeF faktury pierwotnej. Jeśli wysłano ją ręcznie, otwórz ją i potwierdź wysyłkę za pomocą UPO.";
</script>

<script lang="ts">
  import { onMount, tick } from "svelte";
  import { ApiFailure, api } from "../../lib/api.ts";

  let { invoice, formatTime, onCancel, onRefresh }: {
    invoice: { id: string; number: string; environment: string; version: number; legacyTaxReview?: boolean };
    formatTime: (iso: string) => string;
    onCancel: () => void;
    onRefresh: (receipt?: Receipt) => void;
  } = $props();

  type Preview = Receipt & {
    legacyUsd?: true;
    laterCorrection?: { number: string; sessionReference: string; xmlSha256: string; reviewToken: string };
  };
  const TOO_LARGE = "Plik UPO jest za duży. Wybierz plik XML do 128 KiB.";
  let dialog: HTMLDialogElement;
  let input: HTMLInputElement;
  let review = $state<HTMLHeadingElement>();
  let closeButton: HTMLButtonElement;
  let busy = $state(false);
  let saving = $state(false);
  let stale = $state(false);
  let error = $state("");
  let buyerAccountsForTax = $state<boolean | null>(null);
  const missingTax = $derived(invoice.legacyTaxReview && buyerAccountsForTax == null);
  let checked = $state<{ body: { version: number; environment: string; upoXml: string; buyerAccountsForTax?: boolean }; receipt: Preview } | null>(null);
  let confirmed = $state(false);
  let evidence = $state("");
  const later = $derived(checked?.receipt.laterCorrection);
  const reference = $derived(evidence.trim());
  const validEvidence = $derived(reference.length >= 8 && reference.length <= 300 && !/[<>\p{Cc}]/u.test(reference));
  const ready = $derived(!later || (confirmed && validEvidence));
  const path = $derived(`/invoicing/invoices/${invoice.id}/ksef/manual`);

  onMount(() => dialog.showModal());

  function failure(e: unknown) {
    if (e instanceof ApiFailure) {
      if (e.status === 409 && (e.details as { field?: string } | undefined)?.field === "ksefNumber") return "Ten numer KSeF jest już przypisany do innej faktury. Sprawdź UPO.";
      if (e.status === 409) stale = true;
      if (e.code === "ksef_original_not_accepted") return ORIGINAL_REQUIRED;
      if (e.code === "ksef_in_flight") return "Wysyłka do KSeF trwa lub wymaga sprawdzenia. Odśwież fakturę i sprawdź status wysyłki.";
      if (e.status === 409 && (e.details as { field?: string } | undefined)?.field === "laterReview") return "Stan późniejszej korekty się zmienił. Odśwież fakturę i ponownie sprawdź UPO oraz wynik wysyłki korekty.";
      if (e.status === 413) return TOO_LARGE;
      if (e.status === 503) return "Nie można sprawdzić UPO. Brakuje zaufanego certyfikatu dla tego środowiska lub usługa weryfikacji jest niedostępna.";
      if (e.status === 409) return "Faktura lub jej status mogły się zmienić. Odśwież fakturę i sprawdź wysyłkę oraz wcześniejsze korekty.";
      if (e.status === 422) {
        if ((e.details as { field?: string } | undefined)?.field === "buyerAccountsForTax") return "Nie można potwierdzić zgodności odpowiedzi z historycznym dokumentem. Sprawdź rozliczenie podatku. Nie zmieniaj odpowiedzi tylko po to, aby zapisać UPO.";
        if ((e.details as { field?: string } | undefined)?.field === "xmlSha256") return "XML wysłany do KSeF różni się od XML tej faktury. Sprawdź wersję faktury. Nie wysyłaj jej ponownie.";
        return "UPO nie pasuje do faktury lub nie można potwierdzić podpisu. Wybierz podpisane UPO z właściwego środowiska KSeF.";
      }
    }
    if (checked) {
      stale = true;
      return "Nie udało się potwierdzić zapisu. Odśwież fakturę i sprawdź jej status przed kolejną próbą.";
    }
    return "Nie udało się sprawdzić UPO. Spróbuj ponownie.";
  }

  async function verify() {
    if (busy || checked || stale || missingTax) return;
    const file = input.files?.[0];
    confirmed = false;
    evidence = "";
    busy = true;
    error = "";
    try {
      if (!file || input.files?.length !== 1 || !file.size) return error = "Wybierz jeden niepusty plik XML z podpisanym UPO.";
      if (file.size > 128 * 1024) return error = TOO_LARGE;
      let upoXml: string;
      try {
        // Keep the original BOM and reject invalid bytes rather than changing the signed file.
        upoXml = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
      } catch {
        return error = "Nie można odczytać UPO. Wybierz plik XML w kodowaniu UTF-8.";
      }
      if (!dialog?.open || input.files?.[0] !== file) return;
      const body = { version: invoice.version, environment: invoice.environment, upoXml,
        ...(invoice.legacyTaxReview && buyerAccountsForTax != null && { buyerAccountsForTax }) };
      const receipt = await api<Preview>("POST", `${path}/verify`, body, AbortSignal.timeout(30_000));
      if (!dialog?.open || input.files?.[0] !== file) return;
      if (!receipt.ksefNumber || receipt.environment !== body.environment || !Number.isFinite(Date.parse(receipt.acceptedAt))) return error = "Nie można potwierdzić danych z UPO. Sprawdź numer KSeF, datę i środowisko.";
      const other = receipt.laterCorrection;
      if (other !== undefined && (!other || ![other.number, other.sessionReference, other.xmlSha256, other.reviewToken].every(v => typeof v === "string" && v.trim()))) {
        stale = true;
        return error = "Nie udało się odczytać danych późniejszej korekty. Odśwież fakturę i sprawdź jej status.";
      }
      checked = { body, receipt };
    } catch (e) {
      error = failure(e);
    } finally {
      busy = false;
      await tick();
      if (checked) review?.focus();
      else if (error) (stale ? closeButton : input)?.focus();
    }
  }

  async function confirm() {
    if (busy || !checked || !ready || !dialog.open) return;
    const { body, receipt } = checked;
    saving = busy = true;
    try {
      const result = await api<{ state: string }>("POST", `${path}/confirm`, {
        ...body, ksefNumber: receipt.ksefNumber,
        ...(receipt.legacyUsd === true && { legacyUsd: true }),
        ...(later && { laterReview: { reviewToken: later.reviewToken, nonAcceptanceConfirmed: true, evidenceReference: reference } }),
      }, AbortSignal.timeout(30_000));
      if (result.state !== "accepted") throw new Error("Expected KSeF acceptance");
      onRefresh({ ksefNumber: receipt.ksefNumber, acceptedAt: receipt.acceptedAt, environment: receipt.environment });
    } catch (e) {
      if (!dialog?.open) return onRefresh();
      saving = false;
      error = failure(e);
      checked = null;
      busy = false;
      await tick();
      (stale ? closeButton : input)?.focus();
    }
  }
</script>

<dialog class="modal" class:extended={!!later} bind:this={dialog} aria-labelledby="manual-title" aria-busy={busy} onclose={() => { if (!saving) stale ? onRefresh() : onCancel(); }} oncancel={(e) => { if (busy) e.preventDefault(); }}>
  <h2 class="title3" id="manual-title">Potwierdź ręczną wysyłkę do KSeF</h2>
  {#if !checked}
    <p>Wybierz podpisane Urzędowe Poświadczenie Odbioru (UPO) dla jednej faktury, nie XML faktury. InOut nie wyśle nic do KSeF.</p>
  {/if}
  <div class="field mt">
    <label for="upo-file">UPO z KSeF <span class="sec footnote">(XML, UTF-8, do 128 KiB)</span></label>
    <input id="upo-file" type="file" accept=".xml,application/xml,text/xml" bind:this={input} disabled={busy || stale}
      aria-describedby={error ? "upo-error" : undefined} onchange={() => { checked = null; error = ""; }} data-testid="upo-file" />
    {#if error}<p class="error" role="alert" id="upo-error">{error}</p>{/if}
  </div>
  {#if invoice.legacyTaxReview && !checked}
    <fieldset class="mt" style="border:0;padding:0;min-width:0" disabled={busy || stale}>
      <legend class="headline">Czy nabywca musi rozliczyć VAT lub podobny podatek od pozycji np I sprzed korekty lub po niej?</legend>
      <div class="actions">
        <label class="split"><input type="radio" name="manual-tax" required value={true} bind:group={buyerAccountsForTax} data-testid="manual-tax-yes" />Tak</label>
        <label class="split"><input type="radio" name="manual-tax" required value={false} bind:group={buyerAccountsForTax} data-testid="manual-tax-no" />Nie</label>
      </div>
    </fieldset>
  {/if}
  {#if checked}
    <h3 class="headline subhead pos mt" tabindex="-1" bind:this={review}>UPO zweryfikowane. Sprawdź dane.</h3>
  {/if}
  <dl class="desc mt">
    <div><dt>Faktura</dt><dd><b>{invoice.number}</b></dd></div>
    <div><dt>Środowisko</dt><dd>{environmentName(checked?.receipt.environment ?? invoice.environment)}</dd></div>
    {#if checked}
      {#if checked.body.buyerAccountsForTax != null}
        <div><dt>Nabywca rozlicza podatek od np I</dt><dd>{checked.body.buyerAccountsForTax ? "Tak" : "Nie"}</dd></div>
      {/if}
      <div><dt>Numer KSeF</dt><dd class="num">{checked.receipt.ksefNumber}</dd></div>
      <div><dt>Przyjęto</dt><dd class="num">{formatTime(checked.receipt.acceptedAt)}</dd></div>
    {/if}
  </dl>
  {#if checked}
    {#if checked.receipt.legacyUsd}
      <p class="alert warn mt" data-testid="legacy-usd">UPO potwierdza historyczny XML w USD bez pola KursWaluty. Przed zapisem porównaj dane z wysłanym dokumentem.</p>
    {/if}
    {#if later}
      <div class="alert warn mt" data-testid="later-review">
        <div class="grow" style="overflow-wrap:anywhere">
          <b>Późniejsza korekta: {later.number}</b>
          <p class="num">Sesja KSeF: {later.sessionReference}</p>
          <p>InOut zapisze przyjęcie {invoice.number} na podstawie UPO i zamknie wysyłkę {later.number} bez przyjęcia. Korekta {later.number} nadal wpłynie na saldo, dopóki jej nie ukryjesz. Nic nie wyślemy do KSeF. Jeśli wynik jest nieznany, anuluj.</p>
        </div>
      </div>
      <label class="split mt" style="align-items:baseline;cursor:pointer;overflow-wrap:anywhere">
        <input type="checkbox" required bind:checked={confirmed} disabled={busy} data-testid="later-confirm" />
        Mam niezależne, udokumentowane potwierdzenie, że KSeF nie przyjął korekty {later.number}. Sam brak wyniku wyszukiwania nie wystarcza.
      </label>
      <div class="field mt">
        <label for="later-evidence">Numer lub oznaczenie dokumentu potwierdzającego nieprzyjęcie</label>
        <input id="later-evidence" required minlength="8" maxlength="300" autocomplete="off" bind:value={evidence} disabled={busy}
          aria-describedby="later-help" aria-invalid={!!evidence && !validEvidence} data-testid="later-evidence" />
        <p id="later-help" class="footnote" class:neg-red={!!evidence && !validEvidence}>Od 8 do 300 znaków, np. numer pisma i data. Bez XML i danych poufnych.</p>
      </div>
    {:else}
      <p class="mt">InOut zapisze numer KSeF i UPO, oznaczy fakturę jako przyjętą i zablokuje jej edycję oraz ponowną wysyłkę. Nic nie wyśle do KSeF.</p>
    {/if}
  {/if}
  <div class="actions">
    <button class="btn" class:secondary={!stale} bind:this={closeButton} disabled={busy} onclick={() => dialog.close()} data-testid="cancel-upo">{stale ? "Zamknij i odśwież" : "Anuluj"}</button>
    {#if checked}
      <button class="btn" disabled={busy || !ready} onclick={confirm} data-testid="confirm-upo">{#if busy}<span class="spin" aria-hidden="true"></span>Zapisuję…{:else if later}Zapisz UPO i zamknij wysyłkę{:else}Potwierdź przyjęcie{/if}</button>
    {:else if !stale}
      <button class="btn" disabled={busy || missingTax} onclick={verify} data-testid="verify-upo">{#if busy}<span class="spin" aria-hidden="true"></span>Sprawdzam…{:else}Sprawdź UPO{/if}</button>
    {/if}
  </div>
</dialog>

<style>
  /* Leave room for both correction numbers and the KSeF session in the same review. */
  fieldset .actions { justify-content: flex-start; margin-top: 0; }
  fieldset label { cursor: pointer; min-height: 2.75rem; align-items: center; padding-inline-end: 1rem; }
  dialog.extended { max-width: 40rem; }
</style>
