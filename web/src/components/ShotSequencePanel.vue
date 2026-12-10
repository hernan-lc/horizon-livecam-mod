<script setup lang="ts">
import { computed, ref } from "vue";
import { t } from "../i18n";
import { useCockpitContext } from "../composables/useCockpit";
import { MAX_PROJECT_BYTES } from "../lib/panelLogic";
import { MAX_SHOT_NAME, MAX_SHOTS, SHOT_LIST_KIND } from "../lib/shotSequence";
import { timecode } from "../lib/pathTimeline";
import IconButton from "./IconButton.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";

const cockpit = useCockpitContext();
const { shots, running, stopping, current, addDraft, importProject, importSequence, move, remove, select, download, play, stop } = cockpit.sequence;
const open = ref(false);
const name = ref("");
const fileIssue = ref(false);
const filesPending = ref(false);
const total = computed(() => timecode(shots.value.reduce((ms, shot) => ms + shot.durationMs, 0)));
const canAdd = computed(() => !running.value && shots.value.length < MAX_SHOTS);
const label = computed(() => t(running.value ? "sequence.stop" : "sequence.open"));

async function addFiles(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  fileIssue.value = false;
  if (files.length > MAX_SHOTS - shots.value.length || files.some(file => file.size > MAX_PROJECT_BYTES)) { fileIssue.value = true; return; }
  filesPending.value = true;
  try {
    for (const file of files) {
      const text = await file.text();
      if (JSON.parse(text)?.kind === SHOT_LIST_KIND) importSequence(text);
      else importProject(file.name.replace(/\.json$/i, ""), text);
    }
  } catch {
    fileIssue.value = true;
  } finally {
    filesPending.value = false;
  }
}
function add(): void {
  addDraft(name.value.trim() || t("sequence.defaultName", { number: shots.value.length + 1 }));
  name.value = "";
}
function run(): void { open.value = false; void play(); }
</script>

<template>
  <div class="sequence-control">
    <IconButton id="sequence-open" icon="layers" size="sm" variant="ghost"
      :label="t('sequence.open')" :aria-label="t('sequence.open')" :title="t('sequence.open')" @click="open = true" />
    <span v-if="current" class="sequence-now" role="status">{{ current.name }}</span>
  </div>
  <WorkspaceDialog v-model="open" :title="t('sequence.open')" title-id="shot-sequence-title">
    <div class="space-y-3">
      <p class="text-sm text-zinc-300">{{ t("sequence.note") }}</p>
      <div v-if="canAdd" class="flex flex-wrap items-end gap-2">
        <label for="sequence-name" class="workspace-field min-w-0 grow">{{ t("sequence.name") }}
          <input id="sequence-name" v-model="name" :maxlength="MAX_SHOT_NAME" />
        </label>
        <button id="sequence-add" type="button" class="workspace-button" :disabled="filesPending" @click="add">{{ t("sequence.add") }}</button>
      </div>
      <label v-if="canAdd" for="sequence-files" class="workspace-field">{{ t("sequence.files") }}
        <input id="sequence-files" type="file" accept=".json,application/json" multiple :disabled="filesPending" @change="addFiles" />
      </label>
      <p v-if="fileIssue" class="text-xs text-red-300" role="alert">{{ t("sequence.invalidProject") }}</p>
      <ol id="sequence-list" class="space-y-1" :aria-label="t('sequence.open')">
        <li v-for="(shot, index) in shots" :key="index" class="sequence-row">
          <span class="min-w-0 truncate"><span class="mr-2 text-zinc-400">{{ index + 1 }}.</span>{{ shot.name }}</span>
          <code class="text-xs text-zinc-300">{{ timecode(shot.durationMs) }}</code>
          <div class="flex">
            <IconButton icon="edit" size="sm" variant="ghost" :aria-label="t('sequence.load')" :title="t('sequence.load')" :disabled="running" @click="select(index); open = false" />
            <IconButton icon="chevronUp" size="sm" variant="ghost" :aria-label="t('sequence.up')" :title="t('sequence.up')" :disabled="running || index === 0" @click="move(index, -1)" />
            <IconButton icon="chevronDown" size="sm" variant="ghost" :aria-label="t('sequence.down')" :title="t('sequence.down')" :disabled="running || index === shots.length - 1" @click="move(index, 1)" />
            <IconButton icon="trash" size="sm" variant="ghost" :aria-label="t('sequence.remove')" :title="t('sequence.remove')" :disabled="running" @click="remove(index)" />
          </div>
        </li>
      </ol>
      <div class="flex flex-wrap items-center gap-2">
        <button v-if="running" id="sequence-stop" type="button" class="workspace-button workspace-button-danger"
          :disabled="stopping" @click="stop">{{ label }}</button>
        <button v-else id="sequence-play" type="button" class="workspace-button workspace-button-primary"
          :disabled="!shots.length || filesPending || cockpit.playingRequest.value" @click="run">{{ t("sequence.play") }}</button>
        <button type="button" class="workspace-button" :disabled="!shots.length" @click="download">{{ t("sequence.export") }}</button>
        <span v-if="shots.length" class="ml-auto font-mono text-xs" :title="t('timeline.duration')">{{ total }}</span>
      </div>
    </div>
  </WorkspaceDialog>
</template>
