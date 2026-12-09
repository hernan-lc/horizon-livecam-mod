<script setup lang="ts">
defineProps<{ title: string }>();
</script>

<template>
  <section class="rounded-lg border border-zinc-700 bg-zinc-900 p-4 shadow-sm">
    <h2 class="mt-0 mb-3 text-base font-semibold text-zinc-100">{{ title }}</h2>
    <slot />
  </section>
</template>
