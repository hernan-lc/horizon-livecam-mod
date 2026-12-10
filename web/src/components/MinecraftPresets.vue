<script setup lang="ts">
import { ref, watch } from "vue";
import { t, type MessageKey } from "../i18n";
import { useCockpitContext } from "../composables/useCockpit";
import { CAMERA_HOTBAR, CAMERA_MODES, canRunPreset, HOTBAR_SLOTS, isCameraPreset, WORLD_PRESETS, type HotbarSlot, type MinecraftGrants, type MinecraftPreset } from "../lib/minecraftPresets";
import IconButton from "./IconButton.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";

const cockpit = useCockpitContext();
const open = ref(false);
const reading = ref(false);
const running = ref(false);
const grants = ref<MinecraftGrants>();
const selected = ref<MinecraftPreset>();
const slot = ref<HotbarSlot>(1);
const result = ref<MessageKey>();
let generation = 0;

watch(open, async value => {
  const request = ++generation;
  selected.value = undefined;
  result.value = undefined;
  grants.value = undefined;
  if (!value) { reading.value = false; return; }
  reading.value = true;
  const reply = await cockpit.minecraftOperator.grants();
  if (generation !== request) return;
  reading.value = false;
  if (reply.status === 200 && typeof reply.json?.world === "boolean" && typeof reply.json?.camera_player === "boolean") {
    grants.value = reply.json;
  } else {
    result.value = reply.status === 401 ? "minecraft.connect" : "minecraft.unavailable";
  }
});

async function run(): Promise<void> {
  const preset = selected.value;
  if (!preset || !grants.value || !canRunPreset(preset, grants.value) || running.value) return;
  const request = generation;
  running.value = true;
  const reply = await cockpit.minecraftOperator.run(preset === CAMERA_HOTBAR ? {action: preset, slot:slot.value} : {action:preset});
  running.value = false;
  if (generation !== request) return;
  if (reply.status === 200 && reply.json?.ok) {
    selected.value = undefined;
    result.value = "minecraft.applied";
    if (isCameraPreset(preset)) cockpit.refreshLive();
  } else {
    result.value = reply.status === 401 ? "minecraft.connect"
      : reply.status === 403 ? "minecraft.revoked" : "minecraft.refused";
    if (reply.status === 403) grants.value = undefined;
  }
}
</script>

<template>
  <IconButton id="minecraft-open" icon="zap" size="sm" variant="ghost"
    :aria-label="t('minecraft.open')" :title="t('minecraft.open')" @click="open = true" />
  <WorkspaceDialog v-model="open" :title="t('minecraft.open')" title-id="minecraft-dialog-title">
    <div class="space-y-3">
      <p v-if="reading" role="status" class="text-sm text-zinc-300">{{ t("minecraft.checking") }}</p>
      <p v-else-if="grants && !grants.world && !grants.camera_player" class="text-sm text-zinc-300">
        {{ t("minecraft.disabled") }}
      </p>
      <template v-if="grants">
        <div v-if="grants.world" class="space-y-2">
          <fieldset v-for="(presets, section) in WORLD_PRESETS" :key="section" class="min-w-0">
            <legend class="mb-1 text-xs text-zinc-400">{{ t(`minecraft.${section}`) }}</legend>
            <div class="flex flex-wrap gap-1.5">
              <button v-for="preset in presets" :key="preset" type="button" class="workspace-button"
                :class="{'workspace-button-primary': selected === preset}" :aria-pressed="selected === preset"
                :disabled="running" @click="selected = preset; result = undefined">{{ t(`minecraft.${preset}`) }}</button>
            </div>
          </fieldset>
        </div>
        <fieldset v-if="grants.camera_player">
          <legend class="mb-1 text-xs text-zinc-400">{{ t("minecraft.camera") }}</legend>
          <div class="flex flex-wrap gap-1.5">
            <button v-for="preset in CAMERA_MODES" :key="preset" type="button" class="workspace-button"
              :class="{'workspace-button-primary': selected === preset}" :aria-pressed="selected === preset"
              :disabled="running" @click="selected = preset; result = undefined">{{ t(`minecraft.${preset}`) }}</button>
          </div>
          <div class="flex items-end flex-wrap gap-2 mt-2">
            <label class="workspace-field">{{ t("minecraft.hotbar") }}
              <select v-model.number="slot" id="minecraft-hotbar-slot" :disabled="running">
                <option v-for="number in HOTBAR_SLOTS" :key="number" :value="number">{{ number }}</option>
              </select>
            </label>
            <button type="button" class="workspace-button" :class="{'workspace-button-primary': selected === CAMERA_HOTBAR}" :aria-pressed="selected === CAMERA_HOTBAR"
              :disabled="running" @click="selected = CAMERA_HOTBAR; result = undefined">{{ t("minecraft.camera_hotbar") }}</button>
          </div>
        </fieldset>
      </template>
      <p v-if="selected" class="text-xs text-zinc-300">
        {{ t(isCameraPreset(selected) ? "minecraft.confirmCamera" : "minecraft.confirmWorld") }}
      </p>
      <p v-if="result" class="text-sm text-zinc-300" role="status">{{ t(result) }}</p>
      <button v-if="selected && grants" id="minecraft-run" type="button" class="workspace-button workspace-button-primary"
        :disabled="running" @click="run">{{ t(running ? "minecraft.running" : "minecraft.run") }}</button>
    </div>
  </WorkspaceDialog>
</template>
