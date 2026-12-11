<script setup lang="ts">
defineProps<{ id: string; label: string; disabled?: boolean; describedBy?: string }>();
const active = defineModel<boolean>({ required: true });
</script>

<template>
  <label :for="id" class="inline-flex min-h-8 cursor-pointer items-center gap-1.5 text-xs text-zinc-300">
    <input :id="id" v-model="active" type="checkbox" role="switch" class="workspace-switch" :disabled="disabled" :aria-describedby="describedBy" />
    <span>{{ label }}</span>
  </label>
</template>
