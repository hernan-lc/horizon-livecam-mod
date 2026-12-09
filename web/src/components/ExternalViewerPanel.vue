<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
import PanelSection from "./PanelSection.vue";
const { viewerUrlInput, viewerUrl, viewerVisible, viewerStatus, saveViewer, persistViewerUrlFromInput, openViewer, toggleViewer } =
  useCockpitContext();
const btnClass =
  "m-1 cursor-pointer rounded border border-zinc-600 bg-zinc-700 px-3 py-1.5 text-sm hover:bg-zinc-600 disabled:cursor-not-allowed disabled:opacity-50";
</script>

<template>
  <PanelSection title="External viewer">
    <div class="flex flex-wrap items-center gap-1">
      <label
        >Viewer URL (external Horizon Web/native viewer, non-secret)
        <input
          id="viewer-url"
          v-model="viewerUrlInput"
          type="url"
          placeholder="http://127.0.0.1:8080/ or leave blank"
          class="m-1 w-72 max-w-[90vw] rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5 placeholder:text-zinc-500"
          @change="persistViewerUrlFromInput"
      /></label>
      <button id="viewer-save" type="button" :class="btnClass" @click="saveViewer">
        Save viewer URL
      </button>
      <button id="viewer-open" type="button" :class="btnClass" @click="openViewer">
        Open viewer in new tab
      </button>
      <button id="viewer-toggle" type="button" :class="btnClass" @click="toggleViewer">
        {{ viewerVisible ? "Hide viewer iframe" : "Show viewer iframe" }}
      </button>
    </div>
    <p class="text-sm text-zinc-300">{{ viewerStatus }}</p>
    <div v-if="viewerVisible && viewerUrl">
      <iframe
        id="viewer-frame"
        :src="viewerUrl"
        title="External Horizon Web/native viewer (rendering is external to this mod server)"
        referrerpolicy="no-referrer"
        allowfullscreen
        class="h-112 w-full border border-zinc-600 bg-black"
      ></iframe>
      <p class="text-sm text-zinc-400">
        External viewer iframe. If the viewer refuses framing or mixed-content rules block it, use
        “Open viewer in new tab” instead.
      </p>
    </div>
  </PanelSection>
</template>
