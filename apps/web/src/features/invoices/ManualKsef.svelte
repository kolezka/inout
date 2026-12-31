<script module lang="ts">
  export type Receipt = { ksefNumber: string; environment: string; acceptedAt: string };
  export const environmentName = (env: string) => env === "prod" ? "produkcyjne" : env === "demo" ? "demonstracyjne" : "testowe";
  export const ORIGINAL_REQUIRED = "Do korekty potrzebny jest numer KSeF faktury pierwotnej. Jeśli wysłano ją ręcznie, otwórz ją i potwierdź wysyłkę za pomocą UPO.";
</script>

<script lang="ts">
  import { onMount, tick } from "svelte";
  import { ApiFailure, api } from "../../lib/api.ts";

  let { invoice, formatTime, onCancel, onRefresh }: {
    invoice: { id: string; number: string; environment: string; version: number };
    formatTime: (iso: string) => string;
    onCancel: () => void;
    onRefresh: (receipt?: Receipt) => void;
  } = $props();

  const TOO_LARGE = "Plik UPO jest za duży. Wybierz plik XML do 128 KiB.";
  let dialog: HTMLDialogElement;
  let input: HTMLInputElement;
  let review = $state<HTMLHeadingElement>();
  let closeButton: HTMLButtonElement;
  let busy = $state(false);
  let saving = $state(false);
  let stale = $state(false);
  let error = $state("");
  let checked = $state<{ body: { version: number; environment: string; upoXml: string }; receipt: Receipt } | null>(null);
  const path = $derived(`/invoicing/invoices/${invoice.id}/ksef/manual`);

  onMount(() => dialog.showModal());

  function failure(e: unknown) {
    if (e instanceof ApiFailure) {
      if (e.status === 409 && (e.details as { field?: string } | undefined)?.field === "ksefNumber") return "Ten numer KSeF jest już przypisany do innej faktury. Sprawdź UPO.";
      if (e.status === 409) stale = true;
      if (e.code === "ksef_original_not_accepted") return ORIGINAL_REQUIRED;
      if (e.code === "ksef_in_flight") return "Wysyłka do KSeF trwa lub wymaga sprawdzenia. Odśwież fakturę i sprawdź status wysyłki.";
      if (e.status === 413) return TOO_LARGE;
      if (e.status === 503) return "Nie można sprawdzić UPO. Brakuje zaufanego certyfikatu dla tego środowiska lub usługa weryfikacji jest niedostępna.";
      if (e.status === 409) return "Faktura lub jej status mogły się zmienić. Odśwież fakturę i sprawdź wysyłkę oraz wcześniejsze korekty.";
      if (e.status === 422) {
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
    if (busy || checked || stale) return;
    const file = input.files?.[0];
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
      const body = { version: invoice.version, environment: invoice.environment, upoXml };
      const receipt = await api<Receipt>("POST", `${path}/verify`, body, AbortSignal.timeout(30_000));
      if (!dialog?.open || input.files?.[0] !== file) return;
      if (!receipt.ksefNumber || receipt.environment !== body.environment || !Number.isFinite(Date.parse(receipt.acceptedAt))) return error = "Nie można potwierdzić danych z UPO. Sprawdź numer KSeF, datę i środowisko.";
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
    if (busy || !checked) return;
    const { body, receipt } = checked;
    saving = busy = true;
    try {
      const result = await api<{ state: string }>("POST", `${path}/confirm`, { ...body, ksefNumber: receipt.ksefNumber }, AbortSignal.timeout(30_000));
      if (result.state !== "accepted") throw new Error("Expected KSeF acceptance");
      onRefresh(receipt);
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

<dialog class="modal" bind:this={dialog} aria-labelledby="manual-title" aria-busy={busy} onclose={() => { if (!saving) stale ? onRefresh() : onCancel(); }} oncancel={(e) => { if (busy) e.preventDefault(); }}>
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
  {#if checked}
    <h3 class="headline subhead pos mt" tabindex="-1" bind:this={review}>UPO zweryfikowane. Sprawdź dane.</h3>
  {/if}
  <dl class="desc mt">
    <div><dt>Faktura</dt><dd><b>{invoice.number}</b></dd></div>
    <div><dt>Środowisko</dt><dd>{environmentName(checked?.receipt.environment ?? invoice.environment)}</dd></div>
    {#if checked}
      <div><dt>Numer KSeF</dt><dd class="num">{checked.receipt.ksefNumber}</dd></div>
      <div><dt>Przyjęto</dt><dd class="num">{formatTime(checked.receipt.acceptedAt)}</dd></div>
    {/if}
  </dl>
  {#if checked}
    <p class="mt">InOut zapisze numer KSeF i UPO, oznaczy fakturę jako przyjętą i zablokuje jej edycję oraz ponowną wysyłkę. Nic nie wyśle do KSeF.</p>
  {/if}
  <div class="actions">
    <button class="btn" class:secondary={!stale} bind:this={closeButton} disabled={busy} onclick={() => dialog.close()} data-testid="cancel-upo">{stale ? "Zamknij i odśwież" : "Anuluj"}</button>
    {#if checked}
      <button class="btn" disabled={busy} onclick={confirm} data-testid="confirm-upo">{#if busy}<span class="spin" aria-hidden="true"></span>Zapisuję…{:else}Potwierdź przyjęcie{/if}</button>
    {:else if !stale}
      <button class="btn" disabled={busy} onclick={verify} data-testid="verify-upo">{#if busy}<span class="spin" aria-hidden="true"></span>Sprawdzam…{:else}Sprawdź UPO{/if}</button>
    {/if}
  </div>
</dialog>
