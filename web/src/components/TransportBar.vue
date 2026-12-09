<script setup lang="ts">
import { computed } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { formatDurationLabel, keyCountLabel, pathPlayBlockerLabel, pathPlayStatusLabel } from "../lib/panelLogic";
import IconButton from "./IconButton.vue";

const cockpit = useCockpitContext();
const { keyframes, pathDuration, canPlayPath } = cockpit;

const playTitle = computed(() => {
  if (canPlayPath.value) {
    return `Play the camera path: ${keyCountLabel(keyframes.value.length)} over ${formatDurationLabel(pathDuration.value)}`;
  }
  // pathPlayBlockerLabel also covers the over-max case ("remove N excess
  // keys"), where keysNeededToPlay alone would wrongly say "add 0 more".
  const blocker = pathPlayBlockerLabel(keyframes.value.length) ?? "adjust the key count";
  return `Play path needs at least 2 camera keys — you have ${keyCountLabel(keyframes.value.length)} (${blocker} on the timeline below)`;
});
const playStatusLabel = computed(() => pathPlayStatusLabel(keyframes.value.length));
const keyCountTitle = computed(
  () => `${keyCountLabel(keyframes.value.length)} on the timeline · path duration ${formatDurationLabel(pathDuration.value)}`,
);
</script>

<template>
  <div
    id="transport-bar"
    class="flex flex-wrap items-center gap-1.5 border-t border-zinc-800 bg-zinc-900 px-3 py-2"
    role="toolbar"
    aria-label="Camera transport controls"
  >
    <IconButton
      id="teleport"
      icon="teleport"
      label="Teleport"
      variant="primary"
      title="Teleport the camera player to the inspector pose (X/Y/Z/yaw/pitch on the right)"
      @click="cockpit.teleport"
    />
    <IconButton
      id="transport-play-path"
      icon="play"
      label="Play path"
      variant="primary"
      :disabled="!canPlayPath"
      :title="playTitle"
      @click="cockpit.sendPath"
    />
    <IconButton
      id="camerastop"
      icon="stop"
      label="Stop"
      variant="danger"
      title="Stop the camera and any running camera path"
      @click="cockpit.stopCamera"
    />

    <span class="mx-1 hidden h-6 w-px bg-zinc-700 sm:block" aria-hidden="true"></span>

    <IconButton
      id="transport-add-key"
      icon="diamond"
      label="Add key"
      title="Add the current inspector pose as a camera keyframe on the timeline"
      @click="cockpit.addCurrentPoseAsKeyframe"
    />
    <IconButton
      id="tlstart"
      icon="zap"
      label="Timelapse"
      title="Start timelapse: teleport to the inspector pose and set the tick rate from Advanced in the inspector (record in your browser/viewer)"
      @click="cockpit.timelapseStart"
    />
    <IconButton
      id="tlstop"
      icon="stop"
      variant="danger"
      aria-label="Stop timelapse"
      title="Stop timelapse tick-rate mode"
      @click="cockpit.timelapseStop"
    />

    <span class="mx-1 hidden h-6 w-px bg-zinc-700 sm:block" aria-hidden="true"></span>

    <IconButton
      id="status"
      icon="refresh"
      label="Refresh"
      title="Refresh server status and the player list"
      @click="cockpit.refreshLive"
    />

    <span
      class="ml-auto hidden items-center gap-1.5 text-xs text-zinc-400 2xl:flex"
      :title="keyCountTitle"
    >
      <span class="rounded-full bg-zinc-800 px-2 py-0.5 font-mono">{{ keyCountLabel(keyframes.length) }}</span>
      <span class="rounded-full bg-zinc-800 px-2 py-0.5 font-mono">{{ formatDurationLabel(pathDuration) }}</span>
      <span v-if="canPlayPath" class="text-emerald-400">{{ playStatusLabel }}</span>
      <span v-else class="text-amber-400">{{ playStatusLabel }}</span>
    </span>
  </div>
</template>
