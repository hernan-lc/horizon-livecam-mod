<script setup lang="ts">
import { computed } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { startEditorGuide } from "../lib/guide";
import { ICON_PATHS } from "../lib/icons";
import IconButton from "./IconButton.vue";
import StatusPill from "./ui/StatusPill.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";
import ExportPanel from "./ExportPanel.vue";

const cockpit = useCockpitContext();
const { token, player, statusData, statusConnection, connectionOpen, exportOpen } = cockpit;
const serverPill = computed(() => {
  if (statusConnection.value === "error") return { label: "Check connection", tone: "warn" } as const;
  if (statusData.value?.server_active) return { label: "Server online", tone: "ok" } as const;
  return { label: statusData.value ? "Server idle" : "Not connected", tone: "muted" } as const;
});

function connect(): void {
  connectionOpen.value = false;
  cockpit.refreshLive();
}
</script>

<template>
  <header class="workspace-header shrink-0">
    <div class="workspace-header-main">
      <div class="workspace-brand">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path v-for="d in ICON_PATHS.camera" :key="d" :d="d" />
          </svg>
        </span>
        <div>
          <h1>LiveCam Studio</h1>
          <span class="workspace-subtitle">Horizon camera editor</span>
        </div>
      </div>
      <div class="workspace-header-actions" aria-label="Workspace actions">
        <StatusPill class="workspace-server-pill" :label="serverPill.label" :tone="serverPill.tone" />
        <IconButton id="connection-open" icon="power" label="Connection" size="sm" aria-label="Connection" @click="connectionOpen = true" />
        <IconButton id="help-open" icon="help" size="sm" variant="ghost" aria-label="Help center" title="Help center" @click="cockpit.openHelp" />
        <IconButton icon="book" size="sm" variant="ghost" aria-label="Editor guide" title="Editor guide" @click="startEditorGuide" />
        <IconButton id="workspace-export" icon="download" label="Project JSON" size="sm" aria-label="Project JSON" title="Import or export project JSON (not video)" @click="exportOpen = true" />
      </div>
    </div>
    <WorkspaceDialog v-model="connectionOpen" title="Server connection" title-id="connection-title">
      <form class="space-y-3" @submit.prevent="connect">
        <label for="token" class="workspace-field">Session token
          <input id="token" v-model="token" type="password" autocomplete="off" placeholder="Bearer token" />
        </label>
        <label for="player" class="workspace-field">Camera player
          <input id="player" v-model="player" autocomplete="off" placeholder="Server default" />
        </label>
        <p class="text-xs text-zinc-400">The token stays in this session and is never exported.</p>
        <button type="submit" class="workspace-button workspace-button-primary">Connect / refresh</button>
      </form>
    </WorkspaceDialog>
    <WorkspaceDialog v-model="exportOpen" title="Project JSON" title-id="project-json-title">
      <ExportPanel />
    </WorkspaceDialog>
  </header>
</template>
