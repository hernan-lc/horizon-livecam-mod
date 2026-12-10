<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { keyframeLabel, MAX_PATH_POINTS } from "../lib/panelLogic";
import { keyFraction, rulerTicks, serverProgress, timecode, timelineDuration, wallTimeEstimate } from "../lib/pathTimeline";
import IconButton from "./IconButton.vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";

const cockpit = useCockpitContext();
const { keyframes, pathDuration, statusData, effectiveSelectedKeyframeIndex: selected } = cockpit;
const clearOpen = ref(false);
const strip = ref<HTMLElement | null>(null);
const duration = computed(() => timelineDuration(pathDuration.value));
const durationSeconds = computed({
  get: () => pathDuration.value === "" ? "" : Number(pathDuration.value) / 1000,
  set: (value: string | number) => {
    pathDuration.value = value === "" ? "" : String(Math.round(Number(value) * 1000));
  },
});
const count = computed(() => keyframes.value.length);
const progress = computed(() => serverProgress(statusData.value?.active_path?.progress));
const liveHead = computed(() => {
  // Changing the draft's duration while the server plays must not imply a matching scale.
  const activeTicks = statusData.value?.active_path?.duration_ticks;
  return duration.value !== null && activeTicks === Math.ceil(duration.value / 50) ? progress.value : null;
});
const playhead = computed(() => liveHead.value ?? (selected.value >= 0 && duration.value !== null ? keyFraction(selected.value, count.value) : null));
const ticks = computed(() => rulerTicks(duration.value ?? 0, 4));
const wallTime = computed(() => duration.value === null ? null : wallTimeEstimate(duration.value, statusData.value?.current_tick_rate));
const laneWidth = computed(() => Math.max(220, (count.value - 1) * 88 + 104));

watch(selected, (i) => {
  if (i < 0 || !strip.value) return;
  const button = strip.value.querySelector<HTMLElement>(`[data-keyframe-index="${i}"]`);
  if (!button) return;
  const parent = strip.value.getBoundingClientRect();
  const child = button.getBoundingClientRect();
  if (child.left < parent.left) strip.value.scrollLeft += child.left - parent.left - 8;
  else if (child.right > parent.right) strip.value.scrollLeft += child.right - parent.right + 8;
}, { flush: "post" });
</script>

<template>
  <section id="editor-timeline" class="editor-timeline" aria-label="Camera timeline">
    <header class="timeline-toolbar">
      <div class="timeline-heading">
        <h2>Timeline</h2>
        <span class="timeline-count">{{ count }} {{ count === 1 ? "key" : "keys" }}</span>
      </div>
      <div class="timeline-tools">
        <label class="duration-field" title="Nominal time at 20 ticks per second">
          <span>Duration</span>
          <input id="path-duration" v-model="durationSeconds" type="number" min="0.001" max="86400" step="0.001" aria-label="Path duration in seconds" />
          <span>s</span>
        </label>
        <IconButton id="path-add-current" icon="plus" label="Add key" size="sm" aria-label="Add camera key" :disabled="count >= MAX_PATH_POINTS" @click="cockpit.addCurrentPoseAsKeyframe" />
        <div class="timeline-edit-actions" aria-label="Selected key actions">
          <IconButton icon="chevronLeft" size="sm" variant="ghost" aria-label="Move selected key earlier" :disabled="selected <= 0" @click="cockpit.moveKeyframe(selected, -1)" />
          <IconButton icon="chevronRight" size="sm" variant="ghost" aria-label="Move selected key later" :disabled="selected < 0 || selected >= count - 1" @click="cockpit.moveKeyframe(selected, 1)" />
          <IconButton icon="trash" size="sm" variant="ghost" aria-label="Delete selected key" :disabled="selected < 0" @click="cockpit.deleteKeyframe(selected)" />
          <IconButton id="path-clear" icon="x" size="sm" variant="ghost" aria-label="Clear timeline" :disabled="!count" @click="clearOpen = true" />
        </div>
      </div>
    </header>

    <div class="timeline-content">
      <div class="timeline-track-label" aria-hidden="true"><span>01</span><strong>Camera</strong></div>
      <div ref="strip" class="timeline-scroll">
        <div class="timeline-track" :style="{ minWidth: `${laneWidth}px` }">
          <div class="timeline-ruler" aria-hidden="true">
            <span v-for="tick in ticks" :key="tick.fraction" class="ruler-tick" :style="{ left: `${tick.fraction * 100}%` }">{{ duration !== null ? tick.label : "—" }}</span>
          </div>
          <div class="timeline-lane">
            <p v-if="count === 0" class="timeline-empty">Add two camera keys to build a path.</p>
            <div v-if="playhead !== null" class="timeline-marker" :class="{ 'is-live': liveHead !== null }" :style="{ left: `${playhead * 100}%` }" aria-hidden="true" />
            <ol id="keyframes-list" class="timeline-key-list" aria-label="Camera keyframes in playback order">
              <li v-for="(keyframe, index) in keyframes" :key="index" :style="{ left: `${keyFraction(index, count) * 100}%` }">
                <button
                  type="button"
                  class="timeline-key"
                  :class="{ 'is-selected': index === selected }"
                  :data-keyframe-index="index"
                  :aria-label="`Select keyframe ${index + 1}: ${keyframeLabel(keyframe, index)}`"
                  :aria-current="index === selected ? 'true' : undefined"
                  :title="`${keyframeLabel(keyframe, index)} · ${duration === null ? 'Invalid duration' : timecode(keyFraction(index, count) * duration)}`"
                  @click="cockpit.selectKeyframe(index)"
                >
                  <span class="key-diamond" aria-hidden="true"></span>
                  <span class="key-label">{{ keyframeLabel(keyframe, index) }}</span>
                </button>
              </li>
            </ol>
          </div>
        </div>
      </div>
    </div>
    <div class="timeline-meta">
      <span v-if="progress !== null" class="text-emerald-300">Live · {{ Math.round(progress * 100) }}%</span>
      <span v-else>Equal spacing · nominal time</span>
      <span v-if="wallTime !== null" :title="`Estimated wall-clock time at ${statusData?.current_tick_rate} ticks per second`">Est. {{ (wallTime / 1000).toFixed(wallTime < 10000 ? 1 : 0) }} s in game</span>
    </div>
    <WorkspaceDialog v-model="clearOpen" title="Clear camera keys?" title-id="clear-timeline-title">
      <p class="mb-4 text-sm text-zinc-300">This removes every key in the editor. It does not stop a path already running.</p>
      <button type="button" class="workspace-button" @click="clearOpen = false">Cancel</button>
      <button type="button" class="workspace-button ml-2 border-red-800 text-red-200" @click="cockpit.clearKeyframes(); clearOpen = false">Clear keys</button>
    </WorkspaceDialog>
  </section>
</template>
