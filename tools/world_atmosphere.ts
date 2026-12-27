/// <reference lib="dom" />

/** Sun path shared by the sky, the light's orthographic camera and all materials. */
export function sunDirection(phase: number): [number,number,number] {
  const t = Math.max(0, Math.min(1, (phase-.205)/.795));
  const z = -2 + 2.723*t*t*(3-2*t);
  const y = .69 - .614*phase;
  const horizontal = 1 / Math.hypot(1, y);
  const x = horizontal / Math.hypot(1, z);
  return [x, y*horizontal, z*x];
}

/**
 * Two periodic fields drive voxel heights, the shadows cast by the clouds
 * and water ripples. Build once and sample the field on a coarse grid.
 * Fixed seed and timeline phase make offline frame rendering and seeks agree.
 */
function weatherMap(side: number) {
  const data = new Uint8Array(side * side * 2);
  const field = new Float32Array(side * side);
  let seed = 76119;
  for (let channel = 0; channel < 2; channel++) {
    field.fill(0);
    let total = 0;
    for (let n = 4, amplitude = 1; n <= 128; n *= 2, amplitude *= .55) {
      const grid = new Float32Array(n * n);
      for (let i = 0; i < grid.length; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        grid[i] = seed / 4294967296;
      }
      const s = n / side;
      const smooth = (x: number) => x * x * (3 - 2 * x);
      for (let y = 0; y < side; ++y) {
        const row = Math.floor(y * s);
        const y0 = row * n, y1 = (row + 1) % n * n;
        const v = smooth(y * s - row);
        for (let x = 0; x < side; ++x) {
          const x0 = Math.floor(x * s), x1 = (x0 + 1) % n;
          const u = smooth(x * s - x0);
          const a = grid[y0+x0] * (1-u) + grid[y0+x1] * u;
          const b = grid[y1+x0] * (1-u) + grid[y1+x1] * u;
          field[y*side+x] += (a * (1-v) + b * v) * amplitude;
        }
      }
      total += amplitude;
    }
    for (let i = 0; i < field.length; i++)
      data[i*2+channel] = Math.round(field[i] * 255 / total);
  }
  return data;
}

export function setupAtmosphere(gl: WebGL2RenderingContext, sky: WebGLProgram, surface: WebGLProgram) {
  const side = 256;
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RG8,side,side,0,gl.RG,gl.UNSIGNED_BYTE,weatherMap(side));
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
  gl.generateMipmap(gl.TEXTURE_2D);
  for (const p of [sky, surface]) {
    gl.useProgram(p);
    gl.uniform1i(gl.getUniformLocation(p,"weather"),1);
  }
  gl.activeTexture(gl.TEXTURE0);
}

const atmosphere = `
uniform float phase;
uniform float cloudTime;
uniform sampler2D weather;
uniform vec3 sun;
vec2 wind() { return vec2(7.,14.)+vec2(19.5,-5.)*cloudTime; }
const float grid=36.;
const float height=5.6;
float goldenHour() { return smoothstep(.08,.95,phase); }
vec3 horizon(float warm, float mu) {
  float lit=smoothstep(-.65,.96,mu);
  return mix(vec3(.78,.898,1.),mix(vec3(.855,.545,.74),vec3(1.,.589,.354),lit),warm);
}
vec3 sunColor(float warm) { return mix(vec3(1.,.97,.87),vec3(1.,.564,.31),warm); }
vec3 clearSky(float y,float mu,float warm) {
  float below=smoothstep(0.,.27,-y);
  y=max(0.,y);
  vec3 zenith=mix(vec3(.047,.302,.672),vec3(.12,.148,.445),warm);
  float up=clamp(1.235*y/(.24+y),0.,1.);
  vec3 rgb=mix(horizon(warm,mu),zenith,up);
  float band=4.*up*(1.-up);
  rgb+=band*mix(vec3(.005,.065,.1),vec3(.135,-.008,.028),warm);
  float radius=max(0.,1.-mu);
  rgb+=sunColor(warm)*(.32/(1.+22.*radius)+.32/(1.+244.*radius));
  return mix(rgb,rgb*vec3(.72,.81,.9),below);
}

// A deck is a two-dimensional grid of voxel columns. Walk the horizontal
// grid in ray order, then intersect each occupied column's vertical interval.
// The layers scroll independently but never rotate with the camera.
float cellWeather(vec2 cell, bool high) {
  vec2 w=textureLod(weather,(cell+.5)/grid,0.).rg;
  return high?w.g:w.r;
}

vec4 cloudDeck(vec3 d, vec3 sun, float mu, float warm, bool high) {
  float unit=high?.315:.41;
  float level=high?12.5:height;
  float threshold=high?.588:.527;
  vec2 origin=high?wind()*1.56+vec2(4.,-8.):wind();
  float t=level/d.y;
  float limit=(level+unit*4.)/d.y;
  vec2 start=origin+t*d.xz;
  vec2 cell=floor(start);
  vec2 side=sign(d.xz);
  vec2 stepTime=1./max(abs(d.xz),vec2(.00001));
  vec2 next=t+(.5+side*(.5-fract(start)))*stepTime;
  vec3 normal=vec3(0.,-1.,0.);
  for (int i=0;i<28;++i) {
    float v=cellWeather(cell,high);
    float leave=min(next.x,next.y);
    if (v>threshold) {
      // Clouds grow in integer steps both above and below their main shelf.
      float lo=level+unit*step(v,threshold+.13);
      float hi=level+unit*min(4.,2.+floor((v-threshold)*10.));
      float hit=max(t,lo/d.y);
      if (hit<leave && hit*d.y<hi) {
        if (t<lo/d.y) normal=vec3(0.,-1.,0.);
        float thickness=(hi-lo)/unit;
        float bottom=abs(normal.y);
        float up=(hit*d.y-lo)/(hi-lo);
        float light=dot(normal,sun);
        float adjacent=cellWeather(cell+sun.xz,high);
        float exposed=smoothstep(-.10,.15,v-adjacent);
        float diffuse=.56+.30*light+.20*up+.27*exposed-.095*thickness;
        diffuse-=.12*bottom;
        float facing=smoothstep(.12,1.,mu);
        vec3 bright=mix(vec3(1.,.998,.98),vec3(1.,.70,.395),warm);
        vec3 base=mix(vec3(.51,.655,.853),vec3(.422,.261,.513),warm);
        vec3 shade=mix(base,bright,clamp(diffuse,0.,1.));
        float thin=1.-.25*thickness;
        shade+=sunColor(warm)*thin*(.11+.42*facing+.10*exposed);
        shade+=vec3(.20,.048,.012)*warm*facing;
        float alpha=smoothstep(.054,.265,d.y)*(high?.75:.97);
        return vec4(shade,alpha);
      }
    }
    if (leave>=limit) break;
    vec2 axis=next.x<next.y?vec2(1.,0.):vec2(0.,1.);
    normal=vec3(-axis.x*side.x,0.,-axis.y*side.y);
    next+=stepTime*axis;
    cell+=side*axis;
    t=leave;
  }
  return vec4(0.);
}
`;

export const skyFragment = `#version 300 es
precision highp float;
in vec2 screen;
uniform mat3 axes;
uniform vec2 lens;
uniform vec2 shift;
out vec4 color;
${atmosphere}

void main() {
  vec3 d=normalize(axes*vec3(screen*lens+shift,1.));
  float mu=dot(d,sun);
  float warm=goldenHour();
  vec3 rgb=clearSky(d.y,mu,warm);
  if (d.y>.001) {
    vec3 right=normalize(vec3(sun.z,0.,-sun.x));
    vec3 up=cross(sun,right);
    vec2 q=abs(vec2(dot(d,right),dot(d,up)));
    float disk=step(.96,mu)*(1.-smoothstep(.039,.041,max(q.x,q.y)));
    float halo=1./(1.+382.*max(0.,1.-mu));
    rgb+=vec3(1.,.898,.77)*disk*.92;
    if (d.y>.054) {
      vec4 high=cloudDeck(d,sun,mu,warm,true);
      vec4 low=cloudDeck(d,sun,mu,warm,false);
      rgb=mix(rgb,high.rgb,high.a);
      rgb=mix(rgb,low.rgb,low.a);
    }
    rgb+=sunColor(warm)*halo*.52*smoothstep(.001,.042,d.y);
  }
  color=vec4(rgb,1.);
}`;

export const surfaceFragment = `#version 300 es
precision highp float;
uniform highp sampler2DArray atlas;
uniform highp sampler2DShadow shadowMap;
uniform mat4 lightSpace;
uniform vec3 normalBias;
uniform vec3 eye;
uniform vec2 extent;
in vec3 tex;
in vec3 world;
in float light;
flat in int material;
flat in vec3 faceNormal;
out vec4 color;
${atmosphere}

// Four hardware-filtered depth comparisons cover a three-texel footprint.
// Bias along the actual receiver normal so grazing sunlight stays stable.
float sunlight(vec3 normal) {
  vec3 receiver=world+normal*dot(abs(normal),normalBias);
  vec3 p=(lightSpace*vec4(receiver,1.)).xyz;
  p.z-=.000015;
  vec2 d=.5/vec2(textureSize(shadowMap,0));
  return .25*(texture(shadowMap,vec3(p.xy+d,p.z)) +
              texture(shadowMap,vec3(p.xy-d,p.z)) +
              texture(shadowMap,vec3(p.xy+vec2(-d.x,d.y),p.z)) +
              texture(shadowMap,vec3(p.xy+vec2(d.x,-d.y),p.z)));
}
void main(){
  vec4 px=texture(atlas,tex);
  if (material!=2 && px.a<.44) discard;
  vec3 delta=world-eye;
  float dist=length(delta);
  vec3 ray=delta/max(.01,dist);
  float warm=goldenHour();
  float mu=dot(ray,sun);

  // Project the same weather system onto the terrain, independent of the
  // viewer's orientation. A low mip level softens the moving penumbra.
  vec2 coord=((world.xz-extent*.5)*.106+wind()+sun.xz*(height/max(.3,sun.y)))/grid;
  float cloudShade=smoothstep(.436,.60,textureLod(weather,coord,2.6).r);
  vec3 normal=faceNormal;
  if (material==3 && dot(normal,sun)<0.) normal=-normal;
  float facing=max(0.,dot(normal,sun));
  // Fade through grazing incidence when the sun crosses a vertical wall.
  float direct=facing>.001?sunlight(normal)*smoothstep(.001,normal.y>.99?.075:.17,facing):0.;
  float diffuse=material==3?.38:facing;
  vec3 ambient=mix(vec3(.18,.21,.34),vec3(.24,.19,.332),warm);
  vec3 fill=mix(vec3(1.018,1.025,1.036),vec3(1.04,.837,.79),warm);
  vec3 lighting=mix(ambient,fill,light);
  vec3 shade=mix(vec3(.68,.755,.89),vec3(.695,.714,.89),warm);
  lighting*=mix(shade,vec3(1.),direct);
  lighting+=vec3(1.,.77,.411)*(.21+.39*warm)*diffuse*light*direct;
  lighting*=1.-vec3(.188,.166,.102)*cloudShade*mix(.28,1.,direct);
  lighting*=mix(.90,1.035,smoothstep(.36,.95,light));
  vec3 rgb=px.rgb*lighting;
  float grazing=1.-abs(dot(faceNormal,ray));
  rgb+=sunColor(warm)*grazing*grazing*.14*facing*light*direct;

  if (material==2) {
    vec2 waves=texture(weather,world.xz*vec2(.18,.052)+wind()*.055).rg-.5;
    vec3 reflection=normalize(vec3(ray.x,-ray.y,ray.z)+vec3(waves.x,.86*waves.y,.4*waves.x)*.24);
    float alignment=dot(reflection,sun);
    float fresnel=1.-abs(ray.y);
    fresnel*=fresnel;
    vec3 sky=clearSky(reflection.y,alignment,warm);
    if (reflection.y>.054) {
      vec4 cloud=cloudDeck(reflection,sun,alignment,warm,false);
      sky=mix(sky,cloud.rgb,cloud.a*.77);
    }
    rgb=mix(rgb,sky,.235+.55*fresnel*fresnel);
    rgb+=vec3(.015,.08,.069)*(1.-fresnel);
    rgb+=sunColor(warm)*smoothstep(.9925,.9999,alignment)*1.45*direct;
  }
  vec2 edge=abs(world.xz/extent*2.-1.);
  float fade=smoothstep(.72,.997,max(edge.x,edge.y));
  float fog=smoothstep(19.,max(55.,min(extent.x,extent.y)*.69),dist);
  vec3 mist=horizon(warm,mu);
  rgb=mix(rgb,mist,fog*(.63+.14*smoothstep(.54,1.,mu)));
  rgb+=sunColor(warm)*(.052+.21*fog)/(1.+24.*max(0.,1.-mu));
  color=vec4(mix(rgb,clearSky(ray.y,mu,warm),fade),material==2?mix(px.a,1.,fade):1.);
}`;
