<script setup lang="ts">
import { t } from "../i18n";
import { computed } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { keysNeededToPlay, MAX_PATH_POINTS } from "../lib/panelLogic";
import { keyFraction, timecode } from "../lib/pathTimeline";
import ShotSequencePanel from "./ShotSequencePanel.vue";
import IconButton from "./IconButton.vue";

const cockpit = useCockpitContext();
const { effectiveSelectedKeyframeIndex: selected, keyframes, canPlayPath, pathStatus, playingRequest } = cockpit;
const { running } = cockpit.sequence;
const { duration, progress: live, paintedProgress, displayDuration: serverDuration } = pathStatus;
const position = computed(() => paintedProgress.value ?? keyFraction(selected.value, keyframes.value.length));
const canPlay = computed(() => canPlayPath.value && duration.value !== null && !playingRequest.value && !running.value);
const playHint = computed(() => {
  if (keyframes.value.length > MAX_PATH_POINTS) return t("timeline.max", { count: MAX_PATH_POINTS });
  const missing = keysNeededToPlay(keyframes.value);
  if (missing) return t(missing === 1 ? "transport.needOne" : "transport.needMore", { count: missing });
  return t(duration.value === null ? "transport.enterDuration" : "transport.play");
});
</script>

<template>
  <div id="transport-bar" class="workspace-transport" :aria-label="t('transport.group')">
    <div class="transport-clock" :title="t(live !== null ? 'transport.runningPosition' : 'transport.editorPosition')">
      <span>{{ timecode(position * (serverDuration ?? 0)) }}</span>
      <small>/ {{ serverDuration === null ? "—" : timecode(serverDuration) }}</small>
    </div>
    <div class="transport-controls">
      <IconButton icon="chevronLeft" size="sm" variant="ghost" :aria-label="t('transport.previous')" :disabled="selected <= 0" @click="cockpit.selectKeyframe(selected - 1)" />
      <IconButton id="path-send" icon="play" size="sm" variant="primary" :aria-label="t('transport.play')" :title="playHint" :disabled="!canPlay" @click="cockpit.sendPath" />
      <IconButton id="camerastop" icon="stop" size="sm" variant="ghost" :aria-label="t('transport.stop')" :title="t('transport.stop')" @click="cockpit.stopCamera" />
      <IconButton icon="chevronRight" size="sm" variant="ghost" :aria-label="t('transport.next')" :disabled="selected >= keyframes.length - 1" @click="cockpit.selectKeyframe(selected + 1)" />
    </div>
    <ShotSequencePanel />
  </div>
</template>
