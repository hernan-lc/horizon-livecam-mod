import { expect, test } from "bun:test";
import { buildTour, captureTour } from "./tourPack";

// No browser required for the layout and media-lifetime tests. Encode the
// draw rectangle itself so we can verify every tile's source coordinates.
class Canvas {
  coords: number[] = [];
  constructor(public width: number, public height: number) {}
  getContext() {
    return { canvas: this, drawImage: (_source: unknown, ...args: number[]) => { this.coords = args; } };
  }
  async convertToBlob({ type }: { type: string }) {
    return new Blob([JSON.stringify(this.coords)], { type });
  }
}

async function withCanvas(run: () => Promise<void>) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "OffscreenCanvas");
  Object.defineProperty(globalThis, "OffscreenCanvas", { value: Canvas, configurable: true });
  try { await run(); }
  finally {
    if (original) Object.defineProperty(globalThis, "OffscreenCanvas", original);
    else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
  }
}

function frame(width: number, height = width / 2) {
  return { source: new Canvas(width, height) as unknown as OffscreenCanvas, title: "../test" };
}

test("the tour includes a small preview and a complete grid per supported level", () => withCanvas(async () => {
  const { manifest, files } = await buildTour([frame(2048), frame(4096)], "Tour");
  expect(JSON.parse(await files["manifest.json"].text())).toEqual(manifest);
  expect(manifest.version).toBe(1);
  expect(manifest.title).toBe("Tour");
  expect(Object.keys(files)).toHaveLength(51);
  for (const [i, scene] of manifest.scenes.entries()) {
    expect(scene.preview).toBe(`s${i}/preview.webp`);
    expect(JSON.parse(await files[scene.preview].text())).toEqual([0, 0, 1024, 512]);
    expect(scene.levels).toHaveLength(i + 1);
    for (const [level, grid] of scene.levels.entries()) {
      const span = i === 1 && level === 0 ? 1024 : 512;
      expect(grid).toEqual({ cols: 4 << level, rows: 2 << level, tileSize: 512, pattern: `s${i}/l${level}/{x}-{y}.webp` });
      for (let x = 0; x < grid.cols; x++) for (let y = 0; y < grid.rows; y++) {
        const tile = files[grid.pattern.replace("{x}", String(x)).replace("{y}", String(y))];
        expect(tile.type).toBe("image/webp");
        expect(JSON.parse(await tile.text())).toEqual([x * span, y * span, span, span, 0, 0, 512, 512]);
      }
    }
  }
}));

function media() {
  let time = 0.75;
  const seeks: number[] = [];
  const video = Object.assign(new EventTarget(), {
    videoWidth: 2048, videoHeight: 1024, currentSrc: "blob:private", readyState: 4, duration: 4, paused: false, isConnected: true,
    pause() { video.paused = true; },
    async play() { video.paused = false; },
  });
  Object.defineProperty(video, "currentTime", {
    get: () => time,
    set: (t: number) => {
      seeks.push(time = t);
      queueMicrotask(() => video.dispatchEvent(new Event("seeked")));
    },
  });
  return { video: video as unknown as HTMLVideoElement, seeks };
}

test("sampled views respect the selected order, omit media URLs and restore playback", () => withCanvas(async () => {
  const { video, seeks } = media();
  const progress: number[][] = [];
  const { manifest } = await captureTour(video, [1.25, 0, 4], "Tour", (i, n) => progress.push([i, n]));
  expect(manifest.scenes.map(s => s.title)).toEqual(["0:01.25", "0:00.00", "0:04.00"]);
  expect(JSON.stringify(manifest)).not.toContain(video.currentSrc);
  expect(progress).toEqual([[1, 3], [2, 3], [3, 3]]);
  expect(seeks).toEqual([1.25, 0, 3.999, 0.75]);
  expect(video.paused).toBe(false);
}));

test("reject unusable frames and invalid timestamps before the first seek", () => withCanvas(async () => {
  await expect(buildTour([], "")).rejects.toThrow();
  await expect(buildTour([frame(1920, 1080)], "")).rejects.toThrow("2:1");
  const { video, seeks } = media();
  for (const times of [[], [0, NaN], [-0.1], [5]]) await expect(captureTour(video, times, "")).rejects.toThrow();
  expect(seeks).toEqual([]);
}));

test("a detached player cancels export without starting any more seeks", () => withCanvas(async () => {
  const { video, seeks } = media();
  await expect(captureTour(video, [0, 1], "", () => {
    Object.defineProperty(video, "isConnected", { value: false });
    video.dispatchEvent(new Event("emptied"));
  })).rejects.toThrow();
  expect(seeks).toEqual([0]);
  expect(video.paused).toBe(true);
}));

test("a failed export restores the cursor and leaves paused media paused", () => withCanvas(async () => {
  const { video, seeks } = media();
  video.pause();
  await expect(captureTour(video, [1, 2], "", () => { throw new Error("cancelled"); })).rejects.toThrow("cancelled");
  expect(seeks).toEqual([1, 0.75]);
  expect(video.paused).toBe(true);
}));
