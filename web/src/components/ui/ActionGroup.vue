<script setup lang="ts">
withDefaults(
  defineProps<{
    label?: string;
    compact?: boolean;
    end?: boolean;
  }>(),
  { label: undefined, compact: false, end: false },
);
</script>

<template>
  <div
    class="flex min-w-0 flex-wrap items-center"
    :class="[compact ? 'gap-1' : 'gap-1.5', end ? 'justify-end' : 'justify-start']"
    :role="label ? 'group' : undefined"
    :aria-label="label"
  >
    <slot />
  </div>
</template>
