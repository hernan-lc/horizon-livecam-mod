/**
 * Optional Linux/X11 preview source, not a server mod or a camera-control bridge.
 * The operator explicitly selects one window on an isolated X display.
 */
import { randomBytes } from "node:crypto";
import { isMainModule, optInt, optString, parseArgv, requiredString, UsageError } from "./args";

const LOOPBACK = "127.0.0.1";
const DEFAULT_FPS = 30;
const MAX_FPS = 60;
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_VIEWERS = 4;
const QUEUED_FRAMES_PER_VIEWER = 1;
const JPEG_START = Buffer.from([0xff, 0xd8]);
const JPEG_END = Buffer.from([0xff, 0xd9]);
const STUDIO_ORIGIN_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const HELP = "Usage: bun run tools/native_window_preview.ts --display :N --window-id XID [--studio-origin http://127.0.0.1:8765] [--fps 30] [--ffmpeg-path ffmpeg]";

export function readOptions(args: string[]) {
  const parsed = parseArgv(args);
  if (parsed.help) return null;
  const allowed = new Set(["display", "window-id", "studio-origin", "fps", "ffmpeg-path"]);
  if (parsed.positionals.length || [...parsed.options.keys()].some(key => !allowed.has(key))) {
    throw new UsageError("Unexpected arguments.");
  }
  const display = requiredString(parsed, "display");
  const windowId = requiredString(parsed, "window-id");
  const origin = optString(parsed, "studio-origin") ?? "http://127.0.0.1:8765";
  const fps = optInt(parsed, "fps", { defaultValue: DEFAULT_FPS })!;
  if (!/^:[1-9]\d{0,3}$/.test(display)) throw new UsageError("Use an isolated local X11 display, not :0 or a remote display.");
  if (!/^(?:[1-9]\d{0,9}|0x[0-9a-f]{1,8})$/i.test(windowId) || Number(windowId) === 0 || Number(windowId) > 0xffffffff) {
    throw new UsageError("Provide the explicit X11 window ID.");
  }
  if (!STUDIO_ORIGIN_PATTERN.test(origin) || new URL(origin).origin !== origin) throw new UsageError("Studio origin must be an exact localhost HTTP origin.");
  if (fps < 1 || fps > MAX_FPS) throw new UsageError(`Frame rate must be between 1 and ${MAX_FPS}.`);
  return { display, windowId, origin, fps, ffmpeg: optString(parsed, "ffmpeg-path") ?? "ffmpeg" };
}

/** Bound pending memory even if the capture source exits partway through a JPEG. */
export function jpegFramer(pushFrame: (frame: Buffer) => void) {
  let buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  return (chunk: Uint8Array) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      const start = buffered.indexOf(JPEG_START);
      if (start < 0) { buffered = buffered.subarray(-1); return; }
      const end = buffered.indexOf(JPEG_END, start + JPEG_START.length);
      if (end < 0) {
        buffered = buffered.length - start > MAX_FRAME_BYTES ? Buffer.alloc(0) : buffered.subarray(start);
        return;
      }
      if (end + JPEG_END.length - start <= MAX_FRAME_BYTES) pushFrame(buffered.subarray(start, end + JPEG_END.length));
      buffered = buffered.subarray(end + JPEG_END.length);
    }
  };
}

const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Horizon native preview</title><link rel="stylesheet" href="./viewer.css"><script defer src="./viewer.js"></script>
<canvas aria-label="Live Horizon preview"></canvas><p role="status">Waiting for Horizon…</p></html>`;
const css = "html,body{height:100%;margin:0;background:#101217}body{display:grid;place-items:center}canvas{width:100%;height:100%;object-fit:contain;min-height:0;min-width:0}p{position:fixed;padding:6px 9px;border-radius:4px;background:#202229;color:#fff;font:14px system-ui}";
const js = `"use strict";
const canvas = document.querySelector("canvas");
const ctx = canvas.getContext("2d", { alpha: false });
const status = document.querySelector("p");
const url = new URL("./feed", location.href);
url.protocol = "ws:";
const socket = new WebSocket(url);
socket.binaryType = "arraybuffer";
let latest = null, drawing = false;
socket.onmessage = ({ data }) => { latest = data; };
socket.onclose = () => { status.hidden = false; status.textContent = "Native preview disconnected. Reload once it is available."; };
async function draw() {
  requestAnimationFrame(draw);
  if (!latest || drawing) return;
  const data = latest; latest = null; drawing = true;
  let frame;
  try {
    frame = await createImageBitmap(new Blob([data], { type: "image/jpeg" }));
    if (frame.width !== canvas.width || frame.height !== canvas.height) {
      canvas.width = frame.width; canvas.height = frame.height;
    }
    ctx.drawImage(frame, 0, 0);
    if (socket.readyState === WebSocket.OPEN) status.hidden = true;
  } catch {
    status.hidden = false;
    status.textContent = "Waiting for the next frame…";
  } finally {
    if (frame) frame.close();
    drawing = false;
  }
}
requestAnimationFrame(draw);`;

async function main(): Promise<void> {
  const options = readOptions(process.argv.slice(2));
  if (!options) { console.log(HELP); return; }
  const secretPath = "/native-preview/" + randomBytes(24).toString("hex") + "/";
  const viewers = new Set<Bun.ServerWebSocket<null>>();
  let latestFrame: Buffer | undefined;
  const server = Bun.serve<null>({
    hostname: LOOPBACK, port: 0,
    websocket: {
      idleTimeout: 0,
      open(client) { viewers.add(client); if (latestFrame) client.sendBinary(latestFrame, false); },
      close(client) { viewers.delete(client); },
      message() {}, // read-only
      perMessageDeflate: false,
    },
    fetch(req, current) {
      const origin = `http://${LOOPBACK}:${current.port}`;
      const url = new URL(req.url);
      if (req.method !== "GET" || req.headers.get("host") !== url.host || url.origin !== origin || !url.pathname.startsWith(secretPath)) {
        return new Response(null, { status: 404 });
      }
      const route = url.pathname.slice(secretPath.length);
      const headers = {
        "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": `default-src 'none'; script-src 'self'; style-src 'self'; connect-src ws://${LOOPBACK}:${current.port}; frame-ancestors 'self' ${options.origin}; base-uri 'none'; form-action 'none'`,
      };
      if (route === "feed") {
        if (req.headers.get("origin") !== origin || viewers.size >= MAX_VIEWERS) return new Response(null, { status: 403 });
        return current.upgrade(req, { data: null }) ? undefined : new Response(null, { status: 400 });
      }
      if (route === "") return new Response(html, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
      if (route === "viewer.js") return new Response(js, { headers: { ...headers, "Content-Type": "text/javascript" } });
      if (route === "viewer.css") return new Response(css, { headers: { ...headers, "Content-Type": "text/css" } });
      return new Response(null, { status: 404, headers });
    },
  });
  let ffmpeg: Bun.Subprocess<"ignore", "pipe", "inherit">;
  try {
    ffmpeg = Bun.spawn([
    options.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin",
    "-f", "x11grab", "-window_id", options.windowId, "-draw_mouse", "0",
    "-framerate", String(options.fps), "-i", options.display, "-an",
    "-vcodec", "mjpeg", "-threads", "2", "-q:v", "5", "-f", "image2pipe", "pipe:1",
    ], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  } catch (error) {
    server.stop(true);
    throw error;
  }
  const close = () => { ffmpeg.kill(); server.stop(true); };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  console.log(`Native preview for Studio: http://${LOOPBACK}:${server.port}${secretPath}`);
  const parse = jpegFramer(frame => {
    latestFrame = frame;
    for (const client of viewers) {
      if (client.getBufferedAmount() <= QUEUED_FRAMES_PER_VIEWER * frame.length) client.sendBinary(frame, false);
    }
  });
  try {
    const output = ffmpeg.stdout.getReader();
    try {
      for (;;) {
        const chunk = await output.read();
        if (chunk.done) break;
        parse(chunk.value);
      }
    } finally { output.releaseLock(); }
    process.exitCode = await ffmpeg.exited;
  } finally {
    server.stop(true);
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
  }
}

if (isMainModule(import.meta.url)) {
  await main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    if (error instanceof UsageError) console.error(HELP);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  });
}
