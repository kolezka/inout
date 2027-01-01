<script module lang="ts">
  import { ApiFailure, api, fxRateText, get } from "../../lib/api.ts";
  import { hasNpI } from "./editor-form.ts";

  export type FxReview = {
    id: string; number: string; version: number; xmlSha256: string;
    rate: string; originalNumber: string; originalRate: string; missingBuyerTax: boolean;
  };

  // A cancelled queue can still have prior attempts. Leave ambiguous cases out of this flow.
  function cancelledBeforeDispatch(delivery: any) {
    const history = delivery?.attempts;
    return delivery?.state === "queued" && delivery.cancelledAt && delivery.deliveryMethod === "automatic" && delivery.xmlSha256 &&
      delivery.sessionReference == null && delivery.invoiceReference == null && !delivery.ksefNumber && !delivery.upoAvailable && !delivery.upoSha256 &&
      !delivery.acceptedAt && delivery.statusCode == null && !delivery.statusDescription && !delivery.lastError && !delivery.operatorNote &&
      delivery.job?.state === "done" && delivery.job.attempts === 0 && !delivery.job.lastError && !delivery.job.sellerBlockedAt &&
      history?.length && history.length % 2 === 0 && history.every((a: any, i: number) =>
        a.kind === "operator" && a.outcome === (i === 0 ? "queued" : i % 2 ? "cancelled" : "requeued") && !Object.keys(a.detail ?? {}).length);
  }

  // The server rechecks the full chain, snapshots and frozen XML under lock.
  export async function reviewFx(inv: any, delivery: any): Promise<FxReview | null> {
    if (!inv.deletedAt || inv.origin !== "app" || inv.status !== "issued" || inv.kind !== "correction" || inv.currency !== "USD" ||
        !inv.correctedInvoiceId || !inv.fx?.rate || inv.ksef?.state !== "queued" || !inv.ksef.cancelled ||
        delivery?.environment !== inv.environment || !cancelledBeforeDispatch(delivery)) return null;
    const original = await get(`/invoicing/invoices/${inv.correctedInvoiceId}`);
    if (original.id !== inv.correctedInvoiceId || original.deletedAt || original.kind !== "vat" || original.status !== "issued" || original.origin !== "app" ||
        original.currency !== "USD" || original.environment !== inv.environment || original.ksef?.state !== "accepted" || !original.ksef.ksefNumber ||
        original.ksef.cancelled || !original.fx?.rate || original.fx.rate === inv.fx.rate || original.buyerId !== inv.buyerId ||
        original.sellerSnapshot?.nip !== inv.sellerSnapshot?.nip || original.language !== inv.language || original.saleKind !== inv.saleKind ||
        original.splitPayment !== inv.splitPayment || original.settlement?.amountDueMinor !== inv.totals?.before?.grossMinor) return null;
    // Issued buyer snapshots are flat. A changed address or tax ID is not a rate-only repair.
    const buyer = original.buyerSnapshot;
    if (!buyer || !inv.buyerSnapshot || Object.keys(buyer).length !== Object.keys(inv.buyerSnapshot).length ||
        Object.keys(buyer).some(key => buyer[key] !== inv.buyerSnapshot[key])) return null;
    return {
      id: inv.id, number: inv.number, version: inv.version, xmlSha256: delivery.xmlSha256,
      rate: inv.fx.rate, originalNumber: original.number, originalRate: original.fx.rate,
      missingBuyerTax: hasNpI(inv.lines, inv.beforeHasNpI) && inv.buyerAccountsForTax == null,
    };
  }
</script>

<script lang="ts">
  import { onMount, tick } from "svelte";

  let { review, onCancel, onRefresh }: { review: FxReview; onCancel: () => void; onRefresh: () => void } = $props();
  let dialog: HTMLDialogElement;
  let closeButton: HTMLButtonElement;
  let notSent = $state(false);
  let buyerAccountsForTax = $state<boolean | null>(null);
  let busy = $state(false);
  let error = $state("");
  const ready = $derived(notSent && (!review.missingBuyerTax || buyerAccountsForTax != null));

  onMount(() => dialog.showModal());

  async function repair() {
    if (!dialog.open || busy || error || !ready) return;
    const { id, version, xmlSha256, originalRate, missingBuyerTax } = review;
    busy = true;
    try {
      await api("POST", `/invoicing/invoices/${id}/repair-fx`, {
        version, xmlSha256, originalRate, notSent: true, ...(missingBuyerTax && { buyerAccountsForTax }),
      }, AbortSignal.timeout(30_000));
      onRefresh();
    } catch (e) {
      if (!dialog?.open) return onRefresh();
      if (e instanceof ApiFailure && (e.details as { field?: string } | undefined)?.field === "buyerAccountsForTax")
        error = "Nie można potwierdzić rozliczenia podatku na podstawie tej odpowiedzi i zapisanego XML. Sprawdź dokument przed kolejną próbą.";
      else if (e instanceof ApiFailure && e.status === 409)
        error = "Nie można poprawić kursu. Odśwież dane i sprawdź fakturę pierwotną, pozostałe korekty oraz status wysyłki.";
      else error = "Nie udało się potwierdzić zapisu. Odśwież korektę i sprawdź jej stan przed kolejną próbą.";
      busy = false;
      await tick();
      closeButton?.focus();
    }
  }
</script>

<dialog class="modal" bind:this={dialog} aria-labelledby="repair-title" aria-busy={busy}
  oncancel={(e) => { if (busy) e.preventDefault(); }} onclose={() => { if (!busy) error ? onRefresh() : onCancel(); }}>
  <h2 class="title3" id="repair-title">Przywróć korektę z kursem faktury pierwotnej</h2>
  <dl class="desc mt">
    <div><dt>Korekta</dt><dd>{review.number}</dd></div>
    <div><dt>Obecny kurs</dt><dd class="num">1 USD = {fxRateText(review.rate)} PLN</dd></div>
    <div><dt>Faktura pierwotna</dt><dd>{review.originalNumber}</dd></div>
    <div><dt>Nowy kurs</dt><dd class="num"><b>1 USD = {fxRateText(review.originalRate)} PLN</b></dd></div>
  </dl>
  <p class="alert warn mt">InOut poprawi kurs w dokumencie i XML oraz przywróci korektę. Wysyłka do KSeF pozostanie wstrzymana. Jeśli nie masz pewności, anuluj.</p>
  {#if review.missingBuyerTax}
    <fieldset class="mt" style="border:0;padding:0;min-width:0" disabled={busy || !!error}>
      <legend class="headline">Czy nabywca musi rozliczyć VAT lub podobny podatek od pozycji np I sprzed korekty lub po niej?</legend>
      <div class="actions">
        <label class="split"><input type="radio" name="repair-tax" required value={true} bind:group={buyerAccountsForTax} data-testid="repair-tax-yes" />Tak</label>
        <label class="split"><input type="radio" name="repair-tax" required value={false} bind:group={buyerAccountsForTax} data-testid="repair-tax-no" />Nie</label>
      </div>
    </fieldset>
  {/if}
  <label class="split mt" style="align-items:baseline;cursor:pointer">
    <input type="checkbox" required bind:checked={notSent} disabled={busy || !!error} data-testid="repair-not-sent" />
    Potwierdzam, że tej korekty nigdy nie wysłano do KSeF, także ręcznie.
  </label>
  {#if error}<p class="error mt" role="alert">{error}</p>{/if}
  <div class="actions">
    <button class="btn" class:secondary={!error} bind:this={closeButton} disabled={busy} onclick={() => dialog.close()} data-testid="repair-cancel">{error ? "Zamknij i odśwież" : "Anuluj"}</button>
    {#if !error}
      <button class="btn" disabled={busy || !ready} onclick={repair} data-testid="repair-confirm">{busy ? "Zapisuję…" : "Popraw kurs i przywróć"}</button>
    {/if}
  </div>
</dialog>

<style>
  fieldset .actions { justify-content: flex-start; margin-top: 0; }
  fieldset label { cursor: pointer; min-height: 2.75rem; align-items: center; padding-inline-end: 1rem; }
</style>
