import { test,expect } from "bun:test";
import { deployFlight,inspectDestination,type GitHub } from "./world_pages";
import { serve,sceneSettings,type Site } from "./world_3d";

const head="a".repeat(40),original="b".repeat(40),fresh="c".repeat(40);
const repo="studio/demo";
const files={"index.html":"<title>LiveCam 3D</title>","scene.json":"{}","render.js":"ok",
  "surface.gz":new Uint8Array([9,10]),"palette.gz":new Uint8Array([12])};
function fake() {
  const config={head,exists:true,private:false,branch:"gh-pages",collision:false,homepage:false};
  const writes:{path:string;method:string;data:any}[]=[];
  const api:GitHub=async (path,method="GET",data)=>{
    if (method!=="GET") {
      writes.push({path,method,data});
      return {sha:fresh};
    }
    if (path==="repos/"+repo) return {full_name:repo,permissions:{push:true,admin:true},private:config.private,size:15,
      default_branch:"main",has_pages:config.exists};
    if (path.endsWith("/pages")) return config.exists ? {source:{branch:config.branch,path:"/"},build_type:"legacy",html_url:"https://studio.github.io/demo/"} : null;
    if (path.endsWith("/git/ref/heads/gh-pages")) return config.exists ? {object:{sha:config.head}} : null;
    if (path.endsWith("/git/commits/"+config.head)) return {tree:{sha:original}};
    if (path.includes("/contents/index.html?")) return {encoding:"base64",content:Buffer.from(files["index.html"]).toString("base64")};
    if (path.includes("/contents")) {
      if (config.collision) return [{name:"notes.txt",type:"file"}];
      return config.homepage ? Object.keys(files).map(name=>({name,type:"file"})) : null;
    }
    throw Error("Unexpected GitHub request "+path);
  };
  return {api,writes,config};
}

test("a Pages flight preserves siblings and updates the expected ref without forcing",async()=>{
  const {api,writes}=fake();
  const target=await inspectDestination(repo,"test",api);
  expect(target.url).toBe("https://studio.github.io/demo/test/");
  expect(writes).toHaveLength(0);
  await deployFlight(target,files,api);
  expect(writes.filter(r=>r.path.endsWith("blobs"))).toHaveLength(5);
  const tree=writes.find(r=>r.path.endsWith("/trees"))!.data;
  expect(tree.base_tree).toBe(original);
  expect(tree.tree.map((entry:any)=>entry.path).sort()).toEqual(Object.keys(files).map(name=>"test/"+name).sort());
  expect(writes.at(-1)).toEqual({path:"repos/"+repo+"/git/refs/heads/gh-pages",method:"PATCH",data:{sha:fresh,force:false}});
});

test("new Pages sites start with an isolated tree and an empty .nojekyll",async()=>{
  const {api,writes,config}=fake();
  config.exists=false;
  await expect(inspectDestination(repo,"",api)).rejects.toThrow();
  await deployFlight(await inspectDestination(repo,"lake",api),files,api);
  expect(writes.find(r=>r.path.endsWith("/trees"))!.data.tree.at(-1)).toMatchObject({path:".nojekyll",content:""});
  expect(writes.find(r=>r.path.endsWith("/commits"))!.data.parents).toEqual([]);
  expect(writes.at(-2)!.data.ref).toBe("refs/heads/gh-pages");
  expect(writes.at(-1)!.data).toEqual({source:{branch:"gh-pages",path:"/"}});
});

test("rejects path injection, unrelated sites, a stale plan, private repositories and other sources",async()=>{
  const {api,writes,config}=fake();
  for (const slug of ["","/","..","a/b","?ref=x","." ,"#abc","-x","a".repeat(65)])
    await expect(inspectDestination(repo,slug,api)).rejects.toThrow();
  for (const name of ["a/..","--help/a","owner/name/dir","https://localhost/repo"])
    await expect(inspectDestination(name,"demo",api)).rejects.toThrow();
  const target=await inspectDestination(repo,"lake",api);
  config.head=fresh;
  await expect(deployFlight(target,files,api)).rejects.toThrow("cambió");
  config.collision=true;
  await expect(inspectDestination(repo,"lake",api)).rejects.toThrow();
  config.collision=false;
  config.homepage=true;
  expect(await inspectDestination(repo,"",api)).toMatchObject({replace:true,url:"https://studio.github.io/demo/"});
  config.branch="main";
  await expect(inspectDestination(repo,"lake",api)).rejects.toThrow();
  config.branch="gh-pages";
  config.private=true;
  await expect(inspectDestination(repo,"lake",api)).rejects.toThrow();
  expect(writes).toHaveLength(0);
});

test("the loopback API requires a one-use reviewed plan and only sends public files",async()=>{
  const {api,writes}=fake();
  const box={x:0,y:0,z:0,sx:16,sy:16,sz:16};
  const frames=[0,1].map(t=>({t,x:4+t,y:6,z:2,yaw:0,pitch:0}));
  const scene={...sceneSettings({path:{frames}},box),initial:0,materials:1,quads:1,water:0,local:false};
  const site:Site={html:"",script:"",scene,surface:Bun.gzipSync("surface"),palette:Bun.gzipSync("web")};
  const studio=serve(site,{...site,scene:{...scene,local:true},palette:Bun.gzipSync("private")},0,box,"recordings/3d",api);
  try {
    const post=(action:string,body:object,origin=studio.server.url.origin)=>fetch(studio.base+"pages/"+action,
      {method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify(body)});
    const form={id:"",repo,slug:"lake",credits:{title:"Flight",publisher:"Team",contact:"demo@example.org",extra:"secret"}};
    expect((await post("preview",form,"https://other.invalid")).status).toBe(403);
    expect((await post("publish",form)).status).toBe(400);
    expect((await post("preview",{...form,credits:undefined})).status).toBe(400);
    const {token}=await (await post("preview",form)).json();
    expect(typeof token).toBe("string");
    expect((await post("publish",{token:"wrong"})).status).toBe(400);
    expect(writes.length).toBe(0);
    expect((await post("publish",{token,slug:"other"})).status).toBe(200);
    expect((await post("publish",{token})).status).toBe(400);
    const blobs=writes.filter(w=>w.path.endsWith("blobs")).map(w=>w.data.content);
    expect(blobs).toContain(Buffer.from(site.palette).toString("base64"));
    expect(blobs).not.toContain(Buffer.from(Bun.gzipSync("private")).toString("base64"));
    const manifest=blobs.map(b=>Buffer.from(b,"base64").toString()).find(s=>s.includes("demo@example.org"));
    expect(manifest).toBeDefined();
    expect(manifest).not.toContain("secret");
    expect(writes.at(-1)?.path).toEndWith("heads/gh-pages");
  } finally {await studio.close();}
});
