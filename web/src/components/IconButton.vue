<script setup lang="ts">
import { computed } from "vue";
import { ICON_PATHS, type IconName } from "../lib/icons";

const props = withDefaults(
  defineProps<{
    icon: IconName;
    /** Visible short label next to the icon (transport bar, main actions). */
    label?: string;
    /** Native `title` + custom tooltip text. Defaults to the label. */
    title?: string;
    ariaLabel?: string;
    variant?: "primary" | "danger" | "subtle" | "ghost";
    size?: "sm" | "md";
    tooltipSide?: "top" | "bottom";
    disabled?: boolean;
  }>(),
  { variant: "subtle", size: "md", tooltipSide: "top", disabled: false },
);

const tooltipText = computed(() => props.title ?? props.label ?? "");
const accessibleName = computed(() => props.ariaLabel ?? props.title ?? props.label ?? "");

const variantClass = computed(() => {
  switch (props.variant) {
    case "primary":
      return "border-sky-500 bg-sky-600 text-white hover:bg-sky-500";
    case "danger":
      return "border-red-900 bg-red-950/70 text-red-200 hover:bg-red-900/70";
    case "ghost":
      return "border-transparent bg-transparent text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100";
    default:
      return "border-zinc-700 bg-zinc-800 text-zinc-200 hover:bg-zinc-700 hover:text-white";
  }
});
const sizeClass = computed(() =>
  props.size === "sm" ? "px-2 py-1 text-xs gap-1.5" : "px-2.5 py-1.5 text-sm gap-2",
);
// The tooltip span below uses `w-max` (+ min/max width): its containing
// block is the small button and it is anchored at `left-1/2`, so plain
// shrink-to-fit sizing collapses it to a one-word-wide vertical strip.
const tooltipClass = computed(() =>
  props.tooltipSide === "bottom"
    ? "top-full left-1/2 mt-2 -translate-x-1/2"
    : "bottom-full left-1/2 mb-2 -translate-x-1/2",
);
</script>

<template>
  <button
    type="button"
    :title="tooltipText || undefined"
    :aria-label="accessibleName || undefined"
    :disabled="disabled"
    :class="[
      'group relative inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md border font-medium shadow-sm transition-colors',
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 focus-visible:ring-offset-2 focus-visible:ring-offset-zinc-950',
      'disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-zinc-800',
      variantClass,
      sizeClass,
    ]"
  >
    <svg
      class="h-4 w-4 shrink-0"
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
    <span v-if="label" class="whitespace-nowrap">{{ label }}</span>
    <span
      v-if="tooltipText"
      aria-hidden="true"
      :class="[
        'pointer-events-none absolute z-50 w-max min-w-40 max-w-[min(18rem,calc(100vw_-_2rem))] rounded-md border border-zinc-600 bg-zinc-900 px-2 py-1 text-center text-xs font-normal whitespace-normal text-zinc-100 opacity-0 shadow-xl transition-opacity duration-100 group-hover:opacity-100 group-focus-within:opacity-100',
        tooltipClass,
      ]"
      >{{ tooltipText }}</span
    >
  </button>
</template>
