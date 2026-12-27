<script setup lang="ts">
import { t } from "../i18n";
import type { PoseForm } from "../composables/useCockpit";

defineProps<{ pose: PoseForm }>();

const fields = [
  { key: "x", label: "X", hint: "pose.x" },
  { key: "y", label: "Y", hint: "pose.y" },
  { key: "z", label: "Z", hint: "pose.z" },
  { key: "yaw", labelKey: "pose.yawLabel", hint: "pose.yaw" },
  { key: "pitch", labelKey: "pose.pitchLabel", hint: "pose.pitch" },
] as const;
</script>

<template>
  <div class="grid grid-cols-6 gap-2">
    <label v-for="field in fields" :key="field.key" class="block min-w-0" :class="'label' in field ? 'col-span-2' : 'col-span-3'">
      <span class="mb-1 block text-xs font-medium text-zinc-400">
        {{ "label" in field ? field.label : t(field.labelKey) }}
      </span>
      <input
        :id="field.key"
        v-model="pose[field.key]"
        type="number"
        step="any"
        :min="field.key === 'pitch' ? -90 : undefined"
        :max="field.key === 'pitch' ? 90 : undefined"
        :title="t(field.hint)"
        class="w-full min-w-0 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-2 font-mono text-sm text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:py-1.5"
      />
    </label>
  </div>
</template>
