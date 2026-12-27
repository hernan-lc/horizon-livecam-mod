<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { t } from "../i18n";
import { overworld, readMap, regionAt, regionKeys, type Region } from "../lib/worldCrop";
import { worldBase } from "../lib/worldView";
import Icon from "./ui/StudioIcon.vue";

const props=defineProps<{base:string}>();
const emit=defineEmits<{close:[]}>();
const directory=ref<HTMLInputElement>(), loose=ref<HTMLInputElement>(), canvas=ref<HTMLCanvasElement>();
const regions=shallowRef(new Map<string,Region>());
const region=ref(""), title=ref(""), status=ref(""), error=ref("");
const x=ref(0), y=ref(80), z=ref(0), radius=ref(64), height=ref(96), auto=ref(true);
const panX=ref(0),panZ=ref(0),span=ref(512),ready=ref(false);
const tiles=new Map<string,{image:HTMLCanvasElement; heights:Int16Array;region:Region;cx:number;cz:number;extent:number}>();
const uploaded=new Set<string>();
const upload=new AbortController();
let id="",observer:ResizeObserver|undefined,drag:{x:number;z:number;pan:boolean}|undefined;
const names=computed(()=>[...regions.value.values()].sort((a,b)=>b.file.lastModified-a.file.lastModified).map(r=>r.file.name));
const needed=computed(()=>regionKeys(x.value,z.value,radius.value));
const missing=computed(()=>needed.value.some(key=>!regions.value.has(key)));
const valid=computed(()=>ready.value && !status.value && !!title.value.trim() && needed.value.some(k=>regions.value.has(k)) &&
  Number.isInteger(y.value) && y.value>=-2048 && y.value<=2048 && Math.max(Math.abs(x.value),Math.abs(z.value))<=30000000);
const request=async(suffix:string,method="GET",data?:File|object)=>{
  const res=await fetch(props.base+"import"+suffix,{
    method,credentials:"omit",mode:"same-origin",redirect:"error",signal:upload.signal,
    ...(data instanceof File ? {body:data,headers:{"Content-Type":"application/octet-stream"}} :
      data ? {body:JSON.stringify(data),headers:{"Content-Type":"application/json"}} : {}),
  });
  if (!res.ok) throw Error((await res.json().catch(()=>null))?.error || t("crop.failed"));
  return res;
};
function cleanup() {
  if (id) void fetch(props.base+"import/"+id,{method:"DELETE",mode:"same-origin",credentials:"omit",keepalive:true,
    redirect:"error"}).catch(()=>{});
  id="";
}
async function send(r:Region) {
  if (uploaded.has(r.file.name)) return;
  if (r.file.size>120000000) throw Error(t("crop.large"));
  await request("/"+id+"/"+r.file.name,"POST",r.file);
  uploaded.add(r.file.name);
}
async function tile(r:Region) {
  const cached=tiles.get(r.file.name);
  if (cached) return cached;
  await send(r);
  const res=await request("/"+id+"/map?x="+r.x+"&z="+r.z);
  const data=readMap(await res.arrayBuffer());
  const image=document.createElement("canvas");
  image.width=image.height=512;
  image.getContext("2d")!.putImageData(new ImageData(data.pixels,512,512),0,0);
  const value={image,heights:data.heights,region:r,cx:r.x*512+data.x,cz:r.z*512+data.z,extent:data.extent};
  tiles.set(r.file.name,value);
  return value;
}
function ground() {
  const data=tiles.get(regionAt(x.value,z.value));
  if (!data) return;
  const h=data.heights[(z.value-data.region.z*512)*512+x.value-data.region.x*512];
  if (Number.isFinite(h) && h!==-32768) y.value=h+3;
}
async function run(action:()=>Promise<void>) {
  error.value="";
  try { await action(); }
  catch (e) { error.value=(e instanceof Error && e.message!=="No blocks") ? e.message : t("crop.failed"); }
  finally { status.value=""; }
}
async function choose(name:string) {
  region.value=name;
  const r=regions.value.get(name);
  if (!r) return;
  status.value=t("crop.mapping");
  const map=await tile(r);
  panX.value=x.value=map.cx; panZ.value=z.value=map.cz;
  span.value=Math.max(220,map.extent*1.1,radius.value*2.55);
  ready.value=true;
  if (auto.value) ground();
  paint();
}
async function pick(e:Event) {
  const input=e.target as HTMLInputElement;
  const files=Array.from(input.files??[]); input.value="";
  if (!files.length) return;
  const list=overworld(files);
  if (!list.size) {error.value=t("crop.invalid");return;}
  status.value=t("crop.mapping");
  ready.value=false;
  if (id) { await request("/"+id,"DELETE").catch(()=>{}); id=""; }
  tiles.clear();uploaded.clear();
  regions.value=list;
  const session=await (await request("","POST",{})).json();
  if (!/^[\w-]+$/.test(session.id)) throw Error(t("crop.failed"));
  id=session.id;
  title.value=t("crop.defaultTitle");
  await choose(names.value[0]);
}
async function build() {
  if (!valid.value) return;
  status.value=t("crop.building");
  for (const key of needed.value) {
    const r=regions.value.get(key);
    if (r) await send(r);
  }
  // A selected center can be in the neighboring region, outside the current tile.
  const center=regions.value.get(regionAt(x.value,z.value));
  if (center && auto.value && !tiles.has(center.file.name)) {
    await tile(center);
    ground();
  }
  const result=await (await request("/"+id+"/build","POST",{x:x.value,y:y.value,z:z.value,
    radius:radius.value,height:height.value,title:title.value.trim()})).json();
  const route=worldBase(result.base);
  if (!route) throw Error(t("crop.failed"));
  cleanup();
  location.assign(route+"studio/");
}
function metrics() {
  const c=canvas.value!;
  const w=c.clientWidth,h=c.clientHeight,s=Math.min(w,h)/span.value;
  return {w,h,s,ox:w/2-panX.value*s,oz:h/2-panZ.value*s};
}
function paint() {
  const c=canvas.value;
  if (!c || !ready.value) return;
  const {w,h,s,ox,oz}=metrics();
  const dpr=Math.min(2,devicePixelRatio);
  c.width=w*dpr;c.height=h*dpr;
  const ctx=c.getContext("2d")!;
  ctx.scale(dpr,dpr);ctx.imageSmoothingEnabled=false;
  ctx.fillStyle="#0f1619";ctx.fillRect(0,0,w,h);
  for (const {region:r,image} of tiles.values()) ctx.drawImage(image,ox+r.x*512*s,oz+r.z*512*s,512*s,512*s);
  ctx.strokeStyle="#e7fcff18";
  const step=(span.value>400?64:16)*s;
  if (!step) return;
  ctx.beginPath();
  for(let i=ox%step;i<w;i+=step){ctx.moveTo(i,0);ctx.lineTo(i,h);}
  for(let i=oz%step;i<h;i+=step){ctx.moveTo(0,i);ctx.lineTo(w,i);}
  ctx.stroke();
  if (![x.value,z.value,radius.value].every(Number.isFinite)) return;
  const a=ox+x.value*s,b=oz+z.value*s,r=radius.value*s;
  ctx.beginPath();ctx.rect(0,0,w,h);ctx.rect(a-r,b-r,r*2,r*2);
  ctx.fillStyle="#07111378";ctx.fill("evenodd");
  ctx.strokeStyle="#a9efd3";ctx.lineWidth=2;ctx.strokeRect(a-r,b-r,2*r,2*r);
  ctx.fillStyle="#effff8";
  for (const dx of [-r,r]) for (const dz of [-r,r]) ctx.fillRect(a+dx-3,b+dz-3,6,6);
  ctx.lineWidth=3;ctx.strokeStyle="#0b1b1c";ctx.beginPath();ctx.arc(a,b,5,0,2*Math.PI);ctx.stroke();ctx.fill();
}
function position(e:PointerEvent) {
  const bounds=canvas.value!.getBoundingClientRect(),{ox,oz,s}=metrics();
  return {x:(e.clientX-bounds.left-ox)/s,z:(e.clientY-bounds.top-oz)/s};
}
let resize=false;
function down(e:PointerEvent) {
  if (!ready.value || status.value || !e.isPrimary) return;
  canvas.value!.setPointerCapture(e.pointerId);
  const p=position(e);
  const {s}=metrics();
  resize=[Math.abs(p.x-x.value),Math.abs(p.z-z.value)].every(n=>Math.abs(n-radius.value)*s<12);
  drag={...p,pan:e.shiftKey || e.button!==0};
  move(e);
}
function move(e:PointerEvent) {
  if (!drag || !canvas.value?.hasPointerCapture(e.pointerId)) return;
  const p=position(e);
  if (drag.pan) {panX.value+=drag.x-p.x;panZ.value+=drag.z-p.z;}
  else if (resize) radius.value=Math.min(160,Math.max(4,Math.round(Math.max(Math.abs(p.x-x.value),Math.abs(p.z-z.value)))));
  else { x.value=Math.round(p.x); z.value=Math.round(p.z); }
}
function zoom(n:number) { span.value=Math.max(48,Math.min(1200,span.value*n)); }
function recenter() { if ([x.value,z.value].every(Number.isFinite)) {panX.value=x.value;panZ.value=z.value;} }
async function neighbors() {
  status.value=t("crop.mapping");
  for (const name of needed.value) {
    const r=regions.value.get(name);
    if (r && !tiles.has(name)) await tile(r);
  }
  if (auto.value) ground();
  paint();
}
const adjacent=computed(()=>!status.value && needed.value.some(k=>regions.value.has(k) && !tiles.has(k)));
watch([x,z,auto],()=>{if(auto.value) ground();});
watch([x,z,radius,span,panX,panZ,ready],paint,{flush:"post"});
onMounted(()=>{
  observer=new ResizeObserver(paint);observer.observe(canvas.value!);
});
onBeforeUnmount(()=>{observer?.disconnect();upload.abort();cleanup();});
</script>

<template>
  <section class="importer" @keydown.stop>
    <header>
      <button id="crop-close" :aria-label="t('flight.back')" @click="emit('close')"><Icon name="chevronLeft"/></button>
      <strong>{{ t("crop.open") }}</strong>
      <input ref="directory" id="crop-directory" type="file" webkitdirectory multiple hidden @change="run(()=>pick($event))">
      <input ref="loose" id="crop-files" type="file" multiple accept=".mca" hidden @change="run(()=>pick($event))">
      <button v-if="regions.size" class="alternate" :disabled="!!status" @click="directory?.click()"><Icon name="upload"/>{{ t("crop.change") }}</button>
    </header>
    <main>
      <canvas id="crop-map" ref="canvas" v-show="ready" :aria-label="t('crop.map')" @pointerdown="down"
        @pointermove="move" @lostpointercapture="drag=undefined" @contextmenu.prevent @wheel.prevent="zoom(Math.exp($event.deltaY*.001))"/>
      <div v-if="!regions.size" class="start">
        <svg viewBox="0 0 146 100" aria-hidden="true">
          <path fill="#296552" d="M8 51 73 18l65 33v12L73 96 8 63Z"/>
          <path fill="#40806a" d="M73 84v12L8 63V51Z"/>
          <path fill="#84c5a2" d="M8 51 73 18l65 33-65 33Z"/>
          <path fill="#75b1ce" d="m34 64 23-12 16-1 31-17 12 6-32 18-16 1-22 11Z"/>
          <path fill="#275142" d="m37 42 13-7 14 7v14l-14 7-13-7Z"/>
          <path fill="#448060" d="M37 42 50 49v14L37 56Z"/>
          <path fill="#aeefbc" d="m37 42 13-7 14 7-14 7Z"/>
          <path fill="#32604c" d="m65 12 20-10 20 10v26L85 48 65 38Z"/>
          <path fill="#599976" d="m65 12 20 10v26L65 38Z"/>
          <path fill="#bbf1c6" d="M65 12 85 2l20 10-20 10Z"/>
        </svg>
        <h2>{{ t("crop.heading") }}</h2>
        <p>{{ t("crop.intro") }}</p>
        <button id="crop-open" class="primary" :disabled="!!status" @click="directory?.click()"><Icon name="upload"/>{{ t("crop.folder") }}</button>
        <button class="alternate" id="crop-loose" :disabled="!!status" @click="loose?.click()">{{ t("crop.files") }}</button>
        <small>{{ t("crop.privacy") }}</small>
      </div>
      <div v-if="ready" class="zoom">
        <button :aria-label="t('crop.zoomIn')" @click="zoom(.72)"><Icon name="plus"/></button>
        <button :aria-label="t('crop.zoomOut')" @click="zoom(1.4)"><Icon name="minus"/></button>
        <button :aria-label="t('crop.center')" @click="recenter"><Icon name="center"/></button>
      </div>
      <span v-if="ready" class="north">↑ N</span>
      <p v-if="status" role="status">{{ status }}</p>
      <p v-if="error" role="alert">{{ error }}</p>
    </main>
    <aside v-if="regions.size" :inert="!!status">
      <h2>{{ t("crop.area") }}</h2>
      <label>{{ t("crop.region") }}
        <select id="crop-region" :value="region" :disabled="!!status" @change="run(()=>choose(($event.target as HTMLSelectElement).value))">
          <option v-for="name in names" :key="name" :value="name">{{ name }}</option>
        </select>
      </label>
      <small>{{ t("crop.gesture") }}</small>
      <div class="coords">
        <label>X<input id="crop-x" v-model.number="x" type="number" step="1" @change="recenter"></label>
        <label>Z<input id="crop-z" v-model.number="z" type="number" step="1" @change="recenter"></label>
        <label>Y<input id="crop-y" v-model.number="y" type="number" min="-2048" max="2048" step="1" :disabled="auto"></label>
      </div>
      <label class="row">{{ t("crop.auto") }}<input id="crop-auto" v-model="auto" type="checkbox"></label>
      <label><span class="row">{{ t("crop.width") }}<output>{{ radius*2 }} × {{ radius*2 }}</output></span>
        <input id="crop-radius" type="range" v-model.number="radius" min="4" max="160" step="1">
      </label>
      <label><span class="row">{{ t("crop.height") }}<output>{{ height }}</output></span>
        <input id="crop-height" type="range" v-model.number="height" min="8" max="192" step="2">
      </label>
      <small v-if="missing" class="warning">{{ t("crop.partial") }}</small>
      <button v-if="adjacent" id="crop-more" @click="run(neighbors)">{{ t("crop.more") }}</button>
      <label class="name">{{ t("flight.title") }}<input id="crop-title" v-model.trim="title" maxlength="128"></label>
      <button id="crop-build" class="primary" :disabled="!valid" @click="run(build)"><Icon name="camera"/>{{ t("crop.create") }}</button>
    </aside>
  </section>
</template>
<style scoped>
.importer { height:100%;display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-rows:56px minmax(0,1fr);background:#151b1e;color:#f6f5ef; }
header { display:flex;align-items:center;gap:9px;grid-column:1/-1;padding:0 15px;border-bottom:1px solid #30383c; }
header strong { margin-right:auto;font-size:15px;letter-spacing:-.02em; }
button { display:inline-flex;align-items:center;justify-content:center;min-height:36px;min-width:36px;gap:7px;cursor:pointer;border-radius:7px;font-weight:600; }
button:enabled:hover { background:#30393e; }
button:disabled { opacity:.45;cursor:default; }
button svg { width:17px;height:17px; }
.primary { background:var(--studio-accent);color:#102d26;min-height:40px;padding:0 18px; }
.primary:enabled:hover { background:#d1ffed; }
.alternate { color:#b7c5c9;padding-inline:9px; }
main { position:relative;min-width:0;min-height:0;overflow:auto;display:grid;place-items:center;background:#10171a; }
canvas { width:100%;height:100%;position:absolute;inset:0;cursor:crosshair;touch-action:none; }
canvas:active { cursor:grabbing; }
.start { padding:25px;display:grid;justify-items:center;max-width:428px;text-align:center; }
.start > svg { width:124px;margin-bottom:26px; }
.start h2 { font-size:clamp(23px,3vw,30px);font-weight:650;letter-spacing:-.035em; }
.start p { margin:10px auto 24px;color:#bec9cd;line-height:1.6;font-size:14px;text-wrap:balance; }
.start .alternate { margin:5px 0 18px; }
.start small { max-width:300px; }
.zoom,.north,main p[role] { position:absolute;display:flex;border-radius:8px;box-shadow:0 3px 18px #0002;background:#182328ed; }
.zoom { bottom:16px;right:16px;flex-direction:column; }
.north { left:16px;top:16px;padding:7px 10px;font-weight:650; }
main p[role] { bottom:14px;left:14px;max-width:min(80%,410px);padding:10px 14px;overflow-wrap:anywhere; }
main p[role=alert],.warning {color:#ffc4a1;}
aside { padding:20px 22px;overflow:auto;width:310px;display:flex;flex-direction:column;gap:16px;border-left:1px solid #30383c; }
aside h2 { font-weight:630;font-size:16px; }
label { display:grid;gap:6px;min-width:0; }
.row,.coords { display:flex;align-items:center;justify-content:space-between;gap:8px; }
.coords>label { flex:1; }
input, select { accent-color:var(--studio-accent);min-width:0;max-width:100%; }
input:not([type=range],[type=checkbox]),select { padding:8px 9px;border:1px solid #39474d;border-radius:7px;color:#f1f7f7;background:#232d31;width:100%;font-variant-numeric:tabular-nums; }
input[type=range] { width:100%; }
input[type=checkbox] { width:16px;height:16px; }
input:disabled {opacity:.55;}
output,#crop-more { color:var(--studio-accent); }
small { color:#a7b7bb;line-height:1.52;font-size:12px; }
.name { margin-top:auto;padding-top:10px; }
@media(max-width:760px) and (orientation:portrait) {
  .importer:has(aside) { grid-template-columns:1fr;grid-template-rows:48px 43% minmax(0,1fr); }
  aside { width:100%;padding:12px 16px 18px;gap:10px;border:0; }
  aside h2 {display:none;}
  #crop-build { position:sticky;bottom:0;box-shadow:0 0 0 7px #151b1e; }
  .zoom {flex-direction:row;bottom:8px;right:8px;}
  header {padding:0 8px;gap:4px;}
  .start {padding:16px;}
  .start p {margin-bottom:14px;}
}
@media(max-width:700px) and (orientation:landscape) { aside { width:248px; } }
</style>
