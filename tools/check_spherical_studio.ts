/// <reference lib="dom" />
/** Opt-in test against an already-open native test world, through Studio controls. */
import { chromium } from "playwright";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { studioWorker } from "./studio_360";
import { requiredString, parseArgv, optString } from "./args";

const args = parseArgv(process.argv.slice(2), ["replay", "viewer"]);
const socket = requiredString(args, "socket");
const width = optString(args, "width") ?? "2048";
const seconds = Number(optString(args, "seconds") ?? "1");
const start = optString(args, "project-from")?.split(",").map(Number);
if (start && (start.length !== 3 || !start.every(Number.isFinite) || args.options.has("replay"))) {
  throw new Error("Use either --project-from X,Y,Z or --replay");
}
const folder = resolve("recordings/360");
const key = crypto.randomUUID();
const worker = studioWorker({ key, socket, folder });
const browser = await chromium.launch({ headless: true, args: ["--enable-unsafe-swiftshader"] });
const server = Bun.serve({ hostname: "127.0.0.1", port: 8766, fetch: worker.fetch });
try {
  const page = await browser.newPage({ locale: "es-ES", viewport: { width: 1366, height: 820 } });
  page.on("pageerror", e => console.error(e.message));
  await page.goto(`http://127.0.0.1:8766/#render=${key}`);
  if (start) {
    await page.locator("#timeline-new-shot").click();
    for (const offset of [0, 1]) {
      const values = { x: start[0]! + offset, y: start[1]! + offset, z: start[2]!, yaw: offset * 15, pitch: 0 };
      for (const [field, value] of Object.entries(values)) await page.locator("#" + field).fill(String(value));
      await page.locator("#path-add-current").click();
    }
    await page.locator("#path-duration").fill("1");
    await page.locator("#path-duration").press("Tab");
  }
  await page.locator("#spherical-open").click();
  if (args.options.has("replay")) await page.locator("#spherical-source").selectOption("replay");
  if (start) await page.locator("#spherical-source").selectOption("project");
  else await page.locator("#spherical-duration").fill(String(seconds));
  await page.locator("#spherical-width").selectOption(width);
  await page.locator("#spherical-fps").selectOption("24");
  await page.screenshot({ path: join(folder, "studio-360.png") });
  await page.locator("#spherical-start").click();
  const link = page.locator("#spherical-download");
  const alert = page.locator('dialog[open] [role="alert"]');
  await link.or(alert).first().waitFor({ timeout: 600_000 });
  if (!await link.isVisible()) throw new Error(await alert.first().innerText());
  if (args.options.has("viewer")) {
    const canvas = page.locator("dialog[open] canvas");
    await page.locator("dialog[open] input[type=range]:enabled").waitFor();
    await canvas.press("ArrowRight");
    await page.screenshot({ path: join(folder, "viewer-360.png") });
    await canvas.press("Home");
    await canvas.press("Space");
    await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>("dialog[open] video")?.currentTime ?? 0) > .1);
  }
  const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
  const path = await download.path();
  const { streams: [video] } = JSON.parse(execFileSync("ffprobe", [
    "-v", "error", "-show_streams", "-of", "json", path,
  ], { encoding: "utf8" }));
  assert.equal(video.width, Number(width));
  assert.equal(video.height, Number(width) / 2);
  assert.equal(video.nb_frames, String(24 * (start ? 1 : seconds)));
  assert.equal(Number(video.start_time), 0);
  assert.equal(Number(video.duration), start ? 1 : seconds);
  assert.equal(video.codec_name, "h264");
  assert(video.side_data_list.some((item: {projection?: string}) => item.projection === "equirectangular"));
  execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", path, "-f", "null", "-"]);
  console.log("Verified", join(folder, download.suggestedFilename()), video.width, video.nb_frames, video.duration);
} finally {
  await browser.close();
  await worker.close();
  await server.stop(true);
}
