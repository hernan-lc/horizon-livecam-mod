<script setup lang="ts">
import { computed } from "vue";
import { ICON_PATHS, type IconName } from "../../lib/icons";

const props = withDefaults(
  defineProps<{
    label: string;
    tone?: "ok" | "warn" | "muted" | "info";
    title?: string;
    icon?: IconName;
    dot?: boolean;
  }>(),
  { tone: "muted", title: undefined, icon: undefined, dot: true },
);

const toneClass = computed(() => {
  switch (props.tone) {
    case "ok":
      return "border-emerald-800 bg-emerald-950 text-emerald-300";
    case "warn":
      return "border-amber-800 bg-amber-950 text-amber-300";
    case "info":
      return "border-sky-800 bg-sky-950 text-sky-300";
    default:
      return "border-zinc-700 bg-zinc-900 text-zinc-400";
  }
});
const dotClass = computed(() => {
  switch (props.tone) {
    case "ok":
      return "bg-emerald-400";
    case "warn":
      return "bg-amber-400";
    case "info":
      return "bg-sky-400";
    default:
      return "bg-zinc-500";
  }
});
</script>

<template>
  <span
    class="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border px-2 py-1 text-[11px] leading-none font-medium"
    :class="toneClass"
    :title="title"
    role="status"
  >
    <svg
      v-if="icon"
      class="h-3 w-3 shrink-0"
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
    <span v-if="dot" class="h-1.5 w-1.5 shrink-0 rounded-full" :class="dotClass" aria-hidden="true"></span>
    <span class="min-w-0 truncate">{{ label }}</span>
  </span>
</template>
