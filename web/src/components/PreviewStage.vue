<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { ICON_PATHS } from "../lib/icons";
import IconButton from "./IconButton.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";

const cockpit = useCockpitContext();
const { viewerUrlInput, viewerUrl, viewerVisible, viewerStatus, viewerFrameLoaded, viewerFrameKey, statusData, player } = cockpit;
const settingsOpen = ref(false);
const showFrame = computed(() => Boolean(viewerVisible.value && viewerUrl.value));
const camera = computed(() => player.value.trim() || statusData.value?.camera_player || "Server camera");
watch(() => [viewerUrl.value, viewerVisible.value], () => { viewerFrameLoaded.value = false; });

function verify(): void {
  viewerFrameLoaded.value = false;
  viewerFrameKey.value += 1;
  cockpit.refreshLive();
}

function connectViewer(): void {
  cockpit.saveViewer();
  if (!viewerStatus.value.startsWith("error:") && viewerUrl.value) settingsOpen.value = false;
}
</script>

<template>
  <section id="preview-stage" aria-label="Preview" class="studio-preview">
    <div class="workspace-panel-bar">
      <div class="workspace-panel-label">
        <h2>Preview</h2>
        <span class="text-zinc-500">/</span>
        <span class="truncate text-xs text-zinc-400">{{ camera }}</span>
      </div>
      <div class="flex shrink-0 items-center gap-1">
        <IconButton id="preview-verify" icon="refresh" size="sm" variant="ghost" aria-label="Refresh preview and server status" title="Refresh preview and server status" @click="verify" />
        <IconButton id="viewer-open" icon="external" size="sm" variant="ghost" aria-label="Open viewer in new tab" title="Open viewer in new tab" :disabled="!viewerUrl" @click="cockpit.openViewer" />
        <IconButton id="viewer-toggle" :icon="viewerVisible ? 'eyeOff' : 'eye'" size="sm" variant="ghost" :aria-label="viewerVisible ? 'Hide preview' : 'Show preview'" :disabled="!viewerUrl" @click="cockpit.toggleViewer" />
        <IconButton id="viewer-settings" icon="edit" size="sm" variant="ghost" aria-label="Viewer settings" title="Viewer settings" @click="settingsOpen = true" />
      </div>
    </div>

    <div class="studio-preview-viewport">
      <iframe v-if="showFrame" :key="viewerFrameKey" id="viewer-frame" :src="viewerUrl"
        title="External Horizon viewer" allow="cross-origin-isolated" referrerpolicy="no-referrer"
        allowfullscreen @load="viewerFrameLoaded = true" />
      <div v-else class="preview-placeholder">
        <div class="placeholder-corners" aria-hidden="true"><i/><i/><i/><i/></div>
        <span class="preview-placeholder-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path v-for="d in ICON_PATHS.film" :key="d" :d="d" />
          </svg>
        </span>
        <h3>{{ viewerUrl ? "Preview hidden" : "No viewer connected" }}</h3>
        <p v-if="!viewerUrl">Connect a Horizon viewer to frame your shots.</p>
        <button type="button" class="workspace-button workspace-button-primary" @click="viewerUrl ? cockpit.toggleViewer() : (settingsOpen = true)">
          {{ viewerUrl ? "Show preview" : "Connect viewer" }}
        </button>
      </div>
    </div>

    <WorkspaceDialog v-model="settingsOpen" title="Preview viewer" title-id="viewer-settings-title">
      <form class="space-y-3" @submit.prevent="connectViewer">
        <label class="workspace-field" for="viewer-url">Viewer URL
          <input id="viewer-url" v-model="viewerUrlInput" type="url" spellcheck="false" placeholder="https://…" />
        </label>
        <p class="text-xs text-zinc-400">Saved locally. Use a non-secret URL. This panel does not render video itself.</p>
        <p v-if="viewerStatus.startsWith('error:')" class="text-sm text-red-300" role="alert">{{ viewerStatus }}</p>
        <button id="viewer-save" type="submit" class="workspace-button workspace-button-primary">Save viewer</button>
      </form>
    </WorkspaceDialog>
  </section>
</template>
