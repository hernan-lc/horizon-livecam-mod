<script setup lang="ts">
import { t } from "../i18n";
import MinecraftPresets from "./MinecraftPresets.vue";
import WorldPanel from "./WorldPanel.vue";
import LocalePicker from "./LocalePicker.vue";
import { computed } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { startEditorGuide } from "../lib/guide";
import StudioIcon from "./ui/StudioIcon.vue";
import IconButton from "./IconButton.vue";
import StatusPill from "./ui/StatusPill.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";
import ExportPanel from "./ExportPanel.vue";
import SphericalPanel from "./SphericalPanel.vue";

const cockpit = useCockpitContext();
const { token, player, statusData, statusConnection, connectionOpen, exportOpen } = cockpit;
const serverPill = computed(() => {
  if (statusConnection.value === "error") return { label: t('workspace.check'), tone: "warn" } as const;
  if (statusData.value?.server_active) return { label: t('workspace.online'), tone: "ok" } as const;
  return { label: statusData.value ? t('workspace.idle') : t('workspace.offline'), tone: "muted" } as const;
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
          <StudioIcon name="camera" />
        </span>
        <div>
          <h1>{{ t('workspace.brand') }}</h1>
          <span class="workspace-subtitle">{{ t('workspace.subtitle') }}</span>
        </div>
      </div>
      <div class="workspace-header-actions" :aria-label="t('workspace.actions')">
        <LocalePicker />
        <StatusPill class="workspace-server-pill" :label="serverPill.label" :tone="serverPill.tone" />
        <IconButton id="connection-open" icon="power" :label="t('workspace.connection')" size="sm" :aria-label="t('workspace.connection')" @click="connectionOpen = true" />
        <MinecraftPresets />
        <IconButton id="help-open" icon="help" size="sm" variant="ghost" :aria-label="t('workspace.help')" :title="t('workspace.help')" @click="cockpit.openHelp" />
        <IconButton icon="book" size="sm" variant="ghost" :aria-label="t('workspace.guide')" :title="t('workspace.guide')" @click="startEditorGuide" />
        <IconButton id="workspace-export" icon="download" :label="t('workspace.backups')" size="sm" :aria-label="t('workspace.backups')" @click="exportOpen = true" />
        <WorldPanel />
      </div>
      <SphericalPanel />
    </div>
    <WorkspaceDialog v-model="connectionOpen" :title="t('workspace.connectionTitle')" title-id="connection-title">
      <form class="space-y-3" @submit.prevent="connect">
        <label for="token" class="workspace-field">{{ t('workspace.sessionToken') }}
          <input id="token" v-model="token" type="password" autocomplete="off" :placeholder="t('workspace.bearerToken')" />
        </label>
        <label for="player" class="workspace-field">{{ t('workspace.cameraPlayer') }}
          <input id="player" v-model="player" autocomplete="off" :placeholder="t('workspace.serverDefault')" />
        </label>
        <p class="text-xs text-zinc-400">{{ t('workspace.tokenNote') }}</p>
        <button type="submit" class="workspace-button workspace-button-primary">{{ t('workspace.connect') }}</button>
      </form>
    </WorkspaceDialog>
    <WorkspaceDialog v-model="exportOpen" :title="t('workspace.backups')" title-id="project-json-title">
      <ExportPanel />
    </WorkspaceDialog>
  </header>
</template>
