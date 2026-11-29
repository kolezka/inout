<script lang="ts">
  import { get, post, del, money, parseMoney, localNow, warsawToIso, currentMonth, errorText } from "../../lib/api.ts";
  import InvoiceEditor from "./InvoiceEditor.svelte";
  import { MISC } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";
  import Chevron from "../../lib/Chevron.svelte";
  let { id, onBack, onEdit, onOpen }: { id: string; onBack: () => void; onEdit: (id: string) => void; onOpen: (id: string) => void } = $props();

  let inv = $state<any>(null);
  let ksef = $state<any>(null);
  let error = $state("");
  let busy = $state(false);
  let correcting = $state(false);
  let pay = $state<null | { mode: "new" | "link"; amount: string; when: string; txId: string; candidates: any[] }>(null);

  async function load() {
    error = "";
    try {
      inv = await get(`/invoicing/invoices/${id}`);
      ksef = inv.status === "issued" ? await get(`/invoicing/invoices/${id}/ksef`) : null;
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => {
    id;
    load();
  });

  async function act(f: () => Promise<unknown>) {
    busy = true;
    error = "";
    try {
      await f();
      await load();
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
    }
  }

  const issue = () => act(() => post(`/invoicing/invoices/${id}/issue`));
  const sendKsef = () => act(() => post(`/invoicing/invoices/${id}/ksef`));
  const removePayment = (pid: string) => {
    if (!confirm("Odłączyć tę płatność od faktury? Wpływ zostaje w Miesiącu, a należność wraca.")) return;
    act(() => del(`/invoicing/invoices/${id}/payments/${pid}`));
  };

  async function openPay(mode: "new" | "link") {
    const remaining = inv.settlement?.remainingMinor ?? 0;
    let candidates: any[] = [];
    if (mode === "link") {
      const months = [currentMonth(), inv.issueDate.slice(0, 7)];
      const lists = await Promise.all([...new Set(months)].map((m) => get(`/transactions?month=${m}`)));
      candidates = lists.flatMap((l) => l.transactions).filter((t: any) => t.direction === "income" && !t.voidedAt && t.amountMinor - (t.allocatedMinor ?? 0) > 0);
    }
    pay = { mode, amount: (remaining / 100).toFixed(2).replace(".", ","), when: localNow(), txId: "", candidates };
  }

  function submitPay(e: Event) {
    e.preventDefault();
    if (!pay) return;
    const p = pay;
    const amountMinor = parseMoney(p.amount);
    if (amountMinor == null || amountMinor <= 0) {
      error = "Podaj kwotę.";
      return;
    }
    act(async () => {
      if (p.mode === "new") await post(`/invoicing/invoices/${id}/payments`, { newTransaction: { amountMinor, occurredAt: warsawToIso(p.when), description: `Płatność ${inv.number}` } });
      else await post(`/invoicing/invoices/${id}/payments`, { transactionId: p.txId, amountMinor });
      pay = null;
    });
  }

  const KSEF_TEXT: Record<string, string> = {
    not_sent: "Nie wysłano",
    queued: "W kolejce do wysłania",
    submitted: "Wysłana, czekamy na KSeF",
    accepted: "Przyjęta przez KSeF",
    rejected: "Odrzucona przez KSeF",
    needs_reconciliation: "Wymaga sprawdzenia. Nie wysyłamy ponownie automatycznie.",
  };
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw" }).format(new Date());
  const overdue = $derived(!!inv && inv.status === "issued" && (inv.settlement?.remainingMinor ?? 0) > 0 && !!inv.dueDate && inv.dueDate < today);
  const SETTLE: Record<string, string> = { unpaid: "Nieopłacona", partially_paid: "Opłacona częściowo", paid: "Opłacona", nothing_due: "Brak należności" };
</script>

{#if correcting && inv}
  <InvoiceEditor correctionOf={inv} onDone={(cid) => { correcting = false; if (cid) onOpen(cid); }} />
{:else}
  <header class="navbar">
    <button class="textbtn" onclick={onBack}>‹ Faktury</button>
    <span class="headline ellip">{inv?.number ?? "Szkic"}</span>
    {#if inv?.status === "draft"}<button class="btn" disabled={busy} onclick={issue} data-testid="issue">Wystaw</button>
    {:else}<span></span>{/if}
  </header>
  <div class="wrap">
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if inv}
      <div class="tags" style="margin-bottom:16px">
        {#if inv.settlement}<span class="badge {inv.settlement.status === 'paid' ? 'b-green' : inv.settlement.status === 'partially_paid' ? 'b-blue' : 'b-orange'}" data-testid="settlement">{SETTLE[inv.settlement.status]}</span>
        {:else if inv.status === "draft"}<span class="badge b-gray">Szkic</span>{/if}
        {#if overdue}<span class="badge b-red">po terminie</span>{/if}
        {#if inv.environment === "test"}<span class="badge b-blue">TEST</span>{/if}
        {#if inv.kind === "correction"}<span class="badge b-orange">Korekta</span>{/if}
      </div>

      <div class="cols">
        <div>
          <section style="margin-top:0">
            <div class="group-h">Dane faktury</div>
            <dl class="desc">
              <div><dt>Nabywca</dt><dd>{inv.buyerName}</dd></div>
              <div><dt>Brutto</dt><dd class="num headline" data-testid="invoice-gross">{money(inv.totals?.grossMinor)}</dd></div>
              <div><dt>Netto</dt><dd class="num">{money(inv.totals?.netMinor)}</dd></div>
              <div><dt>VAT</dt><dd class="num">{money(inv.totals?.vatMinor)}</dd></div>
              <div><dt>Wystawiona</dt><dd class="num">{inv.issueDate}</dd></div>
              <div><dt>Termin płatności</dt><dd class="num">{inv.dueDate}</dd></div>
            </dl>
          </section>

          {#if inv.status === "draft"}
            <section>
              <div class="group-h">Szkic</div>
              <div class="group">
                <button class="row" onclick={() => onEdit(id)}><span class="grow link">Edytuj</span><Chevron /></button>
                <a class="row" style="text-decoration:none;color:inherit" href="/api/v1/invoicing/invoices/{id}/preview" target="_blank" rel="noopener"><span class="grow link">Podgląd</span><Chevron /></a>
                <a class="row" style="text-decoration:none;color:inherit" href="/api/v1/invoicing/invoices/{id}/pdf?inline=1" target="_blank" rel="noopener"><span class="grow link">Podgląd PDF</span><Chevron /></a>
              </div>
              <div class="group-f">Szkic nie jest jeszcze fakturą. Wystawienie nadaje numer i zamraża dokument. Nie zmienia salda.</div>
            </section>
          {/if}

          {#if ksef}
            <section>
              <div class="group-h">KSeF</div>
              <div class="group" data-testid="ksef">
                <div class="row"><Tile tile={MISC.ksef} /><span class="grow">Status</span><span class="sec">{KSEF_TEXT[ksef.state] ?? ksef.state}</span></div>
                {#if ksef.ksefNumber}<div class="row"><span class="grow">Numer KSeF</span><span class="footnote num ellip">{ksef.ksefNumber}</span></div>{/if}
                {#if ksef.statusDescription && ksef.state === "rejected"}<div class="row"><span class="grow footnote">{ksef.statusDescription}</span></div>{/if}
                {#if ksef.state === "not_sent"}<button class="row" disabled={busy} onclick={sendKsef} data-testid="send-ksef"><span class="grow link">Wyślij do KSeF</span><Chevron /></button>{/if}
                {#if ksef.state !== "not_sent" && ksef.state !== "accepted"}<button class="row" disabled={busy} onclick={load}><span class="grow link">Odśwież status</span><Chevron /></button>{/if}
                {#if ksef.upoAvailable}<a class="row" style="text-decoration:none;color:inherit" href="/api/v1/invoicing/invoices/{id}/ksef/upo" download><span class="grow link">Pobierz UPO</span><Chevron /></a>{/if}
              </div>
            </section>
          {/if}
        </div>

        <div>
          {#if inv.status !== "draft" && inv.settlement}
            <section>
              <div class="group-h">Płatności</div>
              <div class="group" data-testid="payments">
                {#each inv.payments as p}
                  <div class="row">
                    <Tile tile={MISC.paid} />
                    <span class="grow num">{money(p.amountMinor)}</span>
                    <button class="textbtn" style="color:var(--bad)" disabled={busy} onclick={() => removePayment(p.id)}>Odłącz</button>
                  </div>
                {:else}
                  <div class="row sec">Brak płatności.</div>
                {/each}
                <div class="row"><span class="grow sec">Pozostało</span><span class="num headline" data-testid="remaining">{money(inv.settlement.remainingMinor)}</span></div>
                {#if inv.settlement.remainingMinor > 0 && !pay}
                  <button class="row" onclick={() => openPay("new")} data-testid="pay-new"><span class="grow link">Dodaj płatność</span><Chevron /></button>
                  <button class="row" onclick={() => openPay("link")} data-testid="pay-link"><span class="grow link">Powiąż istniejący wpływ</span><Chevron /></button>
                {/if}
              </div>
              <div class="group-f">Dodanie płatności tworzy wpływ. Powiązanie istniejącego wpływu nie zwiększa przychodów drugi raz.</div>
              {#if pay}
                <form onsubmit={submitPay} style="margin-top:12px">
                  <div class="group">
                    {#if pay.mode === "link"}
                      <div class="row">
                        <label for="tx">Wpływ</label>
                        <select id="tx" bind:value={pay.txId} required data-testid="pay-tx">
                          <option value="">Wybierz…</option>
                          {#each pay.candidates as t}<option value={t.id}>{t.description || "Wpływ"} · {money(t.amountMinor - (t.allocatedMinor ?? 0))} wolne</option>{/each}
                        </select>
                      </div>
                    {:else}
                      <div class="row"><label for="pw">Kiedy</label><input id="pw" type="datetime-local" bind:value={pay.when} /></div>
                    {/if}
                    <div class="row"><label for="pa">Kwota</label><input id="pa" inputmode="decimal" bind:value={pay.amount} data-testid="pay-amount" /></div>
                  </div>
                  <div class="actions">
                    <button class="btn" type="submit" disabled={busy} data-testid="pay-save">Zapisz</button>
                    <button class="btn secondary" type="button" onclick={() => (pay = null)}>Anuluj</button>
                  </div>
                </form>
              {/if}
            </section>
          {/if}

          {#if inv.status !== "draft"}
            <section>
              <div class="group-h">Dokument</div>
              <div class="group">
                <a class="row" style="text-decoration:none;color:inherit" href="/api/v1/invoicing/invoices/{id}/pdf" download data-testid="download-pdf"><Tile tile={MISC.doc} /><span class="grow">Pobierz PDF</span><Chevron /></a>
                <a class="row" style="text-decoration:none;color:inherit" href="/api/v1/invoicing/invoices/{id}/document" download data-testid="download"><Tile tile={MISC.doc} /><span class="grow">Pobierz HTML</span><Chevron /></a>
                {#if inv.kind === "vat"}<button class="row" onclick={() => (correcting = true)}><Tile tile={MISC.correction} /><span class="grow">Wystaw korektę</span><Chevron /></button>{/if}
                {#each inv.corrections ?? [] as k}
                  <button class="row" onclick={() => onOpen(k.id)}><Tile tile={MISC.correction} /><span class="grow">{k.number ?? "Szkic korekty"}</span><span class="badge b-gray">{k.status === "draft" ? "Szkic" : "Wystawiona"}</span><Chevron /></button>
                {/each}
              </div>
            </section>
          {/if}
        </div>
      </div>
    {/if}
  </div>
{/if}
