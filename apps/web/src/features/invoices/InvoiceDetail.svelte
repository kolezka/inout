<script lang="ts">
  import { get, post, del, money, parseMoney, localNow, warsawToIso, currentMonth, errorText } from "../../lib/api.ts";
  import InvoiceEditor from "./InvoiceEditor.svelte";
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
      ksef = inv.status === "issued" && inv.kind === "vat" ? await get(`/invoicing/invoices/${id}/ksef`) : null;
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
  const removePayment = (pid: string) => act(() => del(`/invoicing/invoices/${id}/payments/${pid}`));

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
  const SETTLE: Record<string, string> = { unpaid: "Nieopłacona", partially_paid: "Opłacona częściowo", paid: "Opłacona", nothing_due: "Brak należności" };
</script>

{#if correcting && inv}
  <InvoiceEditor correctionOf={inv} onDone={(cid) => { correcting = false; if (cid) onOpen(cid); }} />
{:else}
  <div class="navbar">
    <button class="textbtn" onclick={onBack}>‹ Faktury</button>
    <span class="headline ellip">{inv?.number ?? "Szkic"}</span>
    <span style="width:60px"></span>
  </div>
  <div class="wrap">
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if inv}
      <div class="hero">
        <div class="sec subhead">{inv.buyerName}{inv.environment === "test" ? " · TEST" : ""}</div>
        <div class="amt num" data-testid="invoice-gross">{money(inv.totals?.grossMinor)}</div>
        {#if inv.settlement}<span class="badge {inv.settlement.status === 'paid' ? 'b-green' : 'b-orange'}" data-testid="settlement">{SETTLE[inv.settlement.status]}</span>{/if}
      </div>

      <div class="group">
        <div class="row"><span class="grow">Netto</span><span class="num">{money(inv.totals?.netMinor)}</span></div>
        <div class="row"><span class="grow">VAT</span><span class="num">{money(inv.totals?.vatMinor)}</span></div>
        <div class="row"><span class="grow">Wystawiona</span><span>{inv.issueDate}</span></div>
        <div class="row"><span class="grow">Termin płatności</span><span>{inv.dueDate}</span></div>
      </div>

      {#if inv.status === "draft"}
        <p class="group-f">Szkic nie jest jeszcze fakturą. Wystawienie nadaje numer i zamraża dokument. Nie zmienia salda.</p>
        <div class="actions">
          <button class="btn" disabled={busy} onclick={issue} data-testid="issue">Wystaw</button>
          <button class="btn secondary" onclick={() => onEdit(id)}>Edytuj</button>
          <a class="btn secondary" style="display:inline-grid;place-items:center;text-decoration:none" href="/api/v1/invoicing/invoices/{id}/preview" target="_blank" rel="noopener">Podgląd</a>
        </div>
      {:else}
        {#if inv.settlement}
          <section>
            <div class="group-h">Płatności</div>
            <div class="group" data-testid="payments">
              {#each inv.payments as p}
                <div class="row">
                  <span class="grow num">{money(p.amountMinor)}</span>
                  <button class="textbtn" style="color:var(--red)" disabled={busy} onclick={() => removePayment(p.id)}>Odłącz</button>
                </div>
              {:else}
                <div class="row sec">Brak płatności.</div>
              {/each}
              <div class="row"><span class="grow sec">Pozostało</span><span class="num headline" data-testid="remaining">{money(inv.settlement.remainingMinor)}</span></div>
            </div>
            <p class="group-f">Dodanie płatności tworzy wpływ. Powiązanie istniejącego wpływu nie zwiększa przychodów drugi raz.</p>
            {#if inv.settlement.remainingMinor > 0 && !pay}
              <div class="actions">
                <button class="btn" onclick={() => openPay("new")} data-testid="pay-new">Dodaj płatność</button>
                <button class="btn secondary" onclick={() => openPay("link")} data-testid="pay-link">Powiąż istniejący wpływ</button>
              </div>
            {/if}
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

        {#if ksef}
          <section>
            <div class="group-h">KSeF</div>
            <div class="group" data-testid="ksef">
              <div class="row"><span class="grow">Status</span><span>{KSEF_TEXT[ksef.state] ?? ksef.state}</span></div>
              {#if ksef.ksefNumber}<div class="row"><span class="grow">Numer KSeF</span><span class="footnote num">{ksef.ksefNumber}</span></div>{/if}
              {#if ksef.statusDescription && ksef.state === "rejected"}<div class="row"><span class="grow footnote">{ksef.statusDescription}</span></div>{/if}
            </div>
            <div class="actions">
              {#if ksef.state === "not_sent"}<button class="btn" disabled={busy} onclick={sendKsef} data-testid="send-ksef">Wyślij do KSeF</button>{/if}
              {#if ksef.state !== "not_sent" && ksef.state !== "accepted"}<button class="btn secondary" disabled={busy} onclick={load}>Odśwież</button>{/if}
              {#if ksef.upoAvailable}<a class="btn secondary" style="display:inline-grid;place-items:center;text-decoration:none" href="/api/v1/invoicing/invoices/{id}/ksef/upo" download>Pobierz UPO</a>{/if}
            </div>
          </section>
        {/if}

        <div class="actions" style="margin-top:24px">
          <a class="btn secondary" style="display:inline-grid;place-items:center;text-decoration:none" href="/api/v1/invoicing/invoices/{id}/document" download data-testid="download">Pobierz dokument</a>
          {#if inv.kind === "vat"}<button class="btn secondary" onclick={() => (correcting = true)}>Wystaw korektę</button>{/if}
        </div>
        {#if inv.corrections?.length}
          <section>
            <div class="group-h">Korekty</div>
            <div class="group">
              {#each inv.corrections as k}
                <button class="row" onclick={() => onOpen(k.id)}><span class="grow">{k.number ?? "Szkic korekty"}</span><span class="badge b-gray">{k.status === "draft" ? "Szkic" : "Wystawiona"}</span></button>
              {/each}
            </div>
          </section>
        {/if}
      {/if}
    {/if}
  </div>
{/if}
