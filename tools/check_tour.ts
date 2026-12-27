/// <reference lib="dom" />
/** Opt-in smoke test for an extracted static tour. No game or Studio server needed. */
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright";
import { parseArgv, requiredString } from "./args";

const root = realpathSync(requiredString(parseArgv(process.argv.slice(2)), "dir"));
const screenshots = process.env.LIVECAM_SCREENSHOTS;
const files = new Map<string, ReturnType<typeof Bun.file>>();
const tiles = new Set<string>();
let totalBytes = 0;

// Only serve known static files. Never resolve a request pathname on disk.
function collect(prefix = "") {
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (entry.isDirectory()) {
      collect(name + "/");
      continue;
    }
    assert(entry.isFile() && /^(?:index\.html|manifest\.json|[\w/-]+\.webp)$/.test(name), `Unexpected tour entry: ${name}`);
    const file = Bun.file(join(root, name));
    assert(file.size > 0, `Empty file: ${name}`);
    totalBytes += file.size;
    files.set("/" + name, file);
  }
}
collect();
const manifest = await files.get("/manifest.json")?.json();
assert(manifest?.version === 1 && manifest.scenes?.length, "Expected a version 1 tour");
const first = manifest.scenes[0];
for (const level of first.levels) {
  assert([4, 8].includes(level.cols) && level.rows === level.cols / 2, "Invalid tile grid");
  for (let y = 0; y < level.rows; y++) {
    for (let x = 0; x < level.cols; x++) {
      const tile = "/" + level.pattern.replace("{x}", String(x)).replace("{y}", String(y));
      assert(files.has(tile), `Missing tile: ${tile}`);
      tiles.add(tile);
    }
  }
}

// Inspect a crop of the actual Chromium screenshot. WebGL drawing buffers can
// be cleared between frames, and a changed focus ring alone is not rotation.
async function sample(page: Page) {
  const png = await page.screenshot({ clip: { x: 240, y: 160, width: 800, height: 400 } });
  return page.evaluate(async encoded => {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 32;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0, 64, 32);
    image.close();
    return Array.from(ctx.getImageData(0, 0, 64, 32).data);
  }, png.toString("base64"));
}

const requested = new Set<string>();
let servedBytes = 0;
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(req, listener) {
    const url = new URL(req.url);
    if (req.method !== "GET" || req.headers.get("host") !== listener.url.host ||
        (req.headers.has("origin") && req.headers.get("origin") !== listener.url.origin)) {
      return new Response(null, { status: 403 });
    }
    const file = files.get(url.pathname);
    if (!file) return new Response(null, { status: 404 });
    requested.add(url.pathname);
    servedBytes += file.size;
    return new Response(file);
  },
});
try {
  const browser = await chromium.launch({ headless: true, args: ["--enable-unsafe-swiftshader"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, serviceWorkers: "block" });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === server.url.origin) return route.continue();
      errors.push("External request: " + url.href);
      return route.abort();
    });
    await page.goto(new URL("index.html", server.url).href, { waitUntil: "networkidle" });
    assert.deepEqual(errors, []);
    assert(requested.has("/" + first.preview), "Expected a panorama preview");
    assert(![...requested].some(path => /^\/s[1-9]/.test(path)), "Other views should load on demand");
    const initialTiles = [...requested].filter(path => tiles.has(path)).length;
    assert(initialTiles > 0 && initialTiles < tiles.size, `Loaded ${initialTiles} of ${tiles.size} tiles at startup`);
    const initialBytes = servedBytes;
    const before = await sample(page);
    const colors = new Set<number>();
    for (let i = 0; i < before.length; i += 4) {
      colors.add((before[i] << 16) | (before[i + 1] << 8) | before[i + 2]);
    }
    assert(colors.size > 32, "Expected a rendered panorama with varied colors");
    if (screenshots) {
      mkdirSync(screenshots, { recursive: true });
      await page.screenshot({ path: resolve(screenshots, "tour.png") });
    }
    await page.mouse.move(940, 360);
    await page.mouse.down();
    await page.mouse.move(340, 360, { steps: 8 });
    await page.mouse.up();
    await page.waitForLoadState("networkidle");
    const after = await sample(page);
    const changed = after.filter((value, i) => Math.abs(value - before[i]) > 8).length;
    assert(changed > before.length * .05, "Dragging did not change the panorama");
    if (screenshots) await page.screenshot({ path: resolve(screenshots, "tour-turned.png") });
    if (manifest.scenes.length > 1) {
      const next = new URL(manifest.scenes[1].preview, server.url).href;
      const [response] = await Promise.all([
        page.waitForResponse(next, { timeout: 10_000 }),
        page.locator("select").selectOption({ index: 1 }),
      ]);
      assert(response.ok(), "Second scene did not load");
    }
    assert.deepEqual(errors, []);
    console.log("Static tour passed", { initialBytes, totalBytes, initialTiles, firstSceneTiles: tiles.size });
  } finally {
    await browser.close();
  }
} finally {
  await server.stop(true);
}
