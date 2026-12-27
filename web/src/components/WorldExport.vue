<script setup lang="ts">
import { computed, ref, shallowRef } from "vue";
import { t } from "../i18n";
import { useWorldMovie } from "../composables/useWorldMovie";
import { AudioProblem, decodeWorldAudio, type MovieTrack } from "../lib/worldAudio";
import StudioIcon from "./ui/StudioIcon.vue";

const props = defineProps<{ base: string; zip: string; hasPath: boolean; pathId?: string; busy: boolean }>();
const format = ref<"1080p" | "360">("1080p");
const { job, pending, running, problem, download, start, refresh, cancel, reset, audioAllowed } = useWorldMovie(props.base);
const chooser = ref<HTMLInputElement>();
const audioName = ref("");
const samples = shallowRef<MovieTrack["samples"]>();
const volume = ref(100);
const decoding = ref(false);
const audioError = ref<AudioProblem["key"]>();
const audioLabel = computed(() => {
  if (audioError.value) return t(audioError.value);
  if (decoding.value) return t("world.audioLoading");
  return samples.value ? t("world.audioSelected", { name: audioName.value, volume: volume.value }) : t("world.audio");
});

function removeAudio() {
  audioName.value = "";
  samples.value = undefined;
  volume.value = 100;
  audioError.value = undefined;
}

async function chooseAudio() {
  const file = chooser.value?.files?.[0];
  if (!file || !chooser.value || decoding.value) return;
  chooser.value.value = "";
  removeAudio();
  audioName.value = file.name;
  decoding.value = true;
  try {
    samples.value = await decodeWorldAudio(file);
  } catch (error) {
    audioError.value = error instanceof AudioProblem ? error.key : "world.audioDecode";
  } finally {
    decoding.value = false;
  }
}

function exportMovie() {
  if (decoding.value || audioError.value) return;
  const track = samples.value && { samples: samples.value, name: audioName.value, volume: volume.value };
  void start(props.pathId, format.value === "360", track);
}
const percent = computed(() => job.value?.total ? Math.floor(100 * job.value.current / job.value.total) : 0);
const failure = computed(() => {
  switch (problem.value?.status) {
    case 404: return t("world.movieMissing");
    case 409: return t("world.movieBusy");
    case 403: return t("world.movieDenied");
    case 413: return t("world.audioSize");
    case 400: return t("world.movieInvalid");
    default: return t("spherical.error", { detail: problem.value?.message ?? "" });
  }
});
const previous = computed(() => !props.hasPath || job.value?.path !== props.pathId);
</script>

<template>
  <div class="world-actions">
    <div v-if="hasPath && !running" class="movie-export">
      <button v-if="audioAllowed" id="world-audio" type="button" popovertarget="world-audio-panel"
        :class="{ loaded: samples, invalid: audioError }" :aria-label="audioLabel" :title="audioLabel" :aria-busy="decoding">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"
          stroke-linejoin="round" aria-hidden="true">
          <path d="M9 18V5l12-2v13M9 9l12-2" />
          <ellipse cx="6" cy="18" rx="3" ry="2.5" /><ellipse cx="18" cy="16" rx="3" ry="2.5" />
        </svg>
      </button>
      <label class="movie-format">
        <select id="world-movie-format" v-model="format" :aria-label="t('world.movieFormat')">
          <option value="1080p">1080p</option>
          <option value="360">360° 4K</option>
        </select>
        <StudioIcon name="chevronDown" />
      </label>
      <button id="world-movie-start" type="button" :title="t('world.movieMaterials')" aria-describedby="world-export-note"
        :aria-label="t('world.movieStart')" :disabled="busy || decoding || !!audioError" @click="exportMovie">
        <StudioIcon name="film" /><span>{{ t("world.movieStart") }}</span><span>MP4</span>
      </button>
    </div>
    <a id="world-download" :aria-label="t('world.download')" :title="t('world.download')" aria-describedby="world-export-note"
      :href="zip" download>
      <StudioIcon name="download" />{{ t('world.zip') }}
    </a>
    <span id="world-export-note" class="sr-only">{{ t(hasPath ? 'world.movieMaterials' : 'world.materialNote') }}</span>
  </div>
  <aside v-if="audioAllowed && hasPath && !running" id="world-audio-panel" popover aria-labelledby="world-audio-title">
    <h3 id="world-audio-title">{{ t("world.audio") }}</h3>
    <p>{{ t("world.audioNote") }}</p>
    <input id="world-audio-file" ref="chooser" type="file" hidden accept="audio/*" @change="chooseAudio" />
    <p v-if="audioName" id="world-audio-name" :title="audioName" dir="auto">{{ audioName }}</p>
    <p v-if="audioError" id="world-audio-error" role="alert">{{ t(audioError) }}</p>
    <p v-if="decoding" role="status">{{ t("world.audioLoading") }}</p>
    <label v-if="samples" for="world-audio-volume">
      {{ t("world.audioVolume") }}
      <input id="world-audio-volume" v-model.number="volume" type="range" min="0" max="100" step="1" :aria-valuetext="volume + '%'" />
      <output for="world-audio-volume">{{ volume }}%</output>
    </label>
    <div class="audio-buttons">
      <button id="world-audio-choose" type="button" :disabled="decoding" @click="chooser?.click()">
        <StudioIcon name="upload" />{{ t(audioName ? "world.audioReplace" : "world.audioChoose") }}
      </button>
      <button v-if="audioName" id="world-audio-remove" type="button" :disabled="decoding" @click="removeAudio">
        {{ t("world.audioRemove") }}
      </button>
    </div>
  </aside>
  <div v-if="pending || job || problem" class="world-job">
    <div class="min-w-0 flex-[1_1_240px] text-xs leading-relaxed">
      <p v-if="job" class="font-medium text-zinc-100">
        MP4 · {{ job.spherical ? "360° 4K" : "1080p" }} · {{ t(previous ? 'world.previousPath' : 'world.currentPath') }}
        <span v-if="job.track" class="inline-block max-w-full truncate align-bottom" :title="job.track.name">
          · {{ t("world.audioSelected", { name: job.track.name, volume: job.track.volume }) }}
        </span>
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
    <a v-if="download" id="world-movie-download" class="ready-download"
      :href="download" download>
      <StudioIcon name="download" class="size-4" />{{ t("spherical.download") }}
    </a>
  </div>
</template>

<style scoped>
.world-actions, .movie-export, .world-job {
  display: flex; align-items: center; min-width: 0; gap: 8px;
}
.world-actions { justify-content: end; }
.movie-export { background: var(--scene-raised); border-radius: 7px; gap: 0; }
.movie-format { position: relative; display: inline-flex; align-items: center; }
.movie-format svg { position: absolute; right: 8px; pointer-events: none; color: var(--scene-secondary); }
.world-actions svg { width: 16px; height: 16px; flex-shrink: 0; }
.world-actions :is(a, button, select), .ready-download {
  display: inline-flex; align-items: center; justify-content: center; gap: 7px; padding: 0 12px;
  color: var(--scene-ink); font-weight: 570; cursor: pointer; min-height: 36px; white-space: nowrap; border-radius: 7px;
}
.world-actions select {
  appearance: none; padding-right: 28px; font-variant-numeric: tabular-nums; font-size: 12px; color: var(--scene-secondary);
}
.world-actions option { color: var(--scene-ink); background: #171c20; }
.movie-format::after { content: ""; height: 16px; width: 1px; background: #ffffff30; }
.world-actions :is(a, button:enabled, select):hover { background: #39454b; color: var(--scene-ink); }
.world-actions button:disabled { opacity: .55; cursor: default; }
#world-movie-start span:last-child { display: none; }
#world-download { color: var(--scene-secondary); }
#world-audio {
  anchor-name: --world-audio; align-self: stretch; width: 38px; padding: 0; color: var(--scene-secondary);
}
#world-audio.loaded { color: var(--scene-accent); background: #203930; }
#world-audio.invalid, #world-audio-error { color: #ffb0ac; }
#world-audio-panel {
  position: fixed; margin: 0;
  inset: auto max(12px, (100vw - 1480px) / 2 + 96px) calc(max(16px, (100dvh - 950px) / 2) + 60px) auto;
  width: min(304px, calc(100vw - 24px)); max-height: calc(100dvh - 96px); overflow: auto;
  padding: 16px; border: 0; border-radius: 10px; box-shadow: 0 14px 38px #0005;
  background: #1e272b; color: var(--scene-secondary); font-size: 13px; line-height: 1.5;
}
@supports (bottom: anchor(top)) {
  #world-audio-panel {
    position-anchor: --world-audio;
    bottom: clamp(12px, calc(anchor(top) + 8px), max(12px, 100dvh - 290px));
    left: clamp(12px, anchor(left), 100vw - 316px); right: auto;
  }
}
#world-audio-title { font-size: 14px; font-weight: 620; color: var(--scene-ink); margin-bottom: 4px; }
#world-audio-name { margin-top: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--scene-ink); }
#world-audio-panel label, .audio-buttons, .audio-buttons button { display: flex; align-items: center; gap: 8px; }
#world-audio-panel label { margin-top: 8px; font-size: 12px; }
#world-audio-volume { flex: 1; min-width: 0; accent-color: var(--scene-accent); cursor: pointer; height: 26px; }
#world-audio-panel output { font-variant-numeric: tabular-nums; width: 4ch; text-align: right; color: var(--scene-ink); }
.audio-buttons { margin-top: 12px; }
.audio-buttons button { border-radius: 7px; min-height: 36px; padding: 0 10px; cursor: pointer; }
.audio-buttons button:disabled { opacity: .6; cursor: default; }
#world-audio-choose { justify-content: center; background: var(--scene-raised); color: var(--scene-ink); flex: 1; }
#world-audio-choose svg { width: 15px; height: 15px; }
.audio-buttons button:enabled:hover, #world-audio-choose:enabled:hover { background: #39454b; color: var(--scene-ink); }
.world-job {
  grid-column: 1/-1; flex-wrap: wrap; padding-top: 2px; overflow-wrap: anywhere; font-size: 13px;
}
.world-job progress { accent-color: var(--scene-accent); margin-top: 3px; }
.ready-download { color: var(--scene-accent); background: #203930; }
.ready-download:hover { background: #304d41; }
@media (max-width: 1100px) {
  .world-actions { justify-content: space-between; }
}
@media (max-width: 760px) {
  .world-actions :is(a, button, select), .ready-download { min-height: 40px; }
  .ready-download { width: 100%; }
  .world-job { padding-bottom: 3px; }
}
@media (max-width: 450px) {
  .world-actions { gap: 4px; }
  .world-actions :is(a, button) { padding-inline: 8px; }
  .world-actions select { padding-left: 5px; }
  #world-movie-start span:first-of-type { display: none; }
  #world-movie-start span:last-child { display: inline; }
}
</style>
