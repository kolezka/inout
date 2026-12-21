<script lang="ts">
  import { onMount } from "svelte";
  import { get, put, errorText } from "../../lib/api.ts";
  import { formatInvoiceNumber, validateNumberFormat, type NumberingReset } from "../../../../../packages/domain/src/invoices.ts";

  type Series = { kind: "vat" | "correction"; code: string; format: string; reset: NumberingReset; period: string; nextNumber: number; preview: string | null; previewError: string | null };
  type Form = { format: string; reset: NumberingReset; next: string };

  let view = $state<{ today: string; series: Series[] } | null>(null);
  let forms = $state<Record<string, Form>>({});
  let error = $state("");
  let saved = $state("");

  const TITLE: Record<string, string> = { vat: "Faktury VAT", correction: "Faktury korygujące" };

  function fill(v: any) {
    view = v;
    forms = Object.fromEntries(v.series.map((s: Series) => [s.kind, { format: s.format, reset: s.reset, next: String(s.nextNumber) }]));
  }

  async function load() {
    try {
      fill(await get("/invoicing/numbering"));
    } catch (e) {
      error = errorText(e);
    }
  }
  onMount(load);

  const NO_FREE = "Wszystkie z 1000 kolejnych numerów są już zajęte. Ustaw wyższy następny numer albo inny format.";
  const MESSAGES: [RegExp, string][] = [
    [/required/, "Podaj format numeru."],
    [/at most/, "Format może mieć najwyżej 64 znaki."],
    [/Unclosed/, "Brakuje zamykającego nawiasu }."],
    [/Unknown token (\{.*\})/, "Nieznany znacznik $1."],
    [/not allowed/, "Dozwolone są tylko litery, cyfry, znaczniki i / _ - ."],
    [/exactly one/, "Format musi zawierać dokładnie jeden znacznik {NR}."],
    [/yearly series/, "Numeracja roczna wymaga {RRRR} lub {RR}."],
    [/monthly series/, "Numeracja miesięczna wymaga {MM} oraz {RRRR} lub {RR}."],
    [/No free number/, NO_FREE],
  ];
  function polish(m: string): string {
    for (const [re, pl] of MESSAGES) {
      const x = re.exec(m);
      if (x) return pl.replace("$1", x[1] ?? "");
    }
    return m;
  }

  // Same rules as the server, so the owner sees a problem before saving.
  function preview(f: Form): { ok: boolean; text: string } {
    if (!view) return { ok: false, text: "" };
    try {
      validateNumberFormat(f.format.trim(), f.reset);
      if (!/^\d{1,9}$/.test(f.next.trim()) || Number(f.next) < 1) return { ok: false, text: "Następny numer: liczba od 1." };
      return { ok: true, text: formatInvoiceNumber({ format: f.format.trim(), reset: f.reset }, view.today, Number(f.next)) };
    } catch (e) {
      return { ok: false, text: polish((e as Error).message) };
    }
  }

  async function save(e: Event, s: Series) {
    e.preventDefault();
    error = "";
    saved = "";
    const f = forms[s.kind]!;
    try {
      const body: Record<string, unknown> = { format: f.format.trim(), reset: f.reset };
      if (Number(f.next) !== s.nextNumber) body.nextNumber = Number(f.next);
      fill(await put(`/invoicing/numbering/${s.kind}`, body));
      saved = `Zapisano numerację: ${TITLE[s.kind]!.toLowerCase()}.`;
    } catch (err) {
      error = polish(errorText(err));
    }
  }
</script>

<section class="sset" id="s-numeracja">
  <h3 class="title3">Numeracja faktur</h3>
  <p class="footnote sec">Zmiana dotyczy tylko nowych faktur. Wystawione faktury zachowują swoje numery.</p>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if saved}<p class="notice" role="status" style="margin-bottom:12px">{saved}</p>{/if}
  {#if view}
    {#each view.series as s (s.kind)}
      {@const f = forms[s.kind]!}
      {@const p = preview(f)}
      <form class="card sform mt" onsubmit={(e) => save(e, s)} data-testid="numbering-{s.kind}">
        <div class="sgrid">
          <p class="sf full headline">{TITLE[s.kind]}</p>
          {#if s.previewError}<p class="sf full footnote" style="color:var(--bad)" role="alert" data-testid="numbering-error-{s.kind}">{NO_FREE}</p>{/if}
          <div class="sf full">
            <label for="nf-{s.kind}">Format numeru</label>
            <input id="nf-{s.kind}" bind:value={f.format} maxlength="64" autocapitalize="characters" spellcheck="false" data-testid="numbering-format-{s.kind}" />
            <span class="footnote sec">{"{NR}"} numer, {"{NR:3}"} numer z zerami do 3 cyfr, {"{RRRR}"} rok, {"{RR}"} rok dwucyfrowo, {"{MM}"} miesiąc. Poza tym litery, cyfry i / _ - .</span>
          </div>
          <div class="sf">
            <label for="nr-{s.kind}">Numeracja od nowa</label>
            <select id="nr-{s.kind}" bind:value={f.reset} data-testid="numbering-reset-{s.kind}">
              <option value="yearly">Rocznie</option>
              <option value="monthly">Miesięcznie</option>
              <option value="never">Nigdy</option>
            </select>
          </div>
          <div class="sf">
            <label for="nn-{s.kind}">Następny numer</label>
            <input id="nn-{s.kind}" inputmode="numeric" bind:value={f.next} data-testid="numbering-next-{s.kind}" />
          </div>
        </div>
        <div class="sform-f">
          <span class="footnote {p.ok ? 'sec' : ''}" style={p.ok ? "" : "color:var(--bad)"} role="status" data-testid="numbering-preview-{s.kind}">
            {p.ok ? `Następna faktura: ${p.text}` : p.text}
          </span>
          <button class="btn" type="submit" disabled={!p.ok} data-testid="numbering-save-{s.kind}">Zapisz</button>
        </div>
      </form>
    {/each}
  {/if}
</section>
