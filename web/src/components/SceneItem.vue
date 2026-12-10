<script setup lang="ts">
import IconButton from "./IconButton.vue";
import type { IconName } from "../lib/icons";

export interface SceneAction {
  icon: IconName;
  label: string;
  run: () => void;
  disabled?: boolean;
  danger?: boolean;
}
defineProps<{ name: string; coordinates: string; badge?: string; actions: SceneAction[] }>();
</script>

<template>
  <li class="workspace-library-row">
    <div class="flex items-center gap-2">
      <span class="min-w-0 flex-1 truncate text-sm font-medium text-zinc-100">{{ name }}</span>
      <span v-if="badge" class="shrink-0 rounded-full bg-zinc-800 px-1.5 py-px text-[10px] text-zinc-400">{{ badge }}</span>
    </div>
    <p class="mt-0.5 truncate font-mono text-[11px] text-zinc-500">{{ coordinates }}</p>
    <div class="mt-1.5 flex flex-wrap gap-1">
      <IconButton v-for="action in actions" :key="action.icon" :icon="action.icon" :aria-label="action.label"
        :variant="action.danger ? 'danger' : 'subtle'" size="sm" :disabled="action.disabled" @click="action.run" />
    </div>
  </li>
</template>
