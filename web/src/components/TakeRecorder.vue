<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { t } from "../i18n";
import { useTakeRecorder } from "../composables/useTakeRecorder";
import { MAX_TAKE_SECONDS } from "../lib/recording";
import IconButton from "./IconButton.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";
import { downloadBlob } from "../lib/downloadBlob";

const props = defineProps<{ viewport: HTMLElement | null; previewReady: boolean }>();
const open = ref(false);
const { supported, stage, failure, take, limited, start, stop } = useTakeRecorder();
const busy = computed(() => stage.value === "choosing" || stage.value === "saving");
const isRecording = computed(() => stage.value === "recording");
const recordLabel = computed(() => t(isRecording.value ? "record.stop" : "record.start"));
const message = computed(() =>
  !supported ? t("record.unsupported") : !props.previewReady ? t("record.needPreview") : t("record.instructions", { seconds: MAX_TAKE_SECONDS }),
);

watch(() => props.previewReady, (ready) => { if (!ready) stop(); });
watch(failure, (error) => { if (error) open.value = true; });

async function begin(): Promise<void> {
  if (props.viewport && props.previewReady && await start(props.viewport, () => props.previewReady)) open.value = false;
}

function download(): void {
  if (take.value) downloadBlob(take.value.blob, take.value.filename);
}
</script>

<template>
  <div class="flex shrink-0 items-center gap-1">
    <span v-if="isRecording" class="take-indicator" role="status">{{ t("record.live") }}</span>
    <IconButton v-if="take && !isRecording && !busy" id="take-download" icon="download"
      variant="ghost" size="sm" :aria-label="t('record.download')" :title="t('record.download')" @click="download" />
    <IconButton id="take-record" :icon="isRecording ? 'stop' : 'record'" size="sm"
      :variant="isRecording ? 'danger' : 'ghost'" :disabled="busy"
      :aria-label="recordLabel" :title="recordLabel"
      @click="isRecording ? stop() : (open = true)" />
    <span v-if="stage === 'saving'" class="sr-only" role="status">{{ t("record.saving") }}</span>
    <span v-else-if="take && stage === 'idle'" class="sr-only" role="status">
      {{ t(limited ? "record.limit" : "record.ready") }}
    </span>
  </div>
  <WorkspaceDialog v-model="open" :title="t('record.title')" title-id="record-take-title">
    <p class="text-sm text-zinc-300">{{ message }}</p>
    <p v-if="failure" class="mt-2 text-sm text-red-300" role="alert">{{ t(`record.${failure}`) }}</p>
    <p v-if="take" class="mt-2 text-xs text-zinc-400">{{ t(limited ? "record.limit" : "record.replace") }}</p>
    <button id="take-begin" type="button" class="workspace-button workspace-button-primary mt-3"
      :disabled="!supported || !previewReady || !viewport || busy" @click="begin">
      {{ t(stage === "choosing" ? "record.choosing" : "record.chooseTab") }}
    </button>
  </WorkspaceDialog>
</template>
