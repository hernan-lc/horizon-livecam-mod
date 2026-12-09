<script setup lang="ts">
import { computed } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { isSectionCollapsed } from "../lib/editorLayout";
import { ICON_PATHS, type IconName } from "../lib/icons";

const props = withDefaults(
  defineProps<{
    title: string;
    icon?: IconName;
    /** Tooltip text for the header (minimalist UI: no visible prose). */
    hint?: string;
    /** Stable id enabling persisted collapse state; omit for a plain section. */
    sectionId?: string;
    /** Collapse state used until a stored preference exists. */
    defaultCollapsed?: boolean;
  }>(),
  { hint: undefined, icon: undefined, sectionId: undefined, defaultCollapsed: false },
);

const cockpit = useCockpitContext();
const { layout } = cockpit;

const collapsible = computed(() => Boolean(props.sectionId));
const collapsed = computed(() =>
  props.sectionId ? isSectionCollapsed(layout.value, props.sectionId, props.defaultCollapsed) : false,
);
const bodyId = computed(() => (props.sectionId ? `section-${props.sectionId}-body` : undefined));

function toggle(): void {
  if (!props.sectionId) return;
  cockpit.setSectionCollapsed(props.sectionId, !collapsed.value);
}
</script>

<template>
  <section class="border-b border-zinc-800 px-4 py-2.5 last:border-b-0">
    <div class="mb-2 flex items-center justify-between gap-2">
      <h2
        class="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold tracking-widest text-zinc-400 uppercase"
        :title="hint"
      >
        <button
          v-if="collapsible"
          type="button"
          :id="`section-${sectionId}-toggle`"
          class="flex min-w-0 cursor-pointer items-center gap-1.5 uppercase focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 hover:text-zinc-200"
          :aria-expanded="!collapsed"
          :aria-controls="bodyId"
          :aria-label="`${collapsed ? 'Expand' : 'Collapse'} ${title}`"
          :title="hint ?? `${collapsed ? 'Expand' : 'Collapse'} ${title}`"
          @click="toggle"
        >
          <svg
            class="h-3.5 w-3.5 shrink-0 text-zinc-500 transition-transform"
            :class="collapsed ? '-rotate-90' : undefined"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <path v-for="(d, i) in ICON_PATHS.chevronDown" :key="i" :d="d" />
          </svg>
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
        </button>
        <template v-else>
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
        </template>
      </h2>
      <slot name="actions" />
    </div>
    <!-- v-show keeps collapsed content in the DOM (ids/actions stay
         addressable) while removing it from view. -->
    <div v-show="!collapsed" :id="bodyId">
      <slot />
    </div>
  </section>
</template>
