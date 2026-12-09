<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
const { stickySummary } = useCockpitContext();
</script>

<template>
  <div
    id="sticky-status"
    class="sticky top-0 z-20 mb-4 flex items-start justify-between gap-3 rounded-md border border-green-800 bg-green-950 px-3 py-2 text-sm"
  >
    <span class="min-w-0">
      <strong>Last result:</strong>
      <span id="sticky-status-text" role="status" aria-live="polite" class="wrap-anywhere">{{
        stickySummary
      }}</span>
    </span>
    <a href="#out" class="shrink-0 text-green-300 underline">full output ↓</a>
  </div>
</template>
