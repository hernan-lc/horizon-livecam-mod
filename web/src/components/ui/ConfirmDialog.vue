<script setup lang="ts">
import { t } from "../../i18n";
import WorkspaceDialog from "../WorkspaceDialog.vue";

defineProps<{ title: string; titleId: string; description: string; confirmLabel: string }>();
const open = defineModel<boolean>({ required: true });
const emit = defineEmits<{ confirm: [] }>();

function confirm(): void {
  emit("confirm");
  open.value = false;
}
</script>

<template>
  <WorkspaceDialog v-model="open" :title="title" :title-id="titleId">
    <p class="mb-4 text-sm text-zinc-300">{{ description }}</p>
    <div class="flex flex-wrap gap-2">
      <button type="button" autofocus class="workspace-button" @click="open = false">{{ t("common.cancel") }}</button>
      <button type="button" class="workspace-button workspace-button-danger" @click="confirm">{{ confirmLabel }}</button>
    </div>
  </WorkspaceDialog>
</template>
