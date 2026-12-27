import { relativePath, samplePath, type CameraPath, type Pose } from "../../../tools/world_path";
import type { Point, View } from "../../../tools/world_scene";
import { project } from "../../../tools/world_renderer";

export const clamp = (n:number, low:number, high:number) => Math.max(low,Math.min(n,high));
export const round = (n:number) => Math.round(n * 100) / 100;
export const wrap = (n:number) => (n % 360 + 540) % 360 - 180;

export function loadFlight(input:unknown, [sx,sy,sz]:Point) {
  const result = relativePath(input, {x:0,y:0,z:0,sx,sy,sz});
  return {...result, sky:result.sky ?? {start:0,end:1,wind:1}};
}
export type Flight = ReturnType<typeof loadFlight>;

/** A view in orbit mode is defined by its target, but a flight uses eye positions. */
export function newFlight(view:View, size:Point) {
  const frames = [0, 30].map((delta,i) => {
    const yaw = view.yaw + delta;
    const {forward} = project(yaw,view.pitch,view.fov,1,1);
    const [x,y,z] = view.target.map((v,j) => clamp(v-forward[j]*view.distance,0,size[j]-.01));
    return {x,y,z,yaw,pitch:view.pitch,fov:view.fov,t:i*10};
  });
  return loadFlight({frames,smooth:true},size);
}

export function closestKey(frames:Pose[], time:number) {
  let start = 0, next = frames.length-1;
  while (start<next) {
    const middle = (start+next)>>1;
    if (frames[middle].t<time) start=middle+1;
    else next=middle;
  }
  return next && time-frames[next-1].t < frames[next].t-time ? next-1 : next;
}

/** Bound DOM elements on dense recordings. Scrubbing and export still use every pose. */
export function keyMarkers(length:number, index:number) {
  const step = Math.max(1,Math.ceil(length/160));
  const visible = new Set<number>();
  for (let i=0;i<length;i+=step) visible.add(i);
  if (length) visible.add(length-1).add(index);
  return [...visible].sort((a,b)=>a-b);
}

// Auto-key at a scrubbed position. Explicit add on a key splits the next
// interval, or extends the end with a hold that can be repositioned on the map.
export function addKey(path:CameraPath, time:number, explicit:boolean) {
  const frames = path.frames;
  if (!Number.isFinite(time)) return 0;
  time = clamp(time,0,frames.at(-1)!.t);
  const i = closestKey(frames,time);
  let at = time;
  if (Math.abs(time-frames[i].t)<.0001) {
    if (!explicit) return i;
    at = frames[i+1] ? (frames[i].t+frames[i+1].t)/2 : Math.min(600,frames[i].t+3);
  }
  if (at===frames[i].t || frames.length>=18001) return i;
  const index = frames.findIndex(p => p.t>at);
  const j = index<0 ? frames.length : index;
  frames.splice(j,0,{...samplePath(path,at),t:at});
  return j;
}

export function removeKey(frames:Pose[],i:number) {
  if (frames.length>2) {
    frames.splice(i,1);
    frames[0].t = 0;
  }
  return Math.min(i,frames.length-1);
}

export function retime(frames:Pose[],i:number,seconds:number) {
  if (!i || !Number.isFinite(seconds)) return;
  const low = frames[i-1].t + .01;
  const high = frames[i+1] ? frames[i+1].t - .01 : 600;
  if (high>=low) frames[i].t = clamp(seconds,low,high);
}
export function scaleDuration(frames:Pose[],seconds:number) {
  if (!Number.isFinite(seconds)) return;
  const duration = clamp(seconds, .1, 600);
  const old = frames[frames.length-1].t;
  for (const frame of frames) frame.t = frame.t/old * duration;
}

// Keep the short arc on both sides when an angle changes near the seam.
export function alignYaw(frames:Pose[]) {
  let yaw = 0;
  for (const frame of frames) {
    yaw += wrap(frame.yaw-yaw);
    frame.yaw = yaw;
  }
}
