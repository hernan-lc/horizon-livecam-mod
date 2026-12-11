<script setup lang="ts">
import { locale, t } from "../i18n";
import { computed, nextTick, ref, watch } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { MAX_DURATION_MS, MAX_PATH_POINTS } from "../lib/panelLogic";
import { MAX_STUDIO_SHOTS } from "../lib/studioProject";
import { MAX_SHOT_NAME } from "../lib/shotSequence";
import { keyFraction, labelKeyframe, rulerTicks, timecode, NOMINAL_TPS, MS_PER_SECOND, MIN_DURATION_STEP_S, timelineZoomWidth } from "../lib/pathTimeline";
import IconButton from "./IconButton.vue";
import ConfirmDialog from "./ui/ConfirmDialog.vue";

const cockpit = useCockpitContext();
const { keyframes, pathDuration, statusData, pathStatus, effectiveSelectedKeyframeIndex: selected } = cockpit;
const clearOpen = ref(false);
const strip = ref<HTMLElement | null>(null);
const { duration, progress, progressOnDraft, paintedOnDraft, paintedProgress, wallTime } = pathStatus;
const sequence = cockpit.sequence;
const { current: liveShot, selected: editingShot, shots, editingLocked, canUndo, storageIssue } = sequence;
const shotNameInput = ref<HTMLInputElement | null>(null);
const shotStrip = ref<HTMLElement | null>(null);
const nameEditId = ref<string | undefined>(undefined);
const nameDraft = ref<string>();
function startRename(id: string): void {
  nameEditId.value = id;
  nameDraft.value = undefined;
}
function stageRename(event: Event): void {
  if (nameEditId.value === editingShot.value?.id) nameDraft.value = (event.target as HTMLInputElement).value;
}
const SCROLL_PADDING_PX = 8;
function scrollIntoLane(container: HTMLElement, child: HTMLElement): void {
  const lane = container.getBoundingClientRect();
  const item = child.getBoundingClientRect();
  if (item.left < lane.left) container.scrollLeft += item.left - lane.left - SCROLL_PADDING_PX;
  else if (item.right > lane.right) container.scrollLeft += item.right - lane.right + SCROLL_PADDING_PX;
}
watch(() => liveShot.value?.id ?? editingShot.value?.id, () => {
  const lane = shotStrip.value;
  const current = lane?.querySelector<HTMLElement>('[aria-current="true"]');
  if (lane && current) scrollIntoLane(lane, current);
}, { flush: "post" });
async function addShot(): Promise<void> {
  if (!sequence.addBlank()) return;
  await nextTick();
  shotNameInput.value?.focus();
  shotNameInput.value?.select();
}
function renameShot(event: Event): void {
  const input = event.target as HTMLInputElement;
  const shot = editingShot.value;
  const newName = nameDraft.value;
  const sameShot = shot && nameEditId.value === shot.id;
  nameDraft.value = undefined;
  nameEditId.value = undefined;
  if (sameShot && newName !== undefined && !sequence.rename(shot.id, newName)) input.value = shot.name;
}
function finishRename(event: Event): void {
  (event.target as HTMLInputElement).blur();
}
const points = computed(() => liveShot.value?.keyframes ?? keyframes.value);
const shownDuration = computed(() => liveShot.value?.durationMs ?? duration.value);
const zoomed = ref(false);
const RULER_DIVISIONS = 4;
const durationSeconds = computed(() => pathDuration.value === "" ? "" : Number(pathDuration.value) / MS_PER_SECOND);
const durationDraft = ref<string>();
const durationEditId = ref<string | null | undefined>(undefined);
function startDurationEdit(): void {
  durationEditId.value = editingShot.value?.id ?? null;
  durationDraft.value = undefined;
}
function previewDuration(event: Event): void {
  const input = event.target as HTMLInputElement;
  const ms = Math.round(input.valueAsNumber * MS_PER_SECOND);
  durationDraft.value = input.validity.badInput || input.value === "" ? "" : String(Math.max(0, ms));
  cockpit.setEditingDuration(durationDraft.value);
}
function commitDuration(): void {
  const draft = durationDraft.value;
  durationDraft.value = undefined;
  const stillSelected = durationEditId.value === (editingShot.value?.id ?? null);
  durationEditId.value = undefined;
  cockpit.setEditingDuration(undefined);
  if (stillSelected && draft !== undefined) cockpit.setPathDuration(draft);
}

const count = computed(() => points.value.length);
const playhead = computed(() => liveShot.value ? (paintedProgress.value ?? 0) : (paintedOnDraft.value ?? (selected.value >= 0 && duration.value !== null ? keyFraction(selected.value, count.value) : null)));
const ticks = computed(() => rulerTicks(shownDuration.value ?? 0, RULER_DIVISIONS));
const laneWidth = computed(() => timelineZoomWidth(count.value, zoomed.value));
const progressText = computed(() => new Intl.NumberFormat(locale.value, { style: "percent" }).format(progress.value ?? 0));
const wallTimeText = computed(() => new Intl.NumberFormat(locale.value, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format((wallTime.value ?? 0) / MS_PER_SECOND));

const selectedButton = (index: number) => strip.value?.querySelector<HTMLElement>(`[data-keyframe-index="${index}"]`);

watch([selected, zoomed], ([i]) => {
  if (i < 0 || !strip.value) return;
  const button = selectedButton(i);
  if (!button) return;
  scrollIntoLane(strip.value, button);
}, { flush: "post" });
function onKeyNavigation(event: KeyboardEvent, index: number): void {
  const target = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: count.value - 1 }[event.key];
  if (target === undefined) return;
  event.preventDefault();
  const next = Math.max(0, Math.min(count.value - 1, target));
  cockpit.selectKeyframe(next);
  selectedButton(next)?.focus({ preventScroll: true });
}
</script>

<template>
  <section id="editor-timeline" class="editor-timeline" :aria-label="t('timeline.region')">
    <header class="timeline-toolbar">
      <div class="timeline-heading">
        <h2>{{ t('timeline.heading') }}</h2>
        <span v-if="liveShot" class="timeline-shot-label" role="status">{{ sequence.label(liveShot) }}</span>
        <input v-else-if="editingShot" :key="editingShot.id" id="timeline-shot-name" ref="shotNameInput"
          class="timeline-shot-name" :value="nameEditId === editingShot.id ? nameDraft ?? editingShot.name : editingShot.name" :maxlength="MAX_SHOT_NAME" :disabled="editingLocked"
          :aria-label="t('sequence.name')" @focus="startRename(editingShot.id)" @input="stageRename" @blur="renameShot" @keydown.enter.prevent="finishRename" />
        <span class="timeline-count">{{ t(count === 1 ? "timeline.keysOne" : "timeline.keysOther", { count }) }}</span>
      </div>
      <div v-if="!liveShot" class="timeline-tools">
        <label class="duration-field" :title="t('timeline.durationHint', { rate: NOMINAL_TPS })">
          <span>{{ t('timeline.duration') }}</span>
          <input :key="editingShot?.id ?? 'none'" id="path-duration" :value="durationSeconds" type="number"
            :min="MIN_DURATION_STEP_S" :max="MAX_DURATION_MS / MS_PER_SECOND" :step="MIN_DURATION_STEP_S"
            :aria-label="t('timeline.durationName')" :disabled="editingLocked"
            @focus="startDurationEdit" @input="previewDuration" @blur="commitDuration" @keydown.enter.prevent="finishRename" />
          <span>{{ t('common.seconds') }}</span>
        </label>
        <IconButton id="path-add-current" icon="plus" :label="t('timeline.add')" size="sm" :aria-label="t('timeline.addName')" :disabled="count >= MAX_PATH_POINTS" @click="cockpit.addCurrentPoseAsKeyframe" />
        <IconButton :icon="zoomed ? 'zoomOut' : 'zoomIn'" size="sm" variant="ghost"
          :aria-label="t(zoomed ? 'timeline.fit' : 'timeline.detail')" :aria-pressed="zoomed" @click="zoomed = !zoomed" />
        <div class="timeline-edit-actions" :aria-label="t('timeline.keyActions')">
          <IconButton icon="chevronLeft" size="sm" variant="ghost" :aria-label="t('timeline.earlier')" :disabled="selected <= 0" @click="cockpit.moveKeyframe(selected, -1)" />
          <IconButton icon="chevronRight" size="sm" variant="ghost" :aria-label="t('timeline.later')" :disabled="selected < 0 || selected >= count - 1" @click="cockpit.moveKeyframe(selected, 1)" />
          <IconButton icon="copy" size="sm" variant="ghost" :aria-label="t('timeline.duplicate')" :disabled="selected < 0 || count >= MAX_PATH_POINTS" @click="cockpit.duplicateSelectedKeyframe" />
          <IconButton icon="trash" size="sm" variant="ghost" :aria-label="t('timeline.delete')" :disabled="selected < 0" @click="cockpit.deleteKeyframe(selected)" />
          <IconButton id="path-clear" icon="x" size="sm" variant="ghost" :aria-label="t('timeline.clear')" :disabled="!count" @click="clearOpen = true" />
        </div>
      </div>
    </header>

    <div class="timeline-shots">
      <IconButton id="timeline-new-shot" icon="plus" size="sm" :label="t('sequence.new')"
        :disabled="editingLocked || shots.length >= MAX_STUDIO_SHOTS" @click="addShot" />
      <ol ref="shotStrip" id="timeline-shot-strip" class="timeline-shot-strip" :aria-label="t('sequence.open')">
        <li v-for="(shot, index) in shots" :key="shot.id">
          <button type="button" class="timeline-shot-chip" :data-shot-id="shot.id"
            :aria-current="(liveShot?.id ?? editingShot?.id) === shot.id ? 'true' : undefined"
            :disabled="editingLocked" :title="shot.name" @click="sequence.select(shot.id)">
            <span class="text-zinc-400 tabular-nums">{{ index + 1 }}.</span><span class="truncate">{{ shot.name }}</span>
          </button>
        </li>
      </ol>
      <IconButton id="timeline-undo" icon="undo" size="sm" variant="ghost" :aria-label="t('sequence.undo')"
        :disabled="!canUndo" @click="sequence.undo" />
    </div>
    <p v-if="storageIssue" class="timeline-storage-warning" role="alert">{{ t('sequence.storageIssue') }}</p>

    <div class="timeline-content">
      <div class="timeline-track-label" aria-hidden="true"><span>01</span><strong>{{ t('timeline.camera') }}</strong></div>
      <div ref="strip" class="timeline-scroll">
        <div class="timeline-track" :class="{ 'is-zoomed': zoomed }" :style="{ '--lane-width': `${laneWidth}px` }">
          <div class="timeline-ruler" aria-hidden="true">
            <span v-for="tick in ticks" :key="tick.fraction" class="ruler-tick" :style="{ left: `${tick.fraction * 100}%` }">{{ shownDuration !== null ? tick.label : "—" }}</span>
          </div>
          <div class="timeline-lane">
            <p v-if="count === 0" class="timeline-empty">{{ t('timeline.empty') }}</p>
            <div v-if="playhead !== null" class="timeline-marker" :class="{ 'is-live': liveShot || progressOnDraft !== null }" :style="{ left: `${playhead * 100}%` }" aria-hidden="true" />
            <ol id="keyframes-list" class="timeline-key-list" :aria-label="t('timeline.list')">
              <li v-for="(keyframe, index) in points" :key="index" :style="{ left: `${keyFraction(index, count) * 100}%` }">
                <button
                  type="button"
                  class="timeline-key"
                  :class="{ 'is-selected': !liveShot && index === selected }"
                  :disabled="Boolean(liveShot)"
                  :data-keyframe-index="index"
                  :aria-label="t('timeline.select', { number: index + 1, name: labelKeyframe(keyframe, index, t) })"
                  :aria-current="!liveShot && index === selected ? 'true' : undefined"
                  :title="`${labelKeyframe(keyframe, index, t)} · ${shownDuration === null ? t('timeline.invalid') : timecode(keyFraction(index, count) * shownDuration)}`"
                  @click="cockpit.selectKeyframe(index)"
                  @keydown="onKeyNavigation($event, index)"
                >
                  <span class="key-diamond" aria-hidden="true"></span>
                  <span class="key-label">{{ labelKeyframe(keyframe, index, t) }}</span>
                </button>
              </li>
            </ol>
          </div>
        </div>
      </div>
    </div>
    <div class="timeline-meta">
      <span v-if="progress !== null" class="text-emerald-300">{{ t('timeline.live', { progress: progressText }) }}</span>
      <span v-else>{{ t('timeline.spacing') }}</span>
      <span v-if="!liveShot && wallTime !== null" :title="t('timeline.estimateHint', { rate: statusData?.current_tick_rate ?? NOMINAL_TPS })">{{ t('timeline.estimate', { time: wallTimeText }) }}</span>
    </div>
    <ConfirmDialog v-model="clearOpen" :title="t('timeline.clearTitle')" title-id="clear-timeline-title"
      :description="t('timeline.clearNote')" :confirm-label="t('timeline.clearConfirm')" @confirm="cockpit.clearKeyframes" />
  </section>
</template>
