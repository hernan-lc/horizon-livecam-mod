<script setup lang="ts">
import { computed } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { ICON_PATHS } from "../lib/icons";
import IconButton from "./IconButton.vue";

const cockpit = useCockpitContext();
const { viewerUrlInput, viewerUrl, viewerVisible, viewerStatus, saveViewer, persistViewerUrlFromInput, openViewer, toggleViewer } =
  cockpit;

const showFrame = computed(() => Boolean(viewerVisible.value && viewerUrl.value));
const stageHint = computed(() =>
  viewerUrl.value
    ? viewerVisible.value
      ? "External viewer connected"
      : "Preview hidden — show it below"
    : "No viewer connected yet",
);
</script>

<template>
  <section aria-label="Preview" class="flex min-h-0 flex-col bg-black">
    <div class="flex items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-950 px-3 py-1.5">
      <span class="flex items-center gap-1.5 text-[11px] font-semibold tracking-widest text-zinc-400 uppercase">
        <svg
          class="h-3.5 w-3.5 text-sky-400"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          <path v-for="(d, i) in ICON_PATHS.film" :key="i" :d="d" />
        </svg>
        Preview
      </span>
      <span class="truncate text-xs text-zinc-500" title="External Horizon Web/native viewer renders the pixels; this editor only controls the camera">
        {{ stageHint }} · external viewer renders video — this page does not render video
      </span>
    </div>

    <div class="relative min-h-56 flex-1 bg-zinc-950 lg:min-h-0">
      <iframe
        v-if="showFrame"
        id="viewer-frame"
        :src="viewerUrl"
        title="External Horizon Web/native viewer (rendering is external to this mod server)"
        referrerpolicy="no-referrer"
        allowfullscreen
        class="absolute inset-0 h-full w-full border-0 bg-black"
      ></iframe>
      <div
        v-else
        class="flex h-full min-h-56 flex-col items-center justify-center gap-3 px-6 py-8 text-center lg:absolute lg:inset-0 lg:min-h-0"
      >
        <svg
          class="h-12 w-12 text-zinc-700"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          <path v-for="(d, i) in ICON_PATHS.film" :key="i" :d="d" />
        </svg>
        <p class="max-w-md text-sm font-medium text-zinc-200">
          {{ viewerUrl && !viewerVisible ? "Preview is hidden." : "Connect the external viewer to see the camera here." }}
        </p>
        <ol class="max-w-md list-decimal space-y-1 pl-5 text-left text-xs text-zinc-400">
          <li>Paste your Horizon Web / native viewer URL in the bar below and choose Save / Show.</li>
          <li>Or choose “Open in new tab” and keep that viewer beside this editor.</li>
          <li>Rendering happens in that external viewer — this editor page does not render video.</li>
        </ol>
        <IconButton
          v-if="viewerUrl && !viewerVisible"
          icon="eye"
          label="Show preview"
          title="Show the external viewer iframe in the preview stage"
          tooltip-side="bottom"
          @click="toggleViewer"
        />
      </div>
    </div>

    <div class="border-t border-zinc-800 bg-zinc-950 px-3 py-2">
      <div class="flex flex-wrap items-center gap-2">
        <label class="sr-only" for="viewer-url">External viewer URL</label>
        <input
          id="viewer-url"
          v-model="viewerUrlInput"
          type="url"
          placeholder="Viewer URL — e.g. http://127.0.0.1:8080/ (optional, non-secret)"
          title="URL of the external Horizon Web/native viewer. Saved locally (non-secret) so the preview can embed it. Leave blank to use your own viewer beside this tab."
          aria-label="External viewer URL (non-secret, saved locally)"
          class="min-w-48 flex-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          @change="persistViewerUrlFromInput"
        />
        <IconButton
          id="viewer-save"
          icon="save"
          label="Save"
          title="Save the viewer URL locally (non-secret) and show the preview"
          @click="saveViewer"
        />
        <IconButton
          id="viewer-open"
          icon="external"
          label="Open in new tab"
          title="Open the external viewer in a new browser tab (noopener, noreferrer)"
          @click="openViewer"
        />
        <IconButton
          id="viewer-toggle"
          :icon="viewerVisible ? 'eyeOff' : 'eye'"
          :label="viewerVisible ? 'Hide' : 'Show'"
          :title="viewerVisible ? 'Hide the embedded viewer iframe (controls stay usable)' : 'Show the external viewer iframe in the preview'"
          @click="toggleViewer"
        />
      </div>
      <p class="mt-1.5 truncate text-xs text-zinc-500" :title="viewerStatus">{{ viewerStatus }}</p>
      <p class="text-xs text-zinc-600">
        If the viewer refuses framing, use “Open in new tab” instead.
      </p>
    </div>
  </section>
</template>
