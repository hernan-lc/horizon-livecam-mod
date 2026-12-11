<script setup lang="ts">
import { t } from "../i18n";
import { ref } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import StickyStatus from "./StickyStatus.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";

const { outText } = useCockpitContext();
const open = ref(false);
</script>

<template>
  <footer class="workspace-footer">
    <StickyStatus />
    <button type="button" class="workspace-log-button" @click="open = true">{{ t('log.label') }}</button>
    <WorkspaceDialog v-model="open" :title="t('log.heading')" title-id="workspace-log-title">
      <pre id="out" class="max-h-72 overflow-auto font-mono text-xs break-words whitespace-pre-wrap text-zinc-300">{{ outText }}</pre>
    </WorkspaceDialog>
  </footer>
</template>
