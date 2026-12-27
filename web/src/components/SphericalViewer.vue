<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { createSphericalView } from "../lib/sphericalViewer";
import { t } from "../i18n";
import StudioIcon from "./ui/StudioIcon.vue";

const props = defineProps<{ src: string }>();
const hintId = useId();
const player = ref<HTMLDivElement>();
const loop = ref(false);
const wrongShape = ref(false);
const canExpand = ref(document.fullscreenEnabled);
const canvas = ref<HTMLCanvasElement>();
const video = ref<HTMLVideoElement>();
defineExpose({ video });
const failed = ref(false);
const ready = ref(false);
const playing = ref(false);
const position = ref(0);
const duration = ref(0);
let view: ReturnType<typeof createSphericalView> | undefined;
let observer: ResizeObserver | undefined;
let cancelFrame: (() => void) | undefined;
let yaw = 0, pitch = 0;
let drag: { id: number; x: number; y: number } | null = null;

function release() {
  cancelFrame?.();
  cancelFrame = undefined;
  observer?.disconnect();
  view?.dispose();
  view = undefined;
  const media = video.value;
  if (media) {
    media.pause();
    media.removeAttribute("src");
    media.load();
  }
}

function unavailable() {
  if (failed.value) return;
  failed.value = true;
  release();
}

function displayFrame() {
  const media = video.value;
  if (!media || !view || media.readyState < 2) return;
  if (media.videoWidth !== 2 * media.videoHeight) {
    wrongShape.value = true;
    unavailable();
    return;
  }
  try {
    view.upload(media);
    view.draw(yaw, pitch);
    duration.value = Number.isFinite(media.duration) ? media.duration : 0;
    position.value = media.currentTime;
    ready.value = true;
  } catch {
    unavailable();
  }
}

// Only upload decoded frames while playing. Looking around a paused frame
// reuses the current texture and never starts an animation loop.
function schedule() {
  const media = video.value;
  if (!media || !view || media.paused || cancelFrame) return;
  const frame = () => {
    cancelFrame = undefined;
    displayFrame();
    schedule();
  };
  if (typeof media.requestVideoFrameCallback === "function") {
    const id = media.requestVideoFrameCallback(frame);
    cancelFrame = () => media.cancelVideoFrameCallback(id);
  } else {
    const id = requestAnimationFrame(frame);
    cancelFrame = () => cancelAnimationFrame(id);
  }
}

function pause() {
  playing.value = false;
  cancelFrame?.();
  cancelFrame = undefined;
  displayFrame();
}

async function toggle() {
  const media = video.value;
  if (!media || !ready.value) return;
  if (!media.paused) media.pause();
  else {
    try { await media.play(); }
    catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) unavailable();
    }
  }
}

function look(x: number, y: number) {
  yaw = x % (2 * Math.PI);
  pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, y));
  view?.draw(yaw, pitch);
}

function begin(event: PointerEvent) {
  const surface = canvas.value;
  if (!surface || !event.isPrimary || event.button !== 0) return;
  surface.focus({ preventScroll: true });
  surface.setPointerCapture(event.pointerId);
  drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
}

function move(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.id || !canvas.value) return;
  const sensitivity = 2 / canvas.value.clientWidth;
  look(yaw - (event.clientX - drag.x) * sensitivity, pitch + (event.clientY - drag.y) * sensitivity);
  drag.x = event.clientX;
  drag.y = event.clientY;
}

function key(event: KeyboardEvent) {
  const step = Math.PI / 12;
  switch (event.key) {
    case "ArrowUp": look(yaw, pitch + step); break;
    case "ArrowDown": look(yaw, pitch - step); break;
    case "ArrowLeft": look(yaw - step, pitch); break;
    case "ArrowRight": look(yaw + step, pitch); break;
    case "Home": look(0, 0); break;
    case " ": case "Enter": if (!event.repeat) void toggle(); break;
    default: return;
  }
  event.preventDefault();
  event.stopPropagation();
}

function load() {
  const surface = canvas.value;
  if (!surface || !video.value) return;
  ready.value = playing.value = wrongShape.value = false;
  position.value = duration.value = yaw = pitch = 0;
  try {
    view = createSphericalView(surface);
    observer = new ResizeObserver(() => {
      if (!view) return;
      const scale = Math.min(window.devicePixelRatio, 2, view.maxDimension / Math.max(surface.clientWidth, surface.clientHeight, 1));
      surface.width = Math.round(surface.clientWidth * scale);
      surface.height = Math.round(surface.clientHeight * scale);
      view?.draw(yaw, pitch);
    });
    observer.observe(surface);
    video.value.src = props.src;
  } catch {
    unavailable();
  }
}

async function fullscreen() {
  try {
    if (document.fullscreenElement === player.value) await document.exitFullscreen();
    else await player.value?.requestFullscreen();
  } catch {
    canExpand.value = false;
  }
}

function time(seconds: number) {
  return Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
}

onMounted(load);
onBeforeUnmount(release);
watch(() => props.src, () => { release(); failed.value = false; load(); });
</script>

<template>
  <div ref="player" v-show="!failed" class="spherical-player space-y-2">
    <div class="spherical-surface relative aspect-video overflow-hidden rounded-md bg-black">
      <video ref="video" :loop="loop" muted playsinline preload="auto" aria-hidden="true"
        class="pointer-events-none absolute inset-0 h-full w-full opacity-0"
        @loadeddata="displayFrame" @seeked="displayFrame" @error="unavailable"
        @play="playing = true; schedule()" @pause="pause" @ended="pause" />
      <canvas ref="canvas" tabindex="0" role="application" :aria-label="t('spherical.view.label')" :aria-describedby="hintId"
        class="relative block h-full w-full touch-none cursor-grab focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky-300 active:cursor-grabbing"
        @keydown="key" @pointerdown="begin" @pointermove="move" @lostpointercapture="drag = null"
        @webglcontextlost="unavailable" />
      <p v-if="!ready" role="status" class="absolute inset-0 grid place-items-center text-sm">{{ t('spherical.view.loading') }}</p>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <button type="button" class="workspace-button" :aria-label="playing ? t('spherical.view.pause') : t('spherical.view.play')"
        :title="playing ? t('spherical.view.pause') : t('spherical.view.play')" :disabled="!ready" @click="toggle">
        <svg v-if="playing" viewBox="0 0 24 24" class="size-4" aria-hidden="true"><path d="M8 4v16m8-16v16" stroke="currentColor" stroke-width="4" /></svg>
        <StudioIcon v-else name="play" class="size-4" />
      </button>
      <input type="range" class="min-w-0 flex-1 accent-sky-300" :aria-label="t('spherical.view.seek')"
        :aria-valuetext="time(position)" min="0" :max="duration" step="0.01" :value="position"
        :disabled="!ready || !duration" @input="video && (video.currentTime = ($event.target as HTMLInputElement).valueAsNumber)" />
      <span class="whitespace-nowrap text-xs tabular-nums">{{ time(position) }} / {{ time(duration) }}</span>
      <button type="button" class="workspace-button" :title="t('spherical.view.center')" :aria-label="t('spherical.view.center')"
        :disabled="!ready" @click="look(0, 0)"><StudioIcon name="center" class="size-4" /></button>
      <button v-if="canExpand" type="button" class="workspace-button" :title="t('spherical.view.fullscreen')"
        :aria-label="t('spherical.view.fullscreen')" :disabled="!ready" @click="fullscreen">
        <StudioIcon name="fullscreen" class="size-4" />
      </button>
    </div>
    <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
      <p :id="hintId" class="text-zinc-400">{{ t('spherical.view.hint') }}</p>
      <label class="flex cursor-pointer items-center gap-1.5"><input v-model="loop" type="checkbox" class="accent-sky-300" />{{ t("spherical.view.loop") }}</label>
    </div>
  </div>
  <p v-if="failed" role="status" class="text-sm text-amber-200">{{ t(wrongShape ? 'spherical.view.shape' : 'spherical.view.fallback') }}</p>
</template>
