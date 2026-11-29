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

<div class="login">
  <div class="login-brand"><i aria-hidden="true"></i><h1 class="large-title">InOut</h1></div>
  <p class="sec" style="text-align:center;margin:8px 0 24px">Prywatne finanse i faktury</p>
  <form class="login-card" onsubmit={submit}>
    {#if error}<p class="error" role="alert" style="margin:0 0 16px">{error}</p>{/if}
    <div class="field"><label for="u">Login</label><input id="u" name="username" autocomplete="username" bind:value={username} required /></div>
    <div class="field"><label for="p">Hasło</label><input id="p" name="password" type="password" autocomplete="current-password" bind:value={password} required /></div>
    <button class="btn block" style="min-height:40px;font-size:16px;margin-top:8px" disabled={busy} type="submit">{busy ? "Logowanie…" : "Zaloguj"}</button>
  </form>
</div>
