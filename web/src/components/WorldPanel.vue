<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { t } from "../i18n";
import { cameraQuery, cameraView, worldBase, type CameraView } from "../lib/worldView";
import IconButton from "./IconButton.vue";
import StudioIcon from "./ui/StudioIcon.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";

const meta = document.querySelector<HTMLMetaElement>('meta[name="livecam-world"]');
const base = worldBase(meta?.content);
const hasLocal = meta?.dataset.local === "1";
const open = ref(!!base);
const mode = ref<"local" | "web">(hasLocal ? "local" : "web");
const frame = ref<HTMLIFrameElement>();
const view = shallowRef<CameraView>();
const query = computed(() => cameraQuery(view.value));
const viewer = computed(() => base + mode.value + "/" + query.value);
// A frame gets a snapshot at mount. Camera movements only change the links.
const source = ref(viewer.value);

function show(next: typeof mode.value) {
  if (open.value && next === mode.value) return;
  mode.value = next;
  source.value = viewer.value;
  open.value = true;
}

function receive(event: MessageEvent) {
  if (!open.value || !frame.value || event.source !== frame.value.contentWindow || event.origin !== location.origin) return;
  const next = cameraView(event.data);
  if (next) view.value = next;
}
onMounted(() => { if (base) window.addEventListener("message", receive); });
onBeforeUnmount(() => window.removeEventListener("message", receive));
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
        <a id="world-external" class="inline-flex min-h-9 items-center gap-1.5 text-xs text-sky-300 hover:underline"
          :href="viewer" target="_blank" rel="noopener noreferrer">
          <StudioIcon name="external" class="size-4" />{{ t("world.open") }}
        </a>
      </div>
      <iframe v-if="open" id="world-viewer" :key="mode" ref="frame" class="world-frame"
        :title="t('world.title')" :src="source" referrerpolicy="no-referrer" allowfullscreen />
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="min-w-0 flex-[1_1_310px] text-xs leading-relaxed">
          <p class="font-medium text-zinc-100">{{ t("world.saveView") }}</p>
          <p class="text-zinc-400">{{ t("world.materialNote") }}</p>
        </div>
        <a id="world-download" class="workspace-button workspace-button-primary gap-2"
          :href="base + 'web.zip' + query" download>
          <StudioIcon name="download" class="size-4" />{{ t("world.download") }}
        </a>
      </div>
    </WorkspaceDialog>
  </template>
</template>

<style scoped>
.workspace-dialog.world-panel { width: min(1280px, calc(100vw - 24px)); }
.world-choice { cursor: pointer; padding: 7px 12px; color: #b9c0cf; font-size: 12px; font-weight: 600; border-radius: 4px; }
.world-choice:hover { color: white; }
.world-choice[aria-pressed=true] { color: white; background: #32487c; box-shadow: inset 0 0 0 1px #5877be; }
.world-frame { display: block; width: 100%; height: clamp(250px, calc(100dvh - 240px), 740px); margin: 12px 0; background: #14161a; border: 1px solid #414751; border-radius: 5px; }
@media (max-width: 639px) {
  .world-frame { height: clamp(250px, calc(100dvh - 360px), 560px); }
  .world-choice { min-height: 40px; padding-inline: 8px; }
  #world-download { width: 100%; }
}
</style>
