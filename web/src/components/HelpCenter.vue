<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import {
  GUIDE_TOURS,
  isCameraOnline,
  viewerEmbedState,
  type GuideTourId,
} from "../lib/editorLayout";
import {
  HELP_TROUBLESHOOTING,
  buildAutoplayViewerUrl,
  loadStoredAutoplaySettings,
  renderChecklist,
  resolveAutoplaySettings,
  saveAutoplaySettings,
  type AutoplaySettings,
  type RenderChecklistStatus,
} from "../lib/helpCenter";
import { startGuide } from "../lib/guide";
import { openViewerInNewTab, safeStorage } from "../lib/panelLogic";
import IconButton from "./IconButton.vue";
import StatusPill from "./ui/StatusPill.vue";

const cockpit = useCockpitContext();
const {
  helpOpen,
  statusData,
  players,
  player,
  viewerUrl,
  viewerVisible,
  viewerFrameLoaded,
  viewerUrlInput,
} = cockpit;

const storage = safeStorage();
const storedAtLoad = loadStoredAutoplaySettings(storage);
const cameraLockedByStorage = Boolean(storedAtLoad?.cameraName);

// Builder fields start from stored settings when present, else the
// documented defaults (viewer base from the saved viewer URL, camera
// from /v1/status or the header player input). See resolveAutoplaySettings.
const initial = resolveAutoplaySettings({
  stored: storedAtLoad ?? undefined,
  savedViewerUrl: viewerUrl.value,
  statusCameraPlayer: statusData.value?.camera_player,
  playerInput: player.value,
});
const viewerBaseInput = ref(initial.viewerBase);
const serverAddressInput = ref(initial.serverAddress);
const relayUrlInput = ref(initial.relayUrl);
const cameraNameInput = ref(initial.cameraName);
const cameraEdited = ref(false);

const autoplayStatus = ref("Non-secret viewer settings only — the token is never stored here.");

function currentSettings(): AutoplaySettings {
  return {
    viewerBase: viewerBaseInput.value,
    serverAddress: serverAddressInput.value,
    relayUrl: relayUrlInput.value,
    cameraName: cameraNameInput.value,
  };
}

const autoplayUrl = computed(() => {
  try {
    return buildAutoplayViewerUrl(currentSettings());
  } catch {
    return "";
  }
});
const autoplayError = computed(() => {
  try {
    buildAutoplayViewerUrl(currentSettings());
    return "";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
});

// While the drawer is closed the camera field follows /v1/status (or
// the header player input) until the operator edits it or a stored
// value locked it, so the generated join name matches the server.
watch(helpOpen, (open) => {
  if (!open || cameraEdited.value || cameraLockedByStorage) return;
  const fromStatus = statusData.value?.camera_player?.trim();
  const fromPlayer = player.value.trim();
  if (fromStatus) cameraNameInput.value = fromStatus;
  else if (fromPlayer) cameraNameInput.value = fromPlayer;
});

const checklist = computed(() => {
  const cameraPlayer = statusData.value?.camera_player || player.value || cameraNameInput.value;
  return renderChecklist({
    serverKnown: statusData.value !== null,
    serverActive: Boolean(statusData.value?.server_active),
    cameraPlayer,
    cameraOnline: isCameraOnline(players.value, cameraPlayer),
    viewer: viewerEmbedState(viewerUrl.value, viewerVisible.value),
    frameLoaded: viewerFrameLoaded.value,
  });
});

const STATUS_LABEL: Record<RenderChecklistStatus, string> = {
  pass: "Pass",
  fail: "Not yet",
  unknown: "Unknown",
  manual: "Check in viewer",
};
const STATUS_TONE: Record<RenderChecklistStatus, "ok" | "warn" | "muted" | "info"> = {
  pass: "ok",
  fail: "warn",
  unknown: "muted",
  manual: "info",
};

function persistSettings(): void {
  saveAutoplaySettings(storage, currentSettings());
}

function buildOrReport(): string | null {
  try {
    return buildAutoplayViewerUrl(currentSettings());
  } catch (e) {
    autoplayStatus.value = "error: " + (e instanceof Error ? e.message : String(e));
    return null;
  }
}

function applyToPreview(): void {
  const url = buildOrReport();
  if (!url) return;
  persistSettings();
  // Reuse the preview's own save+show path (validation + localStorage).
  viewerUrlInput.value = url;
  cockpit.persistViewerUrlFromInput();
  autoplayStatus.value =
    "Applied to preview — the embedded viewer now uses this autoplay URL (external rendering). Check the render checklist in the viewer itself.";
}

async function copyUrl(): Promise<void> {
  const url = buildOrReport();
  if (!url) return;
  persistSettings();
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(url);
      autoplayStatus.value = "Copied the autoplay viewer URL.";
    } else {
      autoplayStatus.value = "Clipboard unavailable — select the generated URL field and press Ctrl/Cmd+C.";
    }
  } catch (e) {
    autoplayStatus.value =
      "Copy failed (" + (e instanceof Error ? e.message : String(e)) + ") — select the generated URL field and press Ctrl/Cmd+C.";
  }
}

function openUrl(): void {
  const url = buildOrReport();
  if (!url) return;
  persistSettings();
  autoplayStatus.value = openViewerInNewTab(url).message;
}

async function launchTour(tourId: GuideTourId): Promise<void> {
  cockpit.closeHelp();
  await nextTick();
  // Let the drawer leave the layout so tour targets are visible.
  requestAnimationFrame(() => startGuide(tourId));
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape" && helpOpen.value) cockpit.closeHelp();
}
onMounted(() => window.addEventListener("keydown", onKeydown));
onUnmounted(() => window.removeEventListener("keydown", onKeydown));

const inputClass =
  "w-full rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400";
const labelClass = "mb-1 block text-[10px] font-semibold tracking-widest text-zinc-500 uppercase";
</script>

<template>
  <div
    v-if="helpOpen"
    class="fixed inset-0 z-50"
    role="dialog"
    aria-modal="true"
    aria-labelledby="help-center-title"
  >
    <div class="absolute inset-0 bg-black/60" aria-hidden="true" @click="cockpit.closeHelp()"></div>
    <aside
      id="help-center"
      class="absolute inset-x-0 bottom-0 flex h-[86dvh] w-full flex-col rounded-t-2xl border-t border-zinc-800 bg-zinc-950 shadow-2xl sm:top-0 sm:right-0 sm:left-auto sm:h-auto sm:max-w-md sm:rounded-none sm:border-t-0 sm:border-l"
    >
      <div class="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-zinc-700 sm:hidden" aria-hidden="true"></div>
      <div class="flex shrink-0 items-start justify-between gap-3 border-b border-zinc-800 px-4 py-3">
        <div class="min-w-0">
          <h2 id="help-center-title" class="text-sm font-bold tracking-tight text-zinc-50">Help center</h2>
          <p class="mt-0.5 text-xs text-zinc-400">
            When Minecraft appears in the preview: server on, camera joined, resources loaded — in the external viewer.
          </p>
        </div>
        <IconButton
          icon="x"
          size="sm"
          variant="ghost"
          aria-label="Close help center"
          title="Close the help center"
          @click="cockpit.closeHelp()"
        />
      </div>

      <div class="min-h-0 flex-1 space-y-6 overflow-y-auto px-4 py-4">
        <section aria-labelledby="help-checklist-title">
          <h3 id="help-checklist-title" class="text-[11px] font-semibold tracking-widest text-zinc-400 uppercase">
            Minecraft render checklist
          </h3>
          <p class="mt-1 text-xs text-zinc-500">
            This cockpit verifies the server, camera, and iframe load only. It cannot inspect cross-origin viewer
            pixels or DOM — resources, join, and visible Minecraft are checked in the viewer itself.
          </p>
          <ol class="mt-2 space-y-1.5" aria-label="Minecraft render checklist">
            <li
              v-for="item in checklist"
              :key="item.id"
              class="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2"
            >
              <div class="flex items-center gap-2">
                <span class="min-w-0 flex-1 truncate text-xs font-semibold text-zinc-100">{{ item.label }}</span>
                <StatusPill
                  class="shrink-0"
                  :label="STATUS_LABEL[item.status]"
                  :tone="STATUS_TONE[item.status]"
                  :dot="false"
                />
              </div>
              <p class="mt-0.5 text-xs text-zinc-400">{{ item.detail }}</p>
            </li>
          </ol>
        </section>

        <section aria-labelledby="help-preview-title">
          <h3 id="help-preview-title" class="text-[11px] font-semibold tracking-widest text-zinc-400 uppercase">
            Preview setup · autoplay URL
          </h3>
          <p class="mt-1 text-xs text-zinc-500">
            Builds the Horizon Web camera URL that joins as the camera player:
            <code class="font-mono text-[11px] text-zinc-300">?autoplay=1&amp;camera=1&amp;resources=local-resources.zip&amp;env=HORIZON_COSMETICS%3D0&amp;relay=…&amp;args=--control --server … --name … --render-distance 2</code>
          </p>
          <p class="mt-1 text-xs text-zinc-500">
            The builder includes
            <code class="font-mono text-[11px] text-zinc-300">env=HORIZON_COSMETICS=0</code>
            automatically (one-thread builds crash fetching cosmetics; harmless for a camera preview) and a low
            <code class="font-mono text-[11px] text-zinc-300">--render-distance 2</code>
            for embeds — raise it manually once the preview works.
          </p>
          <div class="mt-2 space-y-2.5">
            <label class="block">
              <span :class="labelClass">Viewer base URL</span>
              <input
                id="help-viewer-base"
                v-model="viewerBaseInput"
                type="url"
                :class="inputClass"
                placeholder="http://127.0.0.1:8080/"
                title="Horizon Web viewer address; an explicit path such as /horizon.html is preserved. Non-secret, saved locally on Apply/Copy/Open."
                aria-label="Viewer base URL"
              />
            </label>
            <label class="block">
              <span :class="labelClass">Server address</span>
              <input
                id="help-server-address"
                v-model="serverAddressInput"
                type="text"
                :class="inputClass"
                placeholder="127.0.0.1:25565"
                title="Game server address the viewer joins (--server). Non-secret."
                aria-label="Server address"
              />
            </label>
            <label class="block">
              <span :class="labelClass">Relay URL</span>
              <input
                id="help-relay-url"
                v-model="relayUrlInput"
                type="url"
                :class="inputClass"
                placeholder="ws://127.0.0.1:8081/"
                title="Horizon Web relay websocket URL (--relay via URL parameter). Non-secret."
                aria-label="Relay URL"
              />
            </label>
            <label class="block">
              <span :class="labelClass">Camera / player name</span>
              <input
                id="help-camera-name"
                v-model="cameraNameInput"
                type="text"
                :class="inputClass"
                placeholder="CameraBot"
                title="Name the viewer joins as (--name). Defaults to the /v1/status camera_player, then the header player field."
                aria-label="Camera player name"
                @input="cameraEdited = true"
              />
            </label>
            <label class="block">
              <span :class="labelClass">Generated URL</span>
              <input
                id="help-generated-url"
                :value="autoplayUrl"
                type="text"
                readonly
                :class="[inputClass, 'font-mono text-[11px]']"
                title="Generated autoplay viewer URL (relay and args are URL-encoded). Read-only; copy it manually if the clipboard is unavailable."
                aria-label="Generated autoplay viewer URL"
              />
            </label>
            <p v-if="autoplayError" class="text-xs text-amber-300">{{ autoplayError }}</p>
            <div class="flex flex-wrap gap-1.5">
              <IconButton
                id="help-apply-preview"
                icon="save"
                label="Apply to preview"
                variant="primary"
                title="Save this autoplay URL as the preview viewer URL (non-secret) and show the embedded preview"
                @click="applyToPreview"
              />
              <IconButton
                id="help-copy-url"
                icon="copy"
                label="Copy URL"
                title="Copy the generated autoplay viewer URL to the clipboard"
                @click="copyUrl"
              />
              <IconButton
                id="help-open-url"
                icon="external"
                label="Open in new tab"
                title="Open the generated autoplay viewer URL in a new tab (noopener, noreferrer)"
                @click="openUrl"
              />
            </div>
            <p class="text-xs text-zinc-500" role="status">{{ autoplayStatus }}</p>
          </div>
        </section>

        <section aria-labelledby="help-compat-title">
          <h3 id="help-compat-title" class="text-[11px] font-semibold tracking-widest text-zinc-400 uppercase">
            Viewer compatibility
          </h3>
          <ul class="mt-1 list-disc space-y-1 pl-4 text-xs text-zinc-400">
            <li>
              For embedded one-thread previews, use a no-threads Horizon Web build that needs no cross-origin
              isolation (<code class="font-mono text-[11px]">web/build.sh --no-threads</code>), or a compatible
              single-file/JSPI page when available.
            </li>
            <li>
              The normal threaded build needs cross-origin isolation from both the viewer host and the embedding
              page. This cockpit cannot make an external threaded viewer isolated; the iframe carries
              <code class="font-mono text-[11px]">allow="cross-origin-isolated"</code> to help compatible embeds, and
              “Open in new tab” always works around framing.
            </li>
            <li>
              Hardware GPU WebGPU is strongly recommended. Software SwiftShader may join but often loses the WebGPU
              device; on this VM, Chrome needed
              <code class="font-mono text-[11px]">--enable-unsafe-webgpu --enable-features=Vulkan,UseSkiaRenderer --ignore-gpu-blocklist</code>
              for NVIDIA Turing.
            </li>
            <li>“Viewer ready” only means the iframe <code class="font-mono text-[11px]">load</code> event fired — not that Minecraft pixels are visible.</li>
          </ul>
        </section>

        <section aria-labelledby="help-tours-title">
          <h3 id="help-tours-title" class="text-[11px] font-semibold tracking-widest text-zinc-400 uppercase">
            Guided tours
          </h3>
          <div class="mt-2 space-y-1.5">
            <button
              v-for="tourId in (['render-setup', 'camera-path', 'timelapse', 'layout'] as GuideTourId[])"
              :key="tourId"
              type="button"
              class="flex w-full cursor-pointer items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-left hover:border-zinc-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
              :title="`Start the ${GUIDE_TOURS[tourId].label} tour`"
              @click="launchTour(tourId)"
            >
              <span class="min-w-0 flex-1">
                <span class="block truncate text-xs font-semibold text-zinc-100">{{ GUIDE_TOURS[tourId].label }}</span>
                <span class="block truncate text-[11px] text-zinc-500">{{ GUIDE_TOURS[tourId].description }}</span>
              </span>
              <span class="shrink-0 text-[11px] font-semibold text-sky-300">Start</span>
            </button>
            <p class="text-[11px] text-zinc-600">The header Guide button runs the general tour.</p>
          </div>
        </section>

        <section aria-labelledby="help-trouble-title">
          <h3 id="help-trouble-title" class="text-[11px] font-semibold tracking-widest text-zinc-400 uppercase">
            Troubleshooting
          </h3>
          <div class="mt-2 space-y-1.5">
            <details
              v-for="item in HELP_TROUBLESHOOTING"
              :key="item.id"
              class="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2"
            >
              <summary class="cursor-pointer text-xs font-semibold text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400">
                {{ item.title }}
              </summary>
              <p class="mt-1 text-xs text-zinc-400">{{ item.body }}</p>
            </details>
          </div>
        </section>
      </div>
    </aside>
  </div>
</template>
