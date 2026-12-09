<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";

const { stickySummary } = useCockpitContext();
</script>

<template>
  <div
    id="sticky-status"
    class="sticky top-0 z-20 flex items-center gap-2 border-t border-zinc-800 bg-zinc-900/80 px-3 py-1.5 text-xs"
  >
    <span
      class="shrink-0 rounded-full bg-emerald-950 px-1.5 py-px font-semibold text-emerald-300"
    >
      Last result
    </span>
    <span
      id="sticky-status-text"
      role="status"
      aria-live="polite"
      class="min-w-0 flex-1 truncate text-zinc-300"
      :title="stickySummary"
      >{{ stickySummary }}</span
    >
    <a
      href="#out"
      class="shrink-0 text-sky-300 underline decoration-sky-700 underline-offset-2 hover:text-sky-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
      title="Jump to the full output log at the bottom"
      aria-label="Jump to the full output log"
      >full output ↓</a
    >
  </div>
</template>
