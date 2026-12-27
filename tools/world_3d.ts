import { dirname, join } from "node:path";
import { mkdir, realpath, stat } from "node:fs/promises";
import JSZip from "jszip";
import { optBool, optInt, optString, parseArgv, requiredString, UsageError } from "./args";
import { movieEndpoint } from "./world_exports";
import { worldImport } from "./world_import";
import { pagesEndpoint, type GitHub } from "./world_pages";
import { relativePath, type CameraPath } from "./world_path";
import { buildMaterials } from "./world_materials";
import { readVolume } from "./world_region";
import { meshVolume } from "./world_mesh";
import { cameraOverride, type WorldScene, type Point, type View } from "./world_scene";

const help = `bun run studio:3d [--open] (choose a world in the editor)
bun run studio:3d --world DIR --center X,Y,Z [--radius 64] [--height 64]
  [--config scene.json] [--textures LOCAL_RESOURCE_DIR] [--replacements OWN_PNG_DIR]
  [--out recordings/3d/site.zip] [--port 0] [--build-only]
See docs/web-3d.md for camera settings. Local game textures stay out of the ZIP.`;

export interface Bounds { x: number; y: number; z: number; sx: number; sy: number; sz: number }
export function bounds(center: string, radius: number, height: number): Bounds {
  const coords = center.split(",");
  if (coords.length !== 3 || !coords.every(n => /^-?\d+$/.test(n) && Math.abs(Number(n)) <= 30_000_000))
    throw new UsageError("--center must be X,Y,Z with integer block coordinates");
  if (!Number.isInteger(radius) || radius < 4 || radius > 160 || !Number.isInteger(height) || height < 8 || height > 192)
    throw new UsageError("Use --radius 4..160 and --height 8..192");
  const [x,y,z] = coords.map(Number);
  return { x:x-radius, y:y-Math.floor(height/2), z:z-radius, sx:2*radius, sy:height, sz:2*radius };
}

export function sceneSettings(cfg: Record<string, unknown>, box: Bounds) {
  function label(value: unknown, fallback: string) {
    if (value === undefined) return fallback;
    if (typeof value !== "string" || !value.trim() || value.length > 128)
      throw new UsageError("Invalid text field in scene config");
    return value.trim();
  }
  const size: Point = [box.sx,box.sy,box.sz];
  const origin = [box.x,box.y,box.z];
  const views = cfg.views ?? [{target: origin.map((v,i)=>v+Math.floor(size[i]/2))}];
  if (!Array.isArray(views) || !views.length || views.length > 32) throw new UsageError("Expected 1..32 views");
  return {
    path: cfg.path === undefined ? undefined : relativePath(cfg.path,box),
    title: label(cfg.title,"LiveCam 3D"), publisher: label(cfg.publisher,""), contact: label(cfg.contact,""), size,
    views: views.map((v,i): View => {
      if (!Array.isArray(v?.target) || v.target.length !== 3 || !v.target.every(Number.isFinite))
        throw new UsageError("View needs a numeric target [x,y,z]");
      const target = origin.map((n,axis)=>v.target[axis]-n) as Point;
      if (target.some((n,axis)=>n<0 || n>=size[axis])) throw new UsageError("Camera target outside scene");
      const field = (key:string, fallback:number, min:number, max:number) => {
        const value=v[key] ?? fallback;
        if (!Number.isFinite(value) || value<min || value>max) throw new UsageError("Invalid view field " + key);
        return value;
      };
      const pitch=field("pitch",18,-24,83);
      return { target, minPitch:field("minPitch",Math.min(0,pitch),-24,pitch), name: label(v.name,"Vista "+(i+1)), distance:field("distance",Math.min(box.sx/4,28),.5,box.sx),
        yaw:field("yaw",35,-360,360), pitch, fov:field("fov",54,6,82),
        panX:field("panX",0,-2,2), panY:field("panY",0,-2,2) };
    }),
  };
}

/** Pack one instanced vertex buffer. Draw translucent water after depth-writing surfaces. */
export function packMesh(quads: Uint16Array) {
  if (!quads.length || quads.length%10) throw new Error("No usable surfaces in these bounds");
  const sorted = new Uint16Array(quads.length);
  let front = 0, back = sorted.length;
  for (let i=0;i<quads.length;i+=10) {
    const water = (quads[i+8] & 255) === 2;
    if (water) back -= 10;
    sorted.set(quads.subarray(i,i+10),water ? back : front);
    if (!water) front += 10;
  }
  return {surface:Bun.gzipSync(new Uint8Array(sorted.buffer)),water:(sorted.length-back)/10};
}

export interface Site {
  html: string;
  script: string;
  scene: WorldScene;
  surface: Uint8Array<ArrayBuffer>;
  palette: Uint8Array<ArrayBuffer>;
}

type Credits = Pick<WorldScene,"title"|"publisher"|"contact">;
function projectCredits(input: unknown): Credits | undefined {
  if (input===undefined) return;
  const {title,publisher,contact} = (input ?? {}) as Partial<Credits>;
  if (typeof title!=="string" || !title.trim() || typeof publisher!=="string" || typeof contact!=="string"
    || [title,publisher,contact].some(s => s.length>128 || /[\x00-\x1f]/.test(s)))
    throw Error("Revisa el título y los datos públicos del proyecto.");
  return {title:title.trim(),publisher:publisher.trim(),contact:contact.trim()};
}

function entries(site: Site) {
  return {
    "index.html": site.html, "render.js": site.script, "scene.json": JSON.stringify(site.scene),
    "surface.gz": site.surface, "palette.gz": site.palette,
  };
}

export async function webZip(site: Site, query = new URLSearchParams()) {
  if (site.scene.local) throw new Error("Private materials cannot be exported");
  const override = cameraOverride(site.scene, query);
  const scene = structuredClone(site.scene);
  if (query.get("still")==="1") delete scene.path;
  if (override) {
    scene.initial = override.index;
    Object.assign(scene.views[scene.initial], override.camera);
  }
  const archive = new JSZip();
  for (const [name, data] of Object.entries(entries({...site,scene}))) {
    archive.file(name, data, {compression: name.endsWith(".gz") ? "STORE" : "DEFLATE"});
  }
  return archive.generateAsync({type:"uint8array"});
}

/** The web palette always starts with original artwork. Only the private
 * palette may fall back to the temporary local textures. */
export async function materialSets(textures:string[], local?:string, replacements?:string) {
  if (replacements) {
    const root=await realpath(replacements);
    if (/\/assets\/minecraft\/textures\/block$/i.test(root.replaceAll("\\","/")) ||
        await stat(join(root,"assets","minecraft")).then(()=>true,()=>false) ||
        (local && root===await realpath(local))) throw new UsageError("Use a separate folder of original PNGs for --replacements");
  }
  const [own, original] = await Promise.all([
    buildMaterials(textures,replacements),
    local ? buildMaterials(textures,local) : undefined,
  ]);
  if (original && !original.localCount) throw new Error("No matching PNG files in --textures");
  let localCount=0;
  if (original) {
    own.matched.forEach((replaced,i)=>{
      if (replaced) original.rgba.set(own.rgba.subarray(i*1024,(i+1)*1024),i*1024);
      else if (original.matched[i]) localCount++;
    });
  }
  return { own, original, localCount };
}

export async function buildSite(world: string, box: Bounds, cfg: Record<string,unknown>, local?:string, replacements?:string) {
  const settings = sceneSettings(cfg,box);
  const volume = await readVolume(world,box);
  const {quads,textures} = meshVolume(volume,box);
  if (textures.length>256) throw new Error("Scene exceeds 256 materials. Reduce the radius.");
  const {surface,water} = packMesh(quads);
  const [html, build, {own, original, localCount}] = await Promise.all([
    Bun.file(join(import.meta.dir,"world.html")).text(),
    Bun.build({entrypoints:[join(import.meta.dir,"world_viewer.ts")],target:"browser",minify:true}),
    materialSets(textures,local,replacements),
  ]);
  if (!build.success) throw new Error(build.logs.join("\n"));
  const scene: WorldScene = {...settings, initial:0, materials:textures.length, quads:quads.length/10, water, local:false};
  const web: Site = {html,script:await build.outputs[0].text(),scene,surface,palette:Bun.gzipSync(own.rgba.slice())};
  const preview = original ? {...web,scene:{...scene,local:true},palette:Bun.gzipSync(original.rgba.slice())} : undefined;
  return {web,preview,localCount,replaced:own.localCount,textures};
}

const mime = {
  "index.html":"text/html; charset=utf-8", "render.js":"text/javascript; charset=utf-8",
  "scene.json":"application/json", "surface.gz":"application/gzip", "palette.gz":"application/gzip",
};

function project(web?: Site, preview?: Site, box?: Bounds) {
  const sites = new Map<string,ReturnType<typeof entries>>();
  if (web) sites.set("web",entries(web));
  if (preview) sites.set("local",entries(preview));
  const paths=new Map<string,{path:CameraPath;credits?:Credits}>();
  return {web,preview,box,sites,paths};
}

export function serve(initial?: Site, local?: Site, port = 0, boundsAtStart?: Bounds, folder="recordings/3d", api?:GitHub) {
  const movies=movieEndpoint(folder);
  const publish=pagesEndpoint(api);
  const uploads=worldImport();
  const root="/"+crypto.randomUUID()+"/";
  const projects=new Map([[root,project(initial,local,boundsAtStart)]]);
  let building=false;
  const dist=join(import.meta.dir,"../web/dist");
  const server=Bun.serve({
    hostname:"127.0.0.1", port, maxRequestBodySize:120_000_000,
    async fetch(req, server) {
      const url=new URL(req.url);
      if (req.headers.get("host") !== "127.0.0.1:"+server.port ||
          (req.headers.has("origin") && req.headers.get("origin")!==url.origin))
        return new Response("Forbidden",{status:403});
      const headers = new Headers({
        "Cache-Control":"private, no-store", "Cross-Origin-Resource-Policy":"same-origin",
        "Referrer-Policy":"no-referrer", "X-Content-Type-Options":"nosniff",
        "Content-Security-Policy":"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'self'; base-uri 'none'",
      });
      const missing=()=>new Response("Not found",{status:404,headers});
      const base=url.pathname.slice(0,url.pathname.indexOf("/",1)+1);
      const session=projects.get(base);
      if (!session) return missing();
      const {web,preview,box,paths,sites}=session;
      function resolveScene(scene: WorldScene, params: URLSearchParams) {
        if (params.get("still")==="1") return {...scene,path:undefined};
        const key=params.get("path");
        if (!key) return scene;
        const item=paths.get(key);
        return item ? {...scene,...item.credits,path:item.path} : undefined;
      }
      const path=url.pathname.slice(base.length);
      const binary=req.headers.get("content-type")==="application/octet-stream" &&
        (path==="movie" || /^import\/[\w-]+\/r\.-?\d+\.-?\d+\.mca$/.test(path));
      if (req.method==="POST" && !binary) {
        const size=req.headers.get("content-length");
        if (size===null && req.body) return new Response("Length required",{status:411,headers});
        if (Number(size)>4*1024*1024) return new Response("Too large",{status:413,headers});
      }
      const secure=(res:Response)=>{
        headers.forEach((value,key)=>res.headers.set(key,value));
        return res;
      };
      if (path==="import" || path.startsWith("import/")) {
        server.timeout(req,180);
        if (req.method!=="GET" && req.headers.get("origin")!==url.origin) return new Response("Forbidden",{status:403,headers});
        const build=/^import\/([\w-]+)\/build$/.exec(path);
        if (!build) return secure(await uploads.handle(req,path));
        if (req.method!=="POST" || req.headers.get("content-type")!=="application/json") return missing();
        if (building) return Response.json({error:"Hay otra escena en construcción."},{status:409,headers});
        building=true;
        try {
          const dir=uploads.directory(build[1]);
          if (!dir) throw Error("La sesión caducó. Abre la carpeta de nuevo.");
          const {x,y,z,radius,height,title}=await req.json() as {x:number;y:number;z:number;radius:number;height:number;title:string};
          if (![x,y,z].every(Number.isSafeInteger) || y< -2048 || y>2048) throw Error("Coordenadas inválidas.");
          const crop=bounds([x,y,z].join(","),radius,height);
          const camera={name:"Centro",target:[x,y,z],distance:Math.min(radius*.68,height*.73),yaw:32,pitch:26,fov:58};
          const data=await buildSite(dir,crop,{title,views:[camera]});
          const id="/"+crypto.randomUUID()+"/";
          // Keep the launch scene and the last four crops independent, including their paths.
          if (projects.size>=5) projects.delete([...projects.keys()][1]);
          projects.set(id,project(data.web,undefined,crop));
          return Response.json({base:id},{headers});
        } catch (reason) {
          const message=(reason as Error).message;
          return Response.json({error:message.includes("/") ? "No se pudo leer esta región." : message},{status:400,headers});
        } finally { building=false; }
      }
      if (path.startsWith("pages/") && web) {
        server.timeout(req,240);
        return secure(await publish(req,path.slice(6),(id,credits)=>{
          const resolved=resolveScene(web.scene,new URLSearchParams({path:id}));
          if (!resolved) return;
          const scene={...resolved,...projectCredits(credits)};
          return {scene,files:entries({...web,scene})};
        }));
      }
      if (web && (path==="movie" || path.startsWith("movie/"))) {
        const viewer=new URL(base+"web/",server.url);
        return movies(req,headers,path,viewer,id=>(id ? paths.get(id)?.path : web.scene.path)?.frames.at(-1)?.t);
      }
      if (path==="path" && req.method==="POST" && box) {
        if (req.headers.get("origin")!==url.origin || req.headers.get("content-type")?.split(";")[0]!=="application/json")
          return new Response("Forbidden",{status:403,headers});
        let route: CameraPath;
        let credits: Credits | undefined;
        try {
          const input=await req.json().catch(()=>null);
          const relative=(input as {relative?:boolean}|null)?.relative===true;
          route=relativePath(input,relative?{...box,x:0,y:0,z:0}:box);
          if (relative) credits=projectCredits((input as {credits?:unknown}).credits);
        } catch(error) {
          return Response.json({error:(error as Error).message},{status:400,headers});
        }
        const id=crypto.randomUUID();
        if (paths.size>=12) paths.delete(paths.keys().next().value!);
        paths.set(id,{path:route,credits});
        return Response.json({id},{headers});
      }
      if (req.method!=="GET") return missing();
      if (path==="web.zip" && web) {
        const scene=resolveScene(web.scene,url.searchParams);
        if (!scene) return missing();
        headers.set("Content-Type","application/zip");
        headers.set("Content-Disposition",'attachment; filename="livecam-3d.zip"');
        return new Response((await webZip({...web,scene},url.searchParams)).slice(), {headers});
      }
      if (path==="studio/") {
        const page=Bun.file(join(dist,"index.html"));
        if (!await page.exists()) return new Response("Run bun run build:web first",{status:503});
        const meta='<meta name="livecam-world" content="'+base+'" data-local="'+(preview?"1":"0")+'" data-path="'+(web?.scene.path?"1":"0")+
          '" data-empty="'+(!web?"1":"0")+'" data-fresh="'+(base!==root?"1":"0")+'">';
        headers.set("Content-Type",mime["index.html"]);
        return new Response((await page.text()).replace("</head>",meta+"</head>").replaceAll('"/assets/', '"'+base+'assets/'),{headers});
      }
      if (path==="assets/app.js" || path==="assets/app.css") {
        return new Response(Bun.file(join(dist,path)),{headers});
      }
      const [mode,file,...extra]=path.split("/");
      const site=sites.get(mode);
      const name=(file||"index.html") as keyof typeof mime;
      if (!site || file===undefined || extra.length || !Object.hasOwn(mime,name)) return missing();
      headers.set("Content-Type",mime[name]);
      if (name==="scene.json" && web) {
        const scene=resolveScene(mode==="local" ? preview!.scene : web.scene,url.searchParams);
        return scene ? Response.json(scene,{headers}) : missing();
      }
      return new Response(site[name],{headers});
    },
  });
  return {server,base:new URL(root,server.url).href,close:async()=>{server.stop(true);await uploads.close();}};
}

async function main() {
  const args = parseArgv(Bun.argv.slice(2), ["build-only","open"]);
  if (args.help) return console.log(help);
  const keys = ["world","center","radius","height","config","textures","out","port","build-only","replacements","open"];
  if (args.positionals.length || [...args.options.keys()].some(k=>!keys.includes(k))) throw new UsageError(help);
  if ([...args.options.keys()].every(key=>key==="port" || key==="open")) {
    if (!await Bun.file(join(import.meta.dir,"../web/dist/index.html")).exists())
      throw Error("Run bun run build:web first");
    const studio=serve(undefined,undefined,optInt(args,"port")??0);
    const url=studio.base+"studio/";
    console.log("Studio: "+url);
    if (optBool(args,"open")) {
      const opener=process.platform==="darwin" ? ["open"] : process.platform==="win32" ?
        ["rundll32.exe","url.dll,FileProtocolHandler"] : ["xdg-open"];
      if (Bun.which(opener[0])) Bun.spawn([...opener,url],{stdout:"ignore",stderr:"ignore"}).unref();
    }
    const exit=()=>void studio.close().finally(()=>process.exit(0));
    process.once("SIGINT",exit);
    process.once("SIGTERM",exit);
    return;
  }
  if (args.options.has("open")) throw new UsageError("--open starts the interactive world picker without --world");
  const box=bounds(requiredString(args,"center"),optInt(args,"radius")??64,optInt(args,"height")??64);
  const config=optString(args,"config");
  const cfg=config ? await Bun.file(config).json() : {};
  const out=requiredString(args,"out",{defaultValue:"recordings/3d/site.zip"});
  if (!out.toLowerCase().endsWith(".zip")) throw new UsageError("--out must be a ZIP file");
  const {web,preview,localCount,replaced,textures}=await buildSite(
    requiredString(args,"world"),box,cfg,optString(args,"textures"),optString(args,"replacements"));
  const archive=await webZip(web);
  await mkdir(dirname(out),{recursive:true});
  await Bun.write(out,archive);
  console.log(web.scene.quads+" quads, "+textures.length+" materials ("+localCount+" local, "+replaced+" original PNGs)");
  console.log("Material keys: "+textures.join(", "));
  console.log("Web ZIP: "+out+" ("+archive.length+" bytes)");
  if (!web.scene.publisher || !web.scene.contact) console.warn("Set publisher and contact in --config before sharing.");
  if (optBool(args,"build-only")) return;
  const {base,close}=serve(web,preview,optInt(args,"port")??0,box,dirname(out));
  const exit=()=>void close().finally(()=>process.exit(0));
  process.once("SIGINT",exit);
  process.once("SIGTERM",exit);
  console.log("Studio: "+base+"studio/");
  if (preview) console.log("Local:  "+base+"local/");
  console.log("Web:    "+base+"web/");
}
if (import.meta.main) main().catch(error=>{
  console.error(error.message);
  process.exitCode=error instanceof UsageError ? 2 : 1;
});
