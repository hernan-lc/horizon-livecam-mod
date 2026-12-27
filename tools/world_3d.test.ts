import { test, expect } from "bun:test";
import JSZip from "jszip";
import { bounds, packMesh, sceneSettings, serve, type Site, webZip } from "./world_3d";
import { cameraOverride } from "./world_scene";

const box=bounds("-12,85,134",12,40);
const config={
  title:"Balloons",publisher:"Creator",contact:"contact@example.org",
  views:[{target:[-12,84,134]}, {target:[-20,86,136], name:"West",minPitch:8}],
  privateField:"secret",
};
const settings=sceneSettings(config,box);
const query=new URLSearchParams("index=1&yaw=-160&pitch=20&fov=14&panX=0.1&panY=-0.8");

test("only relative view coordinates and known settings survive",()=>{
  expect(settings.views[0].target).toEqual([12,19,12]);
  expect(settings.views[1].target).toEqual([4,21,14]);
  expect(JSON.stringify(settings)).not.toContain("secret");
  expect(()=>bounds("2,3,4",999,200)).toThrow();
  expect(()=>bounds("NaN,0,0",12,32)).toThrow();
  for(const bad of [[],[{target:[0,0,0]}],[{target:[-12,84,134],fov:0}],[{target:[-12,84,134],distance:Infinity}]])
    expect(()=>sceneSettings({views:bad},box)).toThrow();
});

test("water with packed lighting draws after solid faces",()=>{
  const wet=[1,2,3,4,5,6,2,0,0x8202,255];
  const solid=[5,4,3,2,1,0,0,1,0xff00,165];
  const packed=packMesh(new Uint16Array([...wet,...solid]));
  const raw=Bun.gunzipSync(packed.surface);
  expect(packed.water).toBe(1);
  expect([...new Uint16Array(raw.buffer,raw.byteOffset,raw.length/2)]).toEqual([...solid,...wet]);
  expect(()=>packMesh(new Uint16Array())).toThrow();
});

function site(local=false): Site {
  return {
    html:"<canvas></canvas>", script:"", surface:Bun.gzipSync(new Uint8Array(20)),
    palette:Bun.gzipSync(local ? "private" : "original"),
    scene:{...settings, initial:0, local, quads:1,water:0,materials:1},
  };
}

test("only valid camera values override the selected view",()=>{
  const {scene}=site();
  expect(cameraOverride(scene,query)?.camera.panY).toEqual(-.8);
  for(const [key,value] of [["index","2"],["pitch","7"],["yaw","NaN"],["panX","3"],["fov","2"]]){
    const args=new URLSearchParams(query);
    args.set(key,value);
    expect(cameraOverride(scene,args)).toBeUndefined();
  }
});

test("private previews cannot be zipped and camera exports are independent",async()=>{
  await expect(webZip(site(true))).rejects.toThrow("Private");
  const web=site();
  const zip=await JSZip.loadAsync(await webZip(web,query));
  expect(Object.keys(zip.files).sort()).toEqual(["index.html","palette.gz","render.js","scene.json","surface.gz"]);
  const saved=JSON.parse(await zip.file("scene.json")!.async("string"));
  expect(saved.initial).toBe(1);
  expect(saved.views[1]).toMatchObject({yaw:-160,pitch:20,panX:.1,panY:-.8,fov:14});
  expect(web.scene.initial).toBe(0);
  expect(web.scene.views[1].fov).toBe(54);
});

test("loopback server separates materials, refuses unknown paths and cross-origin fetches",async()=>{
  const {server,base}=serve(site(),site(true));
  try {
    for (const [name,want] of [["web","original"],["local","private"]]) {
      const response=await fetch(base+name+"/palette.gz");
      expect(response.headers.get("cache-control")).toContain("no-store");
      const bytes=Bun.gunzipSync(new Uint8Array(await response.arrayBuffer()));
      expect(new TextDecoder().decode(bytes)).toBe(want);
    }
    expect((await fetch(base+"web/scene.json",{headers:{origin:"https://example.org"}})).status).toBe(403);
    for (const path of ["local.zip","web/constructor","../local/palette.gz","local/region.mca","web/scene.json/a"]) {
      expect((await fetch(base+path)).status).toBe(404);
    }
    const zip=await JSZip.loadAsync(await (await fetch(base+"web.zip?"+query)).arrayBuffer());
    const palette=await zip.file("palette.gz")!.async("uint8array");
    expect(new TextDecoder().decode(Bun.gunzipSync(palette.slice()))).toEqual("original");
  } finally {server.stop(true)}
});
