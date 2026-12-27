/// <reference lib="dom" />
/** Standalone surface renderer. No game, world reader or editor code runs here. */
import { cameraOverride, type WorldScene } from "./world_scene";

import { samplePath } from "./world_path";
import { setupAtmosphere, skyFragment, surfaceFragment } from "./world_atmosphere";

const canvas = document.querySelector("canvas")!;
const notice = document.querySelector<HTMLElement>("#status")!;
const byId = (id: string) => document.getElementById(id)!;
const rad = Math.PI / 180;
type Vec = [number, number, number];
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

async function bytes(path: string, expected: number) {
  const res = await fetch(path, { mode: "same-origin", credentials: "omit" });
  if (!res.ok || !res.body) throw Error(path);
  // Some static hosts set Content-Encoding on .gz files. Fetch has already
  // decompressed such responses. Accept either representation.
  const raw = await res.arrayBuffer();
  const data = raw.byteLength === expected ? raw :
    await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  if (data.byteLength !== expected) throw Error(path);
  return data;
}

const skyVertex = `#version 300 es
out vec2 screen;
void main() {
  screen=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);
  gl_Position=vec4(screen,1.,1.);
}`;
const surfaceVertex = `#version 300 es
precision highp float;
layout(location=0) in uvec3 lo;
layout(location=1) in uvec3 hi;
layout(location=2) in uvec4 info;
uniform vec3 eye;
uniform mat3 axes;
uniform vec2 lens;
uniform vec2 shift;
out vec3 tex;
out vec3 world;
out float light;
flat out vec3 faceNormal;
flat out int material;
void main() {
  vec3 a=vec3(lo)/16., b=vec3(hi)/16.;
  uint face=info.x;
  int axis=int(face/2u);
  faceNormal=vec3(0.);
  if(axis<3) faceNormal[axis]=(face&1u)==0u?1.:-1.;
  material=int(info.z&255u);
  vec2 st=vec2(gl_VertexID&1,gl_VertexID>>1);
  uint occlusion=info.z>>8u;
  if((occlusion&3u)+((occlusion>>6u)&3u)>((occlusion>>2u)&3u)+((occlusion>>4u)&3u)) st.x=1.-st.x;
  vec3 p;
  if(axis==0) p=mix(a,b,vec3(0.,st.y,st.x));
  else if(axis==1) p=mix(a,b,vec3(st.x,0.,st.y));
  else if(axis==2) p=mix(a,b,vec3(st,0.));
  else p=mix(a,b,vec3(st,face==6u?st.x:1.-st.x));
  vec2 uv=axis==0?p.zy:axis==1?p.xz:p.xy;
  if(axis!=1) uv.y=-uv.y;
  if(face==1u || face==4u) uv.x=-uv.x;
  if(axis==3) uv=vec2(st.x,1.-st.y);
  tex=vec3(uv,float(info.y));
  float ao=float((occlusion >> (2u*uint(st.x+2.*st.y)))&3u);
  light=(float(info.w)/255.)*(1.-.09*ao);
  world=p;
  vec3 pos=(p-eye)*axes;
  // Perspective with near and far planes at 0.08 and 768 local blocks.
  gl_Position=vec4((pos.xy-pos.z*shift)/lens,1.00020835*pos.z-.16001667,pos.z);
  if(material==0 && axis<3 && (eye[axis]-p[axis])*((face&1u)==0u?1.:-1.) < 0.)
    gl_Position=vec4(3.,3.,3.,1.);
}`;
function renderer(gl: WebGL2RenderingContext, scene: WorldScene, quads: Uint16Array, textures: Uint8Array, spherical: boolean) {
  function program(vertex: string, fragment: string) {
    const p=gl.createProgram()!;
    for (const [type, text] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]] as const) {
      const shader=gl.createShader(type)!;
      gl.shaderSource(shader,text);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader) ?? "shader");
      gl.attachShader(p,shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(p) ?? "link");
    return { p, phase:gl.getUniformLocation(p,"phase"), shift:gl.getUniformLocation(p,"shift"), axes:gl.getUniformLocation(p,"axes"), lens:gl.getUniformLocation(p,"lens") };
  }
  const sky = program(skyVertex,skyFragment);
  const world = program(surfaceVertex,surfaceFragment);
  setupAtmosphere(gl,sky.p,world.p);
  const eyeLoc=gl.getUniformLocation(world.p,"eye");
  gl.useProgram(world.p);
  gl.uniform2f(gl.getUniformLocation(world.p,"extent"), scene.size[0], scene.size[2]);
  if (scene.materials > gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS)) throw Error("atlas");
  const target = gl.TEXTURE_2D_ARRAY;
  gl.bindTexture(target,gl.createTexture());
  gl.texImage3D(target,0,gl.RGBA8,16,16,scene.materials,0,gl.RGBA,gl.UNSIGNED_BYTE,textures);
  gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
  gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,gl.NEAREST_MIPMAP_LINEAR);
  gl.generateMipmap(target);
  const opaque = scene.quads - scene.water;
  gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER,quads,gl.STATIC_DRAW);
  function bind(first: number) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    for (let i=0;i<3;i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribIPointer(i,i===2?4:3,gl.UNSIGNED_SHORT,20,first*20+i*6);
      gl.vertexAttribDivisor(i,1);
    }
    return vao;
  }
  const solidVAO=bind(0), waterVAO=scene.water?bind(opaque):null;
  gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
  function draw(eye:Vec, axes:number[], lx:number, ly:number, panX:number, panY:number, time:number) {
    function use({p,phase,shift,axes:location,lens}:typeof sky) {
      gl.useProgram(p);
      gl.uniform1f(phase,time);
      gl.uniformMatrix3fv(location,false,axes);
      gl.uniform2f(lens,lx,ly);
      gl.uniform2f(shift,panX,panY);
    }
    if (!spherical) gl.viewport(0,0,canvas.width,canvas.height);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    use(world);
    gl.uniform3fv(eyeLoc,eye);
    gl.bindVertexArray(solidVAO);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,opaque);
    gl.depthFunc(gl.LEQUAL);
    gl.bindVertexArray(null);
    use(sky);
    gl.drawArrays(gl.TRIANGLES,0,3);
    gl.depthFunc(gl.LESS);
    if (waterVAO) {
      use(world);
      gl.bindVertexArray(waterVAO);
      gl.enable(gl.BLEND);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,scene.water);
      gl.disable(gl.BLEND);
    }
  }
  if (!spherical) return draw;

  // Render six 90° faces at one animation time, then sample the cube by
  // longitude and latitude. These passes only run for a spherical movie.
  if (canvas.width!==canvas.height*2) throw Error("360 requires 2:1");
  const side=Math.ceil(canvas.width/Math.PI);
  const panorama=program(skyVertex,`#version 300 es
precision highp float;
uniform samplerCube globe;
in vec2 screen;
out vec4 color;
void main() {
  vec2 a=screen*vec2(3.14159265,1.57079633);
  color=texture(globe,vec3(sin(a.x)*cos(a.y),sin(a.y),cos(a.x)*cos(a.y)));
}`);
  const cube=gl.createTexture();
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_CUBE_MAP,cube);
  gl.texStorage2D(gl.TEXTURE_CUBE_MAP,1,gl.RGBA8,side,side);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
  gl.useProgram(panorama.p);
  gl.uniform1i(gl.getUniformLocation(panorama.p,"globe"),2);
  const depth=gl.createRenderbuffer();
  gl.bindRenderbuffer(gl.RENDERBUFFER,depth);
  gl.renderbufferStorage(gl.RENDERBUFFER,gl.DEPTH_COMPONENT24,side,side);
  const offscreen=gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER,offscreen);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.RENDERBUFFER,depth);
  // Right, up and forward basis of each OpenGL cube face in camera space.
  const faces=[[-3,-2,1],[3,-2,-1],[1,3,2],[1,-3,-2],[1,-2,3],[-1,-2,-3]];
  return (eye:Vec, axes:number[], _lx:number, _ly:number, _x:number, _y:number, time:number)=>{
    gl.viewport(0,0,side,side);
    gl.bindFramebuffer(gl.FRAMEBUFFER,offscreen);
    for (let i=0;i<6;i++) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_CUBE_MAP_POSITIVE_X+i,cube,0);
      const basis=faces[i].flatMap(j=>[0,1,2].map(k=>Math.sign(j)*axes[(Math.abs(j)-1)*3+k]));
      draw(eye,basis,1,1,0,0,time);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    gl.viewport(0,0,canvas.width,canvas.height);
    gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(null);
    gl.useProgram(panorama.p);
    gl.drawArrays(gl.TRIANGLES,0,3);
  };
}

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
  let time=clamp(Number(query.get("t"))||0,0,duration);
  let playing=!!path && !movie && (query.get("playing")==="1" ||
    (!query.has("playing") && !matchMedia("(prefers-reduced-motion: reduce)").matches));
  let previous=0, lastMessage=-Infinity, rate=1, zoomFactor=1;
  if (path) {
    document.body.classList.add("flight");
    byId("transport").hidden=false;
    byId("hint").textContent="Arrastra para mirar · Rueda para acercar · Espacio para pausar";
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
    const y=((pose?.yaw??0)+yaw)*rad;
    const p=spherical ? 0 : clamp((pose?.pitch??0)+pitch,-90,90)*rad;
    const sy=Math.sin(y), cy=Math.cos(y), sp=Math.sin(p), cp=Math.cos(p);
    const forward=[-sy*cp,-sp,cy*cp];
    const view=scene.views[index];
    const eye:Vec=pose ? [pose.x,pose.y,pose.z] : view.target.map((v,i)=>v-forward[i]*view.distance) as Vec;
    if (pose) fov=clamp(pose.fov*zoomFactor,6,100);
    const scale=Math.tan(fov*rad/2)/Math.min(w,h);
    draw(eye,[-cy,0,-sy, -sy*sp,cp,cy*sp, ...forward],w*scale,h*scale,panX,panY,path?time/duration:.23);
    if (movie) return;
    zoom.value=String(fov);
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
      if (time>=duration) playing=false;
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
    const delta=(before-Math.tan(fov*rad/2))/Math.min(canvas.clientWidth,canvas.clientHeight);
    panX=clamp(panX+(2*x-canvas.clientWidth)*delta,-2,2);
    panY=clamp(panY+(canvas.clientHeight-2*y)*delta,-2,2);
  }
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
