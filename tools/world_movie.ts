/// <reference lib="dom" />
/** Offline clock for the standalone WebGL renderer. Never records the desktop or page chrome. */
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { chromium, type Page } from "playwright";
import { optBool, optFloat, optInt, optString, parseArgv, requiredString, UsageError } from "./args";
import { tagSphericalMp4 } from "./spherical_mp4";

const help = `bun tools/world_movie.ts --url http://127.0.0.1:PORT/KEY/web/ --out movie.mp4
  [--width 1920 --height 1080 --fps 30] [--start 0 --seconds 5]
  [--spherical] [--gpu auto|vulkan|gl|swiftshader]
Use a running studio:3d viewer URL with a camera path. The default is the whole route.
Spherical export uses an equirectangular 2:1 canvas (default 4096 x 2048).`;

type MovieWindow = Window & {
  livecamMovie?: { duration: number; projection?: string; draw: (seconds: number) => void };
};

export function movieOptions(argv: string[]) {
  const args = parseArgv(argv, ["spherical"]);
  const keys = ["url", "out", "width", "height", "fps", "start", "seconds", "spherical", "gpu"];
  if (args.positionals.length || [...args.options.keys()].some(k => !keys.includes(k))) throw new UsageError(help);
  const raw = requiredString(args, "url");
  if (!URL.canParse(raw)) throw new UsageError("Invalid --url");
  const url = new URL(raw);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password ||
      !/^\/[\w-]+\/(local|web)\/$/.test(url.pathname)) {
    throw new UsageError("Use a local viewer URL printed by studio:3d");
  }
  const out = resolve(requiredString(args, "out"));
  if (!out.toLowerCase().endsWith(".mp4")) throw new UsageError("--out must end in .mp4");
  const spherical = optBool(args, "spherical");
  url.searchParams.set("render", "1");
  if (spherical) url.searchParams.set("projection", "360");
  else url.searchParams.delete("projection");
  const width = optInt(args, "width") ?? (spherical ? 4096 : 1920);
  const height = optInt(args, "height") ?? (spherical ? width / 2 : 1080);
  if (![width, height].every(n => Number.isInteger(n) && n >= 2 && n <= 4096 && n % 2 === 0)) {
    throw new UsageError("Dimensions must be even integers from 2 to 4096");
  }
  if (spherical && width !== 2 * height) throw new UsageError("--spherical requires 2:1 dimensions");
  const fps = optInt(args, "fps") ?? 30;
  const start = optFloat(args, "start") ?? 0;
  const seconds = optFloat(args, "seconds");
  const gpu = optString(args, "gpu") ?? "auto";
  if (fps < 1 || fps > 60) throw new UsageError("--fps must be 1..60");
  if (!Number.isFinite(start) || start < 0 || (seconds !== undefined && (!Number.isFinite(seconds) || seconds <= 0))) {
    throw new UsageError("Use nonnegative --start and positive --seconds");
  }
  if (!["auto", "vulkan", "gl", "swiftshader"].includes(gpu)) throw new UsageError("Unknown --gpu renderer");
  return { url, out, spherical, width, height, fps, start, seconds, gpu };
}
type Options = ReturnType<typeof movieOptions>;
type Hooks = {
  signal?: AbortSignal;
  progress?: (current: number, total: number) => void;
  /** Browser-decoded 48 kHz stereo s16le starting at the first exported frame. */
  pcm?: Uint8Array;
};

export function frameCount(duration: number, { start, seconds, fps }: Pick<Options,"start"|"seconds"|"fps">) {
  if (!Number.isFinite(duration) || duration <= 0 || duration > 600) throw new Error("Invalid route duration");
  if (start >= duration) throw new UsageError("--start is beyond the route");
  const length = Math.min(seconds ?? duration, duration - start);
  return Math.max(1, Math.ceil(length * fps - 1e-8));
}

// Playwright's headless shell defaults to software WebGL on many Linux hosts.
// Probe a blank canvas first, then keep the same browser for the render.
async function openRenderer({ width, height, gpu }: Options, signal?: AbortSignal) {
  const choices = gpu !== "auto" ? [gpu] : process.platform === "linux" ?
    ["vulkan", "gl", "swiftshader"] : ["native", "swiftshader"];
  for (const choice of choices) {
    signal?.throwIfAborted();
    const args = choice === "swiftshader" ? ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"] :
      ["--enable-gpu", "--ignore-gpu-blocklist"];
    if (choice === "vulkan" || choice === "gl") args.push("--use-gl=angle", "--use-angle=" + choice);
    if (choice === "vulkan") args.push("--enable-features=Vulkan");
    const browser = await chromium.launch({ args });
    try {
      signal?.throwIfAborted();
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, serviceWorkers: "block" });
      const renderer = await page.evaluate(() => {
        const gl = document.createElement("canvas").getContext("webgl2");
        if (!gl) return "";
        const debug = gl.getExtension("WEBGL_debug_renderer_info");
        return String(gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER));
      });
      if (!renderer || (choice !== "swiftshader" && /swiftshader|llvmpipe/i.test(renderer))) {
        throw new Error("WebGL 2 acceleration unavailable");
      }
      console.log("WebGL", renderer);
      return { browser, page };
    } catch (error) {
      await browser.close();
      if (choice === choices.at(-1)) throw error;
    }
  }
  throw new Error("No WebGL 2 backend");
}

// Keep binary video data out of the DevTools JSON channel. Stage only the
// viewer's five files in memory, with their CSP. Everything stays on loopback.
// The temporary server cannot request other files or write anything to disk.
export async function frameChannel({ url, width, height }: Options, signal?: AbortSignal) {
  const path = "/" + crypto.randomUUID() + "/";
  const files = new Map<string, { data: ArrayBuffer; headers: Headers }>();
  await Promise.all(["", "render.js", "scene.json", "surface.gz", "palette.gz"].map(async name => {
    const source = new URL(name, url);
    if (!name || name === "scene.json") source.search = url.search;
    const res = await fetch(source, { redirect: "error", signal });
    if (!res.ok) throw new Error("Could not load 3D scene " + name);
    const data = await res.arrayBuffer();
    if (name === "scene.json" && !JSON.parse(new TextDecoder().decode(data)).path) {
      throw new Error("Select a camera route before exporting the video");
    }
    const headers = new Headers(res.headers);
    for (const key of ["content-encoding", "content-length", "transfer-encoding", "set-cookie"]) headers.delete(key);
    files.set(name, { data, headers });
  }));
  signal?.throwIfAborted();
  let next = 0;
  let busy = false;
  let pending: Uint8Array | undefined;
  const maxRequestBodySize = 65536 + width * height * 4;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize,
    async fetch(req, local) {
      const dest = new URL(req.url);
      const reject = () => new Response(null, { status: 403 });
      if (req.headers.get("host") !== local.url.host || !dest.pathname.startsWith(path) ||
          (req.headers.has("origin") && req.headers.get("origin") !== local.url.origin)) return reject();
      const name = dest.pathname.slice(path.length);
      const file = files.get(name);
      if (req.method === "GET" && file) return new Response(file.data, { headers: file.headers });
      const size = Number(req.headers.get("content-length"));
      if (req.method !== "POST" || name !== "frame/" + next || busy || pending ||
          req.headers.get("origin") !== local.url.origin || req.headers.get("sec-fetch-site") !== "same-origin" ||
          req.headers.get("content-type") !== "image/jpeg" || !Number.isSafeInteger(size) ||
          size < 4 || size > maxRequestBodySize) return reject();
      busy = true;
      try {
        const bytes = new Uint8Array(await req.arrayBuffer());
        if (bytes.length !== size || bytes[0] !== 255 || bytes[1] !== 216 ||
            bytes[size - 2] !== 255 || bytes[size - 1] !== 217) return reject();
        pending = bytes;
        return new Response(null, { status: 204 });
      } finally {
        busy = false;
      }
    },
  });
  return {
    url: new URL(path + url.search, server.url),
    close: () => server.stop(true),
    take(index: number) {
      if (!pending || index !== next) throw new Error("Missing or out-of-order canvas frame");
      const data = pending;
      pending = undefined;
      next++;
      return data;
    },
  };
}
type FrameChannel = Awaited<ReturnType<typeof frameChannel>>;

async function loadMovie(page: Page, url: URL, { width, height, spherical }: Options) {
  const response = await page.goto(url.href);
  if (!response?.ok()) throw new Error("Could not open the local 3D viewer");
  await page.waitForFunction(() => !!(window as MovieWindow).livecamMovie, undefined, { timeout: 20_000 })
    .catch(() => { throw new Error("Missing movie API. Open a 3D scene with a camera path and WebGL 2."); });
  const info = await page.evaluate(() => {
    const { duration, projection } = (window as MovieWindow).livecamMovie!;
    const canvas = document.querySelector("canvas")!;
    return { duration, projection, width: canvas.width, height: canvas.height };
  });
  if (info.width !== width || info.height !== height) throw new Error("Viewer canvas does not match requested dimensions");
  if ((info.projection === "360") !== spherical) throw new Error("Viewer projection does not match requested format");
  return info.duration;
}

type FrameSource = (index: number) => Promise<Uint8Array>;

async function encode(
  frame: FrameSource, dir: string, count: number,
  { fps, spherical }: Options, { signal, progress, pcm }: Hooks,
) {
  signal?.throwIfAborted();
  const raw = join(dir, "encoded.mp4");
  const audio = join(dir, "audio.pcm");
  if (pcm) {
    if (!pcm.byteLength || pcm.byteLength % 4) throw new Error("Incomplete stereo samples");
    await writeFile(audio, pcm, { mode: 0o600, flag: "wx", signal });
    signal?.throwIfAborted();
  }
  // Count the actual encoded frames, including a partial final frame. AAC needs
  // the MP4 edit list to compensate for encoder delay at the start of the clip.
  const samples = Math.round(count * 48000 / fps);
  const encoder = Bun.spawn([
    "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror",
    "-f", "image2pipe", "-framerate", String(fps), "-c:v", "mjpeg", "-threads", "1", "-i", "pipe:0",
    ...(pcm ? [
      "-f", "s16le", "-ar", "48000", "-ac", "2", "-i", audio,
      "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "256k",
      "-af", `apad=whole_len=${samples},atrim=end_sample=${samples}`, "-movie_timescale", "48000",
    ] : ["-an", "-use_editlist", "0"]),
    "-filter_threads", "2", "-vf", "scale=in_range=pc:in_color_matrix=bt601:out_range=tv:out_color_matrix=bt709,setsar=1",
    "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
    "-c:v", "libx264", "-preset", "veryfast", "-threads", "4", "-profile:v", "high", "-crf", "16",
    "-bf", "2", "-g", String(Math.max(1, Math.round(fps / 2))),
    "-movflags", spherical ? "+negative_cts_offsets" : "+negative_cts_offsets+faststart", raw,
  ], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  const errors = new Response(encoder.stderr).text();
  const stop = () => {
    if (encoder.exitCode === null && !encoder.killed) encoder.kill("SIGKILL");
  };
  signal?.addEventListener("abort", stop, { once: true });
  const began = performance.now();
  let lastReport = began;
  try {
    for (let i = 0; i < count; i++) {
      signal?.throwIfAborted();
      const jpeg = await frame(i);
      signal?.throwIfAborted();
      if (encoder.exitCode !== null) throw new Error("Encoder exited during render");
      encoder.stdin.write(jpeg);
      await encoder.stdin.flush();
      progress?.(i + 1, count);
      const now = performance.now();
      if (i === 4 || i + 1 === count || now - lastReport > 5000) {
        const rate = (i + 1) * 1000 / (now - began);
        console.log(`${i + 1}/${count} frames · ${rate.toFixed(1)} fps · ~${Math.ceil((count - i - 1) / rate)}s remaining`);
        lastReport = now;
      }
    }
    await encoder.stdin.end();
    if (await encoder.exited !== 0) throw new Error("Encoding failed");
    return raw;
  } catch (error) {
    stop();
    await encoder.exited;
    signal?.throwIfAborted();
    const detail = (await errors).trim().slice(-500);
    if (detail) throw new Error(`${error} (FFmpeg: ${detail})`);
    throw error;
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

/** Encode and tag in a private directory, publishing only a complete movie. */
export async function writeMovie(options: Options, count: number, frame: FrameSource, hooks: Hooks = {}) {
  const { out, spherical } = options;
  const dir = await mkdtemp(join(dirname(out), ".movie-"));
  try {
    const raw = await encode(frame, dir, count, options, hooks);
    const tagged = join(dir, "spherical.mp4");
    hooks.signal?.throwIfAborted();
    if (spherical) await tagSphericalMp4(raw, tagged);
    // Link only a finished file, without replacing any previous recording.
    hooks.signal?.throwIfAborted();
    await link(spherical ? tagged : raw, out);
    console.log(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function renderWorldMovie(options: Options, hooks: Hooks = {}) {
  const { signal, progress } = hooks;
  signal?.throwIfAborted();
  const { out, width, height, spherical, fps } = options;
  if (await Bun.file(out).exists()) throw new Error("Output already exists. Choose another --out path.");
  await mkdir(dirname(out), { recursive: true });
  const { browser, page } = await openRenderer(options, signal);
  const close = () => { void browser.close().catch(() => {}); };
  signal?.addEventListener("abort", close, { once: true });
  let channel: FrameChannel | undefined;
  try {
    signal?.throwIfAborted();
    channel = await frameChannel(options, signal);
    const count = frameCount(await loadMovie(page, channel.url, options), options);
    progress?.(0, count);
    console.log(`${width}×${height} at ${fps} fps · ${count} frames · ${spherical ? "360°" : "flat"}`);
    const source = channel;
    await writeMovie(options, count, async i => {
      await page.evaluate(async ({ t, index }) => {
        (window as MovieWindow).livecamMovie!.draw(t);
        const canvas = document.querySelector("canvas")!;
        if (canvas.getContext("webgl2")?.isContextLost()) throw new Error("WebGL context lost");
        const frame = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", .97));
        if (!frame || !(await fetch("./frame/" + index, { method: "POST", body: frame })).ok) {
          throw new Error("Canvas transfer failed");
        }
      }, { t: options.start + i / fps, index: i });
      return source.take(i);
    }, hooks);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", close);
    channel?.close();
    await browser.close();
  }
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2);
    if (argv.includes("--help") || argv.includes("-h")) console.log(help);
    else await renderWorldMovie(movieOptions(argv));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
