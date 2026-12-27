/** A tour contains only rendered panorama pixels, titles and the paths to the tiles. */
type Level = { cols: number; rows: number; tileSize: number; pattern: string };
type Scene = { title: string; preview: string; levels: Level[] };
export type TourManifest = { version: 1; title: string; scenes: Scene[] };
export type TourPack = { manifest: TourManifest; files: Record<string, Blob> };
type Frame = { source: CanvasImageSource; title: string };
type Progress = (done: number, total: number) => void;
const TILE = 512;

function panoramaWidth(source: CanvasImageSource): number {
  const pixels = (value: number | SVGAnimatedLength) => typeof value === "number" ? value : value.baseVal.value;
  const [w, h] = "videoWidth" in source ? [source.videoWidth, source.videoHeight]
    : "naturalWidth" in source ? [source.naturalWidth, source.naturalHeight]
    : "displayWidth" in source ? [source.displayWidth, source.displayHeight]
    : [pixels(source.width), pixels(source.height)];
  if (!w || w !== 2 * h) throw new Error("Expected a loaded 2:1 panorama");
  return w >= 4096 ? 4096 : 2048;
}

function canvas(width: number, height: number) {
  const ctx = new OffscreenCanvas(width, height).getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Canvas unavailable");
  ctx.imageSmoothingQuality = "high";
  return ctx;
}

async function webp(ctx: OffscreenCanvasRenderingContext2D) {
  const blob = await ctx.canvas.convertToBlob({ type: "image/webp", quality: 0.83 });
  if (blob.type !== "image/webp" || !blob.size) throw new Error("WebP encoding unavailable");
  return blob;
}

async function assemble(count: number, frame: (i: number) => Frame | Promise<Frame>,
  title: string, progress?: Progress, check?: () => void): Promise<TourPack> {
  if (!count) throw new Error("Choose at least one view");
  const manifest: TourManifest = { version: 1, title, scenes: [] };
  const files: Record<string, Blob> = {};
  const preview = canvas(1024, 512);
  const tile = canvas(TILE, TILE);
  let image: OffscreenCanvasRenderingContext2D | undefined;
  for (let i = 0; i < count; i++) {
    const { source, title: label } = await frame(i);
    check?.();
    const width = panoramaWidth(source);
    // Freeze the source before the first async encode, even for a playing video.
    if (image?.canvas.width !== width) image = canvas(width, width / 2);
    image.drawImage(source, 0, 0, width, width / 2);
    const scene: Scene = { title: label, preview: `s${i}/preview.webp`, levels: [] };
    preview.drawImage(image.canvas, 0, 0, 1024, 512);
    files[scene.preview] = await webp(preview);

    for (let cols = 4; cols * TILE <= width; cols *= 2) {
      const rows = cols / 2;
      const span = width / cols;
      const dir = `s${i}/l${scene.levels.length}`;
      scene.levels.push({ cols, rows, tileSize: TILE, pattern: dir + "/{x}-{y}.webp" });
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          check?.();
          tile.drawImage(image.canvas, x * span, y * span, span, span, 0, 0, TILE, TILE);
          files[`${dir}/${x}-${y}.webp`] = await webp(tile);
        }
      }
    }
    check?.();
    manifest.scenes.push(scene);
    progress?.(i + 1, count);
  }
  files["manifest.json"] = new Blob([JSON.stringify(manifest)], { type: "application/json" });
  return { manifest, files };
}

export async function buildTour(frames: Frame[], title: string, onProgress?: Progress) {
  return assemble(frames.length, i => frames[i], title, onProgress);
}

function seek(video: HTMLVideoElement, time: number, signal: AbortSignal) {
  if (!video.seeking && video.readyState >= 2 && video.currentTime === time) return;
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("Timed out seeking video")), 20_000);
    const abort = () => finish(signal.reason);
    const ready = () => finish();
    function finish(error?: unknown) {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      video.removeEventListener("seeked", ready);
      if (error) reject(error);
      else resolve();
    }
    signal.addEventListener("abort", abort);
    video.addEventListener("seeked", ready);
    try { video.currentTime = time; }
    catch (e) { finish(e); }
  });
}

/** Sample in the given order, in seconds. Only one full-size frame is held at a time. */
export async function captureTour(video: HTMLVideoElement, times: number[], title: string, onProgress?: Progress) {
  const { duration, currentTime, paused, currentSrc, isConnected } = video;
  if (!Number.isFinite(duration) || duration <= 0 || video.readyState < 2 || video.error)
    throw new Error("Wait for the video to load");
  // The last evenly spaced cursor can round a fraction beyond the media end.
  if (!times.length || times.some(t => !Number.isFinite(t) || t < 0 || t > duration + Number.EPSILON * duration))
    throw new Error("Choose times within the video");
  panoramaWidth(video);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const check = () => {
    if ((isConnected && !video.isConnected) || currentSrc !== video.currentSrc || video.error || !video.readyState) cancel();
    controller.signal.throwIfAborted();
  };
  const events = ["emptied", "abort", "error"];
  for (const event of events) video.addEventListener(event, cancel);
  video.pause();
  try {
    return await assemble(times.length, async i => {
      check();
      await seek(video, Math.min(times[i], Math.max(0, duration - 0.001)), controller.signal);
      const cs = Math.round(times[i] * 100);
      const label = Math.floor(cs / 6000) + ":" + ((cs % 6000) / 100).toFixed(2).padStart(5, "0");
      return { source: video, title: label };
    }, title, onProgress, check);
  } finally {
    try {
      check();
      await seek(video, currentTime, controller.signal);
      if (!paused) await video.play().catch(() => {});
    } finally {
      for (const event of events) video.removeEventListener(event, cancel);
    }
  }
}
