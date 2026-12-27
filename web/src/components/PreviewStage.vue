<script setup lang="ts">
import { t } from "../i18n";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import StudioIcon from "./ui/StudioIcon.vue";
import IconButton from "./IconButton.vue";
import CameraPilotPanel from "./CameraPilotPanel.vue";
import ShotMap from "./ShotMap.vue";
import TakeRecorder from "./TakeRecorder.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";

const cockpit = useCockpitContext();
const { viewerUrlInput, viewerUrl, viewerVisible, viewerStatus, viewerError, viewerFrameLoaded, viewerFrameKey, statusData, player } = cockpit;
const settingsOpen = ref(false);
const viewport = ref<HTMLElement | null>(null);
const showWorld = computed(() => !!cockpit.world.base && !viewerUrl.value);
const showPlan = computed(() => !viewerUrl.value && cockpit.keyframes.value.length > 0);
const showFrame = computed(() => Boolean(viewerVisible.value && viewerUrl.value));
const fullscreen = ref(false);
const fullscreenSupported = typeof document !== "undefined" && document.fullscreenEnabled;
function syncFullscreen(): void { fullscreen.value = document.fullscreenElement === viewport.value && viewport.value !== null; }
async function toggleFullscreen(): Promise<void> {
  if (!viewport.value) return;
  try {
    if (document.fullscreenElement === viewport.value) await document.exitFullscreen();
    else await viewport.value.requestFullscreen();
  } catch { /* the browser may deny this in an embedded window */ }
}
onMounted(() => document.addEventListener("fullscreenchange", syncFullscreen));
onUnmounted(() => document.removeEventListener("fullscreenchange", syncFullscreen));
const camera = computed(() => showWorld.value ? t('world.title') : player.value.trim() || statusData.value?.camera_player || t('preview.serverCamera'));
watch(() => [viewerUrl.value, viewerVisible.value], () => { viewerFrameLoaded.value = false; });

function verify(): void {
  viewerFrameLoaded.value = false;
  viewerFrameKey.value += 1;
  cockpit.refreshLive();
}

function connectViewer(): void {
  cockpit.saveViewer();
  if (!viewerError.value && viewerUrl.value) settingsOpen.value = false;
}
</script>

<template>
  <section id="preview-stage" :aria-label="t('preview.heading')" class="studio-preview studio-preview-with-pilot">
    <div class="workspace-panel-bar">
      <div class="workspace-panel-label">
        <h2>{{ t('preview.heading') }}</h2>
        <span class="text-zinc-500">/</span>
        <span class="truncate text-xs text-zinc-400">{{ camera }}</span>
      </div>
      <div class="preview-toolbar-actions flex shrink-0 items-center gap-1">
        <CameraPilotPanel :ready="showFrame && viewerFrameLoaded" />
        <TakeRecorder :viewport="viewport" :preview-ready="showFrame && viewerFrameLoaded" />
        <IconButton id="preview-verify" icon="refresh" size="sm" variant="ghost" :aria-label="t('preview.refresh')" :title="t('preview.refresh')" @click="verify" />
        <IconButton id="viewer-open" icon="external" size="sm" variant="ghost" :aria-label="t('preview.open')" :title="t('preview.open')" :disabled="!viewerUrl" @click="cockpit.openViewer" />
        <IconButton id="viewer-toggle" :icon="viewerVisible ? 'eyeOff' : 'eye'" size="sm" variant="ghost" :aria-label="t(viewerVisible ? 'preview.hide' : 'preview.show')" :disabled="!viewerUrl" @click="cockpit.toggleViewer" />
        <IconButton id="viewer-fullscreen" icon="fullscreen" size="sm" variant="ghost"
          :aria-label="t('preview.fullscreen')" :title="t('preview.fullscreen')"
          :disabled="!showFrame || !fullscreenSupported" @click="toggleFullscreen" />
        <IconButton id="viewer-settings" icon="edit" size="sm" variant="ghost" :aria-label="t('preview.settings')" :title="t('preview.settings')" @click="settingsOpen = true" />
      </div>
    </div>

    <div ref="viewport" class="studio-preview-viewport">
      <button v-if="fullscreen" type="button" class="workspace-button fullscreen-exit" @click="toggleFullscreen">
        {{ t("preview.exitFullscreen") }}
      </button>
      <iframe v-if="showFrame" :key="viewerFrameKey" id="viewer-frame" :src="viewerUrl"
        :title="t('preview.frame')" allow="cross-origin-isolated" referrerpolicy="no-referrer"
        allowfullscreen @load="viewerFrameLoaded = true" />
      <div v-else class="preview-placeholder" :class="{ 'with-plan': showPlan }">
        <div class="placeholder-corners" aria-hidden="true"><i/><i/><i/><i/></div>
        <template v-if="showPlan">
          <h3>{{ t("preview.plan") }}</h3>
          <ShotMap />
        </template>
        <template v-else-if="showWorld">
          <span class="preview-placeholder-icon"><StudioIcon name="layers" /></span>
          <h3>{{ t('preview.sceneReady') }}</h3>
          <p>{{ t('preview.sceneNote') }}</p>
        </template>
        <template v-else>
          <span class="preview-placeholder-icon"><StudioIcon name="film" /></span>
          <h3>{{ viewerUrl ? t('preview.hidden') : t('preview.empty') }}</h3>
          <p v-if="!viewerUrl">{{ t('preview.emptyNote') }}</p>
        </template>
        <button v-if="showWorld" id="preview-world" type="button" class="workspace-button workspace-button-primary"
          aria-haspopup="dialog" @click="cockpit.world.open.value = true">
          {{ t('preview.openScene') }}
        </button>
        <button v-else type="button" class="workspace-button workspace-button-primary" @click="viewerUrl ? cockpit.toggleViewer() : (settingsOpen = true)">
          {{ viewerUrl ? t('preview.show') : t('preview.connect') }}
        </button>
      </div>
    </div>

    <div id="pilot-overlay-outlet"></div>

    <WorkspaceDialog v-model="settingsOpen" :title="t('preview.dialog')" title-id="viewer-settings-title">
      <form class="space-y-3" @submit.prevent="connectViewer">
        <label class="workspace-field" for="viewer-url">{{ t('preview.url') }}
          <input id="viewer-url" v-model="viewerUrlInput" type="url" spellcheck="false" placeholder="https://…" :aria-invalid="Boolean(viewerError)"
            :aria-describedby="viewerError ? 'viewer-url-error' : undefined" />
        </label>
        <p class="text-xs text-zinc-400">{{ t('preview.note') }}</p>
        <p v-if="viewerError" id="viewer-url-error" class="text-sm text-red-300" role="alert">{{ viewerStatus }}</p>
        <button id="viewer-save" type="submit" class="workspace-button workspace-button-primary">{{ t('preview.save') }}</button>
      </form>
    </WorkspaceDialog>
  </section>
</template>
