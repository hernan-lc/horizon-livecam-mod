<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { t } from "../i18n";
import { bytes, project, renderer } from "../../../tools/world_renderer";
import { samplePath, type Atmosphere, type Pose } from "../../../tools/world_path";
import type { WorldScene } from "../../../tools/world_scene";
import { flightMapImage } from "../lib/flightMapImage";
import {
  addKey, alignYaw, clamp, closestKey, keyMarkers, loadFlight, newFlight, removeKey, retime, round,
  scaleDuration, wrap, type Flight,
} from "../lib/flightDesigner";
import { worldPathId, type CameraView } from "../lib/worldView";
import FlightMap from "./FlightMap.vue";
import Icon from "./ui/StudioIcon.vue";

const props = defineProps<{base:string; mode:"local"|"web"; pathId?:string; still:boolean; view?:CameraView}>();
const emit = defineEmits<{close:[]; apply:[id:string]}>();
const canvas = ref<HTMLCanvasElement>();
const file = ref<HTMLInputElement>();
const scene = shallowRef<WorldScene>();
const map = ref("");
const flight = ref<Flight>();
const frames = computed(() => flight.value?.frames ?? []);
const index = ref(0);
const duration = computed(() => frames.value.at(-1)?.t ?? 1);
const current = computed(() => frames.value[index.value]);
const markers = computed(() => keyMarkers(frames.value.length,index.value));
const time = ref(0);
const pose = computed(() => flight.value && samplePath(flight.value,time.value));
const playing = ref(false);
const tab = ref<"camera"|"sky"|"project">("camera");
const credits = ref({title:"",publisher:"",contact:""});
const viewIndex = ref(0);
const inspector = ref<HTMLElement>();
watch(tab,() => inspector.value?.scrollTo({top:0}));
const saving = ref(false);
const error = ref("");
const touched = ref(false);
const back = ref<string[]>([]);
const next = ref<string[]>([]);
const cancel = new AbortController();
const keyName = (i:number) => t("flight.pointNumber",{number:i+1});
const skyFields = computed(() => [
  {key:"start",title:t("flight.startLight")},
  {key:"end",title:t("flight.endLight")},
  {key:"wind",title:t("flight.cloudSpeed")},
] as const);
const cameraFields = computed(() => [
  {key:"y",title:t("flight.height"),min:0,max:(scene.value?.size[1]??1)-.01},
  {key:"fov",title:t("flight.fov"),min:6,max:100},
  {key:"yaw",title:t("flight.yaw"),min:-180,max:180},
  {key:"pitch",title:t("flight.pitch"),min:-90,max:90},
] as const);
const presets = computed(() => [
  {name:t("flight.day"),start:.1,end:.1},
  {name:t("flight.sunset"),start:0,end:1},
  {name:t("flight.sunrise"),start:1,end:0},
]);
let frame = 0, last = 0, observer: ResizeObserver | undefined;
let draw: ReturnType<typeof renderer> | undefined;
let gl: WebGL2RenderingContext | null;
let group = "", wheelEnd = 0;
let original = "";
const projectData = () => ({flight:flight.value,credits:credits.value});
const changed = () => flight.value && JSON.stringify(projectData())!==original;
const snapshot = () => JSON.stringify({...projectData(),index:index.value,time:time.value});
function checkpoint(name="") {
  playing.value = false;
  error.value = "";
  if (name && name===group) return;
  back.value.push(snapshot());
  if (back.value.length > Math.min(60,Math.ceil(90000/frames.value.length))) back.value.shift();
  next.value.length = 0;
  group = name;
}
function restore(redo:boolean) {
  const item = (redo ? next : back).value.pop();
  if (!item) return;
  (redo ? back : next).value.push(snapshot());
  playing.value = false;
  group = "";
  const saved = JSON.parse(item);
  credits.value = saved.credits;
  flight.value = saved.flight;
  index.value = saved.index;
  time.value = saved.time;
  error.value = "";
}
function close() {
  if (!saving.value && (!changed() || confirm(t("flight.discard")))) emit("close");
}
function preventClose(e:Event) { e.preventDefault(); close(); }
function shortcut(e:KeyboardEvent) {
  if (e.target instanceof HTMLInputElement) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase()==="z") {
    e.preventDefault(); restore(e.shiftKey);
  } else if (e.key===" " && e.target===canvas.value) {
    e.preventDefault(); play();
  }
}

function paint(now:number) {
  frame = 0;
  const target = canvas.value;
  if (!target || !draw || !flight.value) return;
  if (playing.value) {
    time.value = Math.min(duration.value,time.value+Math.max(0,now-last)/1000);
    last = now;
    index.value = closestKey(frames.value,time.value);
    if (time.value>=duration.value) playing.value = false;
  }
  const p = pose.value!;
  const {axes,lx,ly} = project(p.yaw,p.pitch,p.fov,target.width,target.height);
  draw([p.x,p.y,p.z],axes,lx,ly,0,0,time.value/duration.value,flight.value.sky);
  if (playing.value) schedule();
}
function schedule() { if (!frame) frame = requestAnimationFrame(paint); }
watch([pose,() => flight.value?.sky,time,duration],schedule,{deep:true});
function resize() {
  const target = canvas.value!;
  const ratio = Math.min(2,window.devicePixelRatio,2160/Math.max(target.clientWidth,target.clientHeight,1));
  target.width = Math.max(1,Math.round(target.clientWidth*ratio));
  target.height = Math.max(1,Math.round(target.clientHeight*ratio));
  schedule();
}
onMounted(async () => {
  const target = canvas.value!;
  target.closest("dialog")?.addEventListener("cancel",preventClose,{signal:cancel.signal});
  try {
    const base = props.base+props.mode+"/";
    const id = worldPathId(props.pathId);
    const response = await fetch(base+"scene.json"+(id ? "?path="+id : ""),{mode:"same-origin",signal:cancel.signal});
    if (!response.ok) throw Error(t("flight.sceneUnavailable"));
    const data: WorldScene = await response.json();
    const [geometry,colors] = await Promise.all([
      bytes(base+"surface.gz",data.quads*20),bytes(base+"palette.gz",data.materials*1024),
    ]);
    if (cancel.signal.aborted) return;
    gl = target.getContext("webgl2",{antialias:true,alpha:false});
    if (!gl) throw Error(t("flight.webglRequired"));
    const quads = new Uint16Array(geometry), palette = new Uint8Array(colors);
    draw = renderer(gl,data,quads,palette,false);
    map.value = flightMapImage(quads,palette,data.size);
    scene.value = data;
    const view = props.view && data.views[props.view.index] ? props.view : undefined;
    viewIndex.value = view?.index ?? data.initial;
    flight.value = data.path && !props.still ? loadFlight(data.path,data.size)
      : newFlight({...data.views[viewIndex.value],...view},data.size);
    credits.value = {title:data.title,publisher:data.publisher,contact:data.contact};
    original = JSON.stringify(projectData());
    observer = new ResizeObserver(resize);
    observer.observe(target);
    resize();
  } catch (reason) {
    if (!cancel.signal.aborted) error.value = String(reason);
  }
});
onBeforeUnmount(() => {
  cancel.abort(); observer?.disconnect();
  cancelAnimationFrame(frame); clearTimeout(wheelEnd);
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
});

function select(i:number) {
  group = "";
  playing.value = false;
  index.value = i;
  time.value = frames.value[i].t;
}
function seek(seconds:number) {
  playing.value = false;
  group = "";
  time.value = seconds;
  index.value = closestKey(frames.value,seconds);
}
function play() {
  if (time.value>=duration.value) seek(0);
  touched.value = true;
  playing.value = !playing.value;
  last = performance.now();
  schedule();
}
function move(i:number,x:number,z:number,final:boolean) {
  checkpoint("map");
  Object.assign(frames.value[i],{x,z});
  time.value = frames.value[i].t;
  if (final) group = "";
}
function insert() {
  checkpoint();
  select(addKey(flight.value!,time.value,true));
}
function remove() {
  checkpoint();
  select(removeKey(frames.value,index.value));
  alignYaw(frames.value);
}
function newRoute() {
  const data = scene.value!;
  checkpoint();
  flight.value = newFlight(data.views[viewIndex.value],data.size);
  tab.value = "camera";
  select(0);
}
function number(e:Event) { return (e.target as HTMLInputElement).valueAsNumber; }
function timing(e:Event,whole:boolean) {
  const value = number(e);
  if (Number.isFinite(value)) {
    checkpoint();
    if (whole) scaleDuration(frames.value,value);
    else retime(frames.value,index.value,round(value));
    select(index.value);
  }
  (e.target as HTMLInputElement).value = String(round(whole ? duration.value : current.value.t));
}
function camera(key:keyof Omit<Pose,"t">,e:Event) {
  const input = e.target as HTMLInputElement;
  if (Number.isFinite(number(e))) {
    checkpoint(input.type==="range"?key:"");
    current.value[key] = clamp(number(e),Number(input.min),Number(input.max));
    if (key==="yaw") alignYaw(frames.value);
    time.value = current.value.t;
  }
  if (input.type==="number") input.value = String(display(key));
}
function display(key:keyof Pose) {
  return round(key==="yaw" ? wrap(current.value.yaw) : current.value[key]);
}
function light(values:Partial<Atmosphere>,name="") {
  checkpoint(name);
  Object.assign(flight.value!.sky,values);
  if (name==="start") time.value = 0;
  if (name==="end") time.value = duration.value;
  index.value = closestKey(frames.value,time.value);
}
let drag: {id:number;x:number;y:number} | undefined;
function start(e:PointerEvent) {
  if (!flight.value || e.button || !e.isPrimary) return;
  canvas.value!.setPointerCapture(e.pointerId);
  drag = {id:e.pointerId,x:e.clientX,y:e.clientY};
  touched.value = true;
  playing.value = false;
}
function editPose(name:string) {
  checkpoint(name);
  index.value = addKey(flight.value!,time.value,false);
  time.value = current.value.t;
}
function look(e:PointerEvent) {
  if (!drag || drag.id!==e.pointerId || (drag.x===e.clientX && drag.y===e.clientY)) return;
  editPose("look");
  const speed = clamp(current.value.fov*.005,.065,.34);
  current.value.yaw += (drag.x-e.clientX)*speed;
  current.value.pitch = clamp(current.value.pitch+(e.clientY-drag.y)*speed,-90,90);
  alignYaw(frames.value);
  drag.x = e.clientX; drag.y = e.clientY;
}
function zoom(e:WheelEvent) {
  if (!flight.value) return;
  touched.value = true;
  editPose("wheel");
  current.value.fov = clamp(current.value.fov*Math.exp(e.deltaY*.001),6,100);
  clearTimeout(wheelEnd);
  wheelEnd = window.setTimeout(()=>{if (group==="wheel") group="";},350);
}

let marker: {pointer:number; i:number; origin:number; duration:number; width:number; x:number} | undefined;
function grabKey(e:PointerEvent,i:number) {
  if (e.button || !e.isPrimary) return;
  select(i);
  if (!i || i===frames.value.length-1) return;
  const button = e.currentTarget as HTMLButtonElement;
  button.setPointerCapture(e.pointerId);
  marker = {pointer:e.pointerId,i,origin:time.value,duration:duration.value,width:button.parentElement!.clientWidth,x:e.clientX};
}
function slideKey(e:PointerEvent) {
  if (!marker || e.pointerId!==marker.pointer || Math.abs(e.clientX-marker.x)<2 && group!=="slide") return;
  checkpoint("slide");
  retime(frames.value,marker.i,round(marker.origin+(e.clientX-marker.x)*marker.duration/marker.width));
  time.value = current.value.t;
}

async function apply() {
  playing.value = false;
  saving.value = true;
  try {
    const response = await fetch(props.base+"path",{
      method:"POST",mode:"same-origin",credentials:"omit",redirect:"error",
      headers:{"Content-Type":"application/json"},
      signal:AbortSignal.any([cancel.signal,AbortSignal.timeout(15000)]),
      body:JSON.stringify({relative:true,...flight.value,credits:credits.value}),
    });
    const result = await response.json();
    const id = response.ok && worldPathId(result.id);
    if (!id) throw Error(result.error ?? t("flight.applyFailed"));
    emit("apply",id);
  } catch (reason) { error.value = String(reason); }
  finally { saving.value = false; }
}
function save() {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify({relative:true,...flight.value},null,2)],{type:"application/json"}));
  link.download = "livecam-flight.json";
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}
async function load() {
  const f = file.value!.files?.[0];
  file.value!.value = "";
  if (!f) return;
  try {
    if (f.size>8*1024*1024) throw Error(t("flight.fileTooLarge"));
    const value = JSON.parse(await f.text());
    if (value?.relative!==true) throw Error(t("flight.invalidFile"));
    const path = loadFlight(value,scene.value!.size);
    checkpoint();
    flight.value = path;
    select(0);
  } catch (reason) { error.value = String(reason); }
}
</script>

<template>
  <section class="designer" :aria-label="t('flight.edit')" @keydown.stop="shortcut">
    <div class="bar">
      <button id="flight-close" :title="t('flight.back')" :aria-label="t('flight.back')" @click="close"><Icon name="chevronLeft"/></button>
      <strong>{{ credits.title }}</strong>
      <div class="tools">
        <button id="flight-undo" :title="t('flight.undo')" :aria-label="t('flight.undo')" :disabled="!back.length" @click="restore(false)"><Icon name="undo"/></button>
        <button id="flight-redo" :title="t('flight.redo')" :aria-label="t('flight.redo')" :disabled="!next.length" @click="restore(true)"><Icon name="undo"/></button>
      </div>
      <div class="tools">
        <input id="flight-file" ref="file" type="file" accept=".json,application/json" hidden @change="load">
        <button id="flight-import" :disabled="!flight" :title="t('flight.open')" :aria-label="t('flight.open')" @click="file?.click()"><Icon name="upload"/></button>
        <button id="flight-save" :disabled="!flight" :title="t('flight.save')" :aria-label="t('flight.save')" @click="save"><Icon name="download"/></button>
      </div>
      <button id="flight-apply" class="accent" :disabled="!flight || saving || !credits.title.trim()" @click="apply">
        <Icon name="check"/>{{ saving ? "…" : t("flight.apply") }}
      </button>
    </div>
    <div class="stage">
      <canvas id="flight-preview" ref="canvas" tabindex="0" :aria-label="t('flight.preview')"
        @pointerdown="start" @pointermove="look" @lostpointercapture="drag=undefined;group=''" @wheel.prevent="zoom" />
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="!flight" role="status">{{ t("flight.loading") }}</p>
      <span v-else-if="!touched" class="hint">{{ t("flight.dragLook") }}<span>{{ t("flight.zoom") }}</span></span>
    </div>

    <template v-if="flight && pose && scene">
      <div class="track">
        <div class="transport">
          <button id="flight-play" class="accent" :aria-label="playing ? t('flight.pause') : t('flight.play')" @click="play">
            <svg v-if="playing" viewBox="0 0 16 16" fill="currentColor"><path d="M3 2h3v12H3zM10 2h3v12h-3z"/></svg>
            <Icon v-else name="play"/>
          </button>
          <output>{{ time.toFixed(2) }} <small>/ {{ round(duration) }} s</small></output>
          <div class="spacer"></div>
          <button id="flight-add" :disabled="frames.length>=18001 || time>=600" @click="insert"><Icon name="plus"/>{{ t("flight.point") }}</button>
          <button id="flight-remove" :aria-label="t('flight.deletePoint')" :title="t('flight.deletePoint')" :disabled="frames.length<=2" @click="remove"><Icon name="trash"/></button>
        </div>
        <div class="timeline">
          <input id="flight-scrub" type="range" min="0" :max="duration" step="any" :value="time"
            :aria-label="t('flight.flightTime')" @input="seek(number($event))">
          <div class="keys">
            <button v-for="i in markers" :key="i" :data-key="i" :aria-label="keyName(i)" :aria-pressed="i===index"
              :title="keyName(i)+' · '+round(frames[i].t)+' s'" :style="{left:(100*frames[i].t/duration)+'%'}"
              @pointerdown="grabKey($event,i)" @pointermove="slideKey" @lostpointercapture="marker=undefined;group=''" @click="select(i)"></button>
            <div class="cursor" :style="{left:(100*time/duration)+'%'}"></div>
          </div>
        </div>
      </div>

      <aside ref="inspector">
        <div class="tabs">
          <button id="flight-camera" :aria-pressed="tab==='camera'" @click="tab='camera'"><Icon name="camera"/>{{ t("flight.camera") }}</button>
          <button id="flight-sky" :aria-pressed="tab==='sky'" @click="tab='sky'"><Icon name="layers"/>{{ t("flight.sky") }}</button>
          <button id="flight-project" :aria-pressed="tab==='project'" :aria-label="t('flight.project')" :title="t('flight.project')" @click="tab='project'"><Icon name="edit"/></button>
        </div>
        <div v-if="tab==='camera'" class="inspector">
          <div class="plan">
            <div class="row">
              <strong>{{ keyName(index) }} <small>/ {{ frames.length }}</small></strong>
              <div class="tools">
                <button :disabled="!index" :aria-label="t('flight.previousPoint')" @click="select(index-1)"><Icon name="chevronLeft"/></button>
                <button :disabled="index===frames.length-1" :aria-label="t('flight.nextPoint')" @click="select(index+1)"><Icon name="chevronRight"/></button>
              </div>
            </div>
            <FlightMap :frames="frames" :index="index" :size="scene.size" :current="pose" :map="map" :smooth="flight.smooth" @select="select" @move="move"/>
            <small>{{ t("flight.dragMap") }}</small>
          </div>
          <div class="fields">
            <div class="row">
              <label for="flight-time">{{ t("flight.time") }}</label>
              <input id="flight-time" type="number" min="0" max="600" step=".01" :value="round(current.t)" :disabled="!index" @change="timing($event,false)">
            </div>
            <div v-for="field in cameraFields" :key="field.key" class="field">
              <label :for="'flight-'+field.key">{{ field.title }}</label>
              <input :id="'flight-'+field.key" type="range" :min="field.min" :max="field.max" step=".01" :value="display(field.key)"
                @input="camera(field.key,$event)" @change="group=''">
              <input type="number" :min="field.min" :max="field.max" step=".01" :value="display(field.key)" :aria-label="field.title" @change="camera(field.key,$event)">
            </div>
            <label class="row smooth">{{ t("flight.smooth") }}
              <input id="flight-smooth" type="checkbox" :checked="flight.smooth" @change="checkpoint();flight.smooth=!flight.smooth">
            </label>
            <label class="row">{{ t("flight.duration") }}
              <input id="flight-duration" type="number" step=".1" min=".1" max="600" :value="round(duration)" @change="timing($event,true)">
            </label>
          </div>
        </div>
        <div v-else-if="tab==='sky'" class="sky">
          <strong>{{ t("flight.daylight") }}</strong>
          <div class="presets">
            <button v-for="(preset,i) in presets" :id="'flight-preset-'+i" :key="preset.name"
              :aria-pressed="flight.sky.start===preset.start && flight.sky.end===preset.end"
              @click="light({start:preset.start,end:preset.end});seek(duration*.75)">
              <span></span>{{ preset.name }}
            </button>
          </div>
          <label v-for="field in skyFields" :key="field.key">
            <span class="row">{{ field.title }}
              <output>{{ field.key==='wind' ? flight.sky.wind+'×' : Math.round(100*flight.sky[field.key])+'%' }}</output>
            </span>
            <input :id="'flight-'+field.key" type="range" min="0" :max="field.key==='wind' ? 4 : 1" :step="field.key==='wind' ? .05 : .01"
              :value="flight.sky[field.key]" @input="light({[field.key]:number($event)},field.key)" @change="group=''">
          </label>
          <small>{{ t("flight.daylightHelp") }}</small>
        </div>
        <div v-else class="project">
          <strong>{{ t("flight.credits") }}</strong>
          <label>{{ t("flight.title") }}
            <input id="flight-title" v-model="credits.title" required maxlength="128" @focus="checkpoint('title')" @blur="group=''">
          </label>
          <small v-if="!credits.title.trim()" role="alert">{{ t("flight.titleRequired") }}</small>
          <label>{{ t("flight.publisher") }}
            <input id="flight-publisher" v-model="credits.publisher" maxlength="128" @focus="checkpoint('publisher')" @blur="group=''">
          </label>
          <label>{{ t("flight.contact") }}
            <input id="flight-contact" v-model="credits.contact" maxlength="128" @focus="checkpoint('contact')" @blur="group=''">
          </label>
          <small>{{ t("flight.creditsHelp") }}</small>
          <label class="from-view">{{ t("flight.fromView") }}
            <select id="flight-start-view" v-model="viewIndex">
              <option v-for="(v,i) in scene.views" :key="i" :value="i">{{ v.name }}</option>
            </select>
          </label>
          <button id="flight-new" @click="newRoute"><Icon name="plus"/>{{ t("flight.new") }}</button>
          <small>{{ t("flight.newHelp") }}</small>
        </div>
      </aside>
    </template>
  </section>
</template>

<style scoped>
.designer {
  --edge:#30383c;
  --muted:#a9b5bc;
  --green:var(--studio-accent);
  width:100%; height:100%; display:grid;
  grid-template-columns:minmax(0,1fr) clamp(288px,23vw,344px);
  grid-template-rows:58px minmax(0,1fr) auto;
  grid-template-areas:"bar bar" "stage side" "track side";
  color:var(--studio-ink); background:#171c20; font-size:13px; font-variant-numeric:tabular-nums;
}
.bar,.tools,.transport,.row,.tabs,.presets { display:flex; align-items:center; gap:8px; }
.bar { grid-area:bar; padding:0 16px; border-bottom:1px solid var(--edge); }
.bar strong { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; min-width:0; margin-right:auto; font-size:15px; letter-spacing:-.02em; }
.tools { gap:2px; }
.bar .tools + .tools { padding-left:8px; border-left:1px solid var(--edge); }
.designer button { display:inline-flex; align-items:center; justify-content:center; gap:7px; height:34px; min-width:34px; color:#d1dbde; cursor:pointer; border-radius:7px; }
.designer button:hover:enabled { background-color:#30383c; color:white; }
.designer button:disabled { cursor:default; opacity:.36; }
.designer button svg { width:17px; height:17px; }
.designer .accent { background:var(--green); color:#102d26; font-weight:680; }
.designer .accent:hover:enabled { color:#102d26; background:#c7fae6; }
#flight-apply { padding-inline:14px; white-space:nowrap; }
#flight-redo svg { transform:scaleX(-1); }
#flight-play { border-radius:50%; }
#flight-play svg { width:14px; fill:currentColor; }
.stage { grid-area:stage; position:relative; min-height:0; overflow:hidden; background:#111517; }
canvas { display:block; width:100%; height:100%; cursor:grab; touch-action:none; }
canvas:active { cursor:grabbing; }
.stage p,.hint { position:absolute; left:50%; transform:translateX(-50%); background:#11181dc9; border-radius:6px; max-width:95%; width:max-content; padding:8px 14px; }
.stage p { top:38%; }
.stage [role=alert] { color:#ffd3ca; }
.hint { bottom:20px; pointer-events:none; font-size:12px; font-weight:500; }
.track { grid-area:track; padding:14px 21px 20px; }
.transport { gap:12px; }
.spacer { flex:1; }
#flight-add { background:#2b3439; padding:0 12px; color:#f6f7f7; }
#flight-remove:hover:enabled { color:#ffbbaa; }
.transport output { font-weight:620; letter-spacing:.01em; }
small { font-size:12px; color:var(--muted); font-weight:450; }
.timeline { position:relative; margin:10px 8px 0; }
#flight-scrub { display:block; margin:0 -6px; width:calc(100% + 12px); height:18px; }
.keys { position:relative; background:repeating-linear-gradient(90deg,#465158 0 1px,transparent 1px 5%); background-size:100% 5px; background-repeat:no-repeat; border-bottom:1px solid #384146; height:24px; }
.keys button { position:absolute; top:5px; min-width:20px; width:20px; height:26px; transform:translateX(-50%); touch-action:none; cursor:ew-resize; }
.keys button:first-child,.keys button:nth-last-child(2) { cursor:pointer; }
.keys button:before { content:""; display:block; width:10px; height:10px; background:#819098; border-radius:1px; transform:rotate(45deg); box-shadow:0 0 0 2px #171c20; }
.keys button[aria-pressed=true] { z-index:1; }
.keys button[aria-pressed=true]:before,.keys button:hover:before { background:var(--green); }
.cursor { position:absolute; height:30px; width:1px; top:-6px; background:var(--green); pointer-events:none; }
aside { grid-area:side; min-height:0; border-left:1px solid var(--edge); padding:16px 20px; overflow:auto; }
.tabs { gap:3px; background:#0f1417; border-radius:9px; padding:3px; margin-bottom:12px; }
.tabs button { flex:1; }
#flight-project { flex:0 0 34px; }
.project { display:grid; gap:12px; padding-block:8px; }
.project label { display:grid; gap:6px; }
.project input,.project select,#flight-new { background:#263036; border:1px solid #38474b; padding:8px; border-radius:6px; min-width:0; width:100%; }
.from-view { margin-top:8px; padding-top:16px; border-top:1px solid var(--edge); }
.project [role=alert] { color:#ffc4ac; }
.tabs button[aria-pressed=true] { color:#f6f6f4; background:#303a40; }
.tabs button[aria-pressed=true] svg { color:var(--green); }
.row { justify-content:space-between; }
.tools button { height:30px; min-width:30px; }
.plan :deep(.map) { max-width: min(28vh,260px); margin-block:6px 8px; }
.plan small { display:block; font-size:11px; text-align:center; }
.plan strong small { display:inline; }
.fields { display:grid; gap:12px; padding-top:14px; }
.field { display:grid; grid-template-columns:auto minmax(44px,1fr) 60px; gap:10px; align-items:center; }
input { font:inherit; accent-color:var(--green); min-width:0; }
input[type=number] { background:#252e33; color:#edf3f3; border:1px solid #364247; width:60px; height:30px; border-radius:6px; padding-inline:6px; text-align:right; appearance:textfield; }
input[type=number]::-webkit-inner-spin-button { appearance:none; }
input[type=number]:disabled { opacity:.55; }
input[type=range] { appearance:none; background:none; width:100%; cursor:pointer; height:24px; }
input[type=range]::-webkit-slider-runnable-track { height:3px; border-radius:3px; background:#48585e; }
input[type=range]::-moz-range-track { height:3px; background:#48585e; }
input[type=range]::-webkit-slider-thumb { appearance:none; height:12px; width:12px; margin-top:-4.5px; border-radius:50%; background:var(--green); }
input[type=range]::-moz-range-thumb { height:12px; width:12px; border:0; background:var(--green); }
.smooth { margin-top:1px; padding-top:13px; border-top:1px solid var(--edge); }
.smooth input { height:17px; width:17px; cursor:pointer; }
.sky { display:grid; gap:18px; padding-top:10px; }
.sky label output { color:var(--green); }
.sky input { margin-top:6px; display:block; }
.presets button { flex:1; flex-direction:column; height:auto; font-size:11px; }
.presets button[aria-pressed=true] { color:var(--green); }
.presets span { width:100%; height:44px; border-radius:5px; background:linear-gradient(#4091dc,#c6efff); }
.presets button:nth-child(2) span { background:linear-gradient(#785077,#ff9a7f,#ffdb9a); }
.presets button:nth-child(3) span { background:linear-gradient(#727bf3,#f9bbbe,#ffe69e); }
.presets button[aria-pressed=true] span { box-shadow:0 0 0 2px var(--green); }
@media(max-width:780px) and (orientation:portrait) {
  .designer { grid-template-columns:minmax(0,1fr); grid-template-rows:50px 36% auto minmax(0,1fr); grid-template-areas:"bar" "stage" "track" "side"; }
  aside { padding:10px 14px 20px; border-top:1px solid var(--edge); border-left:0; }
  .bar { gap:4px; padding:0 7px; }
  .bar strong { display:none; }
  .bar .tools + .tools { margin-left:auto; }
  #flight-apply { padding-inline:9px; font-size:12px; }
  .track { padding:9px 12px 12px; }
  .transport { gap:6px; }
  .timeline { margin-top:2px; }
  .hint { bottom:10px; font-size:11px; }
  .hint span { display:none; }
  .inspector { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.2fr); gap:12px; }
  .plan small { font-size:10px; }
  .plan strong { font-size:12px; }
  .plan .tools button { min-width:22px; }
  .fields { padding:0; gap:6px; font-size:12px; }
  .field { grid-template-columns:1fr 54px; gap:0 6px; }
  .field input[type=range] { grid-column:1; grid-row:2; height:17px; }
  .field input[type=number] { grid-column:2; grid-row:1/3; }
  input[type=number] { width:54px; }
  .tabs { margin-bottom:8px; }
}
@media(max-height:560px) and (orientation:landscape) {
  .designer { grid-template-columns:minmax(0,1fr) 245px; grid-template-rows:46px minmax(0,1fr) auto; }
  .track { padding:6px 12px 10px; }
  .timeline { margin-top:0; }
  aside { padding:8px; }
}
</style>
