<script setup lang="ts">
import { computed, ref } from "vue";
import { t } from "../i18n";
import { useWorldMovie } from "../composables/useWorldMovie";
import StudioIcon from "./ui/StudioIcon.vue";

const props = defineProps<{ base: string; zip: string; hasPath: boolean; pathId?: string; busy: boolean }>();
const format = ref<"1080p" | "360">("1080p");
const { job, pending, running, problem, download, start, refresh, cancel, reset } = useWorldMovie(props.base);
const percent = computed(() => job.value?.total ? Math.floor(100 * job.value.current / job.value.total) : 0);
const failure = computed(() => {
  switch (problem.value?.status) {
    case 404: return t("world.movieMissing");
    case 409: return t("world.movieBusy");
    case 403: return t("world.movieDenied");
    case 400: return t("world.movieInvalid");
    default: return t("spherical.error", { detail: problem.value?.message ?? "" });
  }
});
const previous = computed(() => !props.hasPath || job.value?.path !== props.pathId);
</script>

<template>
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div class="min-w-0 flex-[1_1_280px] text-xs leading-relaxed">
      <p class="font-medium text-zinc-100">{{ t(hasPath ? 'world.savePath' : 'world.saveView') }}</p>
      <p class="text-zinc-400">{{ t(hasPath ? 'world.movieMaterials' : 'world.materialNote') }}</p>
    </div>
    <div class="world-actions">
      <template v-if="hasPath && !running">
        <select id="world-movie-format" v-model="format" :aria-label="t('world.movieFormat')">
          <option value="1080p">1080p</option>
          <option value="360">360° 4K</option>
        </select>
        <button id="world-movie-start" class="workspace-button gap-2" type="button"
          :disabled="busy" @click="start(pathId, format === '360')">
          <StudioIcon name="film" class="size-4" />{{ t("world.movieStart") }}
        </button>
      </template>
      <a id="world-download" class="workspace-button workspace-button-primary gap-2" :href="zip" download>
        <StudioIcon name="download" class="size-4" />{{ t("world.download") }}
      </a>
    </div>
  </div>
  <div v-if="pending || job || problem" class="world-job">
    <div class="min-w-0 flex-[1_1_240px] text-xs leading-relaxed">
      <p v-if="job" class="font-medium text-zinc-100">
        MP4 · {{ job.spherical ? "360° 4K" : "1080p" }} · {{ t(previous ? 'world.previousPath' : 'world.currentPath') }}
      </p>
      <p v-if="problem" role="alert" class="text-red-300">{{ failure }}</p>
      <p v-else-if="pending" role="status">{{ t(pending === 'starting' ? 'spherical.starting' : 'spherical.cancelling') }}</p>
      <template v-else-if="job?.state === 'running'">
        <p class="flex flex-wrap justify-between gap-1 text-zinc-300 tabular-nums">
          <span>{{ t("world.movieRunning") }}</span>
          <span v-if="job.total">{{ t("spherical.frames", { done: job.current, total: job.total }) }} · {{ percent }}%</span>
        </p>
        <progress id="world-movie-progress" class="block h-2 w-full accent-sky-400" :aria-label="t('world.movieStart')"
          :max="job.total || 1" :value="job.total ? job.current : undefined" />
      </template>
      <p v-else-if="job?.state === 'error'" role="alert" class="text-red-300" :title="job.error">{{ t('world.movieFailed') }}</p>
      <p v-else-if="job?.state === 'cancelled'" role="status">{{ t('spherical.cancelled') }}</p>
      <p v-else-if="download" role="status" class="text-emerald-300">{{ t('world.movieReady') }}</p>
    </div>
    <template v-if="job?.state === 'running'">
      <template v-if="problem">
        <button type="button" class="workspace-button" @click="refresh">{{ t("record.checkAgain") }}</button>
        <button type="button" class="workspace-button" @click="reset">{{ t("spherical.forget") }}</button>
      </template>
      <button id="world-movie-cancel" class="workspace-button workspace-button-danger" type="button"
        :disabled="!!pending" @click="cancel">{{ t("spherical.cancel") }}</button>
    </template>
    <a v-if="download" id="world-movie-download" class="workspace-button workspace-button-primary gap-2"
      :href="download" download>
      <StudioIcon name="download" class="size-4" />{{ t("spherical.download") }}
    </a>
  </div>
</template>

<style scoped>
.world-actions, .world-job { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; }
.world-actions select { cursor: pointer; border: 1px solid #485161; border-radius: 5px; min-height: 36px; color: #ecf0f7; background: #13181f; font-size: 12px; padding-inline: 8px; }
.world-job { padding: 9px 12px; margin-top: 10px; border-radius: 5px; background: #171c23; overflow-wrap: anywhere; }
@media (max-width: 749px) {
  .world-actions { width: 100%; }
  .world-actions select, .world-actions button { flex: 1 1 auto; min-height: 40px; }
  #world-download, #world-movie-download { width: 100%; }
}
</style>
