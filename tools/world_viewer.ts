/// <reference lib="dom" />
/** Standalone surface renderer. No game, world reader or editor code runs here. */
import { cameraOverride, type WorldScene } from "./world_scene";

import { samplePath } from "./world_path";
import { bytes, renderer, project } from "./world_renderer";

const canvas = document.querySelector("canvas")!;
const notice = document.querySelector<HTMLElement>("#status")!;
const byId = (id: string) => document.getElementById(id)!;
const rad = Math.PI / 180;
type Vec = [number, number, number];
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

const clockText=(seconds:number)=>Math.floor(seconds/60)+":"+String(Math.floor(seconds%60)).padStart(2,"0");

async function init() {
  const query=new URLSearchParams(location.search);
  const movie=query.get("render")==="1";
  const spherical=movie && query.get("projection")==="360";
  const manifest=new URL("./scene.json",location.href);
  for (const key of ["path","still"]) if (query.has(key)) manifest.searchParams.set(key,query.get(key)!);
  const response=await fetch(manifest);
  if (!response.ok) throw Error("scene");
  const scene: WorldScene=await response.json();
  const path=scene.path;
  const duration=path?.frames.at(-1)?.t ?? 0;
  if (movie && !path) throw Error("path");
  if (movie) document.body.classList.add("movie");
  function size() {
    const scale=Math.min(movie?1:devicePixelRatio,(movie?8192:4096)/Math.max(1,canvas.clientWidth,canvas.clientHeight));
    canvas.width=Math.max(1,Math.round(canvas.clientWidth*scale));
    canvas.height=Math.max(1,Math.round(canvas.clientHeight*scale));
  }
  size();
  const gl=canvas.getContext("webgl2",{alpha:false,antialias:!spherical,preserveDrawingBuffer:movie,powerPreference:"high-performance"});
  if (!gl) throw Error("WebGL 2");
  const [geometry,palette]=await Promise.all([
    bytes("./surface.gz",scene.quads*20),bytes("./palette.gz",scene.materials*1024),
  ]);
  const draw=renderer(gl,scene,new Uint16Array(geometry),new Uint8Array(palette),spherical);
  byId("heading").textContent=document.title=scene.title;
  byId("publisher").textContent=[scene.publisher,scene.contact].filter(Boolean).join(" · ");
  byId("source").textContent=scene.local ? "3D   /   TEXTURAS LOCALES" : (path?"3D   /   RECORRIDO":"3D   /   ESCENA");
  let index=0, yaw=0, pitch=0, fov=54, panX=0, panY=0, frame=0;
  const select=byId("view") as HTMLSelectElement;
  const zoom=byId("zoom") as HTMLInputElement;
  const point=(event:PointerEvent)=>[event.clientX,event.clientY] as const;
  const points=new Map<number,ReturnType<typeof point>>();
  const seek=byId("seek") as HTMLInputElement;
  const play=byId("play");
  const speed=byId("speed") as HTMLSelectElement;
  const settings=byId("settings"), tune=byId("tune"), feedback=byId("feedback");
  const loop=byId("loop") as HTMLInputElement;
  const credits=byId("credits") as HTMLDialogElement;
  let idle=0, flashed=0;
  function reveal() {
    document.body.classList.remove("quiet");
    clearTimeout(idle);
    idle=window.setTimeout(()=>{
      document.body.classList.add("hinted");
      if ((playing || !path) && settings.hidden && !credits.open &&
          !document.querySelector("button:focus-visible,select:focus-visible,input:focus-visible,nav:hover"))
        document.body.classList.add("quiet");
    },2600);
  }
  function adjust(open:boolean) {
    settings.hidden=!open;
    tune.setAttribute("aria-expanded",String(open));
    reveal();
  }
  let time=clamp(Number(query.get("t"))||0,0,duration);
  let playing=!!path && !movie && (query.get("playing")==="1" ||
    (!query.has("playing") && !matchMedia("(prefers-reduced-motion: reduce)").matches));
  let previous=0, lastMessage=-Infinity, rate=1, zoomFactor=1;
  if (path) {
    document.body.classList.add("flight");
    byId("transport").hidden=false;
    for(const id of ["seek","controls","rate","repeat"]) byId(id).hidden=false;
    seek.max=String(duration);
    byId("total").textContent=clockText(duration);
    canvas.setAttribute("aria-label","Recorrido 3D. Arrastra para mirar, usa la rueda para ampliar y pulsa Espacio para pausar.");
  } else {
    for (const view of scene.views) select.add(new Option(view.name,String(select.length)));
    select.parentElement!.hidden=scene.views.length<2;
  }

  function paint() {
    const w=canvas.width,h=canvas.height;
    const pose=path && samplePath(path,time);
    // Offsets affect the lens and orientation only. Never move the recorded eye.
    const y=(pose?.yaw??0)+yaw;
    const p=spherical ? 0 : clamp((pose?.pitch??0)+pitch,-90,90);
    if (pose) fov=clamp(pose.fov*zoomFactor,6,100);
    const {forward,axes,lx,ly}=project(y,p,fov,w,h);
    const view=scene.views[index];
    const eye:Vec=pose ? [pose.x,pose.y,pose.z] : view.target.map((v,i)=>v-forward[i]*view.distance) as Vec;
    draw(eye,axes,lx,ly,panX,panY,path?time/duration:.23,path?.sky);
    if (movie) return;
    zoom.value=String(fov);
    zoom.style.setProperty("--played",(Number(zoom.max)-fov)*100/(Number(zoom.max)-6)+"%");
    byId("magnification").textContent=(Math.tan(27*rad)/Math.tan(fov*rad/2)).toFixed(1)+"×";
    if (!path) {
      if (parent!==window) parent.postMessage({type:"world-view",index,yaw,pitch,fov,panX,panY},location.origin);
      return;
    }
    seek.value=String(time);
    seek.style.setProperty("--played",100*time/duration+"%");
    byId("elapsed").textContent=clockText(time);
    seek.setAttribute("aria-valuetext",clockText(time)+" de "+clockText(duration));
    const label=playing?"Pausar":time>=duration?"Repetir":"Reproducir";
    play.setAttribute("aria-label",label);
    play.title=label+" (Espacio)";
    play.classList.toggle("playing",playing);
    if (parent!==window && (!playing || performance.now()-lastMessage>200)) {
      parent.postMessage({type:"world-playback",t:time,playing},location.origin);
      lastMessage=performance.now();
    }
  }
  if (movie) {
    Object.assign(window,{livecamMovie:{duration,projection:spherical?"360":"flat",draw:(t:number)=>{
      time=clamp(t,0,duration);
      paint();
    }}});
    paint();
    notice.hidden=true;
    return;
  }

  function render(now:number) {
    frame=0;
    if (playing) {
      if (previous) time=Math.min(duration,time+Math.max(0,now-previous)*.001*rate);
      previous=now;
      if (time>=duration) {
        if (loop.checked) time=0;
        else { playing=false; reveal(); }
      }
    }
    paint();
    if (playing) schedule();
  }
  function schedule() {
    if (!frame) frame=requestAnimationFrame(render);
  }
  function toggle() {
    if (!path) return;
    if (!playing && time>=duration) time=0;
    playing=!playing;
    reveal();
    lastMessage=-Infinity;
    previous=0;
    schedule();
  }
  function scrub(t:number) {
    time=clamp(t,0,duration);
    previous=0;
    lastMessage=-Infinity;
    schedule();
  }
  function choose(n:number) {
    if (path) {
      yaw=pitch=panX=panY=0;
      zoomFactor=1;
      fov=samplePath(path,time).fov;
    } else {
      index=n;
      select.selectedIndex=n;
      ({yaw,pitch,fov,panX,panY}=scene.views[index]);
    }
    schedule();
  }
  function move(dx=0,dy=0,df=0) {
    yaw=(yaw+dx)%360;
    if (path) {
      const pose=samplePath(path,time);
      pitch=clamp(pitch+dy,-90-pose.pitch,90-pose.pitch);
      if (df) {
        fov=clamp(fov+df,6,100);
        zoomFactor=fov/pose.fov;
      }
    } else {
      pitch=clamp(pitch+dy,scene.views[index].minPitch,83);
      fov=clamp(fov+df,6,82);
    }
    schedule();
  }
  function zoomAt(x:number,y:number,factor:number) {
    const before=Math.tan(fov*rad/2);
    move(0,0,fov*(factor-1));
    if (settings.hidden) {
      feedback.hidden=false;
      feedback.textContent=(Math.tan(27*rad)/Math.tan(fov*rad/2)).toFixed(1)+"×";
      clearTimeout(flashed);
      flashed=window.setTimeout(()=>feedback.hidden=true,750);
    }
    const delta=(before-Math.tan(fov*rad/2))/Math.min(canvas.clientWidth,canvas.clientHeight);
    panX=clamp(panX+(2*x-canvas.clientWidth)*delta,-2,2);
    panY=clamp(panY+(canvas.clientHeight-2*y)*delta,-2,2);
  }
  let wasPlaying=false;
  tune.onclick=()=>adjust(settings.hidden);
  byId("about").onclick=()=>{
    adjust(false);
    wasPlaying=playing;
    if(playing) toggle();
    credits.showModal();
  };
  byId("dismiss").onclick=()=>credits.close();
  credits.onclose=()=>{if(wasPlaying) toggle(); reveal()};
  document.addEventListener("pointermove",e=>{if(e.pointerType==="mouse") reveal()});
  document.addEventListener("pointerdown",e=>{
    if(!settings.hidden && !settings.contains(e.target as Node) && !tune.contains(e.target as Node)) adjust(false);
    reveal();
  });
  document.addEventListener("focusin",reveal);
  document.addEventListener("keydown",reveal,true);
  reveal();
  play.onclick=toggle;
  seek.oninput=()=>scrub(seek.valueAsNumber);
  speed.onchange=()=>{rate=Number(speed.value);previous=0;};
  canvas.ondblclick=()=>choose(index);
  if (path) zoom.max="100";
  document.addEventListener("visibilitychange",()=>{previous=0;});
  select.onchange=()=>choose(select.selectedIndex);
  zoom.oninput=()=>move(0,0,zoom.valueAsNumber-fov);
  byId("plus").onclick=()=>move(0,0,-fov*.22);
  byId("minus").onclick=()=>move(0,0,fov*.28);
  byId("home").onclick=()=>choose(index);
  byId("full").hidden=!document.fullscreenEnabled;
  byId("full").onclick=()=>document.fullscreenElement?document.exitFullscreen():document.documentElement.requestFullscreen().catch(()=>byId("full").hidden=true);
  canvas.onpointerdown=e=>{
    if (e.button!==0) return;
    document.body.classList.add("hinted");
    canvas.focus({preventScroll:true});
    canvas.setPointerCapture(e.pointerId);
    points.set(e.pointerId,point(e));
  };
  canvas.onlostpointercapture=e=>{points.delete(e.pointerId)};
  canvas.onpointermove=e=>{
    const old=points.get(e.pointerId);
    if (!old) return;
    points.set(e.pointerId,point(e));
    if(points.size===2) {
      const other=[...points].find(([id])=>id!==e.pointerId)![1];
      const dist=Math.hypot(other[0]-e.clientX,other[1]-e.clientY);
      if(dist>3) zoomAt((e.clientX+other[0])/2,(e.clientY+other[1])/2,Math.hypot(other[0]-old[0],other[1]-old[1])/dist);
    } else if (e.shiftKey) {
      const scale=2*Math.tan(fov*rad/2)/Math.min(canvas.clientWidth,canvas.clientHeight);
      panX=clamp(panX+(old[0]-e.clientX)*scale,-2,2);
      panY=clamp(panY+(e.clientY-old[1])*scale,-2,2);
      schedule();
    } else {
      const speed=clamp(fov*.005,.065,.34);
      move((old[0]-e.clientX)*speed,(e.clientY-old[1])*speed);
    }
  };
  canvas.addEventListener("wheel",e=>{
    e.preventDefault();
    zoomAt(e.clientX,e.clientY,Math.exp(clamp(e.deltaY*(e.deltaMode ? .05 : .0018),-.32,.32)));
  },{passive:false});
  window.onkeydown=e=>{
    if (credits.open) return;
    if (e.key==="Escape" && !settings.hidden) {adjust(false); tune.focus(); return}
    if (e.key.toLowerCase()==="h" && !e.altKey && !e.ctrlKey && !e.metaKey) {
      adjust(false); canvas.focus(); document.body.classList.add("quiet"); return;
    }
    if(e.target===select||e.target===zoom||e.target===seek||e.target===speed||e.altKey||e.ctrlKey||e.metaKey) return;
    if (path && e.code==="Space" && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      if (!e.repeat) toggle();
      return;
    }
    if (path && e.shiftKey && (e.key==="ArrowLeft"||e.key==="ArrowRight")) {
      e.preventDefault();
      scrub(time+(e.key==="ArrowLeft"?-2:2));
      return;
    }
    switch(e.key) {
      case "Home": choose(index); break;
      case "ArrowLeft": move(-5); break;
      case "ArrowRight": move(5); break;
      case "ArrowUp": move(0,5); break;
      case "ArrowDown": move(0,-5); break;
      case "+": case "=": move(0,0,-fov*.15); break;
      case "-": move(0,0,fov*.18); break;
      default: return;
    }
    e.preventDefault();
  };
  canvas.addEventListener("webglcontextlost",()=>{notice.textContent="Se perdió la conexión con la GPU. Recarga la página."; notice.hidden=false;});
  new ResizeObserver(()=>{size();schedule()}).observe(canvas);
  const override=!path && cameraOverride(scene,query);
  choose(override?override.index:scene.initial);
  if(override) ({yaw,pitch,fov,panX,panY}=override.camera);
  schedule();
  notice.hidden=true;
  canvas.focus({preventScroll:true});
}

void init().catch(e=>{
  console.error(e);
  notice.textContent=e.message==="scene"?"El recorrido no está disponible. Vuelve a generarlo en Studio.":e.message==="WebGL 2"?"Activa WebGL 2 en tu navegador para explorar la escena.":"No se pudo cargar el modelo 3D.";
});
