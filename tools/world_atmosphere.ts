/// <reference lib="dom" />

/**
 * Two independent periodic noise fields. Build once on the CPU so shading the
 * whole sky doesn't require re-evaluating a fractal at each ray-march sample.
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
  const side = 512;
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
uniform sampler2D weather;

// The atmosphere, reflected sky and sunlit faces share one lighting state.
vec3 sunDirection() {
  vec2 bearing=normalize(vec2(1.,mix(-2.,.86,smoothstep(.2,1.,phase))));
  return normalize(vec3(bearing.x,.69-.614*phase,bearing.y));
}
vec2 wind() { return vec2(.18,.74)+vec2(.71,-.23)*phase; }
float goldenHour() { return smoothstep(.08,.95,phase); }
vec3 horizon(float warm, float mu) {
  float lit=smoothstep(-.65,.96,mu);
  return mix(vec3(.80,.902,1.),mix(vec3(.855,.545,.74),vec3(1.,.589,.354),lit),warm);
}
vec3 sunColor(float warm) { return mix(vec3(1.,.97,.87),vec3(1.,.564,.31),warm); }
vec3 clearSky(float y,float mu,float warm) {
  float below=smoothstep(0.,.30,-y);
  y=max(0.,y);
  vec3 zenith=mix(vec3(.073,.366,.754),vec3(.105,.143,.40),warm);
  float up=clamp(1.235*y/(.24+y),0.,1.);
  vec3 rgb=mix(horizon(warm,mu),zenith,up);
  float band=4.*up*(1.-up);
  rgb+=band*mix(vec3(.005,.065,.1),vec3(.135,-.008,.028),warm);
  float radius=max(0.,1.-mu);
  rgb+=sunColor(warm)*(.32/(1.+22.*radius)+.32/(1.+244.*radius));
  return rgb*(1.-.21*below);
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
  vec3 sun=sunDirection();
  float mu=dot(d,sun);
  float warm=goldenHour();
  vec3 rgb=clearSky(d.y,mu,warm);

  if (d.y>.001) {
    // A shallow sky dome shortens the cloud columns toward the horizon.
    // Independent winds at two heights shear the cloud tops over time.
    vec2 p=d.xz*(.24/(d.y+.205));
    vec2 uv=p+wind();
    vec2 base=texture(weather,uv).rg;
    vec2 detail=texture(weather,uv*2.32+vec2(.002,.12)*phase).rg;
    vec2 wisps=texture(weather,uv*5.18+wind()*.32).rg;
    float density=base.r*.69+detail.g*.22+wisps.r*.09;
    float amount=smoothstep(.435,.548,density);
    float depth=smoothstep(.462,.674,density);
    float towards=smoothstep(.5,1.,mu);
    float veil=texture(weather,p*vec2(.83,2.52)+wind()*.68).g;
    vec3 lit=mix(vec3(1.,.992,.953),vec3(1.,.714,.529),warm);
    vec3 shade=mix(vec3(.46,.594,.818),vec3(.387,.242,.493),warm);
    rgb=mix(rgb,lit,.29*smoothstep(.44,.73,veil)*smoothstep(.02,.25,d.y));

    // Sample toward the sun to expose bright ridges and keep a shadowed
    // underside. The fine detail evolves independently of the cloud mass.
    vec2 offset=sun.xz*.024-d.xz*.006;
    float caster=.73*texture(weather,uv+offset).r+.27*texture(weather,uv*2.32+vec2(.002,.12)*phase+offset).g;
    float slope=(density-caster)*3.72+detail.r*.6+wisps.g*.23-.416;
    float diffuse=clamp(.79-.84*depth+slope,0.,1.);
    vec3 clouds=mix(shade,lit,diffuse);
    clouds+=sunColor(warm)*(.185+.47*towards)*(1.-depth);
    clouds+=vec3(.247,.067,.028)*warm*towards;
    float opaque=amount*smoothstep(.021,.155,d.y)*(.90+.1*depth);
    rgb=mix(rgb,clouds,opaque);

    // Forward scattering stays visible through the thin fringes.
    float halo=1./(1.+382.*max(0.,1.-mu));
    float disk=smoothstep(.99864,.99882,mu);
    rgb+=(sunColor(warm)*halo*.42*smoothstep(.001,.042,d.y)+vec3(1.,.898,.77)*disk*.92)*(1.-opaque*.93);
  }
  color=vec4(rgb,1.);
}`;

export const surfaceFragment = `#version 300 es
precision highp float;
uniform highp sampler2DArray atlas;
uniform vec3 eye;
uniform vec2 extent;
in vec3 tex;
in vec3 world;
in float light;
flat in int material;
flat in vec3 faceNormal;
out vec4 color;
${atmosphere}
void main(){
  vec4 px=texture(atlas,tex);
  if (material!=2 && px.a<.44) discard;
  vec3 delta=world-eye;
  float dist=length(delta);
  vec3 ray=delta/max(.01,dist);
  vec3 sun=sunDirection();
  float warm=goldenHour();
  float mu=dot(ray,sun);

  // Project the same weather system onto the terrain, independent of the
  // viewer's orientation. A low mip level softens the moving penumbra.
  vec2 coord=(world.xz-extent*.5)*.0045+wind()+sun.xz*(.24/(sun.y+.205));
  float shadow=smoothstep(.43,.67,textureLod(weather,coord,2.5).r);
  float facing=max(0.,dot(faceNormal,sun));
  vec3 ambient=mix(vec3(.231,.263,.35),vec3(.273,.229,.346),warm);
  vec3 fill=mix(vec3(1.05,1.042,.998),vec3(1.03,.857,.828),warm);
  vec3 lighting=mix(ambient,fill,light);
  lighting+=vec3(1.,.77,.411)*(.14+.32*warm)*facing*light;
  lighting*=1.-vec3(.208,.174,.115)*shadow;
  vec3 rgb=px.rgb*lighting;

  if (material==2) {
    vec2 waves=texture(weather,world.xz*vec2(.28,.067)+wind()*1.74).rg-.5;
    vec3 reflection=normalize(vec3(ray.x,-ray.y,ray.z)+vec3(waves.x,.86*waves.y,.4*waves.x)*.24);
    float alignment=dot(reflection,sun);
    float fresnel=1.-abs(ray.y);
    fresnel*=fresnel;
    vec3 sky=clearSky(reflection.y,alignment,warm);
    rgb=mix(rgb,sky,.14+.53*fresnel*fresnel);
    rgb+=sunColor(warm)*smoothstep(.9925,.9999,alignment)*1.45;
  }
  vec2 edge=abs(world.xz/extent*2.-1.);
  float fade=smoothstep(.72,.997,max(edge.x,edge.y));
  float fog=smoothstep(16.,max(55.,min(extent.x,extent.y)*.65),dist);
  vec3 mist=horizon(warm,mu);
  rgb=mix(rgb,mist,fog*(.635+.15*smoothstep(.54,1.,mu)));
  rgb+=sunColor(warm)*(.052+.21*fog)/(1.+24.*max(0.,1.-mu));
  color=vec4(mix(rgb,clearSky(ray.y,mu,warm),fade),material==2?mix(px.a,1.,fade):1.);
}`;
