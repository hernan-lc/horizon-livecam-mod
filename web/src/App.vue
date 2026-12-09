<script setup lang="ts">
import { provide } from "vue";
import { CockpitKey, useCockpit } from "./composables/useCockpit";
import EditorTimeline from "./components/EditorTimeline.vue";
import ExportPanel from "./components/ExportPanel.vue";
import HeaderBar from "./components/HeaderBar.vue";
import InspectorPanel from "./components/InspectorPanel.vue";
import OutputPanel from "./components/OutputPanel.vue";
import PreviewStage from "./components/PreviewStage.vue";
import SceneLibraryPanel from "./components/SceneLibraryPanel.vue";
import TransportBar from "./components/TransportBar.vue";

provide(CockpitKey, useCockpit());
</script>

<template>
  <div class="flex min-h-screen flex-col bg-zinc-950 text-zinc-100 lg:h-screen lg:overflow-hidden">
    <HeaderBar />

    <div
      class="grid flex-1 lg:min-h-0 lg:grid-cols-[290px_minmax(0,1fr)_330px] xl:grid-cols-[310px_minmax(0,1fr)_350px]"
    >
      <!-- Scene library: players + bookmarks + share/export (left rail) -->
      <aside
        class="order-3 border-t border-zinc-800 bg-zinc-950 lg:order-1 lg:min-h-0 lg:overflow-y-auto lg:border-t-0 lg:border-r"
        aria-label="Scene library"
      >
        <SceneLibraryPanel />
        <ExportPanel />
      </aside>

      <!-- Preview first, always: stage + transport (center) -->
      <section class="order-1 flex min-w-0 flex-col lg:order-2 lg:min-h-0" aria-label="Preview and transport">
        <PreviewStage class="min-h-0 flex-1" />
        <TransportBar />
      </section>

      <!-- Inspector: manual pose + automatic path/timelapse, both always visible (right rail) -->
      <aside
        class="order-2 border-t border-zinc-800 bg-zinc-950 lg:order-3 lg:min-h-0 lg:overflow-y-auto lg:border-t-0 lg:border-l"
        aria-label="Camera inspector"
      >
        <InspectorPanel />
      </aside>
    </div>

    <EditorTimeline />
    <OutputPanel />
  </div>
</template>
