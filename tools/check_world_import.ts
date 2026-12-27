/// <reference lib="dom" />
/** Opt-in end-to-end test for an empty `bun run studio:3d` session.
 * bun tools/check_world_import.ts --studio URL --world recordings/3d/flight-region
 * Uses Chromium's real directory chooser. No publishing or outbound requests. */
import assert from "node:assert/strict";
import { basename, resolve } from "node:path";
import JSZip from "jszip";
import { chromium, type Locator, type Response } from "playwright";
import { parseArgv, requiredString } from "./args";
import type { CameraPath } from "./world_path";
import type { WorldScene } from "./world_scene";

const args = parseArgv(process.argv.slice(2));
const studio = new URL(requiredString(args, "studio"));
const world = resolve(requiredString(args, "world"));
assert.equal(studio.protocol, "http:");
assert.equal(studio.hostname, "127.0.0.1");
assert.match(studio.pathname, /^\/[\w-]+\/studio\/$/);
const expected = ["r.0.0.mca", "r.0.1.mca"];
const crop = { x: 208, y: 80, z: 528, radius: 96, height: 70, title: "Bosque al amanecer" };
const credits = { publisher: "LiveCam test", contact: "studio@example.org" };

const browser = await chromium.launch({
  args: ["--enable-unsafe-swiftshader", "--enable-gpu", "--ignore-gpu-blocklist",
    "--use-gl=angle", "--use-angle=vulkan", "--enable-features=Vulkan"],
});
try {
  const page = await browser.newPage({ locale: "es-ES", viewport: { width: 1440, height: 930 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(45_000);
  const errors: string[] = [], uploaded: string[] = [];
  const tiles = new Map<string, Response>();
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === studio.origin && !url.pathname.includes("/pages/")) return route.continue();
    errors.push("Unexpected network request outside the local import flow");
    return route.abort();
  });
  page.on("response", response => {
    const url = new URL(response.url());
    if (!url.pathname.includes("/import/")) return;
    if (url.pathname.endsWith("/map")) tiles.set(url.searchParams.get("z")!, response);
    if (response.request().method() === "POST" && url.pathname.endsWith(".mca")) uploaded.push(basename(url.pathname));
  });
  const control = (id: string) => page.locator("#" + id);
  const value = async (id: string) => Number(await control(id).inputValue());
  async function drag(canvas: Locator, dx: number, dy: number) {
    const box = await canvas.boundingBox();
    assert(box && box.width > 2 * Math.abs(dx) && box.height > 2 * Math.abs(dy));
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 5 });
    await page.mouse.up();
  }
  async function mapReady() {
    await page.locator(".importer [role=alert], #crop-region:enabled").first().waitFor();
    const problem = page.locator(".importer [role=alert]");
    if (await problem.count()) assert.fail(await problem.innerText());
    await control("crop-map").waitFor();
  }
  const keys = (count: number) => page.waitForFunction(
    n => document.querySelectorAll("#flight-map [data-index]").length === n, count,
  );

  await page.goto(studio.href);
  assert.equal(await page.locator('meta[name="livecam-world"]').getAttribute("data-empty"), "1",
    "Start Studio without --world");
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), control("crop-open").click()]);
  assert(await chooser.element().evaluate(el => (el as HTMLInputElement).webkitdirectory));
  await chooser.setFiles(world);
  await mapReady();
  assert.deepEqual((await page.locator("#crop-region option").allTextContents()).sort(), expected);
  assert.equal(uploaded.length, 1, "The first view should load only the selected region");
  await control("crop-region").selectOption("r.0.1.mca");
  await mapReady();
  const x = await value("crop-x"), z = await value("crop-z");
  const tile = tiles.get("1");
  assert(tile && tile.ok());
  const bytes = await tile.body();
  assert.equal(bytes.length, 512 * 512 * 6);
  assert(x >= 0 && x < 512 && z >= 512 && z < 1024);
  const index = x + (z - 512) * 512;
  assert.equal(bytes[4 * index + 3], 255);
  assert(await control("crop-auto").isChecked());
  assert.equal(await value("crop-y"), bytes.readInt16LE(512 * 512 * 4 + 2 * index) + 3);

  const map = control("crop-map");
  const image = await map.screenshot();
  await page.locator(".importer .zoom button").first().click();
  assert(!image.equals(await map.screenshot()), "Zoom did not update the top-down map");
  await drag(map, 40, -24);
  assert((await value("crop-x")) > x && (await value("crop-z")) < z, "Dragging did not move the selection");
  await control("crop-auto").uncheck();
  for (const field of ["x", "z", "y", "radius", "height"] as const) {
    await control("crop-" + field).fill(String(crop[field]));
    await control("crop-" + field).press("Tab");
  }
  await control("crop-title").fill(crop.title);
  // The first tile depends on the file timestamps. Fetch a neighbor only if it is still missing.
  if (!tiles.has("0")) {
    await control("crop-more").click();
    await mapReady();
  }
  assert.deepEqual([...tiles.keys()].sort(), ["0", "1"]);
  assert.deepEqual(uploaded.slice().sort(), expected);
  console.log("Directory picker, real surface elevations, zoom, drag and adjacent map passed");

  const [built] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/build") && r.request().method() === "POST"),
    control("crop-build").click(),
  ]);
  assert(built.ok(), "Import build failed with HTTP " + built.status());
  assert.deepEqual(built.request().postDataJSON(), crop);
  await page.waitForURL(url => url.origin === studio.origin && url.pathname !== studio.pathname && url.pathname.endsWith("/studio/"));
  assert.deepEqual(uploaded.sort(), expected, "Building must reuse both uploaded regions");
  await keys(2);
  await control("flight-add").click();
  await keys(3);
  const yaw = await value("flight-yaw"), pitch = await value("flight-pitch");
  await drag(control("flight-preview"), 64, 24);
  const newYaw = await value("flight-yaw"), newPitch = await value("flight-pitch");
  assert(newYaw !== yaw && newPitch !== pitch, "Dragging the preview did not change the camera aim");
  await keys(3);
  await control("flight-project").click();
  assert.equal(await control("flight-title").inputValue(), crop.title);
  await control("flight-publisher").fill(credits.publisher);
  await control("flight-contact").fill(credits.contact);
  const endpoint = new URL("../path", page.url());
  const [applied] = await Promise.all([
    page.waitForResponse(r => r.url() === endpoint.href && r.request().method() === "POST"),
    control("flight-apply").click(),
  ]);
  assert(applied.ok());
  const posted = applied.request().postDataJSON() as CameraPath & { relative: boolean };
  assert.equal(posted.relative, true);
  assert.equal(posted.frames.length, 3);
  assert(Math.abs(posted.frames[1].yaw - newYaw) < .01 && Math.abs(posted.frames[1].pitch - newPitch) < .01);
  const { id } = await applied.json();
  await page.locator("#world-viewer[src*='path=']").waitFor();
  const url = new URL((await control("world-download").getAttribute("href"))!, page.url());
  assert.equal(url.searchParams.get("path"), id);

  const [download] = await Promise.all([page.waitForEvent("download"), control("world-download").click()]);
  assert.equal(await download.failure(), null);
  const archive = await JSZip.loadAsync(await Bun.file(await download.path()).arrayBuffer());
  assert.deepEqual(Object.keys(archive.files).sort(), ["index.html", "palette.gz", "render.js", "scene.json", "surface.gz"]);
  const manifest = await archive.file("scene.json")!.async("string");
  const scene: WorldScene = JSON.parse(manifest);
  assert.equal(scene.local, false);
  assert.equal(scene.title, crop.title);
  assert.equal(scene.publisher, credits.publisher);
  assert.equal(scene.contact, credits.contact);
  assert.deepEqual(scene.size, [192, 70, 192]);
  assert.deepEqual(scene.views[0].target, [96, 35, 96]);
  assert(scene.path && scene.path.frames.length === 3);
  for (const [i, frame] of scene.path.frames.entries()) {
    for (const [j, key] of (["x", "y", "z"] as const).entries()) {
      assert(frame[key] >= 0 && frame[key] < scene.size[j], "Found an absolute position in the exported path");
    }
    for (const key of ["x", "y", "z", "yaw", "pitch", "fov", "t"] as const) {
      assert(Math.abs(frame[key] - posted.frames[i][key]) < 1e-6, "ZIP changed camera field " + key);
    }
  }
  assert(scene.quads > 0 && scene.materials > 0);
  assert.equal(Bun.gunzipSync(await archive.file("surface.gz")!.async("arraybuffer")).length, scene.quads * 20);
  assert.equal(Bun.gunzipSync(await archive.file("palette.gz")!.async("arraybuffer")).length, scene.materials * 1024);
  const text = [manifest, await archive.file("index.html")!.async("string"), await archive.file("render.js")!.async("string")].join("\n");
  for (const token of [world, basename(world), "livecam-import-", "level.dat", ...expected]) {
    assert(!text.includes(token), "The ZIP exposed a local path or save file name");
  }
  assert.deepEqual(errors, []);
  console.log("Fresh crop, three relative camera keys, updated aim, credits and web-only ZIP passed");
} finally {
  await browser.close();
}
