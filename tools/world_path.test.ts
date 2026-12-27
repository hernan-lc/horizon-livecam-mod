import { test,expect } from "bun:test";
import JSZip from "jszip";
import {relativePath,samplePath} from "./world_path";
import {bounds,serve,sceneSettings,type Site} from "./world_3d";
import {movieEndpoint} from "./world_exports";

const box=bounds("202,80,528",96,70);
const frames=[
  {t:0,x:200,y:80,z:530,yaw:175,pitch:0,secret:"discard"},
  {t:1,x:205,y:80,z:520,yaw:-175,pitch:10},
  {t:4,x:215,y:75,z:520,yaw:-170,pitch:0},
];

test("relative camera playback unwraps yaw, respects timestamps and never sends editor data",()=>{
  const route=relativePath({frames},box);
  expect(samplePath(route,-1)).toEqual({t:0,x:94,y:35,z:98,yaw:175,pitch:0,fov:54});
  expect(samplePath(route,.5)).toMatchObject({t:.5,x:96.5,yaw:180,pitch:5});
  expect(samplePath(route,2.5)).toMatchObject({t:2.5,x:104,y:32.5,yaw:187.5});
  expect(samplePath(route,6)).toEqual(route.frames[2]);
  expect(JSON.stringify(route)).not.toContain("secret");
});

test("smooth playback preserves keyframes and cannot overshoot a turn or a hold",()=>{
  const route=relativePath({frames,smooth:true},box);
  for(const pose of route.frames) expect(samplePath(route,pose.t)).toEqual(pose);
  for(let i=0;i<=100;i++){
    const pose=samplePath(route,4*i/100);
    expect(pose.x>=94&&pose.x<=109&&pose.yaw>=175&&pose.yaw<=190&&pose.pitch>=0&&pose.pitch<=10).toBe(true);
    if (i>=25) expect(pose.z).toBe(88);
  }
  expect(samplePath(route,.001).x-94).toBeLessThan(.0001);
});

test("invalid frames, static single keys, timestamps and out-of-bounds eye positions fail",()=>{
  for(const bad of [[frames[0]],[frames[1],frames[2]],...[
    {x:500},{y:-100},{z:0},{yaw:Infinity},{pitch:91},{fov:110},{t:601},{t:0},{t:-1},{x:"1"},
  ].map(row=>[frames[0],{...frames[1],...row}])])
    expect(()=>relativePath({frames:bad},box)).toThrow();
});

test("sunset timing and cloud wind are independently bounded and optional",()=>{
  expect(relativePath({frames},box).sky).toBeUndefined();
  const sky={start:.4,end:.4,wind:4};
  expect(relativePath({frames,sky},box).sky).toEqual(sky);
  for(const bad of [null,{},...[
    {start:-.1},{start:1.01},{end:-.1},{end:1.01},{wind:-1},{wind:4.01},
    {start:"0"},{end:NaN},{wind:Infinity},{wind:undefined},
  ].map(row=>({...sky,...row}))])
    expect(()=>relativePath({frames,sky:bad},box)).toThrow();
});

test("a visual editor route keeps relative positions and sky settings in the viewer and ZIP",async()=>{
  const scene={...sceneSettings({},box),local:false,initial:0,quads:1,materials:1,water:0};
  const web:Site={scene,surface:new Uint8Array(),palette:new Uint8Array(),script:"",html:""};
  const {server,base}=serve(web,undefined,0,box);
  try {
    // The same local policy covers Studio's user-selected MP4 blob URLs.
    const policy=(await fetch(base+"web/")).headers.get("content-security-policy");
    expect(policy).toContain("media-src 'self' blob:");
    const poses=[
      {t:0,x:0,y:12.5,z:27,yaw:32,pitch:8,fov:65},
      {t:2,x:16,y:15,z:38,yaw:-8,pitch:-3,fov:36},
    ];
    const sky={start:1,end:0,wind:0};
    const route={relative:true,smooth:true,frames:poses,sky};
    const submit=(values:unknown)=>fetch(base+"path",{method:"POST",
      headers:{"content-type":"application/json",origin:server.url.origin},body:JSON.stringify(values)});
    expect((await submit({...route,relative:false})).status).toBe(400);
    expect((await submit({...route,frames:[poses[0],{...poses[1],x:box.sx}]})).status).toBe(400);
    expect((await submit({...route,sky:{...sky,wind:5}})).status).toBe(400);
    const credits={title:"Forest",publisher:"Camera club",contact:"team@example.org"};
    expect((await submit({...route,credits:{...credits,contact:123}})).status).toBe(400);
    expect((await submit({...route,credits:{...credits,title:" "}})).status).toBe(400);
    const response=await submit({...route,credits:{...credits,local:"omit"},privateField:"omit",sky:{...sky,privateField:"omit"},
      frames:poses.map(pose=>({...pose,privateField:"omit"}))});
    expect(response.status).toBe(200);
    const {id}=await response.json();
    const custom=await (await fetch(base+"web/scene.json?path="+id)).json();
    expect(custom.path).toEqual({frames:poses,sky,smooth:true});
    expect(custom).toMatchObject(credits);
    expect(JSON.stringify(custom)).not.toContain("omit");
    const zip=await JSZip.loadAsync(await (await fetch(base+"web.zip?path="+id)).arrayBuffer());
    const exported=JSON.parse(await zip.file("scene.json")!.async("text"));
    expect(exported).toEqual(custom);
    expect(JSON.stringify(exported)).not.toContain(id);
    expect((await (await fetch(base+"web/scene.json")).json()).path).toBeUndefined();
    expect((await (await fetch(base+"web/scene.json")).json()).contact).toBe("");
  } finally { server.stop(true); }
});

test("a local session can export the selected path or a static view, without replacing another scene",async()=>{
  const scene={...sceneSettings({path:{frames}},box),local:false,initial:0,quads:1,materials:1,water:0};
  const web:Site={scene,surface:new Uint8Array(),palette:new Uint8Array(),script:"",html:""};
  const {server,base}=serve(web,undefined,0,box);
  try {
    const submit=(values:unknown,origin=server.url.origin)=>fetch(base+"path",{method:"POST",
      headers:{"content-type":"application/json",origin},body:JSON.stringify(values)});
    expect((await submit({frames},"https://example.org")).status).toBe(403);
    expect((await submit({frames:[frames[0]]})).status).toBe(400);
    const {id}=await (await submit({frames:frames.slice(0,2),smooth:true})).json();
    expect(typeof id).toBe("string");
    expect((await fetch(base+"web/scene.json?path=missing")).status).toBe(404);
    const custom=await (await fetch(base+"web/scene.json?path="+id)).json();
    expect(custom.path.frames.length).toBe(2);
    expect(custom.path.smooth).toBe(true);
    const zip=await JSZip.loadAsync(await (await fetch(base+"web.zip?path="+id)).arrayBuffer());
    expect(JSON.parse(await zip.file("scene.json")!.async("text"))).toEqual(custom);
    expect((await (await fetch(base+"web/scene.json?still=1")).json()).path).toBeUndefined();
    expect((await (await fetch(base+"web/scene.json")).json()).path.frames.length).toBe(3);
  } finally { server.stop(true); }
});

test("render endpoint limits concurrent jobs, checks origin, uses the public palette and handles cancellation",async()=>{
  const endpoint=movieEndpoint("recordings/3d",async(args,signal,progress,pcm)=>{
    expect(pcm).toBeUndefined();
    expect(args[1]).toBe("http://127.0.0.1:8888/token/web/?path=test");
    expect(args).toContain("--spherical");
    progress(4,48);
    await new Promise<void>((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason)));
  });
  const url=new URL("http://127.0.0.1:8888/token/web/");
  const call=(path:string,body?:object,origin=url.origin)=>endpoint(new Request(url,{method:body?"POST":"GET",
    headers:{"Content-Type":"application/json",origin},body:JSON.stringify(body)}),new Headers(),path,new URL(url),key=>key==="test"?2:undefined);
  const data={path:"test",spherical:true};
  expect((await call("movie",data,"https://example.org")).status).toBe(403);
  expect((await call("movie",{...data,path:"../../"})).status).toBe(400);
  expect((await call("movie",{...data,path:"missing"})).status).toBe(404);
  const {id}=await (await call("movie",data)).json();
  const path="movie/"+id;
  expect((await call("movie",data)).status).toBe(409);
  expect(await (await call(path)).json()).toMatchObject({state:"running",current:4,total:48});
  expect((await call(path+"/video.mp4")).status).toBe(404);
  await call(path+"/cancel",{});
  await Bun.sleep(1);
  expect((await (await call(path)).json()).state).toBe("cancelled");
});

test("audio jobs accept only same-origin, bounded stereo PCM and fixed render options",async()=>{
  const url=new URL("http://127.0.0.1:8888/token/web/");
  const audio=new Uint8Array([0,128,255,127,1,0,0,0]);
  const metadata={path:"test",spherical:false};
  const jobs:{args:string[];pcm?:Uint8Array}[]=[];
  const endpoint=movieEndpoint("recordings/3d",async(args,_signal,_progress,pcm)=>{jobs.push({args,pcm});});
  const call=(headers:Record<string,string>={},path="movie")=>{
    const request=new Request(url,{method:"POST",body:audio,headers:{
      origin:url.origin,"content-type":"application/octet-stream","content-length":"8",
      "x-livecam-movie":JSON.stringify(metadata),...headers,
    }});
    return endpoint(request,new Headers(),path,new URL(url),key=>key==="test"?2:undefined);
  };
  expect((await call({origin:"https://example.org"})).status).toBe(403);
  expect((await call({"content-type":"audio/wav"})).status).toBe(403);
  expect((await call({},"movie/abc/cancel")).status).toBe(403);
  expect((await call({"content-encoding":"gzip"})).status).toBe(400);
  expect((await call({"content-length":"120000004"})).status).toBe(413);
  for (const size of ["", "0", "-4", "6", "8.0", "4", "12"])
    expect((await call({"content-length":size})).status).toBe(400);
  for (const input of ["", "{", "null", JSON.stringify({...metadata,path:"../local"}),
                       JSON.stringify({...metadata,url:"https://example.org"}), JSON.stringify({...metadata,audio:"test.wav"})])
    expect((await call({"x-livecam-movie":input})).status).toBe(400);
  expect(jobs).toHaveLength(0);
  expect((await call()).status).toBe(202);
  expect(jobs).toHaveLength(1);
  expect(jobs[0].pcm).toEqual(audio);
  expect(jobs[0].args[1]).toBe(url.href+"?path=test");
  expect(jobs[0].args.slice(4)).toEqual(["--fps","30"]);
});
