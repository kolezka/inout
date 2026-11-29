<script lang="ts">
  import { onMount } from "svelte";
  import { get, post, put, del, money, errorText } from "../../lib/api.ts";
  import { ask } from "../../lib/confirm.ts";
  let { id, correctionOf, onDone }: { id?: string; correctionOf?: any; onDone: (id?: string) => void } = $props();

  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw" }).format(new Date());
  const plus14 = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw" }).format(new Date(Date.now() + 14 * 864e5));
  const RATES = ["23", "8", "5", "0", "zw"];

  let buyers = $state<any[]>([]);
  let seller = $state<any>(null);
  let d = $state<any>({ buyerId: "", issueDate: today, saleDate: today, dueDate: plus14, paymentMethod: "transfer", notes: "", correctionReason: "", lines: [{ name: "", unit: "szt.", quantity: "1", unitNetPrice: "", vatRate: "23" }] });
  let version = $state(0);
  let preview = $state<any>(null);
  let error = $state("");
  let busy = $state(false);
  let templates = $state<any[]>([]);
  let newBuyer = $state<{ name: string; nip: string; addressLine1: string } | null>(null);

  onMount(async () => {
    try {
      const [b, s, t] = await Promise.all([get("/invoicing/buyers"), get("/invoicing/seller"), get("/invoicing/templates")]);
      buyers = b.buyers;
      templates = t.templates.filter((x: any) => !x.builtin);
      seller = s.seller;
      if (id) {
        const inv = await get(`/invoicing/invoices/${id}`);
        version = inv.version;
        d = { buyerId: inv.buyerId, issueDate: inv.issueDate, saleDate: inv.saleDate, dueDate: inv.dueDate, paymentMethod: inv.paymentMethod, notes: inv.notes ?? "", correctionReason: inv.correctionReason ?? "", lines: inv.lines.map((l: any) => ({ ...l })), templateId: inv.templateId ?? "" };
      } else if (correctionOf) {
        d = { ...d, buyerId: correctionOf.buyerId, saleDate: correctionOf.saleDate, lines: correctionOf.lines.map((l: any) => ({ name: l.name, unit: l.unit, quantity: l.quantity, unitNetPrice: l.unitNetPrice, vatRate: l.vatRate })) };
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
      const b = { ...newBuyer!, ...(await post("/invoicing/buyers", newBuyer)) };
      buyers = [...buyers, b];
      d.buyerId = b.id;
      newBuyer = null;
    } catch (e) {
      error = errorText(e);
    }
  }

  async function save(e: Event) {
    e.preventDefault();
    busy = true;
    error = "";
    try {
      if (id) {
        await put(`/invoicing/invoices/${id}`, { ...d, version });
        onDone(id);
      } else if (correctionOf) {
        const r = await post(`/invoicing/invoices/${correctionOf.id}/corrections`, d);
        onDone(r.id);
      } else {
        const r = await post("/invoicing/invoices", d);
        onDone(r.id);
      }
    } catch (err) {
      error = errorText(err);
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
    <h1>{correctionOf ? `Korekta ${correctionOf.number}` : id ? "Edytuj szkic" : "Nowa faktura"}</h1>
    <button type="button" class="btn secondary" onclick={() => onDone(correctionOf ? correctionOf.id : id)} data-testid="cancel-invoice">Anuluj</button>
    <button type="submit" class="btn" disabled={busy} data-testid="save-invoice">Zapisz szkic</button>
  </div>
  <div class="wrap">
    {#if !seller}<p class="notice" style="margin-top:12px">Uzupełnij dane sprzedawcy w Ustawieniach, zanim wystawisz fakturę.</p>{/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <section>
      <div class="group-h">Nabywca</div>
      <div class="group">
        <div class="row">
          <label for="buyer">Nabywca</label>
          <select id="buyer" bind:value={d.buyerId} data-testid="buyer">
            <option value="">Wybierz…</option>
            {#each buyers as b}<option value={b.id}>{b.name}</option>{/each}
          </select>
        </div>
        {#if newBuyer}
          <div class="row"><label for="bn">Nazwa</label><input id="bn" bind:value={newBuyer.name} data-testid="buyer-name" /></div>
          <div class="row"><label for="bnip">NIP</label><input id="bnip" inputmode="numeric" bind:value={newBuyer.nip} data-testid="buyer-nip" /></div>
          <div class="row"><label for="ba">Adres</label><input id="ba" bind:value={newBuyer.addressLine1} data-testid="buyer-address" /></div>
          <button type="button" class="row textbtn" onclick={addBuyer} data-testid="buyer-add">Dodaj nabywcę</button>
        {:else}
          <button type="button" class="row textbtn" onclick={() => (newBuyer = { name: "", nip: "", addressLine1: "" })}>Nowy nabywca…</button>
        {/if}
      </div>
    </section>
    <section>
      <div class="group-h">Daty</div>
      <div class="group">
        <div class="row"><label for="id">Wystawienia</label><input id="id" type="date" bind:value={d.issueDate} /></div>
        <div class="row"><label for="sd">Sprzedaży</label><input id="sd" type="date" bind:value={d.saleDate} /></div>
        <div class="row"><label for="dd">Termin płatności</label><input id="dd" type="date" bind:value={d.dueDate} /></div>
        {#if templates.length}
          <div class="row">
            <label for="tpl">Szablon</label>
            <select id="tpl" bind:value={d.templateId} data-testid="invoice-template">
              <option value="">Domyślny</option>
              {#each templates as t}<option value={t.id}>{t.name}</option>{/each}
            </select>
          </div>
        {/if}
      </div>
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
            <select id="v{i}" bind:value={l.vatRate}>{#each RATES as r}<option value={r}>{r === "zw" ? "zw." : `${r}%`}</option>{/each}</select>
          </div>
          {#if d.lines.length > 1}<button type="button" class="row textbtn" style="color:var(--bad)" onclick={() => d.lines.splice(i, 1)}>Usuń pozycję</button>{/if}
        </div>
      </section>
    {/each}
    <button type="button" class="btn secondary block dashed" style="margin-top:16px" onclick={() => d.lines.push({ name: "", unit: "szt.", quantity: "1", unitNetPrice: "", vatRate: "23" })}>Dodaj pozycję</button>
    <section>
      <div class="group-h">Podsumowanie (liczone przez serwer)</div>
      <div class="group" data-testid="preview">
        {#if preview}
          <div class="row"><span class="grow">Netto</span><span class="num">{money(preview.totals.netMinor)}</span></div>
          <div class="row"><span class="grow">VAT</span><span class="num">{money(preview.totals.vatMinor)}</span></div>
          <div class="row headline"><span class="grow">Brutto</span><span class="num" data-testid="gross">{money(preview.totals.grossMinor)}</span></div>
        {:else}
          <div class="row sec">Uzupełnij pozycje, aby zobaczyć sumy.</div>
        {/if}
      </div>
    </section>
    {#if id}<button type="button" class="btn danger block" style="margin-top:24px" onclick={remove}>Usuń szkic</button>{/if}
  </div>
</form>
