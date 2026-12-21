<script lang="ts">
  import { onMount } from "svelte";
  import { get, post, errorText } from "../../lib/api.ts";
  import { MISC } from "../../lib/icons.ts";
  import Tile from "../../lib/Tile.svelte";
  import { ask } from "../../lib/confirm.ts";

  let agents = $state<any[]>([]);
  let endpoint = $state("");
  let label = $state("Claude");
  let shown = $state<{ label: string; token: string } | null>(null);
  let error = $state("");

  async function load() {
    try {
      const r = await get("/agents");
      agents = r.agents;
      endpoint = r.endpoint;
    } catch (e) {
      error = errorText(e);
    }
  }
  onMount(load);

  async function run(f: () => Promise<unknown>) {
    error = "";
    try {
      await f();
      await load();
    } catch (e) {
      error = errorText(e);
    }
  }

  const add = () =>
    run(async () => {
      const r = await post("/agents", { label });
      shown = { label: r.agent.label, token: r.token };
    });
  const revoke = async (a: any) => {
    if (!(await ask({ title: `Odwołać „${a.label}”?`, body: "Agent straci dostęp od razu. Tego nie można cofnąć.", ok: "Odwołaj", danger: true }))) return;
    run(() => post(`/agents/${a.id}/revoke`));
  };

  const cli = (t: string) => `claude mcp add --transport http inout ${endpoint} --header "Authorization: Bearer ${t}"`;
  const json = (t: string) => JSON.stringify({ mcpServers: { inout: { type: "http", url: endpoint, headers: { Authorization: `Bearer ${t}` } } } }, null, 2);
  const lastUsed = (a: any) => (a.lastUsedAt ? `użyty ${new Date(a.lastUsedAt).toLocaleString("pl-PL", { dateStyle: "short", timeStyle: "short" })}` : "jeszcze nieużyty");
</script>

<section class="sset" id="s-agenci">
  <h3 class="title3">Agenci AI</h3>
  <p class="footnote sec">Agenci AI (np. Claude Code) łączą się z InOut przez MCP i mogą tylko czytać: wpisy, podsumowania, faktury wystawione i otrzymane. Widzą też opisy i kontrahentów, a dane trafiają do modelu, którego używa agent.</p>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if shown}
    <div class="notice" data-testid="agent-token" style="margin-bottom:8px">
      <p class="headline">Token dla „{shown.label}”</p>
      <p class="footnote sec" style="margin:4px 0 8px">Pokazujemy go tylko raz.</p>
      <p class="token">{shown.token}</p>
      <button class="textbtn" onclick={() => navigator.clipboard?.writeText(shown!.token)}>Kopiuj token</button>
      <p class="footnote sec" style="margin:8px 0 4px">Claude Code:</p>
      <p class="token">{cli(shown.token)}</p>
      <button class="textbtn" onclick={() => navigator.clipboard?.writeText(cli(shown!.token))}>Kopiuj polecenie</button>
      <p class="footnote sec" style="margin:8px 0 4px">Inny klient MCP (konfiguracja JSON):</p>
      <pre class="token" style="display:block;white-space:pre-wrap;margin:0">{json(shown.token)}</pre>
      <button class="textbtn" onclick={() => navigator.clipboard?.writeText(json(shown!.token))}>Kopiuj JSON</button>
      <button class="textbtn" onclick={() => (shown = null)}>Gotowe</button>
    </div>
  {/if}
  <div class="group">
    {#each agents as a (a.id)}
      <div class="row" data-testid="agent-row">
        <Tile tile={MISC.lock} />
        <span class="grow ellip">{a.label}<span class="footnote sec" style="display:block">{a.revokedAt ? "Odwołany" : `Token …${a.hint}, ${lastUsed(a)}`}</span></span>
        {#if !a.revokedAt}<button class="textbtn" style="color:var(--bad)" onclick={() => revoke(a)}>Odwołaj</button>{/if}
      </div>
    {/each}
    <div class="row"><label for="al">Nazwa</label><input id="al" bind:value={label} maxlength="60" /></div>
    <button class="row" onclick={add} data-testid="add-agent"><span class="grow link">Dodaj agenta</span></button>
  </div>
  <div class="group mt">
    <div class="row"><span class="grow ellip">Adres MCP<span class="footnote sec" style="display:block">{endpoint}</span></span><button class="textbtn" onclick={() => navigator.clipboard?.writeText(endpoint)}>Kopiuj</button></div>
  </div>
</section>
