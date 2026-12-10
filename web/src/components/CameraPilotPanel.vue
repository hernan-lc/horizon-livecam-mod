<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { t } from "../i18n";
import { useCockpitContext } from "../composables/useCockpit";
import { useCameraPilot } from "../composables/useCameraPilot";
import { FLIGHT_PACES, PILOT_KEYS, PILOT_MAX_HORIZONTAL, type Direction, type FlightPace } from "../lib/cameraPilot";
import { MAX_COORD_Y } from "../lib/panelLogic";
import type { IconName } from "../lib/icons";
import IconButton from "./IconButton.vue";

const props = defineProps<{ ready: boolean }>();
const cockpit = useCockpitContext();
const { running } = cockpit.sequence;
const { enabled, loading, aiming, confirmed, issue, pace, hold, unhold, look, aim, release, releaseKeyboard, start, stop } = useCameraPilot(cockpit.cameraPilot);
const active = computed(() => enabled.value && props.ready && !running.value);
const surface = ref<HTMLElement | null>(null);
const open = ref(false);
const aimOpen = ref(false);
const target = reactive({x:"",y:"",z:""});
const axes = ["x","y","z"] as const;
const limits = {x: PILOT_MAX_HORIZONTAL, y: MAX_COORD_Y, z: PILOT_MAX_HORIZONTAL};
const targetValid = computed(() => axes.every(axis => target[axis].trim() && Number.isFinite(Number(target[axis])) &&
  Math.abs(Number(target[axis])) <= limits[axis]));
async function aimNow(): Promise<void> {
  if (!targetValid.value) return;
  if (await aim([Number(target.x), Number(target.y), Number(target.z)])) {
    aimOpen.value = false;
    await nextTick();
    surface.value?.focus();
  }
}
const lastDrag = new Map<number, { x: number; y: number }>();
const controls: ReadonlyArray<{ direction: Direction; icon: IconName }> = [
  { direction: "forward", icon: "chevronUp" }, { direction: "back", icon: "chevronDown" },
  { direction: "left", icon: "chevronLeft" }, { direction: "right", icon: "chevronRight" },
  { direction: "up", icon: "plus" }, { direction: "down", icon: "minus" },
];
const paces = Object.keys(FLIGHT_PACES) as FlightPace[];
const locked = computed(() => {
  const status = cockpit.statusData.value;
  return running.value || cockpit.playingRequest.value ||
    Boolean(status?.active_path && status.active_path.player === status.camera_player);
});
const canControl = computed(() => props.ready && !locked.value);
const readout = computed(() => {
  const value = confirmed.value?.pose;
  if (!value) return undefined;
  return [value.x, value.y, value.z, value.yaw, value.pitch].map(n => n.toFixed(1));
});
watch(canControl, allowed => { if (!allowed) stop(locked.value ? "busy" : undefined); });
watch([cockpit.token, cockpit.player], () => { if (enabled.value || loading.value) stop(); });

async function toggle(): Promise<void> {
  if (enabled.value) { stop(); open.value = false; aimOpen.value = false; return; }
  open.value = true;
  if (!canControl.value) return;
  await start();
  if (enabled.value) {
    await nextTick();
    surface.value?.focus();
  }
}
function keyDown(event: KeyboardEvent): void {
  if (event.code === "Escape") { event.preventDefault(); stop(); open.value = false; aimOpen.value = false; return; }
  const direction = PILOT_KEYS[event.code];
  if (!direction || event.ctrlKey || event.metaKey || event.altKey || !active.value) return;
  event.preventDefault();
  hold(event.code, direction);
}
function keyUp(event: KeyboardEvent): void {
  if (PILOT_KEYS[event.code]) { event.preventDefault(); unhold(event.code); }
}
function pressDirection(event: PointerEvent, direction: Direction): void {
  if (event.button !== 0) return;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  hold(`pointer-${event.pointerId}`, direction);
}
function releaseDirection(event: PointerEvent): void { unhold(`pointer-${event.pointerId}`); }
function startDrag(event: PointerEvent): void {
  if (event.button !== 0) return;
  surface.value?.setPointerCapture(event.pointerId);
  surface.value?.focus();
  lastDrag.set(event.pointerId, { x: event.clientX, y: event.clientY });
}
function drag(event: PointerEvent): void {
  const last = lastDrag.get(event.pointerId);
  if (!last) return;
  look(event.clientX - last.x, event.clientY - last.y);
  lastDrag.set(event.pointerId, { x: event.clientX, y: event.clientY });
}
function stopDrag(event: PointerEvent): void { lastDrag.delete(event.pointerId); }
function blurPreview(): void { lastDrag.clear(); releaseKeyboard(); }
function releaseControls(): void { lastDrag.clear(); release(); }
function visibilityChanged(): void { if (document.hidden) releaseControls(); }
onMounted(() => {
  window.addEventListener("blur", releaseControls);
  document.addEventListener("visibilitychange", visibilityChanged);
});
onUnmounted(() => {
  window.removeEventListener("blur", releaseControls);
  document.removeEventListener("visibilitychange", visibilityChanged);
});
</script>

<template>
  <div class="pilot-command">
    <IconButton id="pilot-toggle" icon="pilot" size="sm" :variant="active ? 'primary' : 'ghost'"
      :aria-label="t(active ? 'pilot.stop' : 'pilot.start')" :title="t(active ? 'pilot.stop' : 'pilot.start')"
      :aria-expanded="open" :disabled="loading" @click="toggle" />
    <Teleport v-if="open" defer to="#pilot-overlay-outlet">
      <div class="pilot-overlay" @keydown.esc.stop.prevent="stop(); open = false">
        <div v-if="active" ref="surface" id="pilot-surface" tabindex="0" role="group"
          :aria-label="t('pilot.surface')" aria-describedby="pilot-shortcuts"
          @keydown="keyDown" @keyup="keyUp" @blur="blurPreview"
          @pointerdown="startDrag" @pointermove="drag" @pointerup="stopDrag"
          @pointercancel="stopDrag" @lostpointercapture="stopDrag">
          <span aria-hidden="true" class="pilot-reticle">+</span>
        </div>
        <div class="pilot-panel">
          <div class="pilot-panel-header">
            <strong>{{ t("pilot.title") }}</strong>
            <IconButton icon="x" size="sm" variant="ghost" :aria-label="t('common.close')"
              @click="stop(); open = false" />
          </div>
          <p v-if="issue || !canControl || !active" class="pilot-tip" role="status">
            {{ t(issue ? `pilot.${issue}` : locked ? "pilot.busy" : !ready ? "pilot.preview" : "pilot.paused") }}
          </p>
          <template v-if="active">
            <p id="pilot-shortcuts" class="pilot-tip">{{ t("pilot.keys") }}</p>
            <div class="pilot-buttons" :aria-label="t('pilot.direction')">
              <IconButton v-for="control in controls" :key="control.direction" :icon="control.icon" size="sm"
                :id="`pilot-${control.direction}`" :aria-label="t(`pilot.${control.direction}`)"
                :title="t(`pilot.${control.direction}`)"
                @pointerdown="pressDirection($event, control.direction)" @pointerup="releaseDirection"
                @pointercancel="releaseDirection" @lostpointercapture="releaseDirection"
                @keydown.space.prevent="hold('button-key', control.direction)" @keydown.enter.prevent="hold('button-key', control.direction)"
                @keyup.space.prevent="unhold('button-key')" @keyup.enter.prevent="unhold('button-key')" @blur="unhold('button-key')" />
            </div>
            <div class="pilot-actions">
              <label class="pilot-speed">
                <span>{{ t("pilot.speed") }}</span>
                <select v-model="pace" class="workspace-input" id="pilot-speed">
                  <option v-for="option in paces" :key="option" :value="option">{{ t(`pilot.${option}`) }}</option>
                </select>
              </label>
              <IconButton id="pilot-aim-toggle" icon="center" size="sm" :aria-label="t('pilot.aimTarget')"
                :title="t('pilot.aimTarget')" :aria-expanded="aimOpen" @click="aimOpen = !aimOpen" />
              <button id="pilot-add-key" type="button" class="workspace-button" :disabled="!confirmed"
                @click="confirmed && cockpit.cameraPilot.addKey(confirmed)">{{ t("timeline.add") }}</button>
            </div>
            <form v-if="aimOpen" class="pilot-target" @submit.prevent="aimNow">
              <label v-for="axis in axes" :key="axis">
                {{ axis.toUpperCase() }}
                <input :id="`pilot-target-${axis}`" v-model="target[axis]" class="workspace-input" type="text" inputmode="decimal"
                  :aria-label="t('pilot.targetAxis', {axis: axis.toUpperCase()})" />
              </label>
              <button id="pilot-aim-apply" type="submit" class="workspace-button" :disabled="!targetValid || aiming">{{ t("pilot.aimAction") }}</button>
            </form>
            <output v-if="readout" class="pilot-readout" id="pilot-telemetry">
              <span>{{ confirmed?.player }}</span> · XYZ {{ readout.slice(0, 3).join(" / ") }} ·
              {{ t("pilot.look") }} {{ readout[3] }}° / {{ readout[4] }}°
            </output>
          </template>
        </div>
      </div>
    </Teleport>
  </div>
</template>
