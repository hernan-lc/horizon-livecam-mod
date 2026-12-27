/// <reference lib="dom" />
/** Exercise the production editor with a real, locally recorded 2:1 MP4. */
import assert from "node:assert/strict";
import { basename, resolve } from "node:path";
import { chromium } from "playwright";
import { previewStudio } from "./studio_360";
import { parseArgv, requiredString } from "./args";

const path = resolve(requiredString(parseArgv(process.argv.slice(2)), "file"));
const preview = await previewStudio(path);
const browser = await chromium.launch({ headless: true, args: [
  process.env.LIVECAM_SOFTWARE_VIEW ? "--disable-webgl" : "--enable-unsafe-swiftshader",
] });
try {
  const origin = new URL(preview.url).origin;
  const video = preview.url + "preview.mp4";
  for (const route of ["/", "/preview.mp4", "/v1/status", "/render/360"]) {
    assert.equal((await fetch(origin + route)).status, 404);
  }
  assert.equal((await fetch(video, { method: "POST" })).status, 403);
  assert.equal((await fetch(video, { headers: { Origin: "https://example.org" } })).status, 403);
  const part = await fetch(video, { headers: { Range: "bytes=4-7" } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), "ftyp");

  const page = await browser.newPage({ locale: "es-ES", viewport: { width: 1366, height: 820 } });
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", r => { if (r.method() !== "GET") errors.push(r.method()); });
  await page.goto(preview.url);
  const dialog = page.locator("dialog[open]");
  const canvas = dialog.locator("canvas");
  const slider = dialog.locator("input[type=range]:enabled");
  const player = dialog.locator("video");
  await slider.waitFor({ timeout: 15000 });
  assert.equal(await dialog.locator("#spherical-save").getAttribute("download"), basename(path));
  const before = await canvas.screenshot();
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + box.width * .7, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * .25, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  assert(!before.equals(await canvas.screenshot()), "drag must change the view");
  await canvas.press("Home");
  await dialog.getByLabel("Repetir").check();
  assert(await player.evaluate(el => (el as HTMLVideoElement).loop));
  await canvas.press("Space");
  await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>("dialog[open] video")?.currentTime ?? 0) > .1);
  await canvas.press("Space");
  await slider.press("Home");
  await page.waitForFunction(() => document.querySelector<HTMLVideoElement>("dialog[open] video")?.currentTime === 0);
  const expand = dialog.getByRole("button", { name: "Alternar pantalla completa" });
  await expand.click();
  await page.waitForFunction(() => !!document.fullscreenElement);
  await expand.click();
  await page.waitForFunction(() => !document.fullscreenElement);
  if (process.env.LIVECAM_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.LIVECAM_SCREENSHOTS, "preview-360.png") });
  await dialog.getByRole("button", { name: "Cerrar vídeo" }).click();
  await dialog.locator("#spherical-file").setInputFiles({ name: "empty.mp4", mimeType: "video/mp4", buffer: Buffer.alloc(0) });
  await dialog.getByRole("alert").waitFor();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), dialog.locator("#spherical-browse").click()]);
  await chooser.setFiles(path);
  await slider.waitFor();
  assert((await player.evaluate(el => (el as HTMLVideoElement).currentSrc)).startsWith("blob:"));
  await canvas.press("Escape");
  await page.locator("#spherical-open").click();
  await slider.waitFor();
  for (const width of [320, 680, 1440]) {
    await page.setViewportSize({ width, height: 740 });
    assert(await dialog.evaluate(el => el.clientWidth >= el.scrollWidth), "dialog overflow at " + width);
  }
  const [download] = await Promise.all([page.waitForEvent("download"), dialog.locator("#spherical-save").click()]);
  assert.equal(download.suggestedFilename(), basename(path));
  assert.equal(Bun.file(await download.path()).size, Bun.file(path).size);
  assert.deepEqual(errors, []);
  console.log("360° preview passed. Playback, drag, seek, loop, fullscreen, file picker, reopen and download.");
} finally {
  await browser.close();
  await preview.close();
}
