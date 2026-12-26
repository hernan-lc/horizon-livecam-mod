<script setup lang="ts">
import { t } from "../i18n";
import { onMounted, ref, watch } from "vue";
import IconButton from "./IconButton.vue";

const props = defineProps<{ title: string; titleId: string }>();
const open = defineModel<boolean>({ required: true });
const dialog = ref<HTMLDialogElement | null>(null);

function sync(): void {
  const el = dialog.value;
  if (!el) return;
  if (open.value && !el.open) el.showModal();
  else if (!open.value && el.open) el.close();
}
onMounted(sync);
watch(open, sync, { flush: "post" });
</script>

<template>
  <dialog ref="dialog" class="workspace-dialog" :aria-labelledby="props.titleId" @close="open = false">
    <header class="flex items-center justify-between gap-2 border-b border-zinc-800 px-4 py-2.5">
      <h2 :id="props.titleId" class="text-sm font-semibold">{{ props.title }}</h2>
      <IconButton icon="x" :show-on-focus="false" size="sm" variant="ghost" :aria-label="t('common.close')" @click="open = false" />
    </header>
    <div class="min-w-0 p-4"><slot /></div>
  </dialog>
</template>
