<script lang="ts">
  import { checkPeriod } from "../../../../packages/domain/src/period.ts";
  import { PRESETS, daysLabel, rangeLabel, shiftPeriod, today, type Period } from "./range.ts";

  let { range = $bindable() }: { range: Period } = $props();

  const MONTHS = ["styczeń", "luty", "marzec", "kwiecień", "maj", "czerwiec", "lipiec", "sierpień", "wrzesień", "październik", "listopad", "grudzień"];
  const DOW = ["Pn", "Wt", "Śr", "Cz", "Pt", "So", "Nd"];

  let open = $state(false);
  let from = $state("");
  let to = $state("");
  // Month shown in the right-hand calendar, YYYY-MM.
  let view = $state("");
  let error = $state("");
  let root: HTMLDivElement | undefined = $state();
  let trigger: HTMLButtonElement | undefined = $state();

  const now = $derived(today());
  const nextDisabled = $derived(shiftPeriod(range, 1).from > now);
  const preset = $derived(PRESETS.find((p) => { const r = p.period(now); return r.from === range.from && r.to === range.to; })?.id ?? "");

  function show() {
    from = range.from;
    to = range.to;
    view = range.to.slice(0, 7);
    error = "";
    open = true;
  }
  function close(refocus = true) {
    open = false;
    if (refocus) trigger?.focus();
  }
  function set(p: Period) {
    range = p;
    close();
  }
  function apply() {
    const r = checkPeriod(from, to || from);
    if ("error" in r) {
      error = r.error === "reversed" ? "Koniec jest przed początkiem." : r.error === "too_long" ? "Najwyżej 2 lata." : "Podaj obie daty.";
      return;
    }
    set(r.period);
  }

  function shiftView(m: string, d: number): string {
    const [y, mo] = m.split("-").map(Number) as [number, number];
    const t = y * 12 + mo - 1 + d;
    return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
  }
  function month(m: string) {
    const [y, mo] = m.split("-").map(Number) as [number, number];
    const first = new Date(Date.UTC(y, mo - 1, 1));
    const len = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    return {
      key: m,
      title: `${MONTHS[mo - 1]!.charAt(0).toUpperCase()}${MONTHS[mo - 1]!.slice(1)} ${y}`,
      blanks: (first.getUTCDay() + 6) % 7,
      days: Array.from({ length: len }, (_, i) => ({ n: i + 1, date: `${m}-${String(i + 1).padStart(2, "0")}`, label: `${i + 1} ${MONTHS[mo - 1]}` })),
    };
  }
  const cals = $derived(open ? [month(shiftView(view, -1)), month(view)] : []);

  // First click picks the start, second the end; a second click before the start swaps them.
  function pick(date: string) {
    error = "";
    if (!from || to) {
      from = date;
      to = "";
    } else if (date < from) {
      to = from;
      from = date;
    } else {
      to = date;
    }
  }
  const inside = (d: string) => !!from && !!to && d >= from && d <= to;

  function onKey(e: KeyboardEvent) {
    if (open && e.key === "Escape") close();
  }
  function onDown(e: PointerEvent) {
    if (open && root && !root.contains(e.target as Node)) close(false);
  }
</script>

<svelte:window onkeydown={onKey} onpointerdown={onDown} />

<div class="drp" bind:this={root}>
  <div class="picker drp-trigger" role="group" aria-label="Zakres dat">
    <button aria-label="Poprzedni okres" onclick={() => (range = shiftPeriod(range, -1))}>‹</button>
    <button class="drp-btn" bind:this={trigger} aria-haspopup="dialog" aria-expanded={open} data-testid="range-label" onclick={() => (open ? close() : show())}>
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /></svg>
      <span>{rangeLabel(range)}</span><span class="drp-tag">{daysLabel(range)}</span>
    </button>
    <button aria-label="Następny okres" disabled={nextDisabled} onclick={() => (range = shiftPeriod(range, 1))}>›</button>
  </div>
  {#if open}
    <div class="drp-pop" role="dialog" aria-label="Wybierz zakres dat">
      <div class="drp-presets" role="listbox" aria-label="Szybki wybór">
        {#each PRESETS as p}
          <button role="option" aria-selected={preset === p.id} class:on={preset === p.id} onclick={() => set(p.period(now))}>{p.label}</button>
        {/each}
      </div>
      <div class="drp-main">
        <div class="drp-nav">
          <button aria-label="Poprzedni miesiąc" onclick={() => (view = shiftView(view, -1))}>‹</button>
          <span class="sec footnote">{from && !to ? "Teraz kliknij dzień końca" : "Kliknij dzień początku, potem dzień końca"}</span>
          <button aria-label="Następny miesiąc" disabled={view >= now.slice(0, 7)} onclick={() => (view = shiftView(view, 1))}>›</button>
        </div>
        <div class="cals">
          {#each cals as c, i (c.key)}
            <div class="cal" class:hide-phone={i === 0}>
              <div class="cal-h">{c.title}</div>
              <div class="cal-g" role="group" aria-label={c.title}>
                {#each DOW as d}<span class="dow" aria-hidden="true">{d}</span>{/each}
                {#each Array.from({ length: c.blanks }) as _}<span></span>{/each}
                {#each c.days as d (d.date)}
                  <button
                    class="day"
                    class:in={inside(d.date)}
                    class:start={d.date === from}
                    class:end={d.date === (to || from)}
                    class:today={d.date === now}
                    aria-label={d.label}
                    aria-pressed={d.date === from || d.date === to}
                    onclick={() => pick(d.date)}>{d.n}</button>
                {/each}
              </div>
            </div>
          {/each}
        </div>
        <div class="drp-f">
          <label class="fl">Od<input type="date" bind:value={from} max={to || undefined} data-testid="range-from" /></label>
          <label class="fl">Do<input type="date" bind:value={to} min={from || undefined} data-testid="range-to" /></label>
          <span class="grow"></span>
          <button class="btn secondary" onclick={() => close()}>Anuluj</button>
          <button class="btn" data-testid="range-apply" onclick={apply}>Zastosuj</button>
        </div>
        {#if error}<p class="error footnote" role="alert">{error}</p>{/if}
      </div>
    </div>
  {/if}
</div>
