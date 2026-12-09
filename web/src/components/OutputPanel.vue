<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";

const { outText } = useCockpitContext();
</script>

<template>
  <details class="shrink-0 border-t border-zinc-800 bg-zinc-950">
    <summary
      class="cursor-pointer px-3 py-1.5 text-[11px] font-semibold tracking-widest text-zinc-500 uppercase hover:text-zinc-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
      title="Full log of the last server responses and actions (the header shows a one-line summary)"
    >
      Full output
    </summary>
    <pre
      id="out"
      class="max-h-36 overflow-y-auto scroll-mt-24 border-t border-zinc-900 px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap text-zinc-300"
      >{{ outText }}</pre
    >
  </details>
</template>
