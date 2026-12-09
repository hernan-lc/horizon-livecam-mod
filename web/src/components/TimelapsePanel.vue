<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
import PanelSection from "./PanelSection.vue";
const cockpit = useCockpitContext();
const { tickRate } = cockpit;
const btnClass =
  "m-1 cursor-pointer rounded border border-zinc-600 bg-zinc-700 px-3 py-1.5 text-sm hover:bg-zinc-600";
</script>

<template>
  <PanelSection title="Tick rate / timelapse">
    <div class="flex flex-wrap items-center">
      <label
        >Rate
        <input
          id="rate"
          v-model="tickRate"
          type="number"
          min="1"
          max="10000"
          class="m-1 w-28 rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5"
      /></label>
      <button id="tickrate" type="button" :class="btnClass" @click="cockpit.setTickRate">Set tick rate</button>
      <button id="tlstart" type="button" :class="btnClass" @click="cockpit.timelapseStart">Timelapse start</button>
      <button id="tlstop" type="button" :class="btnClass" @click="cockpit.timelapseStop">Timelapse stop</button>
    </div>
    <p class="text-sm text-zinc-300">
      Timelapse start teleports the player and sets the tick rate.
      <strong>Browser/client recording is still required</strong> — the server does not render
      video.
    </p>
  </PanelSection>
</template>
