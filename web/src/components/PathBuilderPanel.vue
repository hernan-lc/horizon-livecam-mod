<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
import { formatPose } from "../lib/panelLogic";
import PanelSection from "./PanelSection.vue";
const cockpit = useCockpitContext();
const { keyframes, pathDuration } = cockpit;
const btnClass =
  "m-1 cursor-pointer rounded border border-zinc-600 bg-zinc-700 px-2 py-1 text-sm hover:bg-zinc-600 disabled:cursor-not-allowed disabled:opacity-50";
</script>

<template>
  <PanelSection title="Camera path builder">
    <div class="flex flex-wrap items-center">
      <button id="path-add-current" type="button" :class="btnClass" @click="cockpit.addCurrentPoseAsKeyframe">
        Add current pose as keyframe
      </button>
      <label
        >Duration (ms)
        <input
          id="path-duration"
          v-model="pathDuration"
          type="number"
          min="1"
          max="86400000"
          step="1"
          class="m-1 w-36 rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5"
      /></label>
      <button id="path-send" type="button" :class="btnClass" @click="cockpit.sendPath">Send path</button>
      <button id="path-stop" type="button" :class="btnClass" @click="cockpit.stopCamera">Stop camera</button>
      <button id="path-clear" type="button" :class="btnClass" @click="cockpit.clearKeyframes">Clear keyframes</button>
    </div>
    <p class="text-sm text-zinc-400">
      Keyframe order = path order (reorder with Up/Down). Sending needs at least 2 keyframes.
      Duration converts at nominal 20 tps on the server, so at a higher tick rate the move finishes
      sooner in wall-clock time. Keyframes are also kept in localStorage.
    </p>
    <ol id="keyframes-list" class="list-decimal pl-5">
      <li v-if="keyframes.length === 0">
        No keyframes yet. Add the current pose, use a player row’s “+ Path”, or a bookmark’s “+
        Path”.
      </li>
      <li v-for="(keyframe, index) in keyframes" :key="index" class="my-1.5">
        <span>#{{ index + 1 }}{{ keyframe.name ? " " + keyframe.name + " — " : " — " }}{{ formatPose(keyframe) }}</span>
        <button type="button" :class="btnClass" @click="cockpit.useKeyframe(keyframe)">Use</button>
        <button
          type="button"
          :class="btnClass"
          :disabled="index === 0"
          @click="cockpit.moveKeyframe(index, -1)"
        >
          Up
        </button>
        <button
          type="button"
          :class="btnClass"
          :disabled="index === keyframes.length - 1"
          @click="cockpit.moveKeyframe(index, 1)"
        >
          Down
        </button>
        <button type="button" :class="btnClass" @click="cockpit.deleteKeyframe(index)">Delete</button>
      </li>
    </ol>
  </PanelSection>
</template>
