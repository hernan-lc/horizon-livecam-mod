/// <reference lib="dom" />
/** Opt-in smoke test for the URLs printed by studio:3d. Requires built Studio and Chromium. */
import assert from "node:assert/strict";
import JSZip from "jszip";
import { chromium } from "playwright";
import { parseArgv, requiredString } from "./args";
import type { WorldScene } from "./world_scene";

const url=new URL(requiredString(parseArgv(process.argv.slice(2)), "studio"));
assert.equal(url.hostname,"127.0.0.1");
assert.match(url.pathname,/^\/[\w-]+\/studio\/$/);
const browser=await chromium.launch({args:["--enable-unsafe-swiftshader"]});
try {
  const page=await browser.newPage({locale:"es",viewport:{width:1100,height:720}});
  const errors:string[]=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.setDefaultTimeout(15_000);
  await page.goto(url.href);
  await page.locator("#world-viewer").waitFor();
  if (await page.locator("#world-still").count()) await page.locator("#world-still").click();
  const frame=page.frameLocator("#world-viewer");
  const link=page.locator("#world-download");
  const ready=async()=>frame.locator("#heading").filter({hasText:/./}).waitFor();
  await ready();
  const select=frame.locator("#view");
  const index=await select.locator("option").count()>1 ? 1 : 0;
  if(index) await select.selectOption(String(index));
  const canvas=frame.locator("canvas");
  const rect=await canvas.boundingBox();
  assert(rect);
  await page.mouse.move(rect.x+rect.width*.54,rect.y+rect.height*.48);
  await page.mouse.down();
  await page.mouse.move(rect.x+rect.width*.43,rect.y+rect.height*.46,{steps:3});
  await page.mouse.up();
  await page.mouse.wheel(0,-260);
  await page.waitForFunction(i=>{
    const anchor=document.querySelector<HTMLAnchorElement>("#world-download");
    if(!anchor) return false;
    const q=new URL(anchor.href).searchParams;
    return q.get("index")===String(i) && Math.abs(Number(q.get("panX")))>0;
  },index);
  const query=await link.getAttribute("href");
  assert(query);
  const params=new URL(query,url).searchParams;
  await frame.locator("#tune").click();
  const zoom=await frame.locator("#magnification").innerText();
  if(await page.locator("#world-web").count()) {
    await page.locator("#world-web").click();
    await frame.locator("#source").filter({hasText:"ESCENA"}).waitFor({state:"attached"});
    await frame.locator("#tune").click();
    await frame.locator("#magnification").filter({hasText:zoom}).waitFor();
    assert.equal(await link.getAttribute("href"),query);
  }
  const download=page.waitForEvent("download");
  await link.click();
  const zip=await JSZip.loadAsync(await Bun.file(await (await download).path()).arrayBuffer());
  const scene:WorldScene=JSON.parse(await zip.file("scene.json")!.async("string"));
  assert.equal(scene.local,false);
  assert.equal(scene.initial,index);
  for(const k of ["yaw","pitch","fov","panX","panY"] as const)
    assert.equal(scene.views[index][k],Number(params.get(k)));
  assert.deepEqual(Object.keys(zip.files).sort(),["index.html","palette.gz","render.js","scene.json","surface.gz"]);
  const publicBytes=await (await fetch(new URL("../web/palette.gz",url))).arrayBuffer();
  assert.deepEqual(await zip.file("palette.gz")!.async("uint8array"),new Uint8Array(publicBytes));

  // Serve the downloaded ZIP alone on a different origin. No local scene routes.
  const files=new Map<string,Uint8Array<ArrayBuffer>>();
  for (const path of Object.keys(zip.files)) files.set("/"+path,(await zip.file(path)!.async("uint8array")).slice());
  const test=Bun.serve({hostname:"127.0.0.1",port:0,fetch(req){
    const path=new URL(req.url).pathname;
    const body=files.get(path);
    if(!body) return new Response(null,{status:404});
    const type=path.endsWith("html")?"text/html":path.endsWith("js")?"text/javascript":"application/octet-stream";
    return new Response(body,{headers:{"Content-Type":type}});
  }});
  try {
    const mobile=await browser.newPage({viewport:{width:375,height:740},hasTouch:true});
    const requested:string[]=[];
    mobile.on("request",r=>requested.push(r.url()));
    mobile.on("pageerror",e=>errors.push(e.message));
    await mobile.goto(new URL("/index.html",test.url).href);
    await mobile.locator("#heading").filter({hasText:scene.title}).waitFor();
    await mobile.locator("#tune").click();
    await mobile.locator("#magnification").filter({hasText:zoom}).waitFor();
    assert.equal(await mobile.locator("#view").inputValue(),String(index));
    assert.equal(await mobile.locator("video,img,iframe,audio").count(),0);
    assert.equal(requested.length,5);
    assert(requested.every(path=>new URL(path).origin===test.url.origin));
    await mobile.locator("canvas").press("ArrowRight");
    if (!await mobile.locator("#plus").isVisible()) await mobile.locator("#tune").click();
    await mobile.locator("#plus").click();
    await mobile.locator("#home").click();
    await mobile.locator("#tune").click();
    await mobile.locator("#magnification").filter({hasText:zoom}).waitFor();
    assert.deepEqual(errors,[]);
    console.log("3D orbit, zoom and ZIP passed. Independent mobile viewer loaded 5 files.", scene.quads, "quads", scene.materials, "materials", zoom);
  } finally { test.stop(true); }
} finally { await browser.close(); }
