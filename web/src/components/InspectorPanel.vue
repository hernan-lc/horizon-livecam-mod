<script setup lang="ts">
import { computed } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { formatCompactPose, formatDurationLabel, keyCountLabel, keyframeLabel, pathPlayBlockerLabel, pathPlayStatusLabel } from "../lib/panelLogic";
import IconButton from "./IconButton.vue";
import PanelSection from "./PanelSection.vue";
import PoseFields from "./PoseFields.vue";
import FormField from "./ui/FormField.vue";
import StatusPill from "./ui/StatusPill.vue";

const cockpit = useCockpitContext();
const { pose, chunkRadius, tickRate, bookmarkName, keyframes, pathDuration, canPlayPath, selectedKeyframe, effectiveSelectedKeyframeIndex } =
  cockpit;

const playTitle = computed(() => {
  if (canPlayPath.value) {
    return `Play the automatic camera path: ${keyCountLabel(keyframes.value.length)} over ${formatDurationLabel(pathDuration.value)}`;
  }
  // pathPlayBlockerLabel also covers the over-max case ("remove N excess
  // keys"), where keysNeededToPlay alone would wrongly say "add 0 more".
  const blocker = pathPlayBlockerLabel(keyframes.value.length) ?? "adjust the key count";
  return `Automatic path needs at least 2 keys — the timeline (bottom) currently has ${keyCountLabel(keyframes.value.length)} (${blocker})`;
});
// Capitalized shared status ("Ready to play" / "Add 1 more key to play" /
// "Too many keys to play") so the pill is accurate even over the max.
const readinessLabel = computed(() => {
  const label = pathPlayStatusLabel(keyframes.value.length);
  return label.charAt(0).toUpperCase() + label.slice(1);
});
</script>

<template>
  <div class="bg-zinc-950">
    <!-- Core manual controls first: pose + Teleport/Stop. -->
    <PanelSection
      title="Manual camera"
      icon="camera"
      section-id="manual-camera"
      hint="Manual pose — always available alongside automatic below. Blank yaw/pitch on teleport keeps current rotation."
    >
      <PoseFields :pose="pose" />
      <div class="mt-2.5 flex flex-wrap gap-1.5">
        <IconButton
          icon="teleport"
          label="Teleport"
          variant="primary"
          title="Teleport the camera player to this exact pose (blank yaw/pitch keeps the current rotation)"
          @click="cockpit.teleport"
        />
        <IconButton
          icon="stop"
          label="Stop"
          variant="danger"
          title="Stop the camera / any running path"
          @click="cockpit.stopCamera"
        />
      </div>

      <p
        v-if="selectedKeyframe"
        class="mt-2 truncate text-[11px] text-sky-300"
        :title="`${keyframeLabel(selectedKeyframe, effectiveSelectedKeyframeIndex)} — ${formatCompactPose(selectedKeyframe)}`"
      >
        Selected key #{{ effectiveSelectedKeyframeIndex + 1 }} · {{ keyframeLabel(selectedKeyframe, effectiveSelectedKeyframeIndex) }} ·
        <span class="font-mono">{{ formatCompactPose(selectedKeyframe) }}</span>
      </p>
    </PanelSection>

    <!-- Core automatic controls second, before any advanced server
         details, so path/timelapse actions stay visible in a normal
         desktop viewport without scrolling the rail. -->
    <PanelSection
      title="Automatic · Path & timelapse"
      icon="layers"
      section-id="automatic-path"
      hint="Path/timelapse from timeline keys; manual stays available above."
    >
      <p class="mb-2 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-400">
        <StatusPill :label="keyCountLabel(keyframes.length)" tone="muted" :dot="false" />
        <StatusPill :label="formatDurationLabel(pathDuration)" tone="muted" :dot="false" />
        <StatusPill :label="readinessLabel" :tone="canPlayPath ? 'ok' : 'warn'" :dot="false" />
      </p>

      <FormField
        label="Key / bookmark name"
        for-id="key-name"
        class="mb-2"
        hint="Optional name stamped on the next camera key you add. Same name field as the bookmark name in the scene library."
      >
        <input
          id="key-name"
          v-model="bookmarkName"
          type="text"
          placeholder="Optional name for the next key (e.g. dawn wide)"
          title="Optional name stamped on the next camera key you add. Same name field as the bookmark name in the scene library."
          aria-label="Optional name for the next camera keyframe or bookmark"
          class="w-full rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:py-1.5"
        />
      </FormField>

      <div class="flex flex-wrap gap-1.5">
        <IconButton
          icon="diamond"
          label="Add key"
          title="Add the manual pose above as a camera keyframe on the timeline"
          @click="cockpit.addCurrentPoseAsKeyframe"
        />
        <IconButton
          icon="play"
          label="Play path"
          variant="primary"
          :disabled="!canPlayPath"
          :title="playTitle"
          @click="cockpit.sendPath"
        />
        <IconButton
          icon="zap"
          label="Timelapse start"
          title="Start timelapse from the manual pose at the tick rate in Advanced below (recording still happens in your viewer/browser)"
          @click="cockpit.timelapseStart"
        />
        <IconButton
          icon="stop"
          label="Timelapse stop"
          variant="danger"
          title="Stop timelapse mode"
          @click="cockpit.timelapseStop"
        />
      </div>
    </PanelSection>

    <!-- Advanced server controls last: the core workflows above do
         not need these, so they may require scrolling the rail. -->
    <PanelSection
      title="Advanced · Server controls"
      icon="grid"
      section-id="advanced-server"
      default-collapsed
      hint="View center, chunk area, and tick rate. Core manual/automatic actions above work without these."
    >
      <div class="flex flex-wrap gap-1.5">
        <IconButton
          id="viewcenter"
          icon="center"
          label="View center"
          title="Keep the chunk at this X/Z (pose X/Z fields) as the view center"
          @click="cockpit.viewCenter"
        />
        <IconButton
          id="viewoff"
          icon="x"
          label="Clear center"
          title="Clear the view-center chunk pin"
          @click="cockpit.clearViewCenter"
        />
      </div>

      <div class="mt-2 flex flex-wrap items-center gap-1.5">
        <label class="flex items-center gap-1.5 text-xs text-zinc-400">
          Chunk radius
          <input
            id="chunk-radius"
            v-model="chunkRadius"
            type="number"
            min="0"
            max="32"
            step="1"
            title="Radius (in chunks, 0–32) around the pose X/Z to keep loaded, not ticking"
            aria-label="Chunk area radius"
            class="w-16 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 font-mono text-sm text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          />
        </label>
        <IconButton
          id="chunkarea"
          icon="grid"
          label="Set chunks"
          title="Load (but do not tick) chunks around the pose X/Z within the radius above"
          @click="cockpit.setChunkArea"
        />
        <IconButton
          id="chunkoff"
          icon="x"
          label="Clear"
          title="Clear the chunk-area override"
          @click="cockpit.clearChunkArea"
        />
      </div>

      <div class="mt-2 flex flex-wrap items-center gap-1.5">
        <label class="flex items-center gap-1.5 text-xs text-zinc-400">
          Tick rate
          <input
            id="rate"
            v-model="tickRate"
            type="number"
            min="1"
            max="10000"
            title="Server ticks per second (1–10000). Higher = faster timelapse/path playback in wall-clock time. Timelapse start above uses this rate."
            aria-label="Tick rate"
            class="w-20 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 font-mono text-sm text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          />
        </label>
        <IconButton
          id="tickrate"
          icon="gauge"
          label="Set rate"
          title="Apply this tick rate to the server"
          @click="cockpit.setTickRate"
        />
      </div>
    </PanelSection>
  </div>
</template>
