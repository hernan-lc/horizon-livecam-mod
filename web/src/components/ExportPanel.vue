<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import { t } from "../i18n";
import { useCockpitContext } from "../composables/useCockpit";
import IconButton from "./IconButton.vue";
import ActionGroup from "./ui/ActionGroup.vue";
import FormField from "./ui/FormField.vue";

const cockpit = useCockpitContext();
const { exportOpen, exportText, importText, keyframes, bookmarks } = cockpit;
const replace = ref(false);
watch(exportOpen, (open) => { if (!open) replace.value = false; });
const cancelImport = ref<HTMLButtonElement | null>(null);
const applyButton = ref<InstanceType<typeof IconButton> | null>(null);

async function requestImport(): Promise<void> {
  if (!keyframes.value.length && !bookmarks.value.length) { cockpit.importExport(); return; }
  replace.value = true;
  await nextTick();
  cancelImport.value?.focus();
}

async function closeConfirmation(): Promise<void> {
  replace.value = false;
  await nextTick();
  applyButton.value?.focus();
}
</script>

<template>
  <div>
    <p class="mb-3 text-xs text-zinc-400">{{ t("project.note") }}</p>
    <ActionGroup compact :label="t('project.actions')">
      <IconButton id="export-generate" icon="layers" size="sm" :label="t('project.generate')" @click="cockpit.generateExport" />
      <IconButton id="export-copy" icon="copy" size="sm" :label="t('common.copy')" @click="cockpit.copyExport" />
      <IconButton id="export-download" icon="download" size="sm" :label="t('project.download')" @click="cockpit.downloadExport" />
    </ActionGroup>
    <textarea id="export-out" v-model="exportText" rows="5" readonly class="workspace-input mt-1.5 w-full font-mono"
      :placeholder="t('project.outputPlaceholder')" :aria-label="t('project.output')"></textarea>
    <FormField :label="t('project.import')" for-id="import-in" class="mt-2">
      <textarea id="import-in" v-model="importText" rows="4" class="workspace-input w-full font-mono"
        :placeholder="t('project.importPlaceholder')" @input="replace = false"></textarea>
    </FormField>
    <div v-if="replace" class="mt-2 rounded border border-zinc-700 p-2" @keydown.esc.stop.prevent="closeConfirmation">
      <p class="mb-2 text-xs text-zinc-300">{{ t("project.replaceNote") }}</p>
      <div class="flex flex-wrap gap-2">
        <button ref="cancelImport" type="button" class="workspace-button" @click="closeConfirmation">{{ t("common.cancel") }}</button>
        <button type="button" class="workspace-button workspace-button-danger"
          @click="cockpit.importExport(); closeConfirmation()">{{ t("project.replace") }}</button>
      </div>
    </div>
    <IconButton v-else ref="applyButton" id="import-apply" icon="upload" size="sm" class="mt-1.5"
      :label="t('project.import')" :disabled="!importText.trim()" @click="requestImport" />
  </div>
</template>
