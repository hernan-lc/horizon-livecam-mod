<script setup lang="ts">
import { t } from "./i18n";
import { computed, provide, type StyleValue } from "vue";
import { CockpitKey, useCockpit } from "./composables/useCockpit";
import EditorTimeline from "./components/EditorTimeline.vue";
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
// style.css consumes them only in wide mode, so mobile stacking is intact.
const layoutStyle = computed<StyleValue>(() => ({
  "--lc-left-w": `${railColumnWidth(layout.value, "left")}px`,
  "--lc-right-w": `${railColumnWidth(layout.value, "right")}px`,
  "--lc-timeline-h": `${layout.value.timelineHeight}px`,
  "--lc-timeline-min": `${TIMELINE_MIN}px`,
}));
</script>

<template>
  <div
    class="app-shell"
    :class="`lc-mode-${viewportMode}`"
    :data-viewport-mode="viewportMode"
    :style="layoutStyle"
  >
    <HeaderBar />

    <div class="editor-shell-grid">
      <!-- Preview first, always: stage + transport (center) -->
      <section class="preview-panel" :aria-label="t('workspace.previewTransport')">
        <PreviewStage />
        <TransportBar />
      </section>

      <EditorTimeline />

      <!-- Inspector: camera pose and optional tools (right rail) -->
      <aside
        id="inspector-rail"
        class="inspector-panel workspace-rail"
        :class="layout.rightCollapsed ? 'rail-is-collapsed' : undefined"
        :aria-label="t('workspace.cameraInspector')"
      >
        <div class="rail-collapsed-strip flex-col items-center px-1 py-2">
          <IconButton
            icon="chevronLeft"
            variant="ghost"
            :aria-label="t('common.expand', { title: t('workspace.cameraInspector') })"
            @click="cockpit.setRailCollapsed('right', false)"
          />
        </div>
        <div class="rail-body">
          <div class="rail-collapse-control workspace-panel-bar">
            <h2>{{ t('workspace.inspector') }}</h2>
            <IconButton
              icon="chevronRight"
              size="sm"
              variant="ghost"
              :aria-label="t('common.collapse', { title: t('workspace.cameraInspector') })"
              @click="cockpit.setRailCollapsed('right', true)"
            />
          </div>
          <InspectorPanel />
        </div>
      </aside>

      <!-- Scene library: players and bookmarks (left rail) -->
      <aside
        id="library-rail"
        class="library-panel workspace-rail"
        :class="layout.leftCollapsed ? 'rail-is-collapsed' : undefined"
        :aria-label="t('workspace.scene')"
      >
        <div class="rail-collapsed-strip flex-col items-center px-1 py-2">
          <IconButton
            icon="chevronRight"
            variant="ghost"
            :aria-label="t('common.expand', { title: t('workspace.scene') })"
            @click="cockpit.setRailCollapsed('left', false)"
          />
        </div>
        <div class="rail-body">
          <div class="rail-collapse-control workspace-panel-bar">
            <h2>{{ t('workspace.scene') }}</h2>
            <IconButton
              icon="chevronLeft"
              size="sm"
              variant="ghost"
              :aria-label="t('common.collapse', { title: t('workspace.scene') })"
              @click="cockpit.setRailCollapsed('left', true)"
            />
          </div>
          <SceneLibraryPanel />
        </div>
      </aside>

      <ResizeHandle
        v-if="viewportMode === 'wide' && !layout.leftCollapsed"
        id="resize-left-rail"
        orientation="vertical"
        :label="t('workspace.resizeScene')"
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
        :label="t('workspace.resizeInspector')"
        invert
        class="resize-handle-right flex"
        :value="layout.rightWidth"
        :min="RIGHT_RAIL_MIN"
        :max="RIGHT_RAIL_MAX"
        @update="cockpit.setPaneSize('right', $event)"
        @end="cockpit.persistLayout"
      />

      <ResizeHandle
        v-if="viewportMode === 'wide'"
        id="resize-timeline"
        orientation="horizontal"
        :label="t('workspace.resizeTimeline')"
        invert
        class="resize-handle-timeline flex h-2 w-full"
        :value="layout.timelineHeight"
        :min="TIMELINE_MIN"
        :max="TIMELINE_MAX"
        @update="cockpit.setPaneSize('timeline', $event)"
        @end="cockpit.persistLayout"
      />
    </div>
    <OutputPanel />
    <HelpCenter />
  </div>
</template>
