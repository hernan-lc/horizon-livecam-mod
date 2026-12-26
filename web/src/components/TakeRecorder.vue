<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { locale, t, type MessageKey } from "../i18n";
import { useCockpitContext } from "../composables/useCockpit";
import { type CaptureInterruption, useTakeRecorder } from "../composables/useTakeRecorder";
import { MAX_TAKE_SECONDS, type TabAudioCapture } from "../lib/recording";
import { type CaptureIssue, type RecordedTake, putTake, readTakes, removeTake, retainedTakes } from "../lib/recordedTakes";
import IconButton from "./IconButton.vue";
import FormSwitch from "./ui/FormSwitch.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";
import { downloadBlob } from "../lib/downloadBlob";

const props = defineProps<{ viewport: HTMLElement | null; previewReady: boolean }>();
const { sequence } = useCockpitContext();
const { supported, stage, failure, tabAudio, arm, resume, pause, finish, waitForOutput } = useTakeRecorder();
const includeAudio = ref(false);
const open = ref(false);
const galleryOpen = ref(false);
const takes = shallowRef<RecordedTake[]>([]);
const selectedId = ref("");
const selectedTake = computed(() => takes.value.find(take => take.id === selectedId.value) ?? takes.value[0]);
const clipUrl = ref("");
const reviewUnavailable = ref(false);
const working = ref(false);
const checking = ref(false);
const preflight = ref<CaptureIssue | null>(null);
const storageWarning = ref(false);
const jobStatus = ref<{ key: MessageKey; shotId?: string; shot?: string }>();
function currentShotName(shotId?: string, fallback?: string): string | undefined {
  const shot = shotId && sequence.shots.value.find(row => row.id === shotId);
  return shot ? sequence.label(shot) : fallback;
}
const jobMessage = computed(() => {
  const job = jobStatus.value;
  if (!job) return "";
  const shot = currentShotName(job.shotId, job.shot);
  return t(job.key, shot ? { shot } : undefined);
});
const incompleteShotName = computed(() => currentShotName(selectedTake.value?.shotId, selectedTake.value?.shotName));
const stageReady = computed(() => supported && props.previewReady && Boolean(props.viewport));
const busy = computed(() => working.value || stage.value !== "idle");
const canStop = computed(() => working.value && stage.value !== "choosing" && stage.value !== "saving" && stage.value !== "idle");
const recordLabel = computed(() => t(canStop.value ? "record.stop" : "record.start"));
const message = computed(() =>
  !supported ? t("record.unsupported") : !props.previewReady ? t("record.needPreview") : t("record.instructions", { seconds: MAX_TAKE_SECONDS }),
);
const issueKeys: Record<CaptureIssue, MessageKey> = {
  failed: "sequence.failed", camera: "sequence.camera", busy: "sequence.busy", interrupted: "sequence.interrupted",
  stalled: "sequence.stalled", invalidDraft: "record.needSequence", stopped: "record.stopped",
  sourceLost: "record.sourceLost", recorderFailed: "record.failed", limit: "record.limit",
};
const audioStatusKeys: Record<TabAudioCapture, MessageKey> = {
  off: "record.audioOff", included: "record.audioOn",
  unavailable: "record.audioUnavailable", interrupted: "record.audioLost",
};
const WARMUP_MS = 1_000;
let incoming: CaptureInterruption | "stopped" | undefined;
let activeSequence = false;
let disposed = false;
let readGeneration = 0;

async function updateTakeList(): Promise<void> {
  const run = ++readGeneration;
  try {
    const saved = await readTakes(sequence.projectId);
    if (disposed || run !== readGeneration) return;
    takes.value = retainedTakes([...saved, ...takes.value]);
    if (!takes.value.some(take => take.id === selectedId.value)) selectedId.value = takes.value[0]?.id ?? "";
  } catch {
    if (!disposed && run === readGeneration) storageWarning.value = true;
  }
}

watch([selectedTake, galleryOpen], ([take, visible]) => {
  if (clipUrl.value) URL.revokeObjectURL(clipUrl.value);
  reviewUnavailable.value = false;
  clipUrl.value = take && visible ? URL.createObjectURL(take.blob) : "";
});
watch(open, (isOpen) => { if (isOpen && stageReady.value) void checkSequence(); });
watch(stageReady, (ready) => {
  if (!ready && working.value) abort("sourceLost");
  else if (ready && open.value) void checkSequence();
}, { flush: "sync" });
watch(() => sequence.canPlay.value, () => { if (open.value && stageReady.value) void checkSequence(); });
watch(failure, (error) => { if (error) open.value = true; });

if (typeof indexedDB !== "undefined") void updateTakeList();

function abort(reason: CaptureInterruption | "stopped"): void {
  incoming ??= reason;
  if (activeSequence) sequence.stop();
  void finish();
}
onBeforeUnmount(() => {
  disposed = true;
  if (clipUrl.value) URL.revokeObjectURL(clipUrl.value);
  if (working.value) abort("stopped");
});

let preflightRun = 0;
async function checkSequence(): Promise<void> {
  const run = ++preflightRun;
  preflight.value = null;
  if (!sequence.canPlay.value) { checking.value = false; return; }
  checking.value = true;
  try {
    const issue = await sequence.preflight();
    if (run === preflightRun) preflight.value = issue;
  } catch {
    if (run === preflightRun) preflight.value = "failed";
  } finally { if (run === preflightRun) checking.value = false; }
}

async function begin(mode: RecordedTake["mode"]): Promise<void> {
  const viewport = props.viewport;
  if (!viewport || !stageReady.value || busy.value) return;
  const automated = mode === "sequence";
  if (automated && (!sequence.canPlay.value || sequence.running.value || checking.value || preflight.value)) return;

  // arm() invokes getDisplayMedia immediately on this click, before any await.
  incoming = undefined;
  // Do not let a previously saved take contribute audio to the new one.
  galleryOpen.value = false;
  if (clipUrl.value) {
    URL.revokeObjectURL(clipUrl.value);
    clipUrl.value = "";
  }
  working.value = true;
  jobStatus.value = undefined;
  const projectId = sequence.projectId;
  const total = automated ? sequence.shots.value.length : 0;
  let completed = 0;
  let shotId: string | undefined;
  let shotName: string | undefined;
  let issue: CaptureIssue | undefined;
  let completion: ReturnType<typeof waitForOutput> | undefined;
  try {
    if (!await arm(viewport, { includeAudio: includeAudio.value, stillReady: () => stageReady.value && !incoming, onInterrupt: abort })) return;
    completion = waitForOutput();
    if (disposed) return;
    open.value = false;
    if (automated) {
      activeSequence = true;
      jobStatus.value = { key: "record.preparing" };
      const outcome = await sequence.play({
        settleMs: WARMUP_MS,
        onShot(shot) {
          shotId = shot.id;
          shotName = shot.name;
          jobStatus.value = { key: "record.preparingShot", shotId: shot.id, shot: shot.name };
        },
        async beforeShot(shot, signal) {
          if (signal.aborted || incoming) return;
          shotId = shot.id;
          shotName = shot.name;
          if (!stageReady.value) { abort("sourceLost"); return; }
          await resume();
          jobStatus.value = { key: "record.recordingShot", shotId: shot.id, shot: shot.name };
        },
        async afterShot() {
          await pause();
          completed++;
        },
      });
      if (outcome.status !== "finished" && outcome.shotId) {
        shotId = outcome.shotId;
        shotName = sequence.shots.value.find(shot => shot.id === shotId)?.name ?? shotName;
      }
      issue = incoming ?? (outcome.status === "failed" ? outcome.issue ?? "failed" :
        outcome.status === "stopped" ? "stopped" : undefined);
    } else {
      await resume();
      await completion;
      // Stop is normal for a manually controlled preview capture.
      issue = incoming === "stopped" ? undefined : incoming;
    }
  } catch {
    issue = incoming ?? "recorderFailed";
  } finally {
    if (completion) {
      activeSequence = false;
      void finish();
      const output = await completion;
      if (!disposed) {
        issue ??= incoming === "stopped" && !automated ? undefined : incoming;
        if (output) {
          const take: RecordedTake = { ...output, projectId, id: crypto.randomUUID(), createdAt: Date.now(), mode, completed, total };
          if (issue) Object.assign(take, { issue, ...(shotId && { shotId }), ...(shotName && { shotName }) });
          takes.value = retainedTakes([...takes.value, take]);
          selectedId.value = take.id;
          try { await putTake(take); storageWarning.value = false; }
          catch { storageWarning.value = true; }
        }
        jobStatus.value = issue && output
          ? { key: "record.partialSaved", shotId, shot: shotName }
          : issue
          ? { key: issueKeys[issue], shotId, shot: shotName }
          : { key: output ? "record.saved" : "record.failed" };
        if (!output) open.value = true;
        else if (issue || output.tabAudio === "unavailable" || output.tabAudio === "interrupted") galleryOpen.value = true;
      }
    }
    working.value = false;
  }
}

function download(take = selectedTake.value): void {
  if (take) downloadBlob(take.blob, take.filename);
}
async function discard(): Promise<void> {
  const take = selectedTake.value;
  if (!take) return;
  try { await removeTake(take.id); }
  catch { storageWarning.value = true; return; }
  ++readGeneration;
  takes.value = takes.value.filter(row => row.id !== take.id);
  selectedId.value = takes.value[0]?.id ?? "";
}

function label(take: RecordedTake): string {
  const date = new Date(take.createdAt).toLocaleString(locale.value);
  return t(take.issue ? "record.partialLabel" : take.mode === "sequence" ? "record.sequenceLabel" : "record.manualLabel", { date });
}

function showGallery(): void {
  if (busy.value) return;
  open.value = false;
  selectedId.value ||= takes.value[0]?.id ?? "";
  galleryOpen.value = true;
  void updateTakeList();
}

function openIncompleteShot(): void {
  const id = selectedTake.value?.shotId;
  if (!id) return;
  sequence.select(id);
  galleryOpen.value = false;
}
</script>

<template>
  <div class="flex shrink-0 items-center gap-1">
    <span v-if="stage === 'recording'" class="take-indicator" role="status">{{ t("record.live") }}</span>
    <span v-if="canStop && (tabAudio === 'unavailable' || tabAudio === 'interrupted')" id="take-audio-warning"
      class="max-w-28 break-words text-xs text-amber-300 max-lg:sr-only" role="status">
      {{ t(tabAudio === "unavailable" ? "record.audioSilent" : "record.audioLost") }}
    </span>
    <IconButton v-if="takes.length && !busy" id="take-gallery" icon="film"
      variant="ghost" size="sm" class="max-[419px]:hidden" :aria-label="t('record.gallery')" :title="t('record.gallery')" @click="showGallery" />
    <IconButton id="take-record" :icon="canStop ? 'stop' : 'record'" size="sm"
      :variant="canStop ? 'danger' : 'ghost'" :disabled="busy && !canStop"
      :label="!busy ? t('record.short') : undefined" :aria-label="recordLabel" :title="recordLabel"
      @click="canStop ? abort('stopped') : (open = true)" />
  </div>
  <div v-if="jobStatus" id="take-current-status" class="sr-only" role="status">
    {{ jobMessage }}
  </div>
  <WorkspaceDialog v-model="open" :title="t('record.title')" title-id="record-take-title">
    <p class="text-sm text-zinc-300">{{ message }}</p>
    <p v-if="failure" class="mt-2 text-sm text-red-300" role="alert">{{ t(`record.${failure}`) }}</p>
    <p v-if="jobStatus" class="mt-2 text-sm text-zinc-300">
      {{ jobMessage }}
    </p>
    <p v-if="stageReady && !failure" class="mt-2 text-xs text-zinc-400">
      {{ !sequence.canPlay.value ? t("record.needSequence") : checking ? t("record.checking") : preflight ? t(issueKeys[preflight]) : t("record.warmup") }}
    </p>
    <div v-if="stageReady" class="mt-2">
      <FormSwitch id="take-audio" v-model="includeAudio" :label="t('record.audioSwitch')"
        :disabled="busy" :described-by="includeAudio ? 'take-audio-help' : undefined" />
      <p v-if="includeAudio" id="take-audio-help" class="text-xs text-zinc-400">{{ t("record.audioExplanation") }}</p>
    </div>
    <div class="mt-3 flex flex-wrap gap-2">
      <button id="take-sequence" type="button" class="workspace-button workspace-button-primary"
        :disabled="!stageReady || busy || checking || !!preflight || !sequence.canPlay.value || sequence.running.value"
        @click="begin('sequence')">
        {{ t(stage === "choosing" ? "record.choosing" : "record.sequence") }}
      </button>
      <button id="take-begin" type="button" class="workspace-button"
        :disabled="!stageReady || busy" @click="begin('manual')">
        {{ t("record.chooseTab") }}
      </button>
      <button v-if="takes.length" id="take-gallery-open" :disabled="busy" type="button" class="workspace-button" @click="showGallery">
        {{ t("record.gallery") }}
      </button>
      <button v-if="preflight && stageReady" type="button" class="workspace-button" :disabled="busy || checking" @click="checkSequence">
        {{ t("record.checkAgain") }}
      </button>
    </div>
  </WorkspaceDialog>
  <WorkspaceDialog v-model="galleryOpen" :title="t('record.gallery')" title-id="take-gallery-title">
    <label v-if="takes.length" class="workspace-field mb-3" for="take-list">
      {{ t("record.savedTakes") }}
      <select id="take-list" v-model="selectedId">
        <option v-for="take in takes" :key="take.id" :value="take.id">{{ label(take) }}</option>
      </select>
    </label>
    <p v-if="!takes.length" class="text-sm text-zinc-300">{{ t("record.noTakes") }}</p>
    <video v-if="clipUrl" id="take-review" class="w-full max-h-[50vh] bg-black" :src="clipUrl" controls playsinline
      preload="metadata" :aria-label="t('record.review')" @error="reviewUnavailable = true" />
    <p v-if="reviewUnavailable" class="mt-2 text-sm text-amber-300" role="status">{{ t("record.reviewFailed") }}</p>
    <p v-if="selectedTake" id="take-audio-status" class="mt-2 text-xs text-zinc-400">
      {{ t(audioStatusKeys[selectedTake.tabAudio ?? "off"]) }}
    </p>
    <p v-if="selectedTake?.mode === 'sequence'" class="mt-2 text-sm text-zinc-300">
      {{ t("record.shotCount", { done: selectedTake.completed, total: selectedTake.total }) }}
    </p>
    <p v-if="selectedTake?.issue" id="take-partial" class="mt-2 text-sm text-amber-300" role="status">
      {{ incompleteShotName ? t("record.partialShot", { shot: incompleteShotName }) : t("record.partialGeneric") }}
      {{ t(issueKeys[selectedTake.issue]) }}
    </p>
    <p v-if="storageWarning" class="mt-2 text-sm text-amber-300" role="status">{{ t("record.storageWarning") }}</p>
    <div v-if="selectedTake" class="mt-3 flex flex-wrap gap-2">
      <button id="take-download" type="button" class="workspace-button" @click="download()">{{ t("record.download") }}</button>
      <button v-if="selectedTake.issue && sequence.shots.value.some(shot => shot.id === selectedTake?.shotId)"
        id="take-open-shot" type="button" class="workspace-button" @click="openIncompleteShot">{{ t("record.openShot") }}</button>
      <button id="take-discard" type="button" class="workspace-button" @click="discard">{{ t("record.discard") }}</button>
    </div>
  </WorkspaceDialog>
</template>
