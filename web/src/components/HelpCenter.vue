<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from "vue";
import { t, type MessageKey } from "../i18n";
import { renderLocalized, StudioInputError } from "../i18n/error";
import { useCockpitContext } from "../composables/useCockpit";
import { GUIDE_TOUR_LIST, isCameraOnline, viewerEmbedState, type GuideTourId } from "../lib/editorLayout";
import {
  DEFAULT_AUTOPLAY_SETTINGS,
  buildAutoplayViewerUrl,
  loadStoredAutoplaySettings,
  renderChecklist,
  resolveAutoplaySettings,
  saveAutoplaySettings,
  troubleshooting,
  type AutoplaySettings,
  type RenderChecklistStatus,
} from "../lib/helpCenter";
import { startGuide } from "../lib/guide";
import { openViewerInNewTab, safeStorage } from "../lib/panelLogic";
import IconButton from "./IconButton.vue";
import PanelSection from "./PanelSection.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";
import FormField from "./ui/FormField.vue";
import LavaPortalGuide from "./LavaPortalGuide.vue";
import StatusPill from "./ui/StatusPill.vue";

const { helpOpen, statusData, players, player, viewerUrl, viewerVisible, viewerFrameLoaded, viewerUrlInput, persistViewerUrlFromInput, viewerError } = useCockpitContext();
const storage = safeStorage();
const storedAtLoad = loadStoredAutoplaySettings(storage);
const settings = reactive(resolveAutoplaySettings({
  stored: storedAtLoad ?? undefined,
  savedViewerUrl: viewerUrl.value,
  statusCameraPlayer: statusData.value?.camera_player,
  playerInput: player.value,
}));
const cameraEdited = ref(Boolean(storedAtLoad?.cameraName));
const feedback = ref<MessageKey | null>(null);
const lavaOpen = ref(false);
const fields = [
  { key: "viewerBase", id: "help-viewer-base", label: "help.viewerBase", type: "url" },
  { key: "serverAddress", id: "help-server-address", label: "help.serverAddress", type: "text" },
  { key: "relayUrl", id: "help-relay-url", label: "help.relayUrl", type: "url" },
  { key: "cameraName", id: "help-camera-name", label: "help.camera", type: "text" },
] as const satisfies readonly { key: keyof AutoplaySettings; id: string; label: MessageKey; type: string }[];
const tours = GUIDE_TOUR_LIST.filter(({ id }) => id !== "general");
const issues = computed(() => troubleshooting(t));
const status = {
  pass: { key: "check.pass", tone: "ok" },
  fail: { key: "check.fail", tone: "warn" },
  unknown: { key: "check.unknown", tone: "muted" },
  manual: { key: "check.manual", tone: "info" },
} as const satisfies Record<RenderChecklistStatus, { key: MessageKey; tone: string }>;

const generated = computed(() => {
  try { return { url: buildAutoplayViewerUrl(settings), error: "" }; }
  catch (error) {
    return { url: "", error: error instanceof StudioInputError ? renderLocalized(t, error.detail) : t("help.invalid") };
  }
});

const checklist = computed(() => {
  const cameraPlayer = statusData.value?.camera_player || player.value || settings.cameraName;
  return renderChecklist({
    serverKnown: statusData.value !== null,
    serverActive: Boolean(statusData.value?.server_active),
    cameraPlayer,
    cameraOnline: isCameraOnline(players.value, cameraPlayer),
    viewer: viewerEmbedState(viewerUrl.value, viewerVisible.value),
    frameLoaded: viewerFrameLoaded.value,
  }, t);
});

watch(helpOpen, (open) => {
  if (open && !cameraEdited.value) {
    settings.cameraName = statusData.value?.camera_player?.trim() || player.value.trim() || settings.cameraName;
  }
});
watch(settings, () => { feedback.value = null; });

function buildAndSave(): string | null {
  if (!generated.value.url) return null;
  saveAutoplaySettings(storage, settings);
  return generated.value.url;
}
function applyToPreview(): void {
  const url = buildAndSave();
  if (!url) return;
  viewerUrlInput.value = url;
  persistViewerUrlFromInput();
  feedback.value = viewerError.value ? "feedback.failed" : "help.applied";
}
async function copyUrl(): Promise<void> {
  const url = buildAndSave();
  if (!url) return;
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
    await navigator.clipboard.writeText(url);
    feedback.value = "help.copied";
  } catch { feedback.value = "help.manualCopy"; }
}
function openUrl(): void {
  const url = buildAndSave();
  if (url) feedback.value = openViewerInNewTab(url).status === "error" ? "preview.unavailable" : "preview.opened";
}
async function launchTour(tourId: GuideTourId): Promise<void> {
  helpOpen.value = false;
  await nextTick();
  requestAnimationFrame(() => startGuide(tourId));
}
</script>

<template>
  <WorkspaceDialog v-model="helpOpen" :title="t('workspace.help')" title-id="help-center-title">
    <div id="help-center">
      <p class="mb-3 text-xs text-zinc-400">{{ t("help.intro") }}</p>
      <PanelSection :title="t('help.setup')" icon="film" section-id="help-setup">
        <p class="mb-2 text-xs text-zinc-400">{{ t("help.setupHint") }}</p>
        <div class="space-y-2">
          <FormField v-for="field in fields" :key="field.key" :label="t(field.label)" :for-id="field.id">
            <input :id="field.id" v-model="settings[field.key]" :type="field.type"
              class="workspace-input w-full" :placeholder="DEFAULT_AUTOPLAY_SETTINGS[field.key]"
              @input="field.key === 'cameraName' && (cameraEdited = true)" />
          </FormField>
          <FormField :label="t('help.generated')" for-id="help-generated-url">
            <input id="help-generated-url" :value="generated.url" :aria-describedby="generated.error ? 'help-url-error' : undefined" readonly class="workspace-input w-full font-mono" />
          </FormField>
          <p v-if="generated.error" id="help-url-error" class="text-xs text-amber-300" role="status">{{ generated.error }}</p>
          <div class="flex flex-wrap gap-1.5">
            <IconButton id="help-apply-preview" icon="save" size="sm" variant="primary" :label="t('help.apply')" @click="applyToPreview" />
            <IconButton id="help-copy-url" icon="copy" size="sm" :label="t('help.copy')" @click="copyUrl" />
            <IconButton id="help-open-url" icon="external" size="sm" :label="t('help.open')" @click="openUrl" />
          </div>
          <p v-if="feedback" class="text-xs text-zinc-400" role="status">{{ t(feedback) }}</p>
        </div>
      </PanelSection>
      <PanelSection :title="t('help.checklist')" icon="check" section-id="help-checklist" default-collapsed>
        <p class="text-xs text-zinc-400">{{ t("help.checkHint") }}</p>
        <ol class="mt-2 space-y-2">
          <li v-for="item in checklist" :key="item.id" class="workspace-library-row">
            <div class="flex flex-wrap items-center gap-2">
              <span class="flex-1 text-xs font-semibold">{{ item.label }}</span>
              <StatusPill :label="t(status[item.status].key)" :tone="status[item.status].tone" :dot="false" />
            </div>
            <p class="mt-1 text-xs text-zinc-400">{{ item.detail }}</p>
          </li>
        </ol>
      </PanelSection>
      <PanelSection :title="t('help.tours')" icon="book" section-id="help-tours" default-collapsed>
        <div class="space-y-1.5">
          <button v-for="tour in tours" :key="tour.id" type="button"
            class="workspace-button flex w-full justify-between gap-2 text-left" :title="t(tour.description)"
            @click="launchTour(tour.id)">
            <span>{{ t(tour.label) }}</span><span class="text-sky-300">{{ t("help.start") }}</span>
          </button>
        </div>
      </PanelSection>
      <button id="help-lava-portal" type="button" class="workspace-button mb-2 w-full text-left"
        @click="helpOpen = false; lavaOpen = true">{{ t("lava.title") }}</button>
      <PanelSection :title="t('help.trouble')" icon="help" section-id="help-trouble" default-collapsed>
        <PanelSection v-for="issue in issues" :key="issue.id" :section-id="`help-topic-${issue.id}`" :title="issue.title" default-collapsed>
          <p class="text-xs text-zinc-400">{{ issue.body }}</p>
        </PanelSection>
      </PanelSection>
    </div>
  </WorkspaceDialog>
  <WorkspaceDialog v-model="lavaOpen" :title="t('lava.title')" title-id="lava-guide-title">
    <LavaPortalGuide v-if="lavaOpen" />
  </WorkspaceDialog>
</template>
