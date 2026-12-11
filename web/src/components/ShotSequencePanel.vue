<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { t } from "../i18n";
import { useCockpitContext } from "../composables/useCockpit";
import { playbackShot } from "../lib/studioProject";
import { timecode } from "../lib/pathTimeline";
import IconButton from "./IconButton.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";

const cockpit = useCockpitContext();
const sequence = cockpit.sequence;
const { shots, selectedId, running, stopping, current, canPlay, editingLocked } = sequence;
const open = ref(false);
const paths = computed(() => shots.value.map(shot => playbackShot(shot)));
const total = computed(() => timecode(paths.value.reduce((ms, path) => ms + (path?.durationMs ?? 0), 0)));
async function openBackups(): Promise<void> {
  open.value = false;
  await nextTick();
  cockpit.exportOpen.value = true;
}

async function edit(id: string): Promise<void> {
  sequence.select(id);
  open.value = false;
  await nextTick();
  document.querySelector<HTMLInputElement>("#timeline-shot-name")?.focus();
}
async function remove(id: string): Promise<void> {
  sequence.remove(id);
  await nextTick();
  (document.querySelector<HTMLButtonElement>("#sequence-list .sequence-shot-select[aria-current]") ??
    document.querySelector<HTMLButtonElement>("#sequence-list .sequence-shot-select") ?? document.querySelector<HTMLButtonElement>("#sequence-backups"))?.focus();
}
function run(): void { open.value = false; void sequence.play(); }
</script>

<template>
  <div class="sequence-control">
    <IconButton id="sequence-open" icon="layers" size="sm" variant="ghost"
      :label="t('sequence.open')" :aria-label="t('sequence.open')" @click="open = true" />
    <span v-if="current" class="sequence-now" role="status">{{ sequence.label(current) }}</span>
  </div>
  <WorkspaceDialog v-model="open" :title="t('sequence.open')" title-id="shot-sequence-title">
    <div class="space-y-3">
      <p class="text-xs text-zinc-300">{{ t("sequence.note") }}</p>
      <ol id="sequence-list" class="space-y-1" :aria-label="t('sequence.open')">
        <li v-for="(shot, index) in shots" :key="shot.id" class="sequence-row">
          <button type="button" class="sequence-shot-select" :aria-current="selectedId === shot.id ? 'true' : undefined"
            :disabled="editingLocked" :title="t('sequence.editShot', { shot: shot.name })" @click="edit(shot.id)">
            <span class="mr-1.5 tabular-nums text-zinc-400">{{ index + 1 }}.</span>{{ shot.name }}
          </button>
          <code class="sequence-duration">{{ paths[index] ? timecode(paths[index].durationMs) : t('sequence.draft') }}</code>
          <div class="flex">
            <IconButton icon="chevronUp" size="sm" variant="ghost" :aria-label="t('sequence.up')" :title="t('sequence.up')" :disabled="editingLocked || index === 0" @click="sequence.move(shot.id, -1)" />
            <IconButton icon="chevronDown" size="sm" variant="ghost" :aria-label="t('sequence.down')" :title="t('sequence.down')" :disabled="editingLocked || index === shots.length - 1" @click="sequence.move(shot.id, 1)" />
            <IconButton icon="trash" size="sm" variant="ghost" :aria-label="t('sequence.remove')" :title="t('sequence.remove')" :disabled="editingLocked" @click="remove(shot.id)" />
          </div>
        </li>
      </ol>
      <div class="flex flex-wrap items-center gap-2">
        <button v-if="running" id="sequence-stop" type="button" class="workspace-button workspace-button-danger"
          :disabled="stopping" @click="sequence.stop">{{ t("sequence.stop") }}</button>
        <button v-else id="sequence-play" type="button" class="workspace-button workspace-button-primary"
          :disabled="!canPlay || editingLocked" @click="run">{{ t("sequence.play") }}</button>
        <button id="sequence-backups" type="button" class="workspace-button" @click="openBackups">{{ t("workspace.backups") }}</button>
        <span v-if="shots.length" class="ml-auto font-mono text-xs" :title="t('timeline.duration')">{{ total }}</span>
      </div>
    </div>
  </WorkspaceDialog>
</template>
