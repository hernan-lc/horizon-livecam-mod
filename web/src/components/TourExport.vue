<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { t } from "../i18n";
import { downloadBlob } from "../lib/downloadBlob";
import { capturePanorama, sphericalAvailable } from "../lib/spherical";
import { buildTour, captureTour } from "../lib/tourPack";
import { tourArchive } from "../lib/tourArchive";

const props = defineProps<{ video?: HTMLVideoElement }>();
const title = ref(t("tour.default"));
const publisher = ref("");
const email = ref("");
const count = ref(1);
const image = ref<HTMLImageElement>();
const file = ref<HTMLInputElement>();
const source = ref("");
const pending = ref(false);
const progress = ref("");
const error = ref("");
const width = ref(2048);
const active = new AbortController();
const ready = computed(() => !pending.value && !!title.value.trim() && !!(props.video || source.value));
function clearImage() {
  if (source.value) URL.revokeObjectURL(source.value);
  source.value = "";
}
onBeforeUnmount(() => { active.abort(); clearImage(); });
function setImage(blob: Blob) {
  if (active.signal.aborted) return;
  clearImage();
  error.value = progress.value = "";
  source.value = URL.createObjectURL(blob);
}
function choose() {
  const input = file.value;
  if (!input?.files?.[0]) return;
  const blob = input.files[0];
  input.value = "";
  if (!["image/png", "image/jpeg", "image/webp"].includes(blob.type)) {
    error.value = t("tour.imageError");
    return;
  }
  setImage(blob);
}
function failedImage() {
  clearImage();
  error.value = t("tour.imageError");
}
function checkImage() {
  const img = image.value;
  if (img && img.naturalWidth !== img.naturalHeight * 2) failedImage();
}
async function capture() {
  pending.value = true;
  error.value = "";
  progress.value = t("tour.capturing");
  try { setImage(await capturePanorama(width.value)); }
  catch (e) {
    progress.value = "";
    error.value = String(e);
  } finally { pending.value = false; }
}
async function publish() {
  if (!ready.value) return;
  const { video } = props;
  pending.value = true;
  progress.value = t("tour.building");
  error.value = "";
  const update = (done: number, total: number) => {
    active.signal.throwIfAborted();
    progress.value = t("tour.progress", { done, total });
  };
  try {
    const name = title.value.trim();
    const pack = video
      ? await captureTour(video, count.value === 1 ? [video.currentTime] :
        Array.from({ length: count.value }, (_, i) => i * video.duration / (count.value - 1)), name, update)
      : await buildTour([{ source: image.value!, title: name }], name, update);
    const zip = await tourArchive(pack, publisher.value.trim(), email.value.trim());
    active.signal.throwIfAborted();
    downloadBlob(zip, "livecam-web-360.zip");
    progress.value = t("tour.done", { size: Math.ceil(zip.size / 1024) });
  } catch (e) {
    error.value = String(e);
    progress.value = "";
  } finally { pending.value = false; }
}
</script>

<template>
  <form class="space-y-3 rounded-md border border-zinc-700 bg-zinc-950 p-3" @submit.prevent="publish">
    <p class="text-xs text-zinc-400">{{ t('tour.note') }}</p>
    <fieldset :disabled="pending" class="space-y-3">
      <div v-if="!video" class="space-y-2">
        <div class="flex flex-wrap items-center gap-2">
          <input id="tour-file" ref="file" hidden type="file" accept="image/jpeg,image/webp,image/png" @change="choose" />
          <button id="tour-open" type="button" class="workspace-button" @click="file?.click()">{{ t("tour.open") }}</button>
          <template v-if="sphericalAvailable">
            <select v-model="width" :aria-label="t('spherical.resolution')" class="rounded border border-zinc-700 p-2">
              <option :value="2048">2K</option><option :value="4096">4K</option>
            </select>
            <button id="tour-capture" type="button" class="workspace-button" @click="capture">{{ t("tour.capture") }}</button>
          </template>
        </div>
        <img v-if="source" ref="image" :src="source" :alt="title" class="max-h-48 w-full rounded object-contain" @load="checkImage" @error="failedImage" />
      </div>
      <label class="workspace-field">{{ t('tour.title') }}
        <input id="tour-title" v-model="title" maxlength="80" required class="workspace-input" />
      </label>
      <label v-if="video" class="workspace-field">{{ t("tour.views") }}
        <select id="tour-count" v-model="count" class="workspace-input">
          <option :value="1">{{ t('tour.frame') }}</option>
          <option v-for="n in [3, 5, 8]" :key="n" :value="n">{{ t('tour.every', { n }) }}</option>
        </select>
      </label>
      <div class="grid gap-2 sm:grid-cols-2">
        <label class="workspace-field">{{ t('tour.publisher') }}<input id="tour-publisher" v-model="publisher" class="workspace-input" maxlength="80" /></label>
        <label class="workspace-field">{{ t('tour.contact') }}<input id="tour-contact" v-model="email" type="email" class="workspace-input" maxlength="160" /></label>
      </div>
      <p class="text-xs text-zinc-400">{{ t(publisher.trim() && email.trim() ? 'tour.public' : 'tour.local') }}</p>
      <button id="tour-build" type="submit" class="workspace-button workspace-button-primary" :disabled="!ready">{{ t("tour.zip") }}</button>
    </fieldset>
    <p v-if="error" role="alert" class="break-words text-red-300">{{ error }}</p>
    <p v-if="progress" role="status" class="text-xs text-sky-300">{{ progress }}</p>
  </form>
</template>
