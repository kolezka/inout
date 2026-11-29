<script lang="ts">
  type Scope = "" | "personal" | "business";
  let { scope = $bindable() }: { scope: Scope } = $props();
  const SCOPES: { id: Scope; label: string }[] = [
    { id: "", label: "Wszystko" },
    { id: "personal", label: "Prywatne" },
    { id: "business", label: "Firma" },
  ];
</script>

<div class="seg inline" role="group" aria-label="Zakres">
  {#each SCOPES as s}
    <button class:on={scope === s.id} aria-pressed={scope === s.id} onclick={() => (scope = s.id)}>{s.label}</button>
  {/each}
</div>
