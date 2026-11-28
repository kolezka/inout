<script lang="ts">
  import type { Tile } from "./icons.ts";
  let { tile }: { tile: Tile } = $props();
</script>

<span class="ico" style="background:{tile.color};color:{tile.ink ?? '#fff'}" aria-hidden="true">
  <svg viewBox="0 0 24 24" fill="currentColor"><path d={tile.path} /></svg>
</span>
