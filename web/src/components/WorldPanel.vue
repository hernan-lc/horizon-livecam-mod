<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { t } from "../i18n";
import { useCockpitContext } from "../composables/useCockpit";
import { MS_PER_SECOND, timecode } from "../lib/pathTimeline";
import {
  cameraQuery, cameraView, MAX_PATH_SECONDS, playbackState, worldBase, worldPath, worldPathId,
  type CameraView, type PlaybackState,
} from "../lib/worldView";
import IconButton from "./IconButton.vue";
import StudioIcon from "./ui/StudioIcon.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";
import WorldExport from "./WorldExport.vue";

const meta = document.querySelector<HTMLMetaElement>('meta[name="livecam-world"]');
const base = worldBase(meta?.content);
const hasLocal = meta?.dataset.local === "1";
const hasDemo = meta?.dataset.path === "1";
const open = ref(!!base);
const mode = ref<"local" | "web">(hasLocal ? "local" : "web");
const frame = ref<HTMLIFrameElement>();
const view = shallowRef<CameraView>();
const playback = shallowRef<PlaybackState>();
const { sequence: { selected } } = useCockpitContext();
const frames = computed(() => worldPath(selected.value));
const tooLong = computed(() => Number(selected.value?.duration) > MAX_PATH_SECONDS * MS_PER_SECOND);
const smooth = ref(false);
const active = shallowRef<{ id: string; smooth: boolean }>();
const applied = computed(() => !!active.value && active.value.smooth === smooth.value);
const still = ref(false);
const hasPath = computed(() => !!active.value || (hasDemo && !still.value));
const pending = shallowRef<AbortController>();
const error = ref("");
const zip = computed(() => base + "web.zip" + cameraQuery(view.value, active.value?.id, still.value));
const viewer = computed(() => base + mode.value + "/" + cameraQuery(view.value, active.value?.id, still.value, playback.value));
// A frame gets a snapshot at mount. Camera movements only change the links.
const source = ref(viewer.value);

function show(next: typeof mode.value) {
  if (open.value && next === mode.value) return;
  mode.value = next;
  source.value = viewer.value;
  open.value = true;
}

function changeScene(fixed: boolean, id?: string) {
  active.value = id ? { id, smooth: smooth.value } : undefined;
  still.value = fixed;
  error.value = "";
  view.value = undefined;
  playback.value = undefined;
  source.value = viewer.value;
}

function cancel() {
  pending.value?.abort();
  pending.value = undefined;
  error.value = "";
}

async function usePath() {
  if (!base || !frames.value || pending.value || applied.value) return;
  const request = new AbortController();
  pending.value = request;
  error.value = "";
  try {
    const result = await fetch(base + "path", {
      method: "POST", mode: "same-origin", credentials: "omit", redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ frames: frames.value, smooth: smooth.value }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
    });
    const body = await result.json();
    if (request.signal.aborted) return;
    const id = result.ok && worldPathId(body?.id);
    if (id) changeScene(false, id);
    else error.value = typeof body?.error === "string" && body.error ? body.error : t("world.failed");
  } catch {
    if (!request.signal.aborted) error.value = t("world.failed");
  } finally {
    if (pending.value === request) pending.value = undefined;
  }
}

async function editShot() {
  open.value = false;
  await nextTick();
  document.getElementById(selected.value ? "path-add-current" : "timeline-new-shot")?.focus();
}

function receive(event: MessageEvent) {
  if (!open.value || !frame.value || event.source !== frame.value.contentWindow || event.origin !== location.origin) return;
  if (hasPath.value) {
    const next = playbackState(event.data);
    if (next) playback.value = next;
  } else {
    const next = cameraView(event.data);
    if (next) view.value = next;
  }
}

watch(open, visible => { if (!visible) cancel(); });
// Switching or re-editing a shot must never silently export its old path.
watch([() => selected.value?.id, () => selected.value?.duration, () => selected.value?.keyframes], () => {
  cancel();
  if (active.value) changeScene(false);
});
onMounted(() => { if (base) window.addEventListener("message", receive); });
onBeforeUnmount(() => {
  cancel();
  window.removeEventListener("message", receive);
});
</script>

<template>
  <template v-if="base">
    <IconButton id="world-open" icon="layers" size="sm" :label="t('world.title')"
      aria-haspopup="dialog" @click="show(mode)" />
    <WorkspaceDialog v-model="open" class="world-panel" :title="t('world.title')" title-id="world-title">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div v-if="hasLocal" role="group" :aria-label="t('world.materials')"
          class="inline-flex rounded-md border border-zinc-700 bg-zinc-950 p-0.5">
          <button v-for="choice in (['local', 'web'] as const)" :id="'world-' + choice" :key="choice"
            type="button" class="world-choice" :aria-pressed="mode === choice" @click="show(choice)">
            {{ t(choice === 'local' ? 'world.local' : 'world.web') }}
          </button>
        </div>
        <span v-else class="text-sm font-medium">{{ t("world.web") }}</span>
        <div class="flex flex-wrap items-center gap-2">
          <button v-if="active || still" id="world-original" type="button" class="workspace-button gap-1.5"
            :disabled="!!pending" @click="changeScene(false)">
            <StudioIcon name="undo" class="size-4" />{{ t('world.original') }}
          </button>
          <button v-if="hasDemo && !still" id="world-still" type="button" class="workspace-button gap-1.5"
            :disabled="!!pending" @click="changeScene(true)">
            <StudioIcon name="camera" class="size-4" />{{ t('world.still') }}
          </button>
          <a id="world-external" class="inline-flex min-h-9 items-center gap-1.5 text-xs text-sky-300 hover:underline"
            :href="viewer" target="_blank" rel="noopener noreferrer">
            <StudioIcon name="external" class="size-4" />{{ t("world.open") }}
          </a>
        </div>
      </div>
      <iframe v-if="open" id="world-viewer" :key="source" ref="frame" class="world-frame"
        :title="t('world.title')" :src="source" referrerpolicy="no-referrer" allowfullscreen />
      <div class="world-track">
        <div class="flex min-w-0 flex-1 items-center gap-2.5">
          <StudioIcon name="film" class="size-5 shrink-0 text-sky-300" />
          <div class="min-w-0 text-xs leading-relaxed">
            <p class="truncate font-semibold text-zinc-100">{{ selected?.name || t('world.shot') }}</p>
            <p v-if="frames" class="text-zinc-400 tabular-nums">
              {{ t("timeline.keysOther", { count: frames.length }) }} · {{ timecode(Number(selected?.duration)) }}
            </p>
            <p v-else class="text-zinc-300">{{ t(tooLong ? 'world.limit' : 'world.addKeys') }}</p>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-3">
          <button id="world-edit" type="button" class="world-edit" @click="editShot">
            <StudioIcon name="edit" class="size-4" />{{ t('world.edit') }}
          </button>
          <template v-if="frames">
            <label class="inline-flex cursor-pointer items-center gap-1.5 text-xs text-zinc-200">
              <input id="world-smooth" v-model="smooth" type="checkbox" :disabled="!!pending" class="accent-[#6485fe]" />
              {{ t('world.smooth') }}
            </label>
            <button id="world-use-path" type="button" class="workspace-button workspace-button-primary gap-1.5"
              :class="{ 'world-applied': applied }" :disabled="!!pending || applied" @click="usePath">
              <StudioIcon :name="applied ? 'check' : 'play'" class="size-4" />
              {{ t(pending ? 'world.applying' : applied ? 'world.applied' : active ? 'world.update' : 'world.use') }}
            </button>
          </template>
        </div>
      </div>
      <p v-if="error" role="alert" class="mb-2 break-words text-xs text-red-300">{{ error }}</p>
      <WorldExport :base="base" :zip="zip" :has-path="hasPath" :path-id="active?.id" :busy="!!pending" />
    </WorkspaceDialog>
  </template>
</template>

<style scoped>
.workspace-dialog.world-panel { width: min(1280px, calc(100vw - 24px)); }
.world-choice { cursor: pointer; padding: 7px 12px; color: #b9c0cf; font-size: 12px; font-weight: 600; border-radius: 4px; }
.world-choice:hover { color: white; }
.world-choice[aria-pressed=true] { color: white; background: #32487c; box-shadow: inset 0 0 0 1px #5877be; }
.world-frame { display: block; width: 100%; height: clamp(250px, calc(100dvh - 306px), 740px); margin: 12px 0 0; background: #14161a; border: 1px solid #414751; border-radius: 5px; }
.world-track { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 0; margin-bottom: 11px; border-bottom: 1px solid #3a414c; }
.world-edit { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; font-size: 12px; color: #99dcfc; cursor: pointer; }
.world-edit:hover { text-decoration: underline; }
.workspace-button.world-applied { color: #acf1d2; border-color: #336651; background: #183929; opacity: 1; }
@media (max-width: 749px) {
  .world-frame { height: clamp(265px, calc(100dvh - 455px), 560px); }
  .world-choice { min-height: 40px; padding-inline: 8px; }
  .world-track { align-items: stretch; flex-direction: column; }
}
</style>
