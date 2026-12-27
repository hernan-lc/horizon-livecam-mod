/// <reference lib="dom" />
/** Opt-in Chromium test against a running studio:3d instance with a demo flight.
 * All changes live in its temporary route cache and Playwright's download folder. */
import assert from "node:assert/strict";
import { chromium } from "playwright";
import JSZip from "jszip";
import { parseArgv, requiredString } from "./args";
import type { Atmosphere, CameraPath } from "./world_path";
import type { WorldScene } from "./world_scene";

type Recipe = CameraPath & { relative: true; sky: Atmosphere };
const studio = new URL(requiredString(parseArgv(process.argv.slice(2)), "studio"));
assert.equal(studio.protocol, "http:");
assert.equal(studio.hostname, "127.0.0.1");
assert.match(studio.pathname, /^\/[\w-]+\/studio\/$/);

const sceneResponse = await fetch(new URL("../web/scene.json", studio), { redirect: "error" });
assert(sceneResponse.ok, "Start studio:3d with the balloon demo");
const initial: WorldScene = await sceneResponse.json();
const source = initial.path?.frames;
assert(source && source.length >= 2, "The demo needs a timed default path");
const first = source[0];

function compareFlight(actual: CameraPath | undefined, expected: Recipe) {
  assert(actual, "Missing camera path");
  assert.equal(actual.smooth, expected.smooth);
  assert.deepEqual(actual.sky, expected.sky);
  assert.equal(actual.frames.length, expected.frames.length);
  for (const [i, key] of expected.frames.entries()) {
    // A round trip may re-normalize angles at the yaw seam.
    for (const field of ["x", "y", "z", "t", "pitch", "yaw", "fov"] as const) {
      const delta: number = actual.frames[i][field] - key[field];
      const error: number = field === "yaw" ? delta - 360*Math.round(delta/360) : delta;
      assert(Math.abs(error) < 1e-6, `Key ${i}: unexpected ${field}`);
    }
  }
}

const browser = await chromium.launch({
  args: ["--enable-unsafe-swiftshader", "--enable-gpu", "--ignore-gpu-blocklist",
    "--use-gl=angle", "--use-angle=vulkan", "--enable-features=Vulkan"],
});
try {
  const page = await browser.newPage({
    locale: "es-ES", viewport: { width: 1440, height: 930 }, reducedMotion: "reduce",
  });
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(20_000);
  const control = (name: string) => page.locator("#flight-" + name);
  const download = async (selector: string) => {
    const [file] = await Promise.all([page.waitForEvent("download"), page.locator(selector).click()]);
    assert.equal(await file.failure(), null);
    return Buffer.from(await Bun.file(await file.path()).arrayBuffer());
  };
  async function drag(selector: string, dx: number, dy: number) {
    const element = page.locator(selector);
    await element.scrollIntoViewIfNeeded();
    const box = await element.boundingBox();
    assert(box && box.width > 0 && box.height > 0, "Missing " + selector);
    const x = box.x + box.width/2, y = box.y + box.height/2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 4 });
    await page.mouse.up();
  }
  const keys = async (count: number) => {
    await page.waitForFunction(n => document.querySelectorAll("#flight-map [data-index]").length === n, count);
  };

  await page.goto(studio.href);
  await page.locator("#world-design").click();
  await keys(source.length);
  const canvas = control("preview");
  await canvas.waitFor();
  assert.match(await page.locator("#flight-map image").getAttribute("href") ?? "", /^data:image\/png;base64,/);
  assert(await canvas.evaluate(el => {
    const gl = (el as HTMLCanvasElement).getContext("webgl2");
    return gl && !gl.isContextLost() && gl.drawingBufferWidth > 1 && gl.drawingBufferHeight > 1;
  }));

  await control("play").click();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>("#flight-scrub")!.valueAsNumber > .1);
  await control("play").click();
  await control("scrub").fill("0");
  const pixelsBefore = await canvas.screenshot();
  const mapX = first.x > initial.size[0]/2 ? -15 : 15;
  const mapZ = first.z > initial.size[2]/2 ? -9 : 9;
  await drag('#flight-map [data-index="0"]', mapX, mapZ);
  await drag("#flight-preview", 74, first.pitch > 0 ? -37 : 37);
  const fovBefore = Number(await control("fov").inputValue());
  await page.mouse.wheel(0, fovBefore > 20 ? -250 : 250);
  await page.waitForFunction(old => document.querySelector<HTMLInputElement>("#flight-fov")!.valueAsNumber !== old, fovBefore);
  const chosenFov = fovBefore === 62 ? 48 : 62;
  await control("fov").fill(String(chosenFov));
  assert(!pixelsBefore.equals(await canvas.screenshot()), "WebGL preview did not change after moving the camera");
  await keys(source.length);

  // Inserting at the first key splits the interval. Undoing a deletion
  // restores that key and its position in the timeline.
  await control("add").click();
  await keys(source.length + 1);
  await control("undo").click();
  await keys(source.length);
  await control("redo").click();
  await keys(source.length + 1);
  await control("remove").click();
  await keys(source.length);
  await control("undo").click();
  await keys(source.length + 1);
  const split = Number(await control("time").inputValue());
  assert(Math.abs(split - source[1].t/2) <= .0051, "New key did not split the first interval");
  await drag('.timeline [data-key="1"]', 12, 0);
  assert(Number(await control("time").inputValue()) > split, "Timeline drag did not retime the key");
  const keyTime = Math.round(source[1].t * 35) / 100;
  await control("time").fill(String(keyTime));
  await control("time").press("Tab");
  assert.equal(Number(await control("time").inputValue()), keyTime);
  const oldDuration = source.at(-1)!.t;
  const duration = oldDuration > 12 ? 10 : 15;
  await control("duration").fill(String(duration));
  await control("duration").press("Tab");
  await control("smooth").click();
  const smooth = await control("smooth").isChecked();
  assert.notEqual(smooth, initial.path!.smooth);
  console.log("WebGL playback, scrub, map, aim, zoom, key history, retiming and smoothing passed");

  await control("sky").click();
  await control("preset-2").click();
  await control("wind").fill("1.75");
  const json = await download("#flight-save");
  const flight: Recipe = JSON.parse(json.toString("utf8"));
  assert.equal(flight.relative, true);
  assert.deepEqual(flight.sky, { start: 1, end: 0, wind: 1.75 });
  assert.equal(flight.frames.length, source.length + 1);
  const start = flight.frames[0];
  assert.equal(start.t, 0);
  assert((start.x-first.x)*mapX > 0 && (start.z-first.z)*mapZ > 0, "Map drag did not update both X and Z");
  assert.equal(start.y, first.y);
  assert.notEqual(start.pitch, first.pitch);
  assert.notEqual(start.yaw, first.yaw);
  assert.equal(start.fov, chosenFov);
  assert.equal(flight.smooth, smooth);
  assert.equal(flight.frames.at(-1)!.t, duration);
  assert(Math.abs(flight.frames[1].t - keyTime/oldDuration*duration) < 1e-6);
  assert(Math.abs(flight.frames[2].t - source[1].t/oldDuration*duration) < 1e-6);
  for (let i = 1; i < flight.frames.length; i++) assert(flight.frames[i].t > flight.frames[i-1].t);

  // Change a visible value first so a no-op import cannot pass the test.
  await control("wind").fill("0.5");
  assert.equal(Number(await control("wind").inputValue()), .5);
  await control("file").setInputFiles({ name: "flight.json", mimeType: "application/json", buffer: json });
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>("#flight-wind")?.valueAsNumber === 1.75);
  const imported: Recipe = JSON.parse((await download("#flight-save")).toString("utf8"));
  assert.equal(imported.relative, true);
  compareFlight(imported, flight);
  await control("camera").click();
  await keys(flight.frames.length);
  assert.equal(Number(await control("duration").inputValue()), duration);
  assert.equal(Number(await control("fov").inputValue()), chosenFov);

  await control("project").click();
  await control("new").click();
  await keys(2);
  await control("undo").click();
  await keys(flight.frames.length);
  await control("project").click();
  await control("title").fill("Sunrise test");
  await control("publisher").fill("Studio test");
  await control("contact").fill("studio@example.org");
  const privateRecipe = (await download("#flight-save")).toString("utf8");
  assert(!privateRecipe.includes("studio@example.org"));

  const endpoint = new URL("../path", studio);
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === endpoint.href && r.request().method() === "POST"),
    control("apply").click(),
  ]);
  assert(response.ok(), "Applying the flight failed");
  const posted = response.request().postDataJSON() as Recipe;
  assert.equal(posted.relative, true);
  compareFlight(posted, flight);
  const { id } = await response.json();
  assert.match(id, /^[\w-]+$/);
  const viewer = page.locator("#world-viewer[src*='path=']");
  await viewer.waitFor();
  assert.equal(new URL((await viewer.getAttribute("src"))!, studio).searchParams.get("path"), id);
  await page.waitForFunction(duration => {
    const doc = document.querySelector<HTMLIFrameElement>("#world-viewer")?.contentDocument;
    return Number(doc?.querySelector<HTMLInputElement>("#seek")?.max) === duration &&
      doc?.querySelector<HTMLElement>("#status")?.hidden;
  }, flight.frames.at(-1)!.t);
  const zip = await JSZip.loadAsync(await download("#world-download"));
  assert.deepEqual(Object.keys(zip.files).sort(), ["index.html", "palette.gz", "render.js", "scene.json", "surface.gz"]);
  const scene: WorldScene = JSON.parse(await zip.file("scene.json")!.async("string"));
  assert.equal(scene.local, false);
  assert.equal(scene.title,"Sunrise test");
  assert.equal(scene.contact,"studio@example.org");
  assert.equal(scene.publisher,"Studio test");
  assert.deepEqual(scene.size, initial.size);
  compareFlight(scene.path, flight);
  assert.deepEqual(errors, []);
  console.log("Sunrise, wind, relative JSON round trip and active camera path in the web ZIP passed");
} finally {
  await browser.close();
}
