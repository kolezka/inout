<script lang="ts">
  import { shiftMonth, monthLabel } from "./api.ts";
  let { month = $bindable() }: { month: string } = $props();
</script>

<div class="picker" role="group" aria-label="Miesiąc">
  <button aria-label="Poprzedni miesiąc" onclick={() => (month = shiftMonth(month, -1))}>‹</button>
  <span data-testid="month-label">{monthLabel(month)}</span>
  <button aria-label="Następny miesiąc" onclick={() => (month = shiftMonth(month, 1))}>›</button>
</div>
