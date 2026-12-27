<script setup lang="ts">
import { t } from "../i18n";
import { useCockpitContext } from "../composables/useCockpit";
import { labelKeyframe } from "../lib/pathTimeline";
import { MAX_CHUNK_RADIUS, MIN_TICK_RATE, MAX_TICK_RATE } from "../lib/panelLogic";
import IconButton from "./IconButton.vue";
import PanelSection from "./PanelSection.vue";
import PoseFields from "./PoseFields.vue";

const cockpit = useCockpitContext();
const { pose, chunkRadius, tickRate, keyframeName, selectedKeyframe, effectiveSelectedKeyframeIndex } = cockpit;
const { editingLocked } = cockpit.sequence;
</script>

<template>
  <div class="bg-zinc-950">
    <PanelSection :title="t('inspector.pose')" icon="camera" section-id="manual-camera">
      <p v-if="selectedKeyframe" class="inspector-selection">
        <span v-if="selectedKeyframe.name?.trim()">{{ t("timeline.key", { number: effectiveSelectedKeyframeIndex + 1 }) }}</span>
        <strong class="truncate">{{ labelKeyframe(selectedKeyframe, effectiveSelectedKeyframeIndex, t) }}</strong>
      </p>
      <label for="key-name" class="workspace-field mb-3">{{ t('inspector.keyName') }}
        <input id="key-name" v-model="keyframeName" :placeholder="t('inspector.untitled')" />
      </label>
      <PoseFields :pose="pose" />
      <div class="mt-3 grid gap-2">
        <button type="button" class="workspace-button workspace-button-primary" :disabled="!selectedKeyframe || editingLocked" @click="cockpit.updateSelectedKeyframe()">{{ t('inspector.update') }}</button>
        <button id="teleport" type="button" class="workspace-button" @click="cockpit.teleport()">{{ t('inspector.apply') }}</button>
      </div>
    </PanelSection>

    <PanelSection :title="t('inspector.timelapse')" icon="zap" section-id="studio-timelapse" default-collapsed>
      <div class="flex flex-wrap gap-1.5">
        <IconButton id="tlstart" icon="zap" :label="t('inspector.timelapseStart')" @click="cockpit.timelapseStart" />
        <IconButton id="tlstop" icon="stop" :label="t('inspector.timelapseStop')" @click="cockpit.timelapseStop" />
      </div>
    </PanelSection>

    <!-- Advanced server controls last: the core workflows above do
         not need these, so they may require scrolling the rail. -->
    <PanelSection
      :title="t('inspector.server')"
      icon="grid"
      section-id="advanced-server"
      default-collapsed
    >
      <div class="flex flex-wrap gap-1.5">
        <IconButton
          id="viewcenter"
          icon="center"
          :label="t('inspector.center')"
          :title="t('inspector.centerHint')"
          @click="cockpit.viewCenter"
        />
        <IconButton
          id="viewoff"
          icon="x"
          :label="t('inspector.clearCenter')"
          :title="t('inspector.clearCenterHint')"
          @click="cockpit.clearViewCenter"
        />
      </div>

      <div class="mt-2 flex flex-wrap items-center gap-1.5">
        <label class="flex items-center gap-1.5 text-xs text-zinc-400">
          {{ t('inspector.radius') }}
          <input
            id="chunk-radius"
            v-model="chunkRadius"
            type="number"
            min="0"
            :max="MAX_CHUNK_RADIUS"
            step="1"
            :aria-label="t('inspector.radiusName')"
            class="w-16 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 font-mono text-sm text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          />
        </label>
        <IconButton
          id="chunkarea"
          icon="grid"
          :label="t('inspector.chunks')"
          :title="t('inspector.chunksHint')"
          @click="cockpit.setChunkArea"
        />
        <IconButton
          id="chunkoff"
          icon="x"
          :label="t('common.clear')"
          :title="t('inspector.chunksClear')"
          @click="cockpit.clearChunkArea"
        />
      </div>

      <div class="mt-2 flex flex-wrap items-center gap-1.5">
        <label class="flex items-center gap-1.5 text-xs text-zinc-400">
          {{ t('inspector.tickRate') }}
          <input
            id="rate"
            v-model="tickRate"
            type="number"
            :min="MIN_TICK_RATE"
            :max="MAX_TICK_RATE"
            :title="t('inspector.tickHint')"
            :aria-label="t('inspector.tickRate')"
            class="w-20 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 font-mono text-sm text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          />
        </label>
        <IconButton
          id="tickrate"
          icon="gauge"
          :label="t('inspector.applyRate')"
          :title="t('inspector.applyRateHint')"
          @click="cockpit.setTickRate"
        />
      </div>
    </PanelSection>
  </div>
</template>
