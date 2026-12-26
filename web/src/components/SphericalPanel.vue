<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { t } from "../i18n";
import { useCockpitContext } from "../composables/useCockpit";
import { useSphericalRender } from "../composables/useSphericalRender";
import { sphericalAvailable, sphericalDownload, sphericalPreview } from "../lib/spherical";
import { timecode } from "../lib/pathTimeline";
import IconButton from "./IconButton.vue";
import SphericalViewer from "./SphericalViewer.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";

const { sequence, exportOpen } = useCockpitContext();
const { shots, selectedId, canPlay, editingLocked } = sequence;
const open = ref(false);
const sources = ["player", "project", "replay"] as const;
const source = ref<typeof sources[number]>("player");
const duration = ref(5);
const width = ref(4096);
const fps = ref(30);
const totalMs = computed(() => shots.value.reduce((sum, shot) => sum + Number(shot.duration), 0));
const tooLong = computed(() => totalMs.value > 600_000);
const { job, error, pending, running, start, refresh, cancel, reset } = useSphericalRender();
const validDuration = computed(() => Number.isInteger(duration.value) && duration.value >= 1 && duration.value <= 600);
const ready = computed(() => !running.value && (source.value === "project"
  ? canPlay.value && !tooLong.value && !editingLocked.value : validDuration.value));
const progress = computed(() => job.value?.total ? Math.floor(100 * job.value.frames / job.value.total) : 0);
const label = computed(() => {
  if (error.value || job.value?.state === "failed") return t("spherical.check");
  if (job.value?.state === "done") return t("spherical.ready");
  if (running.value) return `360° · ${progress.value}%`;
  return t("spherical.open");
});

async function importShots() {
  open.value = false;
  await nextTick();
  exportOpen.value = true;
}

function render() {
  if (!sphericalAvailable || !ready.value) return;
  if (source.value === "project") {
    void start({ id: sequence.projectId, selectedId: selectedId.value, shots: shots.value }, width.value, fps.value);
  } else {
    void start(null, width.value, fps.value, duration.value * 1000, source.value === "replay");
  }
}
</script>

<template>
  <IconButton id="spherical-open" icon="sphere" variant="primary" size="sm"
    :label="label" :title="t('spherical.title')" :aria-label="label" aria-haspopup="dialog" @click="open = true" />
  <WorkspaceDialog v-model="open" :title="t('spherical.title')" title-id="spherical-title">
    <div class="space-y-4 text-sm text-zinc-300">
      <template v-if="!sphericalAvailable">
        <p>{{ t("spherical.about") }}</p>
        <ol class="list-decimal space-y-3 pl-5 marker:text-sky-300">
          <li>{{ t("spherical.world") }}</li>
          <li>{{ t("spherical.helper") }}
            <code class="mt-2 block select-all rounded bg-zinc-950 p-2 text-xs text-sky-300">bun run studio:360 --socket /tmp/horizon.sock</code>
          </li>
          <li>{{ t("spherical.setup", { video: t("spherical.open") }) }}</li>
        </ol>
        <div v-if="shots.length" class="border-t border-zinc-700 pt-3">
          <p class="text-xs">{{ t("spherical.transfer") }}</p>
          <button id="spherical-backup" type="button" class="workspace-button mt-2" @click="sequence.download">{{ t("spherical.save") }}</button>
        </div>
      </template>
      <template v-else>
        <p v-if="error" role="alert" class="break-words text-red-300">{{ t("spherical.error", { detail: error }) }}</p>
        <template v-if="job?.state === 'done'">
          <p role="status">{{ t("spherical.complete") }}</p>
          <SphericalViewer v-if="open" :key="job.id" :src="sphericalPreview(job.id)" />
          <div class="flex flex-wrap gap-2">
            <a id="spherical-download" class="workspace-button workspace-button-primary" :href="sphericalDownload(job.id)" download>{{ t("spherical.download") }}</a>
            <button type="button" class="workspace-button" @click="reset">{{ t("spherical.again") }}</button>
          </div>
        </template>
        <template v-else-if="running">
          <p role="status">{{ pending ? t(`spherical.${pending}`) : t("spherical.running") }}</p>
          <div v-if="job">
            <progress class="w-full accent-sky-400" :value="job.frames" :max="job.total || 1" :aria-label="t('spherical.running')" />
            <p class="flex justify-between text-xs tabular-nums">
              <span>{{ t("spherical.frames", { done: job.frames, total: job.total }) }}</span>
              <span>{{ progress }}%</span>
            </p>
          </div>
          <p>{{ t("spherical.background") }}</p>
          <div class="flex flex-wrap gap-2">
            <button v-if="error" type="button" class="workspace-button" @click="refresh">{{ t("record.checkAgain") }}</button>
            <button v-if="error" type="button" class="workspace-button" @click="reset">{{ t("spherical.forget") }}</button>
            <button id="spherical-cancel" type="button" class="workspace-button workspace-button-danger" :disabled="!!pending" @click="cancel">{{ t("spherical.cancel") }}</button>
          </div>
        </template>
        <template v-else>
          <p v-if="job?.state === 'failed'" role="alert" class="break-words text-red-300">{{ t("spherical.failed") }} {{ job.error }}</p>
          <p v-if="job?.state === 'cancelled'" role="status">{{ t("spherical.cancelled") }}</p>
          <p>{{ t("spherical.about") }}</p>
          <div>
            <label class="workspace-field">{{ t("spherical.source") }}
              <select id="spherical-source" v-model="source" class="workspace-input" aria-describedby="spherical-source-note" @change="reset">
                <option v-for="view in sources" :key="view" :value="view">{{ t(`spherical.${view}`) }}</option>
              </select>
            </label>
            <p id="spherical-source-note" class="mt-2 text-xs text-zinc-400">{{ t(`spherical.${source}Note`) }}</p>
          </div>
          <template v-if="source === 'project'">
            <p v-if="canPlay" class="flex justify-between gap-2 font-semibold text-zinc-100">
              <span>{{ t(shots.length === 1 ? "spherical.one" : "spherical.many", { count: shots.length }) }}</span>
              <span class="font-mono">{{ timecode(totalMs) }}</span>
            </p>
            <p v-if="!canPlay || tooLong" class="text-amber-200">{{ t(!canPlay ? "spherical.draft" : "spherical.limit") }}</p>
          </template>
          <label v-else class="workspace-field">{{ t("spherical.duration") }}
            <input id="spherical-duration" v-model.number="duration" type="number" min="1" max="600" step="1" required :aria-invalid="!validDuration" />
          </label>
          <div class="grid grid-cols-[1.4fr_1fr] gap-3">
            <label class="workspace-field">{{ t("spherical.resolution") }}
              <select id="spherical-width" v-model="width" class="workspace-input">
                <option :value="4096">4096 × 2048</option>
                <option :value="2048">2048 × 1024</option>
              </select>
            </label>
            <label class="workspace-field">{{ t("spherical.rate") }}
              <select id="spherical-fps" v-model="fps" class="workspace-input">
                <option :value="30">30 fps</option>
                <option :value="24">24 fps</option>
              </select>
            </label>
          </div>
          <div class="flex flex-wrap gap-2">
            <button id="spherical-start" type="button" class="workspace-button workspace-button-primary" :disabled="!ready" @click="render">{{ t("spherical.start") }}</button>
            <button v-if="source === 'project'" id="spherical-import" type="button" class="workspace-button" :disabled="editingLocked" @click="importShots">{{ t("spherical.import") }}</button>
          </div>
        </template>
      </template>
    </div>
  </WorkspaceDialog>
</template>
