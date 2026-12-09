<script setup lang="ts">
import { ICON_PATHS, type IconName } from "../../lib/icons";

withDefaults(
  defineProps<{
    title: string;
    description?: string;
    icon?: IconName;
    compact?: boolean;
  }>(),
  { description: undefined, icon: undefined, compact: false },
);
</script>

<template>
  <div
    class="flex min-w-0 flex-col items-center justify-center rounded-lg border border-dashed border-zinc-800 bg-zinc-950/60 text-center"
    :class="compact ? 'gap-1 px-3 py-2.5' : 'gap-2 px-4 py-6'"
  >
    <svg
      v-if="icon"
      class="shrink-0 text-zinc-700"
      :class="compact ? 'h-4 w-4' : 'h-8 w-8'"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path v-for="(d, i) in ICON_PATHS[icon]" :key="i" :d="d" />
    </svg>
    <p class="max-w-full truncate text-xs font-medium text-zinc-300" :title="title">{{ title }}</p>
    <p v-if="description" class="max-w-prose text-[11px] leading-snug text-zinc-500">{{ description }}</p>
    <slot />
  </div>
</template>
