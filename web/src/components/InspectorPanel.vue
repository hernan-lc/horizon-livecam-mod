<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
import { keyframeLabel } from "../lib/panelLogic";
import IconButton from "./IconButton.vue";
import PanelSection from "./PanelSection.vue";
import PoseFields from "./PoseFields.vue";

const cockpit = useCockpitContext();
const { pose, chunkRadius, tickRate, keyframeName, selectedKeyframe, effectiveSelectedKeyframeIndex } = cockpit;
</script>

<template>
  <div class="bg-zinc-950">
    <PanelSection title="Camera pose" icon="camera" section-id="manual-camera">
      <p v-if="selectedKeyframe" class="inspector-selection">
        <span>KEY {{ effectiveSelectedKeyframeIndex + 1 }}</span>
        <strong class="truncate">{{ keyframeLabel(selectedKeyframe, effectiveSelectedKeyframeIndex) }}</strong>
      </p>
      <label for="key-name" class="workspace-field mb-3">Key name
        <input id="key-name" v-model="keyframeName" placeholder="Untitled key" />
      </label>
      <PoseFields :pose="pose" />
      <div class="mt-3 grid gap-2">
        <button type="button" class="workspace-button workspace-button-primary" :disabled="!selectedKeyframe" @click="cockpit.updateSelectedKeyframe()">Update key</button>
        <button id="teleport" type="button" class="workspace-button" @click="cockpit.teleport()">Apply pose to camera</button>
      </div>
    </PanelSection>

    <PanelSection title="Timelapse" icon="zap" section-id="studio-timelapse" default-collapsed>
      <div class="flex flex-wrap gap-1.5">
        <IconButton id="tlstart" icon="zap" label="Timelapse start" aria-label="Start timelapse" @click="cockpit.timelapseStart" />
        <IconButton id="tlstop" icon="stop" label="Timelapse stop" aria-label="Stop timelapse" @click="cockpit.timelapseStop" />
      </div>
    </PanelSection>

    <!-- Advanced server controls last: the core workflows above do
         not need these, so they may require scrolling the rail. -->
    <PanelSection
      title="Server controls"
      icon="grid"
      section-id="advanced-server"
      default-collapsed
      hint="View center, chunk area, and tick rate. Optional server controls."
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
