<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
import PanelSection from "./PanelSection.vue";
import PoseFields from "./PoseFields.vue";
const cockpit = useCockpitContext();
const { pose, chunkRadius } = cockpit;
const btnClass =
  "m-1 cursor-pointer rounded border border-zinc-600 bg-zinc-700 px-3 py-1.5 text-sm hover:bg-zinc-600 disabled:cursor-not-allowed disabled:opacity-50";
</script>

<template>
  <PanelSection title="Camera pose & direct controls">
    <PoseFields :pose="pose" />
    <div class="flex flex-wrap">
      <button id="teleport" type="button" :class="btnClass" @click="cockpit.teleport">Teleport</button>
      <button id="viewcenter" type="button" :class="btnClass" @click="cockpit.viewCenter">View center</button>
      <button id="viewoff" type="button" :class="btnClass" @click="cockpit.clearViewCenter">Clear view center</button>
      <button id="camerastop" type="button" :class="btnClass" @click="cockpit.stopCamera">Stop camera</button>
    </div>
    <div class="flex flex-wrap items-center">
      <label
        >Chunk-area radius
        <input
          id="chunk-radius"
          v-model="chunkRadius"
          type="number"
          min="0"
          max="32"
          step="1"
          class="m-1 w-24 rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5"
      /></label>
      <button id="chunkarea" type="button" :class="btnClass" @click="cockpit.setChunkArea">Set chunk area</button>
      <button id="chunkoff" type="button" :class="btnClass" @click="cockpit.clearChunkArea">Clear chunk area</button>
    </div>
    <p class="text-sm text-zinc-400">
      View center / chunk area use the X/Z pose fields above. Blank yaw/pitch on teleport keeps the
      current rotation component. Pitch must be within -90..90.
    </p>
  </PanelSection>
</template>
