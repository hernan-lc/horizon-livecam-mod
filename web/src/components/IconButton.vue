<script setup lang="ts">
import { computed, ref } from "vue";
import { ICON_PATHS, type IconName } from "../lib/icons";
import { tooltipStyleForAnchor } from "../lib/tooltipPosition";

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

const buttonRef = ref<HTMLButtonElement | null>(null);
const tooltipVisible = ref(false);
const tooltipStyle = ref<Record<string, string>>({});
const tooltipText = computed(() => props.title ?? props.label ?? "");
const accessibleName = computed(() => props.ariaLabel ?? props.title ?? props.label ?? "");

function showTooltip(): void {
  if (!tooltipText.value || !buttonRef.value || typeof window === "undefined") return;
  const rect = buttonRef.value.getBoundingClientRect();
  tooltipStyle.value = tooltipStyleForAnchor(
    { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    window.innerWidth,
    props.tooltipSide,
  );
  tooltipVisible.value = true;
}

function hideTooltip(): void {
  tooltipVisible.value = false;
}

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
  props.size === "sm"
    ? "min-h-10 min-w-10 px-2 py-1 text-xs gap-1.5 sm:min-h-8 sm:min-w-8"
    : "min-h-10 min-w-10 px-2.5 py-1.5 text-sm gap-2 sm:min-h-9 sm:min-w-9",
);
</script>

<template>
  <button
    ref="buttonRef"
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
    @mouseenter="showTooltip"
    @mouseleave="hideTooltip"
    @focus="showTooltip"
    @blur="hideTooltip"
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
    <span v-if="label" class="whitespace-nowrap max-sm:hidden">{{ label }}</span>
    <span
      v-if="tooltipVisible && tooltipText"
      aria-hidden="true"
      class="pointer-events-none fixed z-50 rounded-md border border-zinc-600 bg-zinc-900 px-2 py-1 text-center text-xs font-normal whitespace-normal text-zinc-100 opacity-100 shadow-xl"
      :style="tooltipStyle"
      >{{ tooltipText }}</span
    >
  </button>
</template>
