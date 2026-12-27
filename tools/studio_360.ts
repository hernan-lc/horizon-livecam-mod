#!/usr/bin/env bun
/** A local, single-camera Studio worker. Only its operator chooses paths and socket. */
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isMainModule, parseArgv, requiredString } from "./args";
import { createNativeControlClient } from "./cinematic_video";
import { captureStill, planRender, renderSpherical } from "./spherical_render";
import type { SphericalJob } from "../web/src/lib/spherical";

const origin = "http://127.0.0.1:8766";
const root = resolve(import.meta.dir, "..");
const assets = new Map([
  ["/", "index.html"], ["/assets/app.js", "assets/app.js"], ["/assets/app.css", "assets/app.css"],
]);

function problem(status: number, error: string) {
  return Response.json({ error }, { status });
}

function recording(path: string, id: string, preview: boolean, range: string | null) {
  const file = Bun.file(path);
  const size = file.size;
  if (!size) return problem(404, "Recording no longer available");
  const headers = new Headers({ "Content-Type": "video/mp4", "Accept-Ranges": "bytes" });
  if (!preview) headers.set("Content-Disposition", `attachment; filename="livecam-360-${id}.mp4"`);
  const bytes = range?.match(/^bytes=(\d+)-(\d*)$/);
  if (!bytes) return new Response(file, { headers });
  const start = Number(bytes[1]);
  const end = bytes[2] ? Math.min(Number(bytes[2]), size - 1) : size - 1;
  if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  return new Response(file.slice(start, end + 1), { status: 206, headers });
}

async function livecam(req: Request, path: string) {
  // The server token never goes to the renderer. Forward only the explicit LiveCam
  // API routes on the fixed local port. Don't follow redirects with credentials.
  if (!/^\/v1\/[a-z-]+(?:\/[a-z-]+)*$/.test(path) || !["POST", "GET"].includes(req.method)) {
    return problem(404, "Unknown API route");
  }
  const authorization = req.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return problem(401, "Enter a LiveCam token");
  try {
    const response = await fetch("http://127.0.0.1:8765" + path, {
      method: req.method, redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { authorization, "Content-Type": "application/json" },
      body: req.method === "POST" ? await req.arrayBuffer() : undefined,
    });
    return new Response(response.body, { status: response.status, headers: { "Content-Type": "application/json" } });
  } catch {
    return problem(502, "LiveCam server unavailable on port 8765");
  }
}

type WorkerOptions = {
  key: string;
  socket: string;
  folder: string;
  render?: typeof renderSpherical;
};

function studioPolicy() {
  const policy = readFileSync(join(root, "src/http.rs"), "utf8")
    .match(/PANEL_CONTENT_SECURITY_POLICY: &str = "([^"]+)"/)?.[1]?.replace(/\\\s+/g, " ");
  // Only this worker serves preview media. Keep the embedded mod's CSP unchanged.
  const csp = policy?.replace("media-src blob:", "media-src 'self' blob:");
  if (!csp) throw new Error("Missing Studio content security policy");
  return csp;
}

// A separate, read-only server with no socket, proxy, directory listing or
// render routes. The private page streams exactly the file chosen at launch.
export async function previewStudio(path: string) {
  if (!/\.mp4$/i.test(path) || !Bun.file(path).size) throw new Error("Choose a nonempty MP4 file");
  const key = crypto.randomUUID();
  const entry = "/" + key + "/";
  const video = entry + "preview.mp4";
  const name = Bun.escapeHTML(basename(path));
  const html = (await Bun.file(join(root, "web/dist/index.html")).text())
    .replace("</head>", () => `<meta name="livecam-360-preview" content="${video}" data-name="${name}"></head>`);
  const headers = {
    "Cache-Control": "no-store", "Content-Security-Policy": studioPolicy(),
    "Cross-Origin-Resource-Policy": "same-origin", "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, listener) {
      const url = new URL(req.url);
      const from = req.headers.get("origin");
      if (req.method !== "GET" || req.headers.get("host") !== listener.url.host ||
          url.origin !== listener.url.origin || (from && from !== url.origin)) {
        return problem(403, "Local playback only");
      }
      if (url.pathname === entry) return new Response(html, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
      if (url.pathname === video) {
        const res = recording(path, key, true, req.headers.get("range"));
        for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
        return res;
      }
      const asset = assets.get(url.pathname);
      if (!asset || asset === "index.html") return problem(404, "Not found");
      return new Response(Bun.file(join(root, "web/dist", asset)), { headers });
    },
  });
  return { url: new URL(entry, server.url).href, close: () => server.stop(true) };
}

export function studioWorker({ key, socket, folder, render = renderSpherical }: WorkerOptions) {
  const csp = studioPolicy();
  const jobs = new Map<string, SphericalJob>();
  const output = (id: string) => join(folder, `livecam-360-${id}.mp4`);
  let current: { id: string; abort: AbortController; finished: Promise<void> } | undefined;

  async function route(req: Request) {
    const url = new URL(req.url);
    const from = req.headers.get("origin");
    if (url.origin !== origin || req.headers.get("host") !== new URL(origin).host ||
        (from !== null && from !== origin) || (req.method !== "GET" && from !== origin)) {
      return problem(403, "Local Studio requests only");
    }
    const path = url.pathname;
    const asset = assets.get(path);
    if (req.method === "GET" && asset) {
      const file = Bun.file(join(root, "web/dist", asset));
      if (!await file.exists()) return problem(503, "Run bun run build:web first");
      return new Response(file, { headers: { "Content-Security-Policy": csp!, "X-Frame-Options": "DENY" } });
    }
    if (path === "/favicon.ico") return new Response(null, { status: 204 });
    if (path.startsWith("/v1/")) return livecam(req, path);
    // Downloads are addressed by an unguessable per-job capability so browsers
    // can stream large files directly to disk without a JS blob or URL key.
    const match = /^\/render\/360\/([a-f0-9-]{36})(\/video|\/preview)?$/.exec(path);
    const job = match && jobs.get(match[1]!);
    if (req.method === "GET" && match?.[2] && job?.state === "done") {
      return recording(output(job.id), job.id, match[2] === "/preview", req.headers.get("range"));
    }
    if (req.headers.get("x-livecam-render") !== key) return problem(403, "Open the private Studio URL printed by the 360° helper");
    if (path === "/render/360/still" && req.method === "POST") {
      if (current) return problem(409, "The camera is already rendering");
      const width = Number(url.searchParams.get("width"));
      if (width !== 2048 && width !== 4096) return problem(400, "Invalid panorama width");
      const control = createNativeControlClient(socket);
      const result = captureStill(control, folder, width);
      const finished = result.then(() => {}, () => {}).finally(() => { control.close(); current = undefined; });
      current = { id: "still", abort: new AbortController(), finished };
      try {
        return new Response(new Uint8Array(await result), { headers: { "Content-Type": "image/png" } });
      } catch (e) {
        return problem(502, e instanceof Error ? e.message : "Capture failed");
      } finally {
        await finished;
      }
    }
    if (path === "/render/360" && req.method === "GET") {
      return Response.json(Array.from(jobs.values()).at(-1) ?? null);
    }
    if (path === "/render/360" && req.method === "POST") {
      if (req.headers.get("content-type")?.split(";")[0] !== "application/json") return problem(415, "Expected JSON");
      let plan;
      try { plan = planRender(await req.json()); }
      catch (error) { return problem(400, error instanceof Error ? error.message : "Invalid project"); }
      if (current) return problem(409, "The camera is already rendering");
      const id = crypto.randomUUID();
      const next: SphericalJob = { id, state: "running", frames: 0, total: plan.total };
      if (jobs.size >= 32) jobs.delete(jobs.keys().next().value!);
      jobs.set(id, next);
      const abort = new AbortController();
      const control = createNativeControlClient(socket);
      const finished = render(plan, control, output(id), abort.signal, frames => { next.frames = frames; })
        .then(() => { next.state = "done"; })
        .catch(error => {
          next.state = abort.signal.aborted ? "cancelled" : "failed";
          if (next.state === "failed") {
            next.error = String(error instanceof Error ? error.message : error).slice(0, 600);
            console.error("360° render failed", next.error);
          }
        }).finally(() => { control.close(); current = undefined; });
      current = { id, abort, finished };
      return Response.json(next, { status: 202 });
    }
    if (job && !match?.[2]) {
      if (req.method === "GET") return Response.json(job);
      if (req.method === "DELETE") {
        if (current?.id === job.id) current.abort.abort();
        return Response.json(job);
      }
    }
    return problem(404, "Render not found");
  }

  return {
    async fetch(req: Request) {
      const res = await route(req);
      res.headers.set("Cache-Control", "no-store");
      res.headers.set("Referrer-Policy", "no-referrer");
      res.headers.set("X-Content-Type-Options", "nosniff");
      res.headers.set("Cross-Origin-Resource-Policy", "same-origin");
      return res;
    },
    async close() {
      current?.abort.abort();
      await current?.finished;
    },
  };
}

if (isMainModule(import.meta.url)) {
  const args = parseArgv(process.argv.slice(2));
  if (args.help || args.positionals.length || args.options.size !== 1 || !(args.options.get("socket") || args.options.get("preview"))) {
    console.log("Usage: bun run studio:360 --socket /path/to/horizon.sock\n       bun run studio:360 --preview recording.mp4");
    process.exit(args.help ? 0 : 2);
  }
  if (!await Bun.file(join(root, "web/dist/index.html")).exists()) throw new Error("Run bun run build:web first");
  if (args.options.has("preview")) {
    const preview = await previewStudio(resolve(requiredString(args, "preview")));
    console.log("Private Studio preview (keep this terminal open):", preview.url);
    process.once("SIGINT", preview.close);
    process.once("SIGTERM", preview.close);
  } else {
    serveRenderer(requiredString(args, "socket"));
  }
}

function serveRenderer(socket: string) {
  if (!Bun.which("ffmpeg")) console.warn("Only still capture is available. Install FFmpeg with libx264 for MP4 rendering.");
  const key = crypto.randomUUID();
  const worker = studioWorker({ key, socket: resolve(socket), folder: join(root, "recordings/360") });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 8766, idleTimeout: 120, maxRequestBodySize: 2 ** 21 + 4096, fetch: worker.fetch });
  console.log(`Private Studio link (keep this terminal open): ${origin}/#render=${key}`);
  const close = async () => { await worker.close(); await server.stop(true); };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
