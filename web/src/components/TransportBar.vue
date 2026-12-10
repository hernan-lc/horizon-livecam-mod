<script setup lang="ts">
import { computed } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { pathPlayBlockerLabel } from "../lib/panelLogic";
import { keyFraction, serverProgress, timecode, timelineDuration } from "../lib/pathTimeline";
import IconButton from "./IconButton.vue";

const cockpit = useCockpitContext();
const { effectiveSelectedKeyframeIndex: selected, keyframes, canPlayPath, pathDuration, statusData, playingRequest } = cockpit;
const duration = computed(() => timelineDuration(pathDuration.value));
const live = computed(() => serverProgress(statusData.value?.active_path?.progress));
const serverDuration = computed(() => {
  const ticks = statusData.value?.active_path?.duration_ticks;
  return live.value !== null && typeof ticks === "number" && Number.isFinite(ticks) && ticks > 0 ? ticks * 50 : duration.value;
});
const position = computed(() => live.value ?? keyFraction(selected.value, keyframes.value.length));
const canPlay = computed(() => canPlayPath.value && duration.value !== null && !playingRequest.value);
const playHint = computed(() => {
  const blocker = pathPlayBlockerLabel(keyframes.value.length);
  return blocker ? `To play, ${blocker}.` : duration.value === null ? "Enter a valid duration." : "Play camera path on the server";
});
</script>

<template>
  <div id="transport-bar" class="workspace-transport" aria-label="Camera transport controls">
    <div class="transport-clock" :title="live !== null ? 'Live server path position' : 'Selected key position (not video playback)'">
      <span>{{ timecode(position * (serverDuration ?? 0)) }}</span>
      <small>/ {{ serverDuration === null ? "—" : timecode(serverDuration) }}</small>
    </div>
    <div class="transport-controls">
      <IconButton icon="chevronLeft" size="sm" variant="ghost" aria-label="Previous key" :disabled="selected <= 0" @click="cockpit.selectKeyframe(selected - 1)" />
      <IconButton id="path-send" icon="play" size="sm" variant="primary" aria-label="Play camera path" :title="playHint" :disabled="!canPlay" @click="cockpit.sendPath" />
      <IconButton id="camerastop" icon="stop" size="sm" variant="ghost" aria-label="Stop camera path" title="Stop camera path" @click="cockpit.stopCamera" />
      <IconButton icon="chevronRight" size="sm" variant="ghost" aria-label="Next key" :disabled="selected >= keyframes.length - 1" @click="cockpit.selectKeyframe(selected + 1)" />
    </div>
    <span class="transport-mode" :class="{ 'transport-live': live !== null }">{{ live === null ? "Camera path" : "Live path" }}</span>
  </div>
</template>
