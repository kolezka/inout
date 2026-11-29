<script lang="ts">
  import { onMount } from "svelte";
  import { get, post, setUnauthorizedHandler } from "./lib/api.ts";
  import Login from "./Login.svelte";
  import Month from "./features/ledger/Month.svelte";
  import Invoices from "./features/invoices/Invoices.svelte";
  import Insights from "./features/insights/Insights.svelte";
  import Settings from "./features/shortcuts/Settings.svelte";

  type Tab = "month" | "invoices" | "insights" | "settings";
  const TABS: { id: Tab; label: string; icon: string }[] = [
    { id: "month", label: "Miesiąc", icon: "M4 13h3v7H4zm6.5-5h3v12h-3zM17 4h3v16h-3z" },
    { id: "invoices", label: "Faktury", icon: "M6 2h8l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm7 1.5V8h4.5zM8 12h8v1.5H8zm0 3.5h8V17H8z" },
    { id: "insights", label: "Analiza", icon: "M12 2l2.2 6.3L20.5 10l-6.3 2.2L12 18.5l-2.2-6.3L3.5 10l6.3-1.7zM19 15l1 2.6 2.6 1-2.6 1L19 22l-1-2.4-2.6-1 2.6-1z" },
    { id: "settings", label: "Ustawienia", icon: "M10.3 2h3.4l.5 2.6 1.9.8 2.2-1.5 2.4 2.4-1.5 2.2.8 1.9 2.6.5v3.4l-2.6.5-.8 1.9 1.5 2.2-2.4 2.4-2.2-1.5-1.9.8-.5 2.6h-3.4l-.5-2.6-1.9-.8-2.2 1.5-2.4-2.4 1.5-2.2-.8-1.9L2 13.7v-3.4l2.6-.5.8-1.9-1.5-2.2 2.4-2.4 2.2 1.5 1.9-.8zM12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z" },
  ];

  let state = $state<"loading" | "anon" | "in">("loading");
  let tab = $state<Tab>(((location.hash.slice(1) as Tab) || "month"));

  function go(t: Tab) {
    tab = t;
    history.replaceState(null, "", `#${t}`);
    window.scrollTo(0, 0);
  }

  onMount(async () => {
    setUnauthorizedHandler(() => (state = "anon"));
    try {
      await get("/auth/me");
      state = "in";
    } catch {
      state = "anon";
    }
  });

  async function logout() {
    await post("/auth/logout").catch(() => {});
    state = "anon";
  }
</script>

{#if state === "loading"}
  <p class="sec" style="padding:40px;text-align:center">Ładowanie…</p>
{:else if state === "anon"}
  <Login onSuccess={() => (state = "in")} />
{:else}
  <div class="shell">
    <nav class="sidebar" aria-label="Nawigacja">
      <div class="brand"><i aria-hidden="true"></i>InOut</div>
      {#each TABS as t}
        <button class:on={tab === t.id} aria-current={tab === t.id ? "page" : undefined} onclick={() => go(t.id)}>
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={t.icon} /></svg>{t.label}
        </button>
      {/each}
    </nav>
    <div>
    <header class="topbar">
      <div class="crumb">InOut / <b>{TABS.find((t) => t.id === tab)?.label}</b></div>
      <button class="textbtn" onclick={logout}>Wyloguj</button>
    </header>
    <main>
      {#if tab === "month"}<Month onNavigate={go} />
      {:else if tab === "invoices"}<Invoices />
      {:else if tab === "insights"}<Insights />
      {:else}<Settings onLogout={logout} />{/if}
    </main>
    </div>
    <nav class="tabbar" aria-label="Nawigacja">
      {#each TABS as t}
        <button class="tab" class:on={tab === t.id} aria-current={tab === t.id ? "page" : undefined} onclick={() => go(t.id)}>
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={t.icon} /></svg>{t.label}
        </button>
      {/each}
    </nav>
  </div>
{/if}
