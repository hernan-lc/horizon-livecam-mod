<script setup lang="ts">
import { computed, watch } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { isCameraOnline, verificationChips, viewerEmbedState } from "../lib/editorLayout";
import { ICON_PATHS } from "../lib/icons";
import IconButton from "./IconButton.vue";

const cockpit = useCockpitContext();
const {
  viewerUrlInput,
  viewerUrl,
  viewerVisible,
  viewerStatus,
  statusData,
  players,
  player,
  viewerFrameLoaded: frameLoaded,
  viewerFrameKey: frameKey,
  saveViewer,
  persistViewerUrlFromInput,
  openViewer,
  toggleViewer,
} = cockpit;

const showFrame = computed(() => Boolean(viewerVisible.value && viewerUrl.value));

// Iframe load state is only the `load` event: cross-origin pixels are
// not inspectable from this page, and rendering stays external. The
// state lives in cockpit so the Help Center checklist shares it.
watch(
  () => [viewerUrl.value, viewerVisible.value] as const,
  () => {
    frameLoaded.value = false;
  },
);

const chips = computed(() =>
  verificationChips({
    serverKnown: statusData.value !== null,
    serverActive: Boolean(statusData.value?.server_active),
    cameraPlayer: statusData.value?.camera_player || player.value || "",
    cameraOnline: isCameraOnline(
      players.value,
      statusData.value?.camera_player || player.value || "",
    ),
    viewer: viewerEmbedState(viewerUrl.value, viewerVisible.value),
    frameLoaded: frameLoaded.value,
  }),
);

const chipClass: Record<string, string> = {
  ok: "border-emerald-800 bg-emerald-950 text-emerald-300",
  warn: "border-amber-800 bg-amber-950 text-amber-300",
  muted: "border-zinc-700 bg-zinc-900 text-zinc-400",
};
const dotClass: Record<string, string> = {
  ok: "bg-emerald-400",
  warn: "bg-amber-400",
  muted: "bg-zinc-500",
};

/** Verification = re-read /v1/status + reload the embedded frame. The
 * power icon is an indicator/refresh control only: the mod cannot
 * power its host server on from inside itself. */
function verify(): void {
  frameLoaded.value = false;
  frameKey.value += 1;
  cockpit.refreshLive();
}
</script>

<template>
  <section id="preview-stage" aria-label="Preview" class="flex min-h-0 flex-col bg-black">
    <div class="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-zinc-800 bg-zinc-950 px-3 py-1.5">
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
      <span class="flex flex-wrap items-center gap-1.5" role="status" aria-label="Server, camera, and viewer verification">
        <span
          v-for="chip in chips"
          :key="chip.id"
          class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
          :class="chipClass[chip.tone]"
          :title="chip.title"
        >
          <svg
            v-if="chip.id === 'server'"
            class="h-3 w-3 shrink-0"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <path v-for="(d, i) in ICON_PATHS.power" :key="i" :d="d" />
          </svg>
          <span class="h-1.5 w-1.5 rounded-full" :class="dotClass[chip.tone]"></span>
          {{ chip.label }}
        </span>
      </span>
      <IconButton
        id="preview-verify"
        class="ml-auto"
        icon="refresh"
        label="Verify"
        size="sm"
        variant="ghost"
        title="Re-read server status and reload the preview frame (verification only — this page cannot power the server on)"
        @click="verify"
      />
    </div>

    <div class="relative min-h-56 flex-1 bg-zinc-950 lg:min-h-0">
      <iframe
        v-if="showFrame"
        :key="frameKey"
        id="viewer-frame"
        :src="viewerUrl"
        title="External Horizon Web/native viewer (rendering is external to this mod server)"
        allow="cross-origin-isolated"
        referrerpolicy="no-referrer"
        allowfullscreen
        class="absolute inset-0 h-full w-full border-0 bg-black"
        @load="frameLoaded = true"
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
        <p class="text-sm font-medium text-zinc-200">
          {{ viewerUrl && !viewerVisible ? "Preview hidden." : "No viewer URL — paste below · external rendering" }}
        </p>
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
          placeholder="Viewer URL (optional, non-secret)"
          title="External Horizon Web/native viewer URL, saved locally (non-secret). If the viewer refuses framing, use Open instead. Rendering is external — this page does not render video."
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
          title="Open the external viewer in a new browser tab (noopener, noreferrer). Use this if the viewer refuses framing."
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
    </div>
  </section>
</template>
