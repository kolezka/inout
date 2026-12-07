<script lang="ts">
  import { onMount } from "svelte";
  import { get, post, setUnauthorizedHandler } from "./lib/api.ts";
  import { thisMonth, type Period } from "./lib/range.ts";
  import DateRangePicker from "./lib/DateRangePicker.svelte";
  import { parseHash, type Tab } from "./lib/route.ts";
  import ConfirmDialog from "./lib/ConfirmDialog.svelte";
  import Login from "./Login.svelte";
  import Home from "./features/home/Home.svelte";
  import Entries from "./features/ledger/Entries.svelte";
  import BankImport from "./features/bank/BankImport.svelte";
  import BankReview from "./features/bank/BankReview.svelte";
  import Invoices from "./features/invoices/Invoices.svelte";
  import Insights from "./features/insights/Insights.svelte";
  import Settings from "./features/shortcuts/Settings.svelte";
  import Assistant from "./features/assistant/Assistant.svelte";

  const TABS: { id: Tab; label: string; icon: string }[] = [
    { id: "home", label: "Pulpit", icon: "M12 3l9 8h-2.5v9h-5v-6h-3v6h-5v-9H3z" },
    { id: "entries", label: "Wpisy", icon: "M4 5h16v2H4zm0 6h16v2H4zm0 6h10v2H4z" },
    { id: "invoices", label: "Faktury", icon: "M6 2h8l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm7 1.5V8h4.5zM8 12h8v1.5H8zm0 3.5h8V17H8z" },
    { id: "insights", label: "Analiza", icon: "M12 2l2.2 6.3L20.5 10l-6.3 2.2L12 18.5l-2.2-6.3L3.5 10l6.3-1.7zM19 15l1 2.6 2.6 1-2.6 1L19 22l-1-2.4-2.6-1 2.6-1z" },
    { id: "settings", label: "Ustawienia", icon: "M10.3 2h3.4l.5 2.6 1.9.8 2.2-1.5 2.4 2.4-1.5 2.2.8 1.9 2.6.5v3.4l-2.6.5-.8 1.9 1.5 2.2-2.4 2.4-2.2-1.5-1.9.8-.5 2.6h-3.4l-.5-2.6-1.9-.8-2.2 1.5-2.4-2.4 1.5-2.2-.8-1.9L2 13.7v-3.4l2.6-.5.8-1.9-1.5-2.2 2.4-2.4 2.2 1.5 1.9-.8zM12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z" },
  ];

  let state = $state<"loading" | "anon" | "in">("loading");
  // The bank sends the browser to /bank/callback after consent; the query goes to the bank import screen.
  // Read once: the state is single-use, so reopening the import screen must not post it again.
  let bankCallback: string | null = location.pathname === "/bank/callback" ? location.search : null;
  if (bankCallback !== null) history.replaceState(null, "", "/#entries/import");
  const takeBankCallback = () => {
    const q = bankCallback;
    bankCallback = null;
    return q;
  };
  let route = $state(parseHash(location.hash));
  const RANGED: Tab[] = ["home", "entries", "invoices", "insights"];
  // The invoice list uses the range; an open invoice, the editor and a correction do not.
  const ranged = $derived(RANGED.includes(route.tab) && !(route.tab === "invoices" && route.parts.length && route.parts.join("/") !== "received") && !(route.tab === "entries" && route.parts.length));
  // One date range for Pulpit, Wpisy, Faktury and Analiza; one scope for Pulpit and Wpisy.
  let range = $state<Period>(thisMonth());
  let scope = $state<"" | "personal" | "business">("");

  /** Pushes a history entry, so the browser back button returns to the previous screen. */
  function go(hash: string) {
    if (location.hash === `#${hash}`) return;
    location.hash = hash;
  }

  onMount(() => {
    const onHash = () => {
      const next = parseHash(location.hash);
      if (next.tab !== route.tab || next.parts.join("/") !== route.parts.join("/")) window.scrollTo(0, 0);
      route = next;
    };
    window.addEventListener("hashchange", onHash);
    setUnauthorizedHandler(() => (state = "anon"));
    get("/auth/me").then(
      () => (state = "in"),
      () => (state = "anon"),
    );
    return () => window.removeEventListener("hashchange", onHash);
  });

  async function logout() {
    await post("/auth/logout").catch(() => {});
    state = "anon";
  }
</script>

<ConfirmDialog />
{#if state === "loading"}
  <p class="sec" style="padding:40px;text-align:center">Ładowanie…</p>
{:else if state === "anon"}
  <Login onSuccess={() => (state = "in")} />
{:else}
  <div class="shell">
    <nav class="sidebar" aria-label="Nawigacja">
      <div class="brand"><i aria-hidden="true"></i>InOut</div>
      {#each TABS as t}
        <button class:on={route.tab === t.id} aria-current={route.tab === t.id ? "page" : undefined} onclick={() => go(t.id)}>
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={t.icon} /></svg>{t.label}
        </button>
      {/each}
    </nav>
    <div>
      <header class="topbar" class:has-range={ranged}>
        <div class="crumb">{route.tab === "assistant" ? "Asystent AI" : TABS.find((t) => t.id === route.tab)?.label}</div>
        {#if ranged}<span class="drp-hint" aria-hidden="true">Okres</span><DateRangePicker bind:range />{/if}
        <button class="textbtn" onclick={logout}>Wyloguj</button>
      </header>
      <main>
        {#if route.tab === "home"}<Home {range} bind:scope {go} />
        {:else if route.tab === "entries" && route.parts[0] === "import"}<BankImport {go} {takeBankCallback} />
        {:else if route.tab === "entries" && route.parts[0] === "bank"}<div class="ph"><h1>Z banku</h1><button class="textbtn" onclick={() => go("entries")}>‹ Wpisy</button></div><div class="wrap"><BankReview {go} /></div>
        {:else if route.tab === "entries"}<Entries {range} bind:scope {go} filter={route.query.f ?? ""} />
        {:else if route.tab === "invoices"}<Invoices {range} parts={route.parts} filter={route.query.f ?? ""} {go} />
        {:else if route.tab === "insights"}<Insights {range} />
        {:else if route.tab === "assistant"}<Assistant {range} parts={route.parts} />
        {:else}<Settings parts={route.parts} {go} onLogout={logout} />{/if}
      </main>
    </div>
    <nav class="tabbar" aria-label="Nawigacja">
      {#each TABS as t}
        <button class="tab" class:on={route.tab === t.id} aria-current={route.tab === t.id ? "page" : undefined} onclick={() => go(t.id)}>
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={t.icon} /></svg>{t.label}
        </button>
      {/each}
    </nav>
  </div>
{/if}
