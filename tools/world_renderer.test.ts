import { expect, test } from "bun:test";
import { bytes, shadowCamera } from "./world_renderer";
import { sunDirection } from "./world_atmosphere";

const url = (body: Uint8Array) => "data:application/gzip;base64," + Buffer.from(body).toString("base64");

function projectPoint(m: Float32Array, x: number, y: number, z: number) {
  return [0,1,2].map(i => m[i]*x + m[4+i]*y + m[8+i]*z + m[12+i]);
}

test("the shadow camera keeps the full volume in bounds throughout the sunset", () => {
  for (const size of [[8,192,8],[192,70,192],[320,8,320]] as const) {
    for (const phase of [0,.25,.5,.75,1]) {
      const sun = sunDirection(phase);
      expect(Math.hypot(...sun)).toBeCloseTo(1, 8);
      const { matrix, bias } = shadowCamera([...size],sun,2048,1536);
      const corners = Array.from({length:8},(_,i) => projectPoint(matrix,
        i&1 ? size[0] : 0, i&2 ? size[1] : 0, i&4 ? size[2] : 0));
      expect(corners.flat().every(value => value>0 && value<1)).toBe(true);
      expect(bias.every(n => n>0 && n<1)).toBe(true);
    }
  }
});

test("a floating voxel and its moving ground shadow sample the same depth texel", () => {
  const groundZ = [0,1].map(phase => {
    const sun = sunDirection(phase);
    const { matrix } = shadowCamera([192,70,192],sun,3584,2560);
    const drop = 4/sun[1];
    const z = 96 - drop*sun[2];
    const caster = projectPoint(matrix,96,4,96);
    const ground = projectPoint(matrix,96-drop*sun[0],0,z);
    expect(ground[0]).toBeCloseTo(caster[0], 6);
    expect(ground[1]).toBeCloseTo(caster[1], 6);
    expect(ground[2]).toBeGreaterThan(caster[2]);
    return z;
  });
  expect(groundZ[0]).toBeGreaterThan(96);
  expect(groundZ[1]).toBeLessThan(96);
});

// LIVECAM_TEST_WEBGL=1 bun test tools/world_renderer.test.ts
// The normal unit suite does not need a Chromium installation.
test.skipIf(process.env.LIVECAM_TEST_WEBGL !== "1")("flat and 360° shadows follow cutout pixels and reuse a stationary sun", async () => {
  const { chromium } = await import("playwright");
  const build = await Bun.build({entrypoints:[import.meta.dir+"/world_renderer.ts"],target:"browser"});
  const js = await build.outputs[0].text();
  const browser = await chromium.launch({args:["--enable-unsafe-swiftshader","--use-angle=swiftshader"]});
  try {
    const page = await browser.newPage();
    for (const sphere of [false,true]) {
      const result = await page.evaluate(async ({js,sphere,sun}) => {
        const url = URL.createObjectURL(new Blob([js],{type:"text/javascript"}));
        const {renderer,project} = await import(url);
        URL.revokeObjectURL(url);
        const canvas = document.createElement("canvas");
        canvas.width=1024; canvas.height=sphere?512:1024;
        const gl = canvas.getContext("webgl2",{antialias:false})!;
        // Grey floor and a floating leaf with a transparent right half.
        const palette = new Uint8Array(2048).fill(160);
        for (let i=0;i<512;i++) palette[i*4+3]=(i<256 || i%16<8)?255:0;
        const mesh = new Uint16Array([0,0,0,512,0,512,2,0,0,255, 256,32,256,272,32,272,2,1,1,255]);
        const draw = renderer(gl,{size:[32,16,32],materials:2,quads:2,water:0},mesh,palette,sphere);
        const {axes,lx,ly} = project(0,90,60,1024,1024);
        let passes=0;
        const issue=gl.drawArraysInstanced.bind(gl);
        gl.drawArraysInstanced=(...args)=>{ passes++; issue(...args); };
        // Looking straight down from [16,8,16], sample the two shadow positions.
        function sample(u:number) {
          const x=2*sun[0]/sun[1]-u, y=.5-2*sun[2]/sun[1];
          const px=512+512*(sphere?Math.atan2(x,8)/Math.PI:x/(8*lx));
          const py=sphere?256+512*Math.atan2(y,Math.hypot(x,8))/Math.PI:512+512*y/(8*ly);
          const pixel=new Uint8Array(4);
          gl.readPixels(Math.round(px),Math.round(py),1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
          return pixel[0];
        }
        return [0,0,.5].map(t=>{
          passes=0;
          draw([16,8,16],axes,lx,ly,0,0,t);
          return {passes,solid:sample(.25),hole:sample(.75),error:gl.getError()};
        });
      },{js,sphere,sun:sunDirection(0)});
      expect(result.map(r=>r.error)).toEqual([0,0,0]);
      expect(result.map(r=>r.passes)).toEqual(sphere?[7,6,7]:[2,1,2]);
      expect(result[0].hole).toBeGreaterThan(result[0].solid+25);
      expect(result[2].solid).toBeGreaterThan(result[0].solid+25);
    }
  } finally { await browser.close(); }
}, 20_000);

test("a three-quad mesh can be exactly 60 bytes both raw and gzipped", async () => {
  // Fixed gzip fixture so changes to the compressor cannot remove this edge case.
  const packed = Buffer.from("H4sIAAAAAAAAA2NgMGBgYBBgMGBQYGBiAIH/DAwMCmAxBQYFBmawWDdYTAGqjgUsdpkBAF/Kwzw8AAAA", "base64");
  const mesh = new Uint16Array([
    0,48,0,16,48,32,2,0,0,255,
    0,32,0,16,32,32,3,0,0,139,
    0,32,32,16,48,32,4,0,0,211,
  ]);
  expect(packed.byteLength).toBe(mesh.byteLength);
  expect(new Uint16Array(await bytes(url(packed), mesh.byteLength))).toEqual(mesh);
  expect(new Uint16Array(await bytes(url(new Uint8Array(mesh.buffer)), mesh.byteLength))).toEqual(mesh);
});

test("a decoded palette may start with the gzip signature in its first pixel", async () => {
  const palette = new Uint8Array(1024);
  palette.set([31,139,8,255]);
  const packed = Bun.gzipSync(palette);
  for (const body of [packed, palette]) {
    expect(new Uint8Array(await bytes(url(body), palette.byteLength))).toEqual(palette);
    await expect(bytes(url(body), palette.byteLength + 1)).rejects.toThrow();
  }
});
