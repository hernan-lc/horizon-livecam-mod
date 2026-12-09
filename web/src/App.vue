<script setup lang="ts">
import { computed, provide, type StyleValue } from "vue";
import { CockpitKey, useCockpit } from "./composables/useCockpit";
import EditorTimeline from "./components/EditorTimeline.vue";
import ExportPanel from "./components/ExportPanel.vue";
import HeaderBar from "./components/HeaderBar.vue";
import HelpCenter from "./components/HelpCenter.vue";
import IconButton from "./components/IconButton.vue";
import InspectorPanel from "./components/InspectorPanel.vue";
import OutputPanel from "./components/OutputPanel.vue";
import PreviewStage from "./components/PreviewStage.vue";
import ResizeHandle from "./components/ResizeHandle.vue";
import SceneLibraryPanel from "./components/SceneLibraryPanel.vue";
import TransportBar from "./components/TransportBar.vue";
import {
  LEFT_RAIL_MAX,
  LEFT_RAIL_MIN,
  RIGHT_RAIL_MAX,
  RIGHT_RAIL_MIN,
  TIMELINE_MAX,
  TIMELINE_MIN,
  railColumnWidth,
} from "./lib/editorLayout";

const cockpit = useCockpit();
provide(CockpitKey, cockpit);
const { layout, viewportMode } = cockpit;

// Pane sizes reach the stylesheet as CSS custom properties (set via
// the CSSOM by Vue — allowed under `style-src 'self'`; no inline
// style attributes, no CSP change). The custom media query in
// style.css consumes them only at lg+, so mobile stacking is intact.
const layoutStyle = computed<StyleValue>(() => ({
  "--lc-left-w": `${railColumnWidth(layout.value, "left")}px`,
  "--lc-right-w": `${railColumnWidth(layout.value, "right")}px`,
  "--lc-timeline-h": `${layout.value.timelineHeight}px`,
}));
</script>

<template>
  <div
    class="app-shell flex min-h-screen flex-col bg-zinc-950 text-zinc-100"
    :class="`lc-mode-${viewportMode}`"
    :data-viewport-mode="viewportMode"
    :style="layoutStyle"
  >
    <HeaderBar />

    <div class="editor-shell-grid relative grid flex-1 lg:min-h-0">
      <!-- Scene library: players + bookmarks + share/export (left rail) -->
      <aside
        id="library-rail"
        class="library-panel order-3 border-t border-zinc-800 bg-zinc-950 lg:order-1 lg:min-h-0 lg:overflow-y-auto lg:border-t-0 lg:border-r"
        :class="layout.leftCollapsed ? 'rail-is-collapsed' : undefined"
        aria-label="Scene library"
      >
        <div class="rail-collapsed-strip flex-col items-center px-1 py-2">
          <IconButton
            icon="chevronRight"
            variant="ghost"
            aria-label="Expand scene library"
            title="Expand the scene library rail"
            @click="cockpit.setRailCollapsed('left', false)"
          />
        </div>
        <div class="rail-body">
          <div class="rail-collapse-control hidden justify-end px-2 pt-1.5">
            <IconButton
              icon="chevronLeft"
              size="sm"
              variant="ghost"
              aria-label="Collapse scene library"
              title="Collapse the scene library rail"
              @click="cockpit.setRailCollapsed('left', true)"
            />
          </div>
          <SceneLibraryPanel />
          <ExportPanel />
        </div>
      </aside>

      <!-- Preview first, always: stage + transport (center) -->
      <section class="preview-panel order-1 flex min-w-0 flex-col lg:order-2 lg:min-h-0" aria-label="Preview and transport">
        <PreviewStage class="min-h-0 flex-1" />
        <TransportBar />
      </section>

      <!-- Inspector: manual pose + automatic path/timelapse, both always visible (right rail) -->
      <aside
        id="inspector-rail"
        class="inspector-panel order-2 border-t border-zinc-800 bg-zinc-950 lg:order-3 lg:min-h-0 lg:overflow-y-auto lg:border-t-0 lg:border-l"
        :class="layout.rightCollapsed ? 'rail-is-collapsed' : undefined"
        aria-label="Camera inspector"
      >
        <div class="rail-collapsed-strip flex-col items-center px-1 py-2">
          <IconButton
            icon="chevronLeft"
            variant="ghost"
            aria-label="Expand camera inspector"
            title="Expand the camera inspector rail"
            @click="cockpit.setRailCollapsed('right', false)"
          />
        </div>
        <div class="rail-body">
          <div class="rail-collapse-control hidden justify-end px-2 pt-1.5">
            <IconButton
              icon="chevronRight"
              size="sm"
              variant="ghost"
              aria-label="Collapse camera inspector"
              title="Collapse the camera inspector rail"
              @click="cockpit.setRailCollapsed('right', true)"
            />
          </div>
          <InspectorPanel />
        </div>
      </aside>

      <ResizeHandle
        v-if="viewportMode === 'wide' && !layout.leftCollapsed"
        id="resize-left-rail"
        orientation="vertical"
        label="Resize scene library"
        class="resize-handle-left flex"
        :value="layout.leftWidth"
        :min="LEFT_RAIL_MIN"
        :max="LEFT_RAIL_MAX"
        @update="cockpit.setPaneSize('left', $event)"
        @end="cockpit.persistLayout"
      />
      <ResizeHandle
        v-if="viewportMode === 'wide' && !layout.rightCollapsed"
        id="resize-right-rail"
        orientation="vertical"
        label="Resize camera inspector"
        invert
        class="resize-handle-right flex"
        :value="layout.rightWidth"
        :min="RIGHT_RAIL_MIN"
        :max="RIGHT_RAIL_MAX"
        @update="cockpit.setPaneSize('right', $event)"
        @end="cockpit.persistLayout"
      />
    </div>

    <ResizeHandle
      v-if="viewportMode === 'wide'"
      id="resize-timeline"
      orientation="horizontal"
      label="Resize timeline"
      invert
      class="relative z-40 -my-1 flex h-2.5 w-full"
      :value="layout.timelineHeight"
      :min="TIMELINE_MIN"
      :max="TIMELINE_MAX"
      @update="cockpit.setPaneSize('timeline', $event)"
      @end="cockpit.persistLayout"
    />
    <EditorTimeline />
    <OutputPanel />
    <HelpCenter />
  </div>
</template>
