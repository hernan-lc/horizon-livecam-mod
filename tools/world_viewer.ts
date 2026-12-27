/// <reference lib="dom" />
/** Standalone surface renderer. No game, world reader or editor code runs here. */
import { cameraOverride, type WorldScene } from "./world_scene";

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
const skyFragment = `#version 300 es
precision highp float;
in vec2 screen;
uniform mat3 axes;
uniform vec2 lens;
uniform vec2 shift;
out vec4 color;
float hash(vec2 p) {
  vec3 a=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973));
  a+=dot(a,a.yzx+33.33);
  return fract((a.x+a.y)*a.z);
}
void main() {
  vec3 d=normalize(axes*vec3(screen*lens+shift,1.));
  float sky=smoothstep(0.,.58,d.y);
  vec3 rgb=mix(vec3(.785,.883,.99),vec3(.28,.57,.95),sqrt(sky));
  vec3 sun=normalize(vec3(-.52,.65,.55));
  float glare=max(0.,dot(sun,d));
  rgb+=vec3(.4,.29,.14)*pow(glare,25.);
  if(d.y>.05) {
    vec2 p=floor(12.*d.xz/d.y);
    float a=hash(floor(p/vec2(6.,3.)));
    float b=hash(floor((p+2.)/vec2(4.,2.)));
    float cloud=step(1.46,a+b);
    rgb=mix(rgb,vec3(1.,.99,.97),.66*cloud*smoothstep(.06,.22,d.y));
  }
  color=vec4(rgb,1.);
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
flat out int material;
void main() {
  vec3 a=vec3(lo)/16., b=vec3(hi)/16.;
  uint face=info.x;
  int axis=int(face/2u);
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
const surfaceFragment = `#version 300 es
precision highp float;
uniform highp sampler2DArray atlas;
uniform vec3 eye;
uniform vec2 extent;
in vec3 tex;
in vec3 world;
in float light;
flat in int material;
out vec4 color;
void main(){
  vec4 px=texture(atlas,tex);
  if(material!=2 && px.a<.44) discard;
  vec3 rgb=px.rgb*mix(vec3(.25,.28,.36),vec3(1.09,1.055,.99),light);
  float dist=distance(eye,world);
  vec2 edge=abs(world.xz/extent*2.-1.);
  float haze=max(.74*smoothstep(22.,max(55.,min(extent.x,extent.y)*.59),dist),
                 smoothstep(.71,.99,max(edge.x,edge.y)));
  if(material==2) {
    float fresnel=pow(1.-abs((world.y-eye.y)/max(.1,dist)),4.);
    rgb=mix(rgb,vec3(.57,.82,.99),.15+.42*fresnel);
  }
  color=vec4(mix(rgb,vec3(.785,.883,.99),haze),material==2?px.a:1.);
}`;

function renderer(gl: WebGL2RenderingContext, scene: WorldScene, quads: Uint16Array, textures: Uint8Array) {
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
    return { p, shift:gl.getUniformLocation(p,"shift"), axes:gl.getUniformLocation(p,"axes"), lens:gl.getUniformLocation(p,"lens") };
  }
  const sky = program(skyVertex,skyFragment);
  const world = program(surfaceVertex,surfaceFragment);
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
  return (eye:Vec, axes:number[], lx:number, ly:number, panX:number, panY:number) => {
    function use({p,shift,axes:location,lens}:typeof sky) {
      gl.useProgram(p);
      gl.uniformMatrix3fv(location,false,axes);
      gl.uniform2f(lens,lx,ly);
      gl.uniform2f(shift,panX,panY);
    }
    gl.viewport(0,0,canvas.width,canvas.height);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(null);
    use(sky);
    gl.drawArrays(gl.TRIANGLES,0,3);
    gl.enable(gl.DEPTH_TEST);
    use(world);
    gl.uniform3fv(eyeLoc,eye);
    gl.bindVertexArray(solidVAO);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,opaque);
    if (waterVAO) {
      gl.bindVertexArray(waterVAO);
      gl.enable(gl.BLEND);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,scene.water);
      gl.disable(gl.BLEND);
    }
  };
}

async function init() {
  const response = await fetch("./scene.json");
  if (!response.ok) throw Error("scene");
  const scene: WorldScene = await response.json();
  const gl=canvas.getContext("webgl2",{alpha:false,antialias:true,powerPreference:"high-performance"});
  if (!gl) throw Error("WebGL 2");
  const [geometry,palette] = await Promise.all([
    bytes("./surface.gz",scene.quads*20), bytes("./palette.gz",scene.materials*1024),
  ]);
  const draw=renderer(gl,scene,new Uint16Array(geometry),new Uint8Array(palette));
  byId("heading").textContent=document.title=scene.title;
  byId("publisher").textContent=[scene.publisher,scene.contact].filter(Boolean).join(" · ");
  byId("source").textContent=scene.local ? "3D   /   TEXTURAS LOCALES" : "3D   /   ESCENA";
  let index=0, yaw=0, pitch=0, fov=0, panX=0, panY=0, frame=0;
  const select=byId("view") as HTMLSelectElement;
  const zoom=byId("zoom") as HTMLInputElement;
  const point=(event: PointerEvent) => [event.clientX,event.clientY] as const;
  const points=new Map<number,ReturnType<typeof point>>();
  for (const view of scene.views) select.add(new Option(view.name,String(select.length)));
  select.parentElement!.hidden=scene.views.length<2;
  function render() {
    frame=0;
    const w=canvas.width,h=canvas.height;
    const { target, distance }=scene.views[index];
    const sy=Math.sin(yaw*rad), cy=Math.cos(yaw*rad), sp=Math.sin(pitch*rad), cp=Math.cos(pitch*rad);
    const forward=[-sy*cp,-sp,cy*cp];
    const eye=target.map((v,i)=>v-forward[i]*distance) as Vec;
    const scale=Math.tan(fov*rad/2)/Math.min(w,h);
    draw(eye,[-cy,0,-sy, -sy*sp,cp,cy*sp, ...forward],w*scale,h*scale,panX,panY);
    zoom.value=String(fov);
    byId("magnification").textContent=(Math.tan(27*rad)/Math.tan(fov*rad/2)).toFixed(1)+"×";
    if (parent!==window) parent.postMessage({type:"world-view",index,yaw,pitch,fov,panX,panY},location.origin);
  }
  const schedule=()=>{if(!frame) frame=requestAnimationFrame(render)};
  function choose(n:number) {
    index=n;
    select.selectedIndex=n;
    ({yaw,pitch,fov,panX,panY}=scene.views[index]);
    schedule();
  }
  function resize() {
    const scale=Math.min(devicePixelRatio,4096/Math.max(1,canvas.clientWidth,canvas.clientHeight));
    canvas.width=Math.max(1,Math.round(canvas.clientWidth*scale));
    canvas.height=Math.max(1,Math.round(canvas.clientHeight*scale));
    schedule();
  }
  function move(dx=0,dy=0,df=0) {
    yaw=(yaw+dx)%360;
    pitch=clamp(pitch+dy,scene.views[index].minPitch,83);
    fov=clamp(fov+df,6,82);
    schedule();
  }
  function zoomAt(x:number,y:number,factor:number) {
    const before=Math.tan(fov*rad/2);
    move(0,0,fov*(factor-1));
    const delta=(before-Math.tan(fov*rad/2))/Math.min(canvas.clientWidth,canvas.clientHeight);
    panX=clamp(panX+(2*x-canvas.clientWidth)*delta,-2,2);
    panY=clamp(panY+(canvas.clientHeight-2*y)*delta,-2,2);
  }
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
    if(e.target===select||e.target===zoom||e.altKey||e.ctrlKey||e.metaKey) return;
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
  new ResizeObserver(resize).observe(canvas);
  const override=cameraOverride(scene,new URLSearchParams(location.search));
  choose(override?.index ?? scene.initial);
  if(override) ({yaw,pitch,fov,panX,panY}=override.camera);
  resize();
  notice.hidden=true;
  canvas.focus({preventScroll:true});
}

void init().catch(e=>{
  console.error(e);
  notice.textContent=e.message==="WebGL 2"?"Activa WebGL 2 en tu navegador para explorar la escena.":"No se pudo cargar el modelo 3D.";
});
