<script setup lang="ts">
import { ICON_PATHS, type IconName } from "../lib/icons";

withDefaults(
  defineProps<{
    title: string;
    icon?: IconName;
    hint?: string;
  }>(),
  { hint: undefined, icon: undefined },
);
</script>

<template>
  <section class="border-b border-zinc-800 px-4 py-2.5 last:border-b-0">
    <div class="mb-2 flex items-center justify-between gap-2">
      <h2
        class="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold tracking-widest text-zinc-400 uppercase"
      >
        <svg
          v-if="icon"
          class="h-3.5 w-3.5 shrink-0 text-sky-400"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          <path v-for="(d, i) in ICON_PATHS[icon]" :key="i" :d="d" />
        </svg>
        <span class="truncate">{{ title }}</span>
      </h2>
      <slot name="actions" />
    </div>
    <p v-if="hint" class="mb-2 text-xs text-zinc-500">{{ hint }}</p>
    <slot />
  </section>
</template>
