<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { t } from "../i18n";
import { useCockpitContext } from "../composables/useCockpit";
import { MS_PER_SECOND, timecode } from "../lib/pathTimeline";
import {
  cameraQuery, cameraView, MAX_PATH_SECONDS, playbackState, worldPath, worldPathId,
  type CameraView, type PlaybackState,
} from "../lib/worldView";
import IconButton from "./IconButton.vue";
import StudioIcon from "./ui/StudioIcon.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";
import WorldExport from "./WorldExport.vue";
import FlightDesigner from "./FlightDesigner.vue";
import WorldImport from "./WorldImport.vue";
import WorldPublish from "./WorldPublish.vue";

const { world: { base, open, hasLocal, hasDemo, empty, fresh }, sequence: { selected } } = useCockpitContext();
const designing = ref(fresh);
const importing = ref(empty);
const publishing = ref(false);
const mode = ref<"local" | "web">(hasLocal ? "local" : "web");
const frame = ref<HTMLIFrameElement>();
const view = shallowRef<CameraView>();
const playback = shallowRef<PlaybackState>();
const frames = computed(() => worldPath(selected.value));
const tooLong = computed(() => Number(selected.value?.duration) > MAX_PATH_SECONDS * MS_PER_SECOND);
const smooth = ref(false);
const active = shallowRef<{ id: string; smooth: boolean; designed: boolean }>();
const applied = computed(() => !!active.value && !active.value.designed && active.value.smooth === smooth.value);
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

function changeScene(fixed: boolean, id?: string, designed = false) {
  active.value = id ? { id, smooth: smooth.value, designed } : undefined;
  still.value = fixed;
  error.value = "";
  view.value = undefined;
  playback.value = undefined;
  source.value = viewer.value;
}

function previewDesign(pathId?: string) {
  const id = worldPathId(pathId);
  if (id) changeScene(false, id, true);
  else source.value = viewer.value;
  designing.value = false;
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

watch(open, visible => {
  if (visible) source.value = viewer.value;
  else {
    designing.value = false;
    importing.value = empty;
    publishing.value = false;
    cancel();
  }
});
// Switching or re-editing a shot must never silently export its old path.
watch([() => selected.value?.id, () => selected.value?.duration, () => selected.value?.keyframes], () => {
  cancel();
  if (active.value && !active.value.designed) changeScene(false);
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
    <WorkspaceDialog v-model="open" class="world-panel" :class="{ designing:designing || importing }" :title="t('world.title')" title-id="world-title">
      <WorldImport v-if="open && importing" :base="base" @close="empty ? open=false : importing=false" />
      <FlightDesigner v-else-if="designing" :base="base" :mode="mode" :path-id="active?.id" :still="still" :view="view"
        @close="previewDesign()" @apply="previewDesign" />
      <div v-else class="scene-toolbar">
        <div v-if="hasLocal" role="group" :aria-label="t('world.materials')" class="scene-materials">
          <button v-for="choice in (['local', 'web'] as const)" :id="'world-' + choice" :key="choice"
            type="button" :aria-pressed="mode === choice" :aria-label="t(choice === 'local' ? 'world.local' : 'world.web')"
            :title="t(choice === 'local' ? 'world.local' : 'world.web')" @click="show(choice)">
            <span class="long-label">{{ t(choice === 'local' ? 'world.local' : 'world.web') }}</span>
            <span class="short-label">{{ choice === 'local' ? 'Local' : 'Web' }}</span>
          </button>
        </div>
        <span v-else class="scene-web">{{ t("world.web") }}</span>
        <div class="scene-tools">
          <button id="world-import" type="button" :aria-label="t('crop.open')" :title="t('crop.open')" @click="importing=true">
            <StudioIcon name="upload"/><span>{{ t("crop.open") }}</span>
          </button>
          <button v-if="hasPath" id="world-publish" type="button" :aria-label="t('pages.title')" :title="t('pages.title')" @click="publishing=true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M7 18H6a5 5 0 0 1-.8-9.94A7 7 0 0 1 18.8 9.2 4.5 4.5 0 0 1 18 18h-1M12 21V10m-4 4 4-4 4 4"/>
            </svg><span>{{ t("pages.short") }}</span>
          </button>
          <button v-if="active || still" id="world-original" type="button"
            :aria-label="t('world.original')" :title="t('world.original')" :disabled="!!pending" @click="changeScene(false)">
            <StudioIcon name="undo" /><span>{{ t('world.original') }}</span>
          </button>
          <button v-if="hasDemo && !still" id="world-still" type="button"
            :aria-label="t('world.still')" :title="t('world.still')" :disabled="!!pending" @click="changeScene(true)">
            <StudioIcon name="camera" /><span>{{ t('world.still') }}</span>
          </button>
          <button id="world-help" type="button" popovertarget="scene-help" :title="t('world.help')" :aria-label="t('world.help')">
            <StudioIcon name="help" />
          </button>
          <a id="world-external" :href="viewer" target="_blank" rel="noopener noreferrer"
            :aria-label="t('world.open')" :title="t('world.open')">
            <StudioIcon name="external" />
          </a>
        </div>
        <aside id="scene-help" popover :aria-label="t('world.help')">
          <h3>{{ t("world.shot") }}</h3>
          <p>{{ t("world.addKeys") }}</p>
          <p>{{ t(hasPath ? "world.savePath" : "world.saveView") }}</p>
          <h3>{{ t("world.materials") }}</h3>
          <p>{{ t(hasPath ? "world.movieMaterials" : "world.materialNote") }}</p>
        </aside>
      </div>
      <WorldPublish v-if="publishing" :base="base" :path-id="active?.id" @close="publishing=false"/>
      <iframe v-if="open && !designing && !importing" id="world-viewer" :key="source" ref="frame" class="world-frame"
        :title="t('world.title')" :src="source" referrerpolicy="no-referrer" allowfullscreen />
      <div v-show="!designing && !importing" class="scene-controls" :class="{ 'with-shot': !!frames }">
        <div class="world-track">
          <button id="world-design" type="button" :disabled="!!pending" @click="designing = true">
            <StudioIcon name="edit" />{{ t('world.design') }}
          </button>
          <button id="world-edit" type="button" :aria-label="t('world.edit')" :title="t('world.edit')" @click="editShot">
            <StudioIcon name="diamond" />
            <span class="scene-shot">
              <span>{{ selected?.name || t("timeline.heading") }}</span>
              <span v-if="frames">{{ t("timeline.keysOther", { count: frames.length }) }} · {{ timecode(Number(selected?.duration)) }}</span>
            </span>
          </button>
          <template v-if="frames">
            <label class="scene-smooth" :title="t('world.smooth')">
              <input id="world-smooth" v-model="smooth" type="checkbox" role="switch" :disabled="!!pending" :aria-label="t('world.smooth')" />
              <span>{{ t('world.smooth') }}</span>
            </label>
            <button id="world-use-path" type="button" :class="{ 'world-applied': applied }" :disabled="!!pending || applied" @click="usePath">
              <StudioIcon :name="applied ? 'check' : 'play'" />
              {{ t(pending ? 'world.applying' : applied ? 'world.applied' : active && !active.designed ? 'world.update' : 'world.use') }}
            </button>
          </template>
          <span v-else-if="tooLong" class="scene-limit">{{ t('world.limit') }}</span>
        </div>
        <p v-if="error" role="alert" class="scene-error">{{ error }}</p>
        <WorldExport :base="base" :zip="zip" :has-path="hasPath" :path-id="active?.id" :busy="!!pending" />
      </div>
    </WorkspaceDialog>
  </template>
</template>

<style scoped>
.workspace-dialog.world-panel {
  --scene-ink: #f6f5ef;
  --scene-secondary: #b3babe;
  --scene-accent: #a9efd3;
  --scene-raised: #2b3338;
  --scene-edge: clamp(12px, 1.6vw, 24px);
  width: min(1480px, calc(100vw - 32px));
  height: min(950px, calc(100dvh - 32px));
  color: var(--scene-ink);
  background: #171c20;
  border: none;
  border-radius: 14px;
  box-shadow: 0 20px 70px #0005;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.4;
}
.world-panel::backdrop { background: #070b0ec9; }
/* Share WorkspaceDialog's heading and close button with the scene toolbar. */
.world-panel[open] {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  grid-template-rows: auto minmax(248px, 1fr) auto;
  align-items: center;
}
.world-panel :deep(> header), .world-panel :deep(> div) { display: contents; }
.world-panel.designing[open] {
  display: block;
  width: 100vw;
  height: 100dvh;
  max-width: 100vw;
  max-height: 100dvh;
  border-radius: 0;
}
.world-panel.designing :deep(> header) { display: none; }
.world-panel.designing :deep(> div) { display: block; height: 100%; padding: 0; }
.world-panel :deep(#world-title) {
  grid-area: 1 / 1;
  margin-inline: var(--scene-edge) 22px;
  font-size: 15px;
  font-weight: 630;
  letter-spacing: -.02em;
}
.world-panel :deep(> header > button) {
  grid-area: 1 / 3;
  width: 36px;
  height: 36px;
  margin-right: calc(var(--scene-edge) - 6px);
  color: var(--scene-secondary);
}
.world-panel :deep(:is(button, a, input, select):focus-visible) { outline: 2px solid var(--scene-accent); outline-offset: 2px; }
.world-panel :is(button, a) { cursor: pointer; transition: background-color .16s, color .16s; }
.world-panel :is(button, a):disabled { cursor: default; }
.scene-toolbar { grid-area: 1 / 2; display: flex; align-items: center; justify-content: space-between; min-width: 0; padding-block: 10px; }
.scene-materials { display: inline-flex; align-items: center; gap: 2px; padding: 3px; background: #0e1316; border-radius: 8px; }
.scene-materials button { min-height: 30px; padding: 0 12px; border-radius: 6px; font-size: 12px; font-weight: 550; }
.scene-materials button, .scene-web, .scene-tools { color: var(--scene-secondary); }
.scene-materials button:hover { color: var(--scene-ink); }
.scene-materials button[aria-pressed=true] { background: #313c40; color: var(--scene-ink); }
.short-label { display: none; }
.scene-tools, .world-track, .scene-smooth { display: flex; align-items: center; }
.scene-tools :is(button, a), .world-track button {
  display: inline-flex; justify-content: center; align-items: center;
  min-width: 36px; min-height: 36px; gap: 7px; border-radius: 7px;
}
.scene-tools :is(button:enabled, a):hover, #world-edit:hover { color: var(--scene-ink); background: var(--scene-raised); }
.scene-tools svg, .world-track svg { width: 17px; height: 17px; flex-shrink: 0; }
.scene-tools button:has(span) { padding-inline: 10px; }
#world-publish { color:var(--scene-accent); }
#scene-help {
  position: fixed;
  margin: 0;
  inset: calc(max(16px, (100dvh - 950px) / 2) + 50px) max(12px, (100vw - 1480px) / 2 + 12px) auto auto;
  width: min(314px, calc(100vw - 24px));
  max-height: calc(100dvh - 84px);
  background: #1e272b;
  box-shadow: 0 14px 38px #0005;
  padding: 16px 18px 18px;
  border: 0;
  border-radius: 10px;
  font-size: 13px;
  line-height: 1.55;
  color: var(--scene-secondary);
}
#scene-help h3 { font-weight: 620; color: var(--scene-ink); }
#scene-help h3:not(:first-child) { margin-top: 12px; }
#scene-help p { margin-top: 4px; }
.world-frame {
  grid-area: 2 / 1 / 3 / -1;
  display: block;
  width: 100%;
  height: 100%;
  min-height: 0;
  border: 0;
  background: #101416;
}
.scene-controls {
  grid-area: 3 / 1 / 4 / -1;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px 18px;
  padding: 14px var(--scene-edge);
}
.world-track { gap: clamp(10px, 1.5vw, 22px); min-width: 0; }
#world-design {
  flex-shrink: 0; padding: 0 15px; background: var(--scene-accent); color: #102d26; font-weight: 650;
}
#world-design:enabled:hover { background: #cbfae6; }
#world-design:disabled { opacity: .65; }
#world-edit { min-width: 0; padding: 0 7px; text-align: left; }
#world-edit svg { color: var(--scene-secondary); }
.scene-shot, .scene-shot span { min-width: 0; display: block; }
.scene-shot span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
.scene-shot span + span { font-size: 12px; font-weight: 440; color: var(--scene-secondary); }
.scene-shot span + span { font-variant-numeric: tabular-nums; margin-top: 1px; }
.scene-limit { color: #ffd5a6; }
.scene-smooth { gap: 8px; cursor: pointer; white-space: nowrap; color: var(--scene-secondary); }
.scene-smooth input {
  appearance: none; flex-shrink: 0; width: 29px; height: 17px; border-radius: 10px; background: #505d63; cursor: pointer;
}
.scene-smooth input::before {
  content: ""; display: block; width: 13px; height: 13px; border-radius: 50%; margin: 2px;
  background: var(--scene-ink); transition: transform .16s;
}
.scene-smooth input:checked { background: var(--scene-accent); }
.scene-smooth input:checked::before { background: #17302b; transform: translateX(12px); }
#world-use-path { flex-shrink: 0; padding: 0 12px; color: var(--scene-ink); background: var(--scene-raised); font-weight: 570; }
#world-use-path:hover:enabled { background: #38434a; }
#world-use-path.world-applied { color: var(--scene-accent); background: transparent; }
.scene-error { grid-column: 1/-1; grid-row: 2; font-size: 13px; color: #ffb0ac; overflow-wrap: anywhere; }
@media (max-width: 1100px) {
  .scene-controls.with-shot { grid-template-columns: minmax(0, 1fr); }
  .with-shot #world-edit { margin-right: auto; }
  .scene-tools button:has(span) { padding-inline: 0; }
  .scene-tools span { display: none; }
}
@media (max-width: 760px) {
  .workspace-dialog.world-panel { width: 100vw; max-width: 100vw; height: 100dvh; max-height: 100dvh; border-radius: 0; }
  .scene-controls { grid-template-columns: minmax(0, 1fr); gap: 8px; padding-block: 10px max(12px, env(safe-area-inset-bottom)); }
  .scene-toolbar { padding-block: 6px; }
  .world-panel :deep(#world-title) { margin-right: 12px; }
  .scene-tools :is(button, a), .world-track button { min-height: 40px; }
  .scene-materials button { min-height: 34px; padding-inline: 10px; }
}
@media (max-width: 620px) {
  .long-label { display: none; }
  .short-label { display: inline; }
  .scene-smooth span { font-size: 12px; }
  .scene-controls.with-shot .world-track { display: grid; grid-template-columns: auto minmax(0, 1fr); row-gap: 6px; }
  .scene-controls.with-shot #world-edit { justify-content: start; min-width: 0; max-width: 100%; }
  #world-use-path { justify-self: end; }
}
@media (max-width: 470px) {
  #world-external { display:none; }
  .world-panel :deep(#world-title) { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; margin: 0; }
  .scene-toolbar { padding-left: 8px; }
  .scene-tools :is(button, a) { min-width: 34px; }
  .scene-materials button { padding-inline: 8px; }
  #world-design { padding-inline: 10px; }
  .scene-controls.with-shot #world-edit { flex: 1 1 40%; justify-content: start; }
  .scene-smooth { min-height: 40px; }
}
@media (max-width: 370px) {
  #world-help { display:none; }
  .scene-tools :is(button, a) { min-width:30px; }
}
@media (prefers-reduced-motion: reduce) {
  .world-panel :is(button, a), .scene-smooth input::before { transition: none; }
}
@media (forced-colors: active) {
  .scene-smooth input { appearance: auto; }
  .scene-smooth input::before { content: none; }
}
</style>
