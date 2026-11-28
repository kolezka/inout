<script lang="ts">
  import { post, errorText } from "./lib/api.ts";
  let { onSuccess }: { onSuccess: () => void } = $props();
  let username = $state("");
  let password = $state("");
  let error = $state("");
  let busy = $state(false);

  async function submit(e: Event) {
    e.preventDefault();
    busy = true;
    error = "";
    try {
      await post("/auth/login", { username, password });
      password = "";
      onSuccess();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class="wrap" style="max-width:420px;padding-top:12vh">
  <h1 class="large-title">InOut</h1>
  <p class="sec subhead" style="margin:4px 0 24px">Prywatne finanse i faktury</p>
  <form onsubmit={submit}>
    <div class="group">
      <div class="row"><label for="u">Login</label><input id="u" name="username" autocomplete="username" bind:value={username} required /></div>
      <div class="row"><label for="p">Hasło</label><input id="p" name="password" type="password" autocomplete="current-password" bind:value={password} required /></div>
    </div>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <button class="btn block" style="margin-top:20px" disabled={busy} type="submit">{busy ? "Logowanie…" : "Zaloguj"}</button>
  </form>
</div>
