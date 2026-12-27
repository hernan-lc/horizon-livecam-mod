/// <reference lib="dom" />
/** Exercise the public template with a local audio file selected in Studio. */
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { parseArgv, requiredString } from "./args";

const args = parseArgv(process.argv.slice(2));
const studio = new URL(requiredString(args,"studio"));
const file = requiredString(args,"audio");
assert.equal(studio.origin,"http://127.0.0.1:"+studio.port);
assert.match(studio.pathname,/^\/[\w-]+\/studio\/$/);
const browser = await chromium.launch({args:["--enable-unsafe-swiftshader","--enable-gpu","--ignore-gpu-blocklist",
  "--use-gl=angle","--use-angle=vulkan","--enable-features=Vulkan"]});
try {
  const page = await browser.newPage({locale:"es-ES",viewport:{width:1200,height:740}});
  const errors:string[] = [];
  page.on("pageerror",e=>errors.push(e.message));
  page.setDefaultTimeout(20000);
  await page.goto(studio.href);
  await page.locator("#world-design").click();
  const duration = page.locator("#flight-duration");
  await duration.fill("2");
  await duration.press("Tab");
  await page.locator("#flight-sky").click();
  await page.locator("#flight-preset-2").click();
  await page.locator("#flight-apply").click();
  await page.locator("#world-viewer[src*='path=']").waitFor();
  await page.locator("#world-audio").click();
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"), page.locator("#world-audio-choose").click(),
  ]);
  await chooser.setFiles(file);
  await page.locator("#world-audio-volume").fill("75");
  await page.keyboard.press("Escape");
  const [site] = await Promise.all([page.waitForEvent("download"),page.locator("#world-download").click()]);
  const zip = await JSZip.loadAsync(await Bun.file(await site.path()).arrayBuffer());
  assert.deepEqual(Object.keys(zip.files).sort(),["index.html","palette.gz","render.js","scene.json","surface.gz"]);
  assert.equal(JSON.parse(await zip.file("scene.json")!.async("string")).path.sky.start,1);
  for (const spherical of [false,true]) {
    await page.locator("#world-movie-format").selectOption(spherical ? "360" : "1080p");
    const [result] = await Promise.all([
      page.waitForResponse(r => r.url()===new URL("../movie",studio).href && r.request().method()==="POST"),
      page.locator("#world-movie-start").click(),
    ]);
    assert.equal(result.status(),202);
    const {id} = await result.json();
    const anchor = page.locator("#world-movie-download[href*='"+id+"']");
    await anchor.waitFor({timeout:150000});
    const [download] = await Promise.all([page.waitForEvent("download"),anchor.click()]);
    const movie = await download.path();
    const {streams} = JSON.parse(execFileSync("ffprobe",["-v","error","-show_streams","-of","json",movie],{encoding:"utf8"}));
    const video = streams.find((s:{codec_type:string})=>s.codec_type==="video");
    const audio = streams.find((s:{codec_type:string})=>s.codec_type==="audio");
    assert.equal(video.codec_name,"h264");
    assert.equal(Number(video.nb_frames),spherical ? 48 : 60);
    assert.equal(video.width,spherical ? 3840 : 1920);
    assert.equal(video.height,spherical ? 1920 : 1080);
    assert.equal(audio.codec_name,"aac");
    assert.equal(audio.channels,2);
    assert.equal(Number(audio.sample_rate),48000);
    for (const stream of [video,audio]) {
      assert.equal(Number(stream.start_time),0);
      assert.equal(Number(stream.duration),2);
    }
    if (spherical) {
      const bytes = Buffer.from(await Bun.file(movie).arrayBuffer());
      assert(bytes.includes("GSpherical:Spherical"));
      assert(bytes.includes("sv3d"));
      assert(JSON.stringify(video.side_data_list).includes("equirectangular"));
    }
    console.log(video.width,video.height,"H.264 + AAC stereo, 2 seconds, timing and projection passed");
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
}
