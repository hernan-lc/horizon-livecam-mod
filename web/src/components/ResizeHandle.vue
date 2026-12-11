<script setup lang="ts">
import { t } from "../i18n";
import { RESIZE_KEY_STEP } from "../lib/editorLayout";

/**
 * Drag + keyboard splitter handle. Sizing is driven by CSS variables
 * on the app root (see App.vue/style.css): the parent owns the actual
 * clamped value, this component only reports pointer deltas and
 * keyboard steps. Widths are applied by Vue through the CSSOM
 * (`el.style`), which stays allowed under `style-src 'self'` — only
 * parser-inserted `style` attributes are blocked — so no CSP change
 * is needed (verified in Chromium against the panel CSP).
 */
const props = defineProps<{
  orientation: "vertical" | "horizontal";
  label: string;
  value: number;
  min: number;
  max: number;
  /** True when dragging toward decreasing coordinates grows the pane
   * (right rail, and the timeline when dragging up). */
  invert?: boolean;
}>();

const emit = defineEmits<{
  update: [value: number];
  end: [];
}>();

let drag: { pointerId: number; startPos: number; startValue: number } | null = null;

function positionOf(event: PointerEvent): number {
  return props.orientation === "vertical" ? event.clientX : event.clientY;
}

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return;
  const target = event.currentTarget as HTMLElement;
  target.setPointerCapture(event.pointerId);
  drag = { pointerId: event.pointerId, startPos: positionOf(event), startValue: props.value };
  event.preventDefault();
}

function onPointerMove(event: PointerEvent): void {
  if (!drag || event.pointerId !== drag.pointerId) return;
  const delta = (positionOf(event) - drag.startPos) * (props.invert ? -1 : 1);
  emit("update", drag.startValue + delta);
}

function onPointerEnd(event: PointerEvent): void {
  if (!drag || event.pointerId !== drag.pointerId) return;
  drag = null;
  try {
    (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
  } catch {
    /* capture already released */
  }
  emit("end");
}

function onKeydown(event: KeyboardEvent): void {
  const step = RESIZE_KEY_STEP * (event.shiftKey ? 3 : 1);
  let delta: number | null = null;
  if (event.key === "Home") emit("update", props.min);
  else if (event.key === "End") emit("update", props.max);
  else if (props.orientation === "vertical") {
    // ArrowRight moves the splitter right: grows the left pane, shrinks the right.
    const base = event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : null;
    delta = base === null ? null : base * (props.invert ? -1 : 1);
  } else {
    // ArrowUp moves the splitter up: taller timeline.
    delta = event.key === "ArrowUp" ? step : event.key === "ArrowDown" ? -step : null;
  }
  if (delta !== null) {
    emit("update", props.value + delta);
    emit("end");
  }
  if (delta !== null || event.key === "Home" || event.key === "End") {
    event.preventDefault();
    if (event.key === "Home" || event.key === "End") emit("end");
  }
}
</script>

<template>
  <div
    role="separator"
    tabindex="0"
    :aria-orientation="orientation === 'vertical' ? 'vertical' : 'horizontal'"
    :aria-label="label"
    :aria-valuemin="min"
    :aria-valuemax="max"
    :aria-valuenow="value"
    :title="t('workspace.resizeHint', { label })"
    class="group touch-none items-center justify-center text-zinc-600 select-none hover:text-sky-400 focus-visible:text-sky-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
    :class="orientation === 'vertical' ? 'cursor-col-resize' : 'cursor-row-resize'"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerEnd"
    @pointercancel="onPointerEnd"
    @keydown="onKeydown"
  >
    <span
      class="grid gap-[3px]"
      :class="orientation === 'vertical' ? 'grid-cols-2' : 'grid-cols-6'"
      aria-hidden="true"
    >
      <span v-for="i in 6" :key="i" class="h-1 w-1 rounded-full bg-current"></span>
    </span>
  </div>
</template>
