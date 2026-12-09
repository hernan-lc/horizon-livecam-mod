<script setup lang="ts">
import type { PoseForm } from "../composables/useCockpit";

defineProps<{ pose: PoseForm }>();

const fields = [
  { key: "x", label: "X", title: "East-west position (blocks)" },
  { key: "y", label: "Y", title: "Height (blocks)" },
  { key: "z", label: "Z", title: "North-south position (blocks)" },
  { key: "yaw", label: "Yaw", title: "Horizontal look direction (degrees). Blank on teleport keeps current yaw" },
  { key: "pitch", label: "Pitch", title: "Vertical look direction, -90..90. Blank on teleport keeps current pitch" },
] as const;
</script>

<template>
  <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
    <label v-for="field in fields" :key="field.key" class="block min-w-0">
      <span class="mb-1 block text-[10px] font-semibold tracking-widest text-zinc-500 uppercase">
        {{ field.label }}
      </span>
      <input
        :id="field.key"
        v-model="pose[field.key]"
        type="number"
        step="any"
        :min="field.key === 'pitch' ? -90 : undefined"
        :max="field.key === 'pitch' ? 90 : undefined"
        :title="field.title"
        :aria-label="field.title"
        class="w-full min-w-0 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-2 font-mono text-sm text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:py-1.5"
      />
    </label>
  </div>
</template>
