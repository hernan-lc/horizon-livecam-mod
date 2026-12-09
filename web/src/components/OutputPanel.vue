<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
const { outText } = useCockpitContext();
</script>

<template>
  <pre
    id="out"
    class="mt-4 scroll-mt-24 break-words whitespace-pre-wrap rounded-md border border-zinc-700 bg-zinc-900 p-4 font-mono text-sm text-zinc-100"
    >{{ outText }}</pre
  >
</template>
