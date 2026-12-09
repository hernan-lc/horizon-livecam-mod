<script setup lang="ts">
import { provide } from "vue";
import { CockpitKey, useCockpit } from "./composables/useCockpit";
import BookmarkPanel from "./components/BookmarkPanel.vue";
import CameraControlsPanel from "./components/CameraControlsPanel.vue";
import ConnectionPanel from "./components/ConnectionPanel.vue";
import ExportPanel from "./components/ExportPanel.vue";
import ExternalViewerPanel from "./components/ExternalViewerPanel.vue";
import OutputPanel from "./components/OutputPanel.vue";
import PathBuilderPanel from "./components/PathBuilderPanel.vue";
import StatusPanel from "./components/StatusPanel.vue";
import StickyStatus from "./components/StickyStatus.vue";
import TimelapsePanel from "./components/TimelapsePanel.vue";

provide(CockpitKey, useCockpit());
</script>

<template>
  <div class="min-h-screen bg-zinc-950 px-4 py-6 text-zinc-100">
    <div class="mx-auto max-w-6xl">
      <header>
        <h1 class="mb-1 text-2xl font-bold">Livecam Scouting Cockpit</h1>
        <p class="text-sm text-zinc-400">
          Server-side camera control for scouting trailer/cinematic locations. The token is never
          stored by this page — paste it per session; it lives only in the field below (and in
          request headers) until you close or reload the tab.
        </p>
        <p class="my-3 rounded-md border border-amber-800 bg-amber-950 px-3 py-2 text-sm">
          <strong>This mod page does not render video.</strong> Pixels come from the external
          Horizon Web/native viewer you connect as the camera player. This page is the
          control/scouting cockpit; the panel below can open or embed that external viewer, but
          the viewer — not this server — does the rendering.
        </p>
      </header>

      <StickyStatus />

      <main class="grid gap-4 xl:grid-cols-2">
        <ConnectionPanel />
        <ExternalViewerPanel />
        <StatusPanel />
        <CameraControlsPanel />
        <BookmarkPanel />
        <PathBuilderPanel />
        <ExportPanel />
        <TimelapsePanel />
      </main>

      <OutputPanel />
    </div>
  </div>
</template>
