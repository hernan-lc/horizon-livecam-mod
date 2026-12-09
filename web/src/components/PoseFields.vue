<script setup lang="ts">
import type { PoseForm } from "../composables/useCockpit";
defineProps<{ pose: PoseForm }>();
const inputClass =
  "m-1 w-28 rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5";
</script>

<template>
  <div class="flex flex-wrap items-center">
    <label>X <input id="x" v-model="pose.x" type="number" step="any" :class="inputClass" /></label>
    <label>Y <input id="y" v-model="pose.y" type="number" step="any" :class="inputClass" /></label>
    <label>Z <input id="z" v-model="pose.z" type="number" step="any" :class="inputClass" /></label>
    <label>Yaw <input id="yaw" v-model="pose.yaw" type="number" step="any" :class="inputClass" /></label>
    <label
      >Pitch
      <input id="pitch" v-model="pose.pitch" type="number" step="any" min="-90" max="90" :class="inputClass"
    /></label>
  </div>
</template>
