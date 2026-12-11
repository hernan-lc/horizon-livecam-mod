<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import { t } from "../i18n";
import { useCockpitContext } from "../composables/useCockpit";
import IconButton from "./IconButton.vue";
import ActionGroup from "./ui/ActionGroup.vue";
import { MAX_PROJECT_BYTES } from "../lib/panelLogic";
import { MAX_STUDIO_SHOTS } from "../lib/studioProject";
import FormField from "./ui/FormField.vue";

const cockpit = useCockpitContext();
const { exportOpen, exportText, importText, keyframes, bookmarks, sequence } = cockpit;
const { shots, editingLocked } = sequence;
const advanced = ref(false);
const replace = ref(false);
const choosingFile = ref(false);
const fileError = ref<"project.fileSize" | "project.fileRead">();
const restoreIssue = ref(false);
const restoring = ref(false);

watch(exportOpen, (open) => {
  if (!open) {
    replace.value = false;
    fileError.value = undefined;
    restoreIssue.value = false;
    advanced.value = false;
  }
});
const cancelImport = ref<HTMLButtonElement | null>(null);
const applyButton = ref<InstanceType<typeof IconButton> | null>(null);

async function requestImport(): Promise<void> {
  if (!keyframes.value.length && !bookmarks.value.length) { cockpit.importExport(); return; }
  replace.value = true;
  await nextTick();
  cancelImport.value?.focus();
}

async function chooseFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  advanced.value = true;
  fileError.value = undefined;
  replace.value = false;
  if (file.size > MAX_PROJECT_BYTES) { fileError.value = "project.fileSize"; return; }
  choosingFile.value = true;
  try {
    importText.value = await file.text();
  } catch {
    fileError.value = "project.fileRead";
  } finally {
    choosingFile.value = false;
  }
}

async function restoreFiles(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  restoreIssue.value = false;
  if (!files.length || editingLocked.value) return;
  if (files.length > MAX_STUDIO_SHOTS - shots.value.length || files.some(file => file.size > MAX_PROJECT_BYTES)) {
    restoreIssue.value = true;
    return;
  }
  restoring.value = true;
  try {
    const backups = await Promise.all(files.map(async file => ({
      name: file.name.replace(/\.json$/i, ""), text: await file.text(),
    })));
    restoreIssue.value = !sequence.importBackups(backups);
  } catch { restoreIssue.value = true; }
  finally { restoring.value = false; }
}

async function closeConfirmation(): Promise<void> {
  replace.value = false;
  await nextTick();
  applyButton.value?.focus();
}
</script>

<template>
  <div class="space-y-3">
    <p class="text-xs text-zinc-300">{{ t("project.backupNote") }}</p>
    <ActionGroup compact :label="t('project.actions')">
      <IconButton id="backup-save" icon="download" size="sm" variant="primary"
        :label="t('project.saveBackup')" :disabled="!shots.length" @click="sequence.download" />
    </ActionGroup>
    <FormField :label="t('project.importBackup')" for-id="sequence-files">
      <input id="sequence-files" type="file" accept=".json,application/json" multiple :disabled="restoring || editingLocked || shots.length >= MAX_STUDIO_SHOTS"
        class="block w-full text-xs file:mr-2 file:rounded file:border file:border-zinc-700 file:bg-zinc-800 file:px-2 file:py-1 file:text-zinc-100" @change="restoreFiles" />
    </FormField>
    <p v-if="restoreIssue" class="text-xs text-red-300" role="alert">{{ t("sequence.invalidProject") }}</p>
    <div class="border-t border-zinc-700 pt-2">
      <IconButton id="backup-advanced-toggle" :icon="advanced ? 'chevronUp' : 'chevronDown'" size="sm" variant="ghost"
        :aria-expanded="advanced" aria-controls="backup-advanced" :label="t('project.legacy')"
        @click="advanced = !advanced" />
      <div v-if="advanced" id="backup-advanced" class="mt-2 space-y-2">
        <p class="text-xs text-zinc-400">{{ t("project.note") }}</p>
        <ActionGroup compact :label="t('project.actions')">
          <IconButton id="export-generate" icon="layers" size="sm" :label="t('project.generate')" @click="cockpit.generateExport" />
          <IconButton id="export-copy" icon="copy" size="sm" :label="t('common.copy')" @click="cockpit.copyExport" />
          <IconButton id="export-download" icon="download" size="sm" :label="t('project.download')" @click="cockpit.downloadExport" />
        </ActionGroup>
        <textarea id="export-out" v-model="exportText" rows="4" readonly class="workspace-input w-full font-mono"
          :placeholder="t('project.outputPlaceholder')" :aria-label="t('project.output')"></textarea>
        <FormField :label="t('project.chooseFile')" for-id="project-file">
          <input id="project-file" type="file" accept=".json,application/json"
            class="block w-full text-xs file:mr-2 file:rounded file:border file:border-zinc-700 file:bg-zinc-800 file:px-2 file:py-1 file:text-zinc-100"
            :disabled="choosingFile || editingLocked" @change="chooseFile" />
        </FormField>
        <p v-if="fileError" class="text-xs text-red-300" role="alert">{{ t(fileError) }}</p>
        <FormField :label="t('project.import')" for-id="import-in">
          <textarea id="import-in" v-model="importText" rows="3" class="workspace-input w-full font-mono"
            :placeholder="t('project.importPlaceholder')" @input="replace = false"></textarea>
        </FormField>
        <div v-if="replace" class="rounded border border-zinc-700 p-2" @keydown.esc.stop.prevent="closeConfirmation">
          <p class="mb-2 text-xs text-zinc-300">{{ t("project.replaceNote") }}</p>
          <div class="flex flex-wrap gap-2">
            <button ref="cancelImport" type="button" class="workspace-button" @click="closeConfirmation">{{ t("common.cancel") }}</button>
            <button type="button" class="workspace-button workspace-button-danger" :disabled="editingLocked"
              @click="cockpit.importExport(); closeConfirmation()">{{ t("project.replace") }}</button>
          </div>
        </div>
        <IconButton v-else ref="applyButton" id="import-apply" icon="upload" size="sm"
          :label="t('project.import')" :disabled="!importText.trim() || choosingFile || editingLocked" @click="requestImport" />
      </div>
    </div>
  </div>
</template>
