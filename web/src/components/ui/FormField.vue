<script setup lang="ts">
withDefaults(
  defineProps<{
    label: string;
    forId?: string;
    hint?: string;
    inline?: boolean;
  }>(),
  { forId: undefined, hint: undefined, inline: false },
);
</script>

<template>
  <label
    class="min-w-0"
    :class="inline ? 'flex flex-wrap items-center gap-1.5 text-xs text-zinc-400' : 'block'"
    :for="forId"
    :title="hint"
  >
    <span
      class="font-semibold tracking-widest text-zinc-500 uppercase"
      :class="inline ? 'text-[10px]' : 'mb-1 block text-[10px]'"
    >
      {{ label }}
    </span>
    <slot />
  </label>
</template>
