import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { optInt, parseArgv, UsageError } from "./args";
import { serve, type Site } from "./world_3d";
import type { WorldScene } from "./world_scene";

const help = "bun run studio:demo [--port 0]\nRun bun run build:web first. Downloads only the public flight and geometry data.";
const source = "https://nglmercer.github.io/horizon-livecam-mod/";
// Pins cover the bytes as published, before JSON parsing or gzip inflation.
const files = {
  "scene.json": { length: 1373, sha256: "4d2fff941fc2c8f820195583e6f19129c814fdbe5b94b3d9484b5bc9bfa8c355" },
  "surface.gz": { length: 417716, sha256: "2460ada1a07e9b14d813cf56f5e0611677c466b97a178eb82c8b4e874ab998e3" },
  "palette.gz": { length: 26345, sha256: "ed923b00f3765c6d3351f4c6d52711ad0fe5b7025e8cb76e4c3335f276120280" },
};

export async function verifiedBytes(name: string, response: Response, pin: { length: number; sha256: string }) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw Error(`Cannot download ${name} (HTTP ${response.status})`);
  }
  const reader = response.body.getReader();
  const data = new Uint8Array(pin.length);
  let offset = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value.length > data.length - offset) {
      await reader.cancel();
      throw Error(`Unexpected size for ${name}`);
    }
    data.set(value, offset);
    offset += value.length;
  }
  if (offset !== pin.length) throw Error(`Unexpected size for ${name}`);
  if (new Bun.CryptoHasher("sha256").update(data).digest("hex") !== pin.sha256)
    throw Error(`SHA-256 mismatch for ${name}. Check for an updated demo before retrying.`);
  return data;
}

export function demoTemplate(scene: WorldScene, surface: Site["surface"], palette: Site["palette"]): WorldScene {
  if (scene.local || !scene.path?.frames.length) throw Error("Expected a public flight");
  if (Bun.gunzipSync(surface).length !== scene.quads * 10 * 2 ||
      Bun.gunzipSync(palette).length !== scene.materials * 16 * 16 * 4)
    throw Error("Demo geometry or materials do not match the scene");
  return { ...scene, publisher: "", contact: "" };
}

type RequestData = (url: string, options: BunFetchRequestInit) => Promise<Response>;

export async function loadDemo(request: RequestData = fetch): Promise<Site> {
  async function download(name: keyof typeof files) {
    const response = await request(source + name, {
      redirect: "error", credentials: "omit", signal: AbortSignal.timeout(30_000),
      headers: { "Accept-Encoding": "identity" }, decompress: false,
    });
    return verifiedBytes(name, response, files[name]);
  }
  const [json, surface, palette] = await Promise.all([
    download("scene.json"), download("surface.gz"), download("palette.gz"),
  ]);
  const scene = demoTemplate(JSON.parse(new TextDecoder().decode(json)), surface, palette);
  const [html, build] = await Promise.all([
    Bun.file(join(import.meta.dir, "world.html")).text(),
    Bun.build({ entrypoints: [join(import.meta.dir, "world_viewer.ts")], target: "browser", minify: true }),
  ]);
  if (!build.success) throw Error(build.logs.join("\n"));
  return { html, script: await build.outputs[0].text(), scene, surface, palette };
}

async function main() {
  const args = parseArgv(Bun.argv.slice(2));
  if (args.help) return console.log(help);
  if (args.positionals.length || [...args.options.keys()].some(key => key !== "port")) throw new UsageError(help);
  const port = optInt(args, "port") ?? 0;
  if (port < 0 || port > 65535) throw new UsageError("Use --port 0..65535");
  for (const name of ["index.html", "assets/app.js", "assets/app.css"]) {
    if (!await Bun.file(join(import.meta.dir, "../web/dist", name)).exists())
      throw Error("Run bun run build:web first");
  }
  const web = await loadDemo();
  const [sx, sy, sz] = web.scene.size;
  const folder = join(import.meta.dir, "../recordings/3d");
  await mkdir(folder, { recursive: true });
  const { base, close } = serve(web, undefined, port, { x: 0, y: 0, z: 0, sx, sy, sz }, folder);
  const exit=()=>void close().finally(()=>process.exit(0));
  process.once("SIGINT",exit);
  process.once("SIGTERM",exit);
  console.log("Studio: " + base + "studio/");
  console.log("Web:    " + base + "web/");
  console.log("Set your publisher and public contact in the flight editor before sharing.");
}

if (import.meta.main) main().catch(error => {
  console.error(error.message);
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
