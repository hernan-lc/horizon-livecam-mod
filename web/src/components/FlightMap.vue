<script setup lang="ts">
import { computed, ref, shallowRef } from "vue";
import { t } from "../i18n";
import { keyMarkers } from "../lib/flightDesigner";
import { samplePath, type Pose } from "../../../tools/world_path";

const props = defineProps<{
  frames: Pose[];
  index: number;
  size: [number, number, number];
  current: Pick<Pose, "x" | "z" | "yaw">;
  map?: string;
  smooth: boolean;
}>();
const emit = defineEmits<{
  select: [index: number];
  move: [index: number, x: number, z: number, final: boolean];
}>();

const svg = ref<SVGSVGElement>();
// Start a two-point flight with the whole crop in reach, including distant landmarks.
const full = ref(props.frames.length===2);
const span = 230;
const limit = (n: number, max: number) => Math.max(0, Math.min(max, n));
const coordinate = (n: number, size: number) => limit(Math.round(n * 100) / 100, size - .01);

type View = { x: number; z: number; scale: number };
type Drag = { pointer: number; index: number; start: DOMPoint; x: number; z: number; view: View; moved: boolean };
const drag = shallowRef<Drag>();

// Keep the initial projection while dragging, even when a key extends the route.
const view = computed<View>(() => {
  if (drag.value) return drag.value.view;
  const [w,,h] = props.size;
  const extent = Math.max(w,h);
  if (full.value || props.frames.length < 2) return { x: (w-extent)/2, z: (h-extent)/2, scale: span/extent };
  let x0 = w, z0 = h, x1 = 0, z1 = 0;
  for (const { x, z } of props.frames) {
    x0 = Math.min(x0,x); z0 = Math.min(z0,z);
    x1 = Math.max(x1,x); z1 = Math.max(z1,z);
  }
  const side = Math.min(extent, Math.max(x1-x0, z1-z0, extent*.24) * 1.38);
  return {
    x: limit((x0+x1-side)/2, w-side),
    z: limit((z0+z1-side)/2, h-side),
    scale: span/side,
  };
});
function project(p: Pick<Pose, "x"|"z">) {
  const { x, z, scale } = view.value;
  return { x: (p.x-x)*scale, y: (p.z-z)*scale };
}
const markers = computed(() => keyMarkers(props.frames.length,props.index).map(i=>({i,...project(props.frames[i])})));
const eye = computed(() => project(props.current));
const route = computed(() => {
  const { frames, smooth } = props;
  const points: string[] = [];
  for (let i = 0; i < frames.length; i++) {
    const count = smooth && frames[i+1] ? Math.max(1,Math.min(12,Math.floor(4800/frames.length))) : 1;
    for (let j = 0; j < count; j++) {
      const a = frames[i];
      const p = project(j ? samplePath({ frames, smooth }, a.t+(frames[i+1].t-a.t)*j/count) : a);
      points.push(p.x.toFixed(2) + "," + p.y.toFixed(2));
    }
  }
  return points.join(" ");
});

function point(e: PointerEvent) {
  return new DOMPoint(e.clientX,e.clientY).matrixTransform(svg.value!.getScreenCTM()!.inverse());
}
function begin(e: PointerEvent) {
  if (drag.value || !e.isPrimary || e.button !== 0) return;
  const start = point(e);
  let index = -1, distance = e.pointerType === "touch" ? 18 : 11;
  // Select the nearest visible center even when adjacent touch targets overlap.
  markers.value.forEach(({ x,y,i }) => {
    const d = Math.hypot(x-start.x, y-start.y);
    // A newly appended hold shares its predecessor's position.
    if (d < distance || (d===distance && i===props.index)) { distance = d; index = i; }
  });
  if (index < 0) return;
  const { x,z } = props.frames[index];
  drag.value = { pointer:e.pointerId, index, x, z, start, moved:false, view:view.value };
  svg.value!.setPointerCapture(e.pointerId);
  svg.value!.querySelector<SVGGElement>(`[data-index="${index}"]`)?.focus({ preventScroll:true });
  emit("select", index);
}
function move(e: PointerEvent, final: boolean) {
  const d = drag.value;
  if (!d || d.pointer !== e.pointerId) return;
  const p = point(e), dx = p.x-d.start.x, dz = p.y-d.start.y;
  if (d.moved || Math.hypot(dx,dz) > 1.5) {
    d.moved = true;
    emit("move", d.index, coordinate(d.x+dx/d.view.scale,props.size[0]),
      coordinate(d.z+dz/d.view.scale,props.size[2]), final);
  }
  if (final) drag.value = undefined;
}
function cancel(e: PointerEvent) {
  const d = drag.value;
  if (d?.pointer !== e.pointerId) return;
  if (d.moved) emit("move", d.index, d.x, d.z, true);
  drag.value = undefined;
}
function key(e: KeyboardEvent, i: number) {
  if (e.altKey || e.metaKey || e.ctrlKey || drag.value) return;
  const step = e.shiftKey ? 5 : 1;
  let dx = 0, dz = 0;
  switch (e.key) {
    case "ArrowLeft": dx = -step; break;
    case "ArrowRight": dx = step; break;
    case "ArrowUp": dz = -step; break;
    case "ArrowDown": dz = step; break;
    case "Enter": case " ": break;
    default: return;
  }
  e.preventDefault();
  e.stopPropagation();
  if (props.index !== i || !(dx || dz)) emit("select", i);
  if (dx || dz) {
    const p = props.frames[i];
    emit("move", i, coordinate(p.x+dx,props.size[0]), coordinate(p.z+dz,props.size[2]), true);
  }
}
function label(i: number) {
  const frame = props.frames[i];
  return t("flight.mapPoint", {
    number: i+1, time: frame.t.toFixed(2), x: frame.x.toFixed(1), z: frame.z.toFixed(1),
  });
}
const fitLabel = computed(() => full.value ? t("flight.fitRoute") : t("flight.fullMap"));
</script>

<template>
  <div class="map">
    <svg id="flight-map" ref="svg" viewBox="0 0 230 230" role="group" :class="{ dragging: drag }"
      :aria-label="t('flight.map')"
      @pointerdown="begin" @pointermove="move($event,false)" @pointerup="move($event,true)"
      @pointercancel="cancel" @lostpointercapture="cancel">
      <desc>{{ t("flight.mapHelp") }}</desc>
      <image v-if="map" :href="map" :x="-view.x*view.scale" :y="-view.z*view.scale"
        :width="size[0]*view.scale" :height="size[2]*view.scale" preserveAspectRatio="none" />
      <g v-else stroke="#344145" stroke-width=".65">
        <path v-for="n in 9" :key="n" :d="`M0 ${n*23}h230 M${n*23} 0v230`" />
      </g>
      <g class="route" fill="none" stroke-linecap="round" stroke-linejoin="round">
        <polyline :points="route" stroke="#122421" stroke-opacity=".82" stroke-width="4.3" />
        <polyline :points="route" stroke="#d4fff0" stroke-width="1.8" />
      </g>
      <g class="eye" :transform="`translate(${eye.x} ${eye.y}) rotate(${current.yaw})`" aria-hidden="true">
        <path d="M0 0 15 25A29 29 0 0 1-15 25Z" fill="#a4f1cc" fill-opacity=".35" stroke="#d1ffeb" stroke-width=".8" />
        <path d="M-4 9 0 16 4 9Z" fill="#e0fff4" stroke="#122421" stroke-width="1.2" />
      </g>
      <g v-for="{x,y,i} in markers" :key="i" class="point" :class="{ active:i===index }" :data-index="i"
        :transform="`translate(${x} ${y})`" tabindex="0" role="button" :aria-label="label(i)" :aria-pressed="i===index"
        @keydown="key($event,i)" @click="!$event.detail && emit('select',i)">
        <title>{{ label(i) }}</title>
        <circle r="10" fill="transparent" />
        <circle class="halo" r="9" fill="none" stroke="#fff" />
        <circle :r="i===index ? 7 : 4.5" :fill="i===index ? '#a4f1cc' : '#fff'" stroke="#122421" stroke-width="1.5" />
        <text v-if="i===index && i<99" y=".4" text-anchor="middle" dominant-baseline="central">{{ i+1 }}</text>
      </g>
    </svg>
    <button type="button" :aria-label="fitLabel" :title="fitLabel" @click="full=!full">
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
        <path v-if="full" d="M3 7h4V3m6 0v4h4m0 6h-4v4m-6 0v-4H3"/>
        <path v-else d="M3 7V3h4m6 0h4v4m0 6v4h-4m-6 0H3v-4"/>
      </svg>
    </button>
  </div>
</template>

<style scoped>
.map { width: 100%; max-width: 248px; margin-inline: auto; position: relative; overflow: hidden; border-radius: 8px; background: #13191a; }
#flight-map { display: block; width: 100%; aspect-ratio: 1; touch-action: none; user-select: none; }
image, .eye, .route { pointer-events: none; }
image { image-rendering: pixelated; }
.point { cursor: grab; outline: none; }
.point text { fill: #0c2a23; font: 750 8.5px system-ui, sans-serif; }
.halo { opacity: 0; }
.point:hover .halo, .point:focus-visible .halo { opacity: 1; }
.dragging, .dragging .point { cursor: grabbing; }
button { position: absolute; top: 6px; right: 6px; display: grid; place-items: center; width: 27px; height: 27px;
  border: 1px solid #ffffff40; border-radius: 6px; background: #0e1919cf; color: #f0fff8; cursor: pointer; }
button:hover { background: #102322; }
button:focus-visible { outline: 2px solid #a4f1cc; }
button svg { width: 16px; }
</style>
