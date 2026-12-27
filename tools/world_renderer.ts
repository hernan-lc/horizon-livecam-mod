/// <reference lib="dom" />
/** Shared between the interactive viewer, visual editor and offline movie. */
import type { WorldScene } from "./world_scene";
import type { Atmosphere } from "./world_path";
import { setupAtmosphere, skyFragment, sunDirection, surfaceFragment } from "./world_atmosphere";

type Vec = [number, number, number];

/** A camera-independent projection onto the light's right, up and depth axes.
 * Bound all eight corners of the scene, including a border for filtered taps.
 * The result maps directly to texture coordinates in [0,1]. */
export function shadowCamera(size: Vec, sun: Vec, width: number, height: number) {
  const [x,y,z] = sun;
  const h = Math.hypot(x,z);
  const axes = [[z/h,0,-x/h],[-x*y/h,h,-z*y/h],[-x,-y,-z]];
  const span = axes.map(row=>row.reduce((sum,c,i)=>sum+Math.abs(c)*size[i],2));
  const matrix = new Float32Array(16);
  matrix[15]=1;
  for (let row=0;row<3;row++) {
    matrix[12+row]=.5;
    for (let i=0;i<3;i++) {
      const c=axes[row][i]/span[row];
      matrix[i*4+row]=c;
      matrix[12+row]-=.5*size[i]*c;
    }
  }
  // Maximum height change across the PCF footprint along each voxel axis.
  const bias = size.map((_,i)=>.002+1.5*(Math.abs(axes[0][i])*span[0]/width+
                                        Math.abs(axes[1][i])*span[1]/height));
  return { matrix, bias };
}

export async function bytes(path: string, expected: number) {
  const res = await fetch(path, { mode: "same-origin", credentials: "omit" });
  if (!res.ok || !res.body) throw Error(path);
  // Static hosts may set Content-Encoding, in which case Fetch already
  // decoded the bytes. Small meshes can have identical sizes before and
  // after compression. Check the gzip header and little-endian ISIZE too.
  const raw = await res.arrayBuffer();
  const view = new DataView(raw);
  const gzip = raw.byteLength >= 18 && view.getUint16(0) === 0x1f8b && view.getUint8(2) === 8 &&
    view.getUint32(raw.byteLength - 4, true) === expected;
  const data = gzip
    ? await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer()
    : raw;
  if (data.byteLength !== expected) throw Error(path);
  return data;
}

const skyVertex = `#version 300 es
out vec2 screen;
void main() {
  screen=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);
  gl_Position=vec4(screen,1.,1.);
}`;
// Both passes use exactly the same vertex order, crossed foliage and atlas UVs.
const quadVertex = `#version 300 es
precision highp float;
layout(location=0) in uvec3 lo;
layout(location=1) in uvec3 hi;
layout(location=2) in uvec4 info;
out vec3 tex;
vec2 st;
vec3 quad() {
  vec3 a=vec3(lo)/16., b=vec3(hi)/16.;
  uint face=info.x;
  int axis=int(face/2u);
  st=vec2(gl_VertexID&1,gl_VertexID>>1);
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
  return p;
}`;
const casterVertex = quadVertex+`
uniform mat4 lightSpace;
uniform vec3 sun;
void main() {
  vec3 p=quad();
  uint face=info.x;
  gl_Position=vec4(2.*(lightSpace*vec4(p,1.)).xyz-1.,1.);
  if ((info.z&255u)==0u && face<6u && sun[int(face/2u)]*((face&1u)==0u?1.:-1.)<=0.)
    gl_Position=vec4(3.,3.,3.,1.);
}`;
const casterFragment = `#version 300 es
precision highp float;
uniform highp sampler2DArray atlas;
in vec3 tex;
void main() {
  if (textureLod(atlas,tex,0.).a<.44) discard;
}`;
const surfaceVertex = quadVertex+`
uniform vec3 eye;
uniform mat3 axes;
uniform vec2 lens;
uniform vec2 shift;
out vec3 world;
out float light;
flat out vec3 faceNormal;
flat out int material;
void main() {
  vec3 p=quad();
  uint face=info.x;
  int axis=int(face/2u);
  faceNormal=vec3(0.);
  if(axis<3) faceNormal[axis]=(face&1u)==0u?1.:-1.;
  else faceNormal=vec3(.70710678,0.,face==6u?-.70710678:.70710678);
  material=int(info.z&255u);
  uint occlusion=info.z>>8u;
  float ao=float((occlusion >> (2u*uint(st.x+2.*st.y)))&3u);
  light=(float(info.w)/255.)*(1.-.09*ao);
  world=p;
  vec3 pos=(p-eye)*axes;
  // Perspective with near and far planes at 0.08 and 768 local blocks.
  gl_Position=vec4((pos.xy-pos.z*shift)/lens,1.00020835*pos.z-.16001667,pos.z);
  if(material==0 && axis<3 && (eye[axis]-p[axis])*((face&1u)==0u?1.:-1.) < 0.)
    gl_Position=vec4(3.,3.,3.,1.);
}`;
export function renderer(gl: WebGL2RenderingContext, scene: WorldScene, quads: Uint16Array, textures: Uint8Array, spherical: boolean) {
  const canvas=gl.canvas;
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
    const uniform = (name:string)=>gl.getUniformLocation(p,name);
    return { p, cloudTime:uniform("cloudTime"), phase:uniform("phase"), shift:uniform("shift"),
      axes:uniform("axes"), lens:uniform("lens"), sun:uniform("sun"), lightSpace:uniform("lightSpace") };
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

  // Texture units: 0 materials, 1 weather, 2 panoramic cube, 3 sun depth.
  // Aim for a texel per texture pixel, with a smaller allocation on touch devices.
  const caster=program(casterVertex,casterFragment);
  const diagonal=Math.hypot(scene.size[0],scene.size[2]);
  const mobile=globalThis.matchMedia?.("(pointer: coarse)").matches;
  const limit=gl.getParameter(gl.MAX_TEXTURE_SIZE);
  const width=Math.min(limit,mobile?1792:3584,Math.ceil((diagonal+2)*16));
  const height=Math.min(limit,mobile?1280:2560,Math.ceil((scene.size[1]+diagonal*.58+2)*16));
  const shadow=gl.createFramebuffer();
  const map=gl.createTexture();
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D,map);
  gl.texStorage2D(gl.TEXTURE_2D,1,gl.DEPTH_COMPONENT24,width,height);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_COMPARE_MODE,gl.COMPARE_REF_TO_TEXTURE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_COMPARE_FUNC,gl.LEQUAL);
  gl.bindFramebuffer(gl.FRAMEBUFFER,shadow);
  gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.TEXTURE_2D,map,0);
  gl.drawBuffers([gl.NONE]);
  gl.readBuffer(gl.NONE);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE) throw Error("shadow map");
  gl.bindFramebuffer(gl.FRAMEBUFFER,null);
  gl.uniform1i(gl.getUniformLocation(world.p,"shadowMap"),3);
  const bias=gl.getUniformLocation(world.p,"normalBias");
  let phase=NaN;
  // A still sun allows orbit, zoom and wind changes to reuse the depth map.
  // A spherical frame also shares this pass between its six camera directions.
  function illuminate(time:number, skyState?:Atmosphere) {
    const next=skyState ? skyState.start+(skyState.end-skyState.start)*time : time;
    if (next===phase) return;
    phase=next;
    const sun=sunDirection(phase);
    const light=shadowCamera(scene.size,sun,width,height);
    gl.useProgram(sky.p);
    gl.uniform3fv(sky.sun,sun);
    gl.useProgram(world.p);
    gl.uniform3fv(world.sun,sun);
    gl.uniformMatrix4fv(world.lightSpace,false,light.matrix);
    gl.uniform3fv(bias,light.bias);
    gl.bindFramebuffer(gl.FRAMEBUFFER,shadow);
    gl.viewport(0,0,width,height);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.useProgram(caster.p);
    gl.uniform3fv(caster.sun,sun);
    gl.uniformMatrix4fv(caster.lightSpace,false,light.matrix);
    gl.bindVertexArray(solidVAO);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,opaque);
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
  }
  function draw(eye:Vec, axes:number[], lx:number, ly:number, panX:number, panY:number, time:number, skyState?:Atmosphere) {
    function use({p,phase:clock,cloudTime,shift,axes:location,lens}:typeof sky) {
      gl.useProgram(p);
      gl.uniform1f(clock,phase);
      gl.uniform1f(cloudTime,time*(skyState?.wind??1));
      gl.uniformMatrix3fv(location,false,axes);
      gl.uniform2f(lens,lx,ly);
      gl.uniform2f(shift,panX,panY);
    }
    if (!spherical) {
      illuminate(time,skyState);
      gl.viewport(0,0,canvas.width,canvas.height);
    }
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
  return (eye:Vec, axes:number[], _lx:number, _ly:number, _x:number, _y:number, time:number,skyState?:Atmosphere)=>{
    illuminate(time,skyState);
    gl.viewport(0,0,side,side);
    gl.bindFramebuffer(gl.FRAMEBUFFER,offscreen);
    for (let i=0;i<6;i++) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_CUBE_MAP_POSITIVE_X+i,cube,0);
      const basis=faces[i].flatMap(j=>[0,1,2].map(k=>Math.sign(j)*axes[(Math.abs(j)-1)*3+k]));
      draw(eye,basis,1,1,0,0,time,skyState);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    gl.viewport(0,0,canvas.width,canvas.height);
    gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(null);
    gl.useProgram(panorama.p);
    gl.drawArrays(gl.TRIANGLES,0,3);
  };
}

/** Use the same camera axes and lens for authoring, playback and video. */
export function project(yaw:number,pitch:number,fov:number,w:number,h:number) {
  const rad=Math.PI/180;
  const sy=Math.sin(yaw*rad), cy=Math.cos(yaw*rad), sp=Math.sin(pitch*rad), cp=Math.cos(pitch*rad);
  const forward=[-sy*cp,-sp,cy*cp];
  const scale=Math.tan(fov*rad/2)/Math.min(w,h);
  return {forward, axes:[-cy,0,-sy, -sy*sp,cp,cy*sp, ...forward],lx:w*scale,ly:h*scale};
}
