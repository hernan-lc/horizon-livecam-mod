<script setup lang="ts">
import { locale, t } from "../i18n";
import { computed, nextTick, onScopeDispose, ref, watch } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { useTimelineDrag, type TimelineLane } from "../composables/useTimelineDrag";
import { timelineShortcut } from "../lib/timelineEditing";
import { MAX_DURATION_MS, MAX_PATH_POINTS } from "../lib/panelLogic";
import { MAX_STUDIO_SHOTS } from "../lib/studioProject";
import { MAX_SHOT_NAME } from "../lib/shotSequence";
import { keyFraction, labelKeyframe, rulerTicks, timecode, NOMINAL_TPS, MS_PER_SECOND, MIN_DURATION_STEP_S, timelineZoomWidth } from "../lib/pathTimeline";
import IconButton from "./IconButton.vue";
import ConfirmDialog from "./ui/ConfirmDialog.vue";

const cockpit = useCockpitContext();
const { keyframes, pathDuration, statusData, pathStatus, canPasteKey, effectiveSelectedKeyframeIndex: selected } = cockpit;
const clearOpen = ref(false);
const strip = ref<HTMLElement | null>(null);
const { duration, progress, progressOnDraft, paintedOnDraft, paintedProgress, wallTime } = pathStatus;
const sequence = cockpit.sequence;
const { current: liveShot, selected: editingShot, shots, editingLocked, canUndo, canPaste: canPasteShot, storageIssue } = sequence;
const shotNameInput = ref<HTMLInputElement | null>(null);
const shotStrip = ref<HTMLElement | null>(null);
const keyList = ref<HTMLElement | null>(null);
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
const editCue = ref<{ lane: TimelineLane; id: string | number }>();
let cueTimer: ReturnType<typeof setTimeout> | undefined;
let cueRevision = 0;
function cue(lane: TimelineLane, id: string | number): void {
  clearTimeout(cueTimer);
  const revision = ++cueRevision;
  editCue.value = undefined;
  void nextTick(() => {
    if (revision !== cueRevision) return;
    editCue.value = { lane, id };
    cueTimer = setTimeout(() => { editCue.value = undefined; }, 380);
  });
}
onScopeDispose(() => { cueRevision++; clearTimeout(cueTimer); });

const shotButton = (id: string) => shotStrip.value?.querySelector<HTMLButtonElement>(`[data-shot-id="${id}"]`);
function items(lane: TimelineLane): HTMLElement[] {
  const list = lane === "shots" ? shotStrip.value : keyList.value;
  return Array.from(list?.querySelectorAll<HTMLElement>(lane === "shots" ? "[data-shot-id]" : "[data-keyframe-index]") ?? []);
}
function moveShot(from: number, to: number, focus: boolean): boolean {
  const shot = shots.value[from];
  if (!shot || !sequence.moveTo(shot.id, to)) return false;
  cue("shots", shot.id);
  void nextTick(() => {
    const button = shotButton(shot.id);
    if (button && shotStrip.value) scrollIntoLane(shotStrip.value, button);
    if (focus) button?.focus({ preventScroll: true });
  });
  return true;
}
function moveKey(from: number, to: number, focus: boolean): boolean {
  if (!cockpit.moveKeyframe(from, to - from)) return false;
  cue("keys", to);
  void nextTick(() => {
    const button = selectedButton(to);
    if (button && strip.value) scrollIntoLane(strip.value, button);
    if (focus) button?.focus({ preventScroll: true });
  });
  return true;
}

const { state: drag, start: startDrag, cancel: cancelDrag, lostCapture, allowClick } = useTimelineDrag({
  locked: () => editingLocked.value,
  items,
  surface: lane => lane === "shots" ? shotStrip.value : strip.value,
  commit: (lane, from, to) => lane === "shots" ? moveShot(from, to, true) : moveKey(from, to, true),
});
function dragPart(lane: TimelineLane, index: number): { source: boolean; place?: "before" | "after" } {
  const gesture = drag.value;
  if (!gesture?.active || gesture.lane !== lane) return { source: false };
  return {
    source: gesture.from === index,
    place: gesture.to === index && index !== gesture.from ? (index > gesture.from ? "after" : "before") : undefined,
  };
}
watch([editingLocked, editingShot, shots], () => {
  if (drag.value) cancelDrag();
});

function pasteShot(afterId: string | undefined, focus: boolean): boolean {
  const id = sequence.paste(afterId);
  if (!id) return false;
  cue("shots", id);
  if (focus) void nextTick(() => shotButton(id)?.focus({ preventScroll: true }));
  return true;
}
function pasteKey(index: number, focus: boolean): boolean {
  const target = cockpit.pasteKeyframe(index);
  if (target === null) return false;
  cue("keys", target);
  if (focus) void nextTick(() => selectedButton(target)?.focus({ preventScroll: true }));
  return true;
}
function clickShot(event: MouseEvent, id: string): void {
  if (allowClick(event)) sequence.select(id);
}
function clickKey(event: MouseEvent, index: number): void {
  if (allowClick(event)) cockpit.selectKeyframe(index);
}

function onLaneKey(event: KeyboardEvent, lane: TimelineLane, index: number): void {
  if (editingLocked.value || event.defaultPrevented) return;
  const shortcut = timelineShortcut(event);
  if (!shortcut) return;
  const shot = shots.value[index];
  if (shortcut === "copy") {
    if (window.getSelection()?.toString()) return;
    if (lane === "shots" ? Boolean(shot && sequence.copy(shot.id)) : cockpit.copyKeyframe(index)) event.preventDefault();
    return;
  }
  if (shortcut === "paste") {
    if (lane === "shots" ? pasteShot(shot?.id, true) : pasteKey(index, true)) event.preventDefault();
    return;
  }
  if (shortcut === "earlier" || shortcut === "later") {
    const target = index + (shortcut === "earlier" ? -1 : 1);
    if (lane === "shots" ? moveShot(index, target, true) : moveKey(index, target, true)) event.preventDefault();
    return;
  }
  const size = lane === "shots" ? shots.value.length : count.value;
  const target = { previous: index - 1, next: index + 1, first: 0, last: size - 1 }[shortcut];
  if (target === undefined || !size) return;
  event.preventDefault();
  const next = Math.max(0, Math.min(size - 1, target));
  if (lane === "shots") {
    const chosen = shots.value[next]!;
    sequence.select(chosen.id);
    shotButton(chosen.id)?.focus({ preventScroll: true });
  } else {
    cockpit.selectKeyframe(next);
    selectedButton(next)?.focus({ preventScroll: true });
  }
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
        <IconButton id="path-add-current" icon="diamond" variant="primary" :label="t('timeline.add')" size="sm" :aria-label="t('timeline.addName')" :disabled="editingLocked || count >= MAX_PATH_POINTS" @click="cockpit.addCurrentPoseAsKeyframe" />
        <IconButton :icon="zoomed ? 'zoomOut' : 'zoomIn'" size="sm" variant="ghost"
          :aria-label="t(zoomed ? 'timeline.fit' : 'timeline.detail')" :aria-pressed="zoomed" @click="zoomed = !zoomed" />
        <div class="timeline-edit-actions" role="group" :aria-label="t('timeline.keyActions')">
          <IconButton icon="chevronLeft" size="sm" variant="ghost" :aria-label="t('timeline.earlier')" :disabled="editingLocked || selected <= 0" @click="moveKey(selected, selected - 1, false)" />
          <IconButton icon="chevronRight" size="sm" variant="ghost" :aria-label="t('timeline.later')" :disabled="editingLocked || selected < 0 || selected >= count - 1" @click="moveKey(selected, selected + 1, false)" />
          <IconButton id="timeline-copy-key" icon="copy" size="sm" variant="ghost" :aria-label="t('timeline.copy')" :disabled="editingLocked || selected < 0" @click="cockpit.copyKeyframe(selected)" />
          <IconButton id="timeline-paste-key" icon="paste" size="sm" variant="ghost" :aria-label="t('timeline.paste')" :disabled="!canPasteKey" @click="pasteKey(selected, false)" />
          <IconButton icon="duplicate" size="sm" variant="ghost" :aria-label="t('timeline.duplicate')" :disabled="editingLocked || selected < 0 || count >= MAX_PATH_POINTS" @click="cockpit.duplicateSelectedKeyframe" />
          <IconButton icon="trash" size="sm" variant="ghost" :aria-label="t('timeline.delete')" :disabled="editingLocked || selected < 0" @click="cockpit.deleteKeyframe(selected)" />
          <IconButton id="path-clear" icon="x" size="sm" variant="ghost" :aria-label="t('timeline.clear')" :disabled="editingLocked || !count" @click="clearOpen = true" />
        </div>
      </div>
    </header>

    <div class="timeline-shots">
      <IconButton id="timeline-new-shot" icon="plus" size="sm" :label="t('sequence.new')"
        :disabled="editingLocked || shots.length >= MAX_STUDIO_SHOTS" @click="addShot" />
      <div ref="shotStrip" class="timeline-shot-strip">
        <TransitionGroup name="shot-edit" tag="ol" id="timeline-shot-strip" class="timeline-shot-items" :aria-label="t('sequence.open')">
          <li v-for="(shot, index) in shots" :key="shot.id"
            :data-drag-source="dragPart('shots', index).source || undefined" :data-drop-target="dragPart('shots', index).place">
            <button type="button" class="timeline-shot-chip" :data-shot-id="shot.id"
              :aria-current="(liveShot?.id ?? editingShot?.id) === shot.id ? 'true' : undefined"
              :disabled="editingLocked" :title="shot.name"
              :class="{ 'timeline-edit-cue': editCue?.lane === 'shots' && editCue.id === shot.id }"
              aria-keyshortcuts="Control+C Meta+C Control+V Meta+V Alt+ArrowLeft Alt+ArrowRight"
              @pointerdown="startDrag($event, 'shots', index)" @lostpointercapture="lostCapture"
              @click="clickShot($event, shot.id)" @keydown="onLaneKey($event, 'shots', index)">
              <span class="text-zinc-400 tabular-nums">{{ index + 1 }}.</span><span class="truncate">{{ shot.name }}</span>
            </button>
          </li>
        </TransitionGroup>
      </div>
      <div class="timeline-shot-actions" role="group" :aria-label="t('sequence.editActions')">
        <IconButton id="timeline-copy-shot" icon="copy" size="sm" variant="ghost" :aria-label="t('sequence.copy')"
          :disabled="editingLocked || !editingShot" @click="editingShot && sequence.copy(editingShot.id)" />
        <IconButton id="timeline-paste-shot" icon="paste" size="sm" variant="ghost" :aria-label="t('sequence.paste')"
          :disabled="!canPasteShot" @click="pasteShot(editingShot?.id, false)" />
        <IconButton id="timeline-undo" icon="undo" size="sm" variant="ghost" :aria-label="t('sequence.undo')"
          :disabled="!canUndo" @click="sequence.undo" />
      </div>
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
            <ol ref="keyList" id="keyframes-list" class="timeline-key-list" :aria-label="t('timeline.list')">
              <li v-for="(keyframe, index) in points" :key="index" :data-drag-source="dragPart('keys', index).source || undefined"
                :data-drop-target="dragPart('keys', index).place" :style="{ left: `${keyFraction(index, count) * 100}%` }">
                <button
                  type="button"
                  class="timeline-key"
                  :class="{ 'is-selected': !liveShot && index === selected, 'timeline-edit-cue': editCue?.lane === 'keys' && editCue.id === index }"
                  :disabled="editingLocked"
                  :data-keyframe-index="index"
                  :aria-label="t('timeline.select', { number: index + 1, name: labelKeyframe(keyframe, index, t) })"
                  :aria-current="!liveShot && index === selected ? 'true' : undefined"
                  :title="`${labelKeyframe(keyframe, index, t)} · ${shownDuration === null ? t('timeline.invalid') : timecode(keyFraction(index, count) * shownDuration)}`"
                  aria-keyshortcuts="Control+C Meta+C Control+V Meta+V Alt+ArrowLeft Alt+ArrowRight"
                  @pointerdown="startDrag($event, 'keys', index)" @lostpointercapture="lostCapture"
                  @click="clickKey($event, index)"
                  @keydown="onLaneKey($event, 'keys', index)"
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
