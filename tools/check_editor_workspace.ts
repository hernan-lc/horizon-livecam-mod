/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/**
 * Optional browser smoke test. Serves the production assets with the
 * mod's CSP and stubs only the API and the external viewer over loopback.
 * Run after bun run build:web, with Playwright Chromium installed.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type Locator, type Page } from "playwright";

const root = new URL("..", import.meta.url).pathname;
const dist = path.join(root, "web/dist");
const outDir = process.env.LIVECAM_SCREENSHOTS;
const image = process.env.LIVECAM_DEMO_STILL;
const captureAudioTest = process.env.LIVECAM_CAPTURE_AUDIO_SMOKE === "1";
const captureTest = captureAudioTest || process.env.LIVECAM_CAPTURE_SMOKE === "1";
const csp = (await readFile(path.join(root, "src/http.rs"), "utf8"))
  .match(/PANEL_CONTENT_SECURITY_POLICY: &str = "([^"]+)"/)?.[1]?.replace(/\\\s+/g, " ");
assert(csp, "the Rust panel CSP could not be read");
assert(!csp.includes("unsafe-inline"));
const commands: Array<{ route: string; authorization: string | null; body: unknown }> = [];
let active = false;
let denyConnection = false;
let sequenceFixture = false;
let sequenceEndpoint: [number, number, number] | undefined;
let sequenceRotation: [number, number] | undefined;
let cutTimer: ReturnType<typeof setTimeout> | undefined;
let requestedTick = 0;
let activeTimelapse = false;
let failNextShot = false;
let rejectedShot = false;
let pilotPose = {x: 100, y: 82, z: -152, yaw: 0, pitch: 0};
let pilotWrites: Array<typeof pilotPose> = [];
let pilotActiveWrites = 0;
let maxPilotWrites = 0;
let pilotBlocked = false;
let pilotOffline = false;
let worldGrant = false;
let cameraPlayerGrant = false;
let operatorAction: string | undefined;
const CUT_FIXTURE_MS = 420;
const actors = [
  { name: "Camera", spectator: true, position: [100, 82, -152], rotation: [34, 9] },
  { name: "Builder", game_mode: "creative", position: [122, 67, -172], rotation: [90, 0] },
];
const status = () => ({
  ok: true, server_active: true, tick: 420, current_tick_rate: 80, camera_player: "Camera",
  players: sequenceEndpoint ? [{ ...actors[0], position: sequenceEndpoint, rotation: sequenceRotation ?? actors[0]!.rotation }, actors[1]] : actors,
  timelapse_player: activeTimelapse ? "Camera" : null,
  active_path: active ? { player: "Camera", elapsed_ticks: 72, duration_ticks: 160, progress: 0.45, ...(sequenceFixture ? {started_tick: requestedTick} : {}) } : null,
});
const FIXTURE_SAMPLE_RATE = 8_000;
const FIXTURE_TONE_HZ = 440;
const MEDIA_VERIFY_TIMEOUT_MS = 5_000;
/** One-second audible PCM fixture, served only in the isolated browser audio test. */
function fixtureTone(): Buffer<ArrayBuffer> {
  const samples = Buffer.alloc(FIXTURE_SAMPLE_RATE * 2);
  for (let i = 0; i < FIXTURE_SAMPLE_RATE; i++) {
    samples.writeInt16LE(Math.round(5_000 * Math.sin(2 * Math.PI * FIXTURE_TONE_HZ * i / FIXTURE_SAMPLE_RATE)), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(header.length + samples.length - 8, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); // PCM metadata chunk length
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(FIXTURE_SAMPLE_RATE, 24);
  header.writeUInt32LE(FIXTURE_SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32); // byte alignment
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

function clipStreams(file: string): Array<{ index: number; codec_type: string }> {
  return JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=index,codec_type", "-of", "json", file], { encoding: "utf8", timeout: MEDIA_VERIFY_TIMEOUT_MS })).streams;
}

function assertAudibleSequence(file: string): void {
  const streams = clipStreams(file);
  assert.deepEqual(streams.map(stream => stream.codec_type).sort(), ["audio", "video"]);
  const samples = execFileSync("ffmpeg", [
    "-v", "error", "-i", file, "-vn", "-ar", String(FIXTURE_SAMPLE_RATE), "-ac", "1", "-f", "s16le", "pipe:1",
  ], { timeout: MEDIA_VERIFY_TIMEOUT_MS });
  assert(samples.length > 2_000, "decoded shared-tab sound includes samples");
  let sumSquared = 0;
  for (let i = 0; i < samples.length; i += 2) sumSquared += samples.readInt16LE(i) ** 2;
  const pcmRms = Math.sqrt(sumSquared / (samples.length / 2));
  assert(pcmRms > 300, "the recorded audio track contains non-silent fixture sound");
  for (const codec of ["a", "v"]) {
    const pts = execFileSync("ffprobe", [
      "-v", "error", "-select_streams", codec, "-show_entries", "packet=pts_time", "-of", "csv=p=0", file,
    ], { encoding: "utf8", timeout: MEDIA_VERIFY_TIMEOUT_MS }).trim().split("\n").filter(Boolean).map(line => Number(line.split(",")[0]));
    assert(pts.length > 1 && pts.every(Number.isFinite), `the ${codec} track has valid media timestamps`);
    const length = pts.at(-1)! - pts[0]!;
    const gap = Math.max(...pts.slice(1).map((current, i) => current - pts[i]!));
    assert(length < 1.8 && gap < 0.75, `the ${codec} track omits the one-second warm-up gap between shots`);
  }
  console.log("Tab audio passed: one shared capture, non-silent PCM, no between-shot gap and no track when off.");
}

let viewerRequests = 0;
const viewer = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(req) {
    if (new URL(req.url).pathname === "/tone" && captureAudioTest) {
      return new Response(fixtureTone(), { headers: { "Content-Type": "audio/wav" } });
    }
    if (new URL(req.url).pathname === "/still" && image) return new Response(Bun.file(image));
    viewerRequests++;
    return new Response(`<!doctype html><html lang="en"><head><title>Viewer fixture</title><style>
      html,body{margin:0;background:#11141a;color:#fff;font:12px system-ui;height:100%}
      @keyframes fixture-motion{to{transform:translateX(120px)}} b{position:absolute;top:20px;left:12px;width:12px;height:12px;border-radius:50%;background:#68a4fa;animation:fixture-motion 2s infinite alternate linear}
      img{width:100%;height:100%;object-fit:contain;display:block}strong{position:absolute;bottom:12px;left:14px;background:#14171d;padding:5px 8px;border:1px solid #48505a;border-radius:4px;letter-spacing:.06em}
      </style></head><body>${image ? '<img src="/still" alt="Static Horizon sample scene">' : ''}<b aria-hidden="true"></b><strong>VIEWER FIXTURE · NOT LIVE</strong>${captureAudioTest ? '<audio src="/tone" autoplay loop></audio>' : ''}</body></html>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } });
  },
});
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const route = new URL(req.url).pathname;
    if (route === "/") return new Response(Bun.file(path.join(dist, "index.html")), { headers: {
      "Content-Security-Policy": csp, "X-Frame-Options": "DENY", "Content-Type": "text/html; charset=utf-8",
    } });
    if (route === "/assets/app.css" || route === "/assets/app.js") return new Response(Bun.file(path.join(dist, route.slice(1))));
    if (route === "/v1/operator/minecraft") {
      if (req.headers.get("Authorization") !== "Bearer fixture-token") return Response.json({error:"unauthorized"}, {status:401});
      if (req.method === "GET") return Response.json({world: worldGrant, camera_player: cameraPlayerGrant});
      const { action, slot } = await req.json();
      if (action.startsWith("camera_") ? !cameraPlayerGrant : !worldGrant) return Response.json({error:"disabled"}, {status:403});
      operatorAction = action === "camera_hotbar" ? action + ":" + slot : action;
      return Response.json({ok:true});
    }
    if (route === "/v1/agent/camera/pose") {
      if (pilotOffline) return Response.json({error:"offline",code:"camera_offline"},{status:404});
      if (req.headers.get("Authorization") !== "Bearer fixture-token") return Response.json({error:"unauthorized"}, {status:401});
      if (req.method === "POST") {
        if (pilotBlocked) return Response.json({code:"camera_busy",error:"camera busy"},{status:409});
        const body = await req.json();
        assert.equal(body.player, undefined);
        if (body.op === "aim") {
          assert.deepEqual(body.target, [305, 128, 610]);
          pilotPose = {...pilotPose, yaw: 80, pitch: 23};
        } else {
          assert.equal(body.op, "set");
          const {x,y,z,yaw,pitch}=body;
          pilotPose = {x,y,z,yaw,pitch};
        }
        pilotWrites.push(pilotPose);
        maxPilotWrites = Math.max(maxPilotWrites, ++pilotActiveWrites);
        await Bun.sleep(55);
        pilotActiveWrites--;
      }
      return Response.json({ok:true,player:"Camera",pose:pilotPose,blocked:pilotBlocked?"path":null});
    }
    if (req.method === "GET" && route === "/v1/status") {
      return denyConnection || req.headers.get("Authorization") !== "Bearer fixture-token"
        ? Response.json({ error: "unauthorized" }, { status: 401 })
        : Response.json(status());
    }
    if (req.method === "GET" && route === "/v1/players") return Response.json({ players: actors });
    if (req.method === "POST" && route.startsWith("/v1/")) {
      const body = await req.json();
      commands.push({ route, authorization: req.headers.get("Authorization"), body });
      if (route === "/v1/camera/teleport" && sequenceFixture) {
        sequenceEndpoint = [body.x, body.y, body.z];
        sequenceRotation = [body.yaw, body.pitch];
        return Response.json({ ok: true, player: "Camera", position: sequenceEndpoint, rotation: [body.yaw, body.pitch] });
      }
      if (route === "/v1/camera/path") {
        if (failNextShot && !rejectedShot && body.points[0][0] === 200) {
          rejectedShot = true;
          return Response.json({ error: "Shot rejected by test fixture" }, { status: 409 });
        }
        active = true;
        if (sequenceFixture) {
          const last = body.points.at(-1);
          cutTimer = setTimeout(() => {
            active = false;
            sequenceEndpoint = last.slice(0, 3) as [number, number, number];
            sequenceRotation = last.slice(3) as [number, number];
          }, CUT_FIXTURE_MS);
          return Response.json({ ok: true, started_tick: ++requestedTick });
        }
      }
      if (route === "/v1/camera/stop") { clearTimeout(cutTimer); active = false; }
      return Response.json({ ok: true });
    }
    return new Response(null, { status: route === "/favicon.ico" ? 204 : 404 });
  },
});

async function noPageOverflow(page: Page) {
  const overflow = await page.evaluate(() => {
    if (document.documentElement.scrollWidth <= window.innerWidth) return [];
    return [...document.querySelectorAll("body *")]
      .filter(el => !el.closest(".timeline-scroll") && el.getBoundingClientRect().right > window.innerWidth + 1)
      .map(el => `${el.tagName}#${el.id}.${el.getAttribute("class") ?? ""} (${Math.round(el.getBoundingClientRect().right)}px)`)
      .slice(0, 12);
  });
  assert.equal(overflow.length, 0, `Unexpected horizontal page overflow at ${page.viewportSize()?.width}px: ${overflow.join(", ")}`);
}
async function capture(page: Page, name: string, fullPage = false) {
  if (!outDir) return;
  await page.screenshot({ path: path.join(outDir, name), fullPage, animations: "disabled" });
}

const errors: string[] = [];
const browser = await chromium.launch({
  headless: !captureTest,
  // Test policy is limited to this disposable browser process. The app always opens the browser picker.
  args: captureTest ? [
    "--auto-select-tab-capture-source-by-title=LiveCam Studio", "--auto-accept-this-tab-capture",
    ...(captureAudioTest ? ["--autoplay-policy=no-user-gesture-required"] : []),
  ] : [],
});
try {
  if (outDir) await mkdir(outDir, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1512, height: 900 }, acceptDownloads: true, locale: "en-US" });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.text().includes("Content Security Policy")) errors.push(m.text()); });
  page.setDefaultTimeout(10_000);
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.getByRole("heading", { name: "LiveCam Studio" }).waitFor();
  assert(await page.locator("#path-send").isDisabled());
  assert(!await page.locator("#token").isVisible());
  assert(!await page.locator("#viewer-url").isVisible());
  await page.locator("#take-record").click();
  assert(await page.locator("#take-begin").isDisabled(), "recording needs a connected preview");
  await page.keyboard.press("Escape");
  await noPageOverflow(page);
  await capture(page, "livecam-studio-empty.png");

  await page.locator("#connection-open").click();
  await page.locator("#token").fill("fixture-token");
  await page.getByRole("button", { name: "Connect / refresh" }).click();
  await page.getByText("Server online", { exact: true }).waitFor();
  await page.locator("#pilot-toggle").click();
  await page.locator("#pilot-keyboard").waitFor();
  assert.equal(await page.locator("#viewer-frame").count(),0);
  await page.keyboard.press("Escape");
  await page.locator("#pilot-keyboard").waitFor({state:"hidden"});

  await page.getByRole("button", { name: "Connect viewer", exact: true }).click();
  await page.locator("#viewer-url").fill(`http://127.0.0.1:${viewer.port}/viewer`);
  await page.locator("#viewer-save").click();
  await page.frameLocator("#viewer-frame").getByText("VIEWER FIXTURE · NOT LIVE").waitFor();
  assert(viewerRequests > 0);
  await page.getByRole("button", {name:"Hide preview",exact:true}).click();
  await page.locator("#pilot-toggle").click();
  await page.locator("#pilot-keyboard").waitFor();
  assert.equal(await page.locator("#pilot-surface").count(), 0);
  await page.locator("#pilot-pose-toggle").click();
  await page.locator("#pilot-pose-x").fill("101");
  await page.locator("#pilot-pose-z").fill("-151");
  await page.locator("#pilot-pose-apply").click();
  await page.locator("#pilot-telemetry").getByText(/101.0/).waitFor();
  assert.equal(pilotPose.x, 101);
  const beforeTurn = pilotPose.yaw;
  await page.getByRole("button", { name: "Look right", exact: true }).click();
  await page.waitForTimeout(220);
  assert(pilotPose.yaw > beforeTurn);
  await page.locator("#pilot-aim-toggle").click();
  await page.locator("#pilot-target-x").fill("305");
  await page.locator("#pilot-target-y").fill("128");
  await page.locator("#pilot-target-z").fill("610");
  await page.locator("#pilot-aim-apply").click();
  await page.locator("#pilot-telemetry").getByText(/80.0°/).waitFor();
  await capture(page, "livecam-pilot-viewer-hidden.png");
  pilotOffline = true;
  await page.locator("#pilot-add-key").click();
  await page.getByText("Connect the configured camera as a spectator.",{exact:true}).waitFor();
  assert.equal(await page.locator("#keyframes-list button").count(),0,"disconnected camera must not save stale pose");
  pilotOffline = false;
  await page.getByRole("button", {name:"Close dialog",exact:true}).last().click();

  await page.locator("#pilot-keyboard").waitFor({state:"hidden"});
  await page.getByRole("button", {name:"Show preview",exact:true}).last().click();
  await page.frameLocator("#viewer-frame").getByText("VIEWER FIXTURE · NOT LIVE").waitFor();
  pilotPose = {x: 100, y: 82, z: -152, yaw: 0, pitch: 0};
  pilotWrites = [];

  await page.locator("#viewer-fullscreen").click();
  await page.waitForFunction(() => Boolean(document.fullscreenElement));
  await page.getByRole("button",{name:"Exit full screen"}).waitFor();
  await page.getByRole("button",{name:"Exit full screen"}).click();
  await page.getByRole("button",{name:"Exit full screen"}).waitFor({state:"hidden"});

  await page.locator("#minecraft-open").click();
  await page.getByText("Minecraft presets are off.",{exact:false}).waitFor();
  assert.equal(await page.locator("#minecraft-run").count(), 0);
  await page.keyboard.press("Escape");
  worldGrant = true;
  await page.locator("#minecraft-open").click();
  await page.getByRole("button",{name:"Sunset",exact:true}).click();
  assert.equal(operatorAction, undefined);
  assert.equal(await page.getByRole("button",{name:"Switch camera to spectator",exact:true}).count(), 0);
  await page.locator("#minecraft-run").click();
  await page.getByText("Horizon accepted the action.",{exact:true}).waitFor();
  assert.equal(operatorAction, "sunset");
  await capture(page, "livecam-minecraft-world-presets.png");
  await page.keyboard.press("Escape");
  worldGrant = false;
  cameraPlayerGrant = true;
  await page.locator("#minecraft-open").click();
  await page.getByRole("button",{name:"Switch camera to spectator",exact:true}).click();
  assert.equal(await page.getByRole("button",{name:"Sunset",exact:true}).count(), 0);
  await page.locator("#minecraft-run").click();
  await page.getByText("Horizon accepted the action.",{exact:true}).waitFor();
  assert.equal(operatorAction, "camera_spectator");
  await page.getByRole("button",{name:"Creative",exact:true}).click();
  await page.locator("#minecraft-run").click();
  await page.getByText("Horizon accepted the action.",{exact:true}).waitFor();
  assert.equal(operatorAction, "camera_creative");
  await page.locator("#minecraft-hotbar-slot").selectOption("5");
  await page.getByRole("button",{name:"Select hotbar slot",exact:true}).click();
  await page.locator("#minecraft-run").click();
  await page.getByText("Horizon accepted the action.",{exact:true}).waitFor();
  assert.equal(operatorAction, "camera_hotbar:5");
  await capture(page, "livecam-minecraft-camera-permission.png");

  await page.keyboard.press("Escape");


  pilotBlocked = true;
  await page.locator("#pilot-toggle").click();
  await page.getByText("Stop the camera path or timelapse first.", {exact:true}).waitFor();
  assert.equal(pilotWrites.length, 0);
  pilotBlocked = false;
  await page.locator("#pilot-toggle").click();
  await page.locator("#pilot-surface").waitFor();
  await page.locator("#pilot-keyboard").focus();
  const priorZ = pilotPose.z;
  await page.keyboard.down("w");
  await page.waitForTimeout(350);
  await page.keyboard.up("w");
  await page.waitForTimeout(150);
  assert(pilotPose.z > priorZ);
  assert(maxPilotWrites <= 1);
  const idleWrites = pilotWrites.length;
  await page.waitForTimeout(170);
  assert.equal(pilotWrites.length, idleWrites);
  const surface = (await page.locator("#pilot-surface").boundingBox())!;
  const priorLook = {...pilotPose};
  await page.mouse.move(surface.x+surface.width*.8,surface.y+surface.height*.18);
  await page.mouse.down();
  await page.mouse.move(surface.x+surface.width*.8+40,surface.y+surface.height*.18+20,{steps:4});
  await page.mouse.up();
  await page.waitForTimeout(220);
  assert(pilotPose.yaw > priorLook.yaw && pilotPose.pitch > priorLook.pitch, `drag should rotate from ${JSON.stringify(priorLook)} to ${JSON.stringify(pilotPose)}`);
  await page.getByRole("button", { name: "Aim at coordinates" }).click();
  await page.locator("#pilot-target-x").fill("305");
  await page.locator("#pilot-target-y").fill("128");
  await page.locator("#pilot-target-z").fill("610");
  await page.locator("#pilot-aim-apply").click();
  await page.locator("#pilot-telemetry").getByText(/80.0° \/ 23.0°/).waitFor();
  await capture(page, "livecam-pilot.png");
  await page.locator("#pilot-add-key").click();
  await page.locator("#keyframes-list button").first().waitFor();
  assert.equal(await page.locator("#keyframes-list button").count(), 1);
  await page.locator("#pilot-surface").focus();
  await page.keyboard.press("Escape");
  await page.locator("#pilot-surface").waitFor({state:"hidden"});
  await page.locator("#path-clear").click();
  await page.getByRole("button", {name:"Clear keys", exact:true}).click();
  await page.locator("#keyframes-list button").first().waitFor({state:"hidden"});


  if (captureTest) {
    await page.getByRole("button", { name: "Record preview", exact: true }).click();
    await page.locator("#take-begin").click();
    await page.getByText("Recording", { exact: true }).waitFor();
    await page.waitForTimeout(950); // give the real desktop capture time to produce frames
    await page.getByRole("button", { name: "Stop recording", exact: true }).click();
    await page.locator("#take-gallery").click();
    const event = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download video", exact: true }).click();
    const video = await event;
    assert.match(video.suggestedFilename(), /^livecam-take-.*\.(webm|mp4)$/);
    assert.equal(await video.failure(), null);
    assert((await Bun.file((await video.path())!).size) > 1_000, "capture download has encoded bytes");
    if (captureAudioTest) assert.deepEqual(clipStreams((await video.path())!).map(stream => stream.codec_type), ["video"]);
    if (outDir) await video.saveAs(path.join(outDir, video.suggestedFilename()));
    await page.keyboard.press("Escape");
  }
  await page.getByRole("button", { name: "Hide preview", exact: true }).click();
  await page.getByRole("heading", { name: "Preview hidden" }).waitFor();
  await page.getByRole("button", { name: "Show preview", exact: true }).last().click();
  await page.frameLocator("#viewer-frame").getByText("VIEWER FIXTURE · NOT LIVE").waitFor();

  for (const [field, value] of [["y", "80"], ["z", "0"], ["yaw", "0"], ["pitch", "0"]]) await page.locator(`#${field}`).fill(value!);
  for (const [name, x] of [["Ridge wide", "100"], ["Village pass", "118"], ["Final reveal", "142"]]) {
    await page.locator("#key-name").fill(name!);
    await page.locator("#x").fill(x!);
    await page.locator("#path-add-current").click();
  }
  assert.equal(await page.locator("#keyframes-list button").count(), 3);
  await page.getByRole("button", { name: /Select keyframe 2: Village pass/ }).click();
  assert.equal(await page.locator("#x").inputValue(), "118");
  assert.equal(commands.length, 0, "selecting does not teleport");
  await page.locator("#x").fill("122");
  await page.getByRole("button", { name: "Update key" }).click();
  await page.getByRole("button", { name: "Move selected key later" }).click();
  assert.match(await page.locator("[data-keyframe-index='2']").getAttribute("aria-label") ?? "", /Village pass/);
  await page.getByRole("button", { name: "Move selected key earlier" }).click();
  await page.locator("#path-duration").fill("0");
  await page.locator("#path-duration").press("Tab");
  assert(await page.locator("#path-send").isDisabled());
  await page.locator("#path-duration").fill("8");
  await page.locator("#path-duration").press("Tab");
  await page.locator("#path-send").click();
  await page.getByText("Live · 45%", { exact: true }).waitFor();
  assert.deepEqual(commands[0], {
    route: "/v1/camera/path", authorization: "Bearer fixture-token",
    body: { duration_ms: 8000, points: [[100,80,0,0,0],[122,80,0,0,0],[142,80,0,0,0]] },
  });
  await page.getByText("Est. 2.0 s in game").waitFor();
  await page.getByRole("button", { name: "Stop camera path", exact: true }).click();
  await page.getByText("Live · 45%", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(commands[1]?.route, "/v1/camera/stop");

  await page.locator("#workspace-export").click();
  assert(!await page.locator("#export-out").count(), "raw JSON stays out of the normal backup dialog");
  await page.locator("#backup-advanced-toggle").click();
  await page.locator("#export-generate").click();
  const json = JSON.parse(await page.locator("#export-out").inputValue());
  assert.equal(json.keyframes[1].x, 122);
  assert(!JSON.stringify(json).includes("fixture-token"));
  const download = page.waitForEvent("download");
  await page.locator("#export-download").click();
  assert.equal((await download).suggestedFilename(), "livecam-scouting.json");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(":focus").getAttribute("id"), "workspace-export");
  await page.locator("#path-clear").click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(await page.locator("#keyframes-list button").count(), 3);
  await page.getByRole("button", { name: "Delete selected key" }).click();
  assert.equal(await page.locator("#keyframes-list button").count(), 2);
  assert.equal(await page.locator("#x").inputValue(), "142", "deletion loads the newly selected pose");
  await page.locator("#workspace-export").click();
  assert(!await page.locator("#export-out").count(), "raw JSON stays out of the normal backup dialog");
  await page.locator("#backup-advanced-toggle").click();
  await page.locator("#import-in").fill(JSON.stringify(json));
  await page.locator("#import-apply").click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(await page.locator("#keyframes-list button").count(), 2);
  await page.locator("#import-apply").click();
  await page.getByRole("button", { name: "Replace project data", exact: true }).click();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#x").inputValue(), "100", "import selects and loads the first pose");
  await page.locator("[data-keyframe-index='1']").click();
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.locator("#x").inputValue(), "142");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await page.locator("#x").inputValue(), "122");
  await page.getByRole("button", { name: "Duplicate selected key" }).click();
  assert.equal(await page.locator("#keyframes-list button").count(), 4);
  assert.equal(await page.locator("#x").inputValue(), "122");
  await page.getByRole("button", { name: "Delete selected key" }).click();
  const zoomStrip = page.locator(".timeline-scroll");
  await page.getByRole("button", { name: "Zoom in on timeline", exact: true }).click();
  assert(await zoomStrip.evaluate(el => el.scrollWidth > el.clientWidth));
  await page.getByRole("button", { name: "Fit timeline", exact: true }).click();
  await page.locator("[data-keyframe-index='1']").click();

  const projectPaths = ["01-lookout.json", "02-village-reveal.json"].map(filename =>
    path.join(root, "docs/examples/lookout", filename));
  await page.locator("#workspace-export").click();
  assert(!await page.locator("#export-out").count(), "raw JSON stays out of the normal backup dialog");
  await page.locator("#backup-advanced-toggle").click();
  await page.locator("#project-file").setInputFiles({ name: "too-big.json", mimeType: "application/json", buffer: Buffer.alloc(3 * 1024 * 1024) });
  await page.getByRole("dialog").getByRole("alert").getByText("Project files must be 2 MB or smaller.").waitFor();
  await page.keyboard.press("Escape");
  for (const file of projectPaths) {
    const project = JSON.parse(await readFile(file, "utf8"));
    await page.locator("#workspace-export").click();
    await page.locator("#backup-advanced-toggle").click();
    await page.locator("#project-file").setInputFiles(file);
    await page.locator("#import-apply").click();
    await page.getByRole("button", { name: "Replace project data", exact: true }).click();
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#keyframes-list button").count(), 25);
    await page.locator("#path-send").click();
    await page.getByText("Live · 45%", { exact: true }).waitFor();
    assert.deepEqual(commands.at(-1), {
      route: "/v1/camera/path", authorization: "Bearer fixture-token",
      body: { duration_ms: project.duration_ms, points: project.points },
    });
    await page.getByRole("button", { name: "Stop camera path", exact: true }).click();
    await page.getByText("Live · 45%", { exact: true }).waitFor({ state: "hidden" });
  }

  sequenceFixture = true;
  await page.getByRole("button", {name: "Shots", exact: true}).click();
  await page.locator("#sequence-backups").click();
  await page.getByRole("dialog", { name: "Backups", exact: true }).waitFor();
  await page.locator("#sequence-files").setInputFiles(projectPaths);
  await page.locator("#backup-save").focus();
  await page.locator("#timeline-shot-strip button").nth(2).waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#sequence-open").click();
  await page.locator("#sequence-list li").nth(2).waitFor();
  // Keep the original editor draft through import; remove it explicitly when
  // checking the old two-shot backup scenario.
  await page.getByRole("button", {name: "Remove shot", exact: true}).first().click();
  await page.getByRole("button", {name: "Move shot down", exact: true}).first().click();
  assert.match(await page.locator("#sequence-list li").first().innerText(), /02-village-reveal/);
  await page.locator("#sequence-backups").click();
  const shotListDownload = page.waitForEvent("download");
  await page.locator("#backup-save").click();
  assert.equal((await shotListDownload).suggestedFilename(), "livecam-sequence.json");
  await page.keyboard.press("Escape");
  await page.locator("#sequence-open").click();
  const beforeSequence = commands.length;
  await page.locator("#sequence-play").click();
  await page.locator(".timeline-shot-label").filter({hasText:"02-village-reveal"}).waitFor();
  assert.equal(await page.locator("#keyframes-list button").count(), 25);
  assert(await page.locator("#keyframes-list button").first().isDisabled());
  await page.locator("#sticky-status-text").getByText("Sequence finished.", {exact:true}).waitFor();
  const sentShots = commands.slice(beforeSequence).filter(entry => entry.route === "/v1/camera/path");
  assert.equal(sentShots.length, 2);
  assert.deepEqual(sentShots[0]?.body, {player: "Camera", duration_ms: 5000, points: JSON.parse(await readFile(projectPaths[1]!, "utf8")).points});
  assert.deepEqual(sentShots[1]?.body, {player: "Camera", duration_ms: 5000, points: JSON.parse(await readFile(projectPaths[0]!, "utf8")).points});
  await page.getByRole("button", {name: "Shots", exact: true}).click();
  await page.locator("#sequence-play").click();
  await page.locator(".sequence-now").waitFor();
  await page.locator("#camerastop").click();
  await page.locator("#sticky-status-text").getByText("Sequence stopped.", {exact:true}).waitFor();

  // New user flow: never open a file chooser or the JSON dialog. Reusing the
  // same server with a fresh tab/context gives the editor an empty project.
  // Make the disposable Chromium picker identify only the page under test.
  await page.evaluate(() => { document.title = "First fixture page (closed capture)"; });
  const authoring = await browser.newPage({ viewport: { width: 1512, height: 900 }, locale: "en-US" });
  authoring.on("pageerror", err => errors.push(err.message));
  authoring.on("console", msg => { if (msg.text().includes("Content Security Policy")) errors.push(msg.text()); });
  authoring.setDefaultTimeout(10_000);
  const baseUrl = `http://127.0.0.1:${server.port}/`;
  const keyButtons = authoring.locator("#keyframes-list button");
  const shotButtons = authoring.locator("#timeline-shot-strip button[data-shot-id]");
  async function connectAuthoring() {
    await authoring.locator("#connection-open").click();
    await authoring.locator("#token").fill("fixture-token");
    await authoring.getByRole("button", { name: "Connect / refresh" }).click();
    await authoring.getByText("Server online", { exact: true }).waitFor();
  }
  await authoring.goto(baseUrl);

  // Live locale changes update fallback labels, while a custom name survives.
  await authoring.locator("#timeline-new-shot").click();
  const dynamicShot = authoring.locator("#timeline-shot-name");
  const autoId = await shotButtons.first().getAttribute("data-shot-id");
  assert.equal(await dynamicShot.inputValue(), "Shot 1");
  await authoring.locator("#path-add-current").click();
  await keyButtons.first().click();
  await authoring.locator("#studio-language").selectOption("es");
  assert.equal(await dynamicShot.inputValue(), "Toma 1");
  assert.equal(await shotButtons.first().getAttribute("data-shot-id"), autoId);
  await authoring.locator("#sticky-status-text").getByText("Clave 1 seleccionada: Clave 1.", {exact: true}).waitFor();
  await dynamicShot.fill("Valley custom");
  await dynamicShot.press("Enter");
  await authoring.reload();
  await authoring.locator("html[lang=es]").waitFor();
  assert.equal(await dynamicShot.inputValue(), "Valley custom");
  await authoring.locator("#studio-language").selectOption("en");
  assert.equal(await dynamicShot.inputValue(), "Valley custom");
  await authoring.getByRole("button", { name: "Shots", exact: true }).click();
  await authoring.getByRole("button", { name: "Remove shot", exact: true }).click();
  await authoring.keyboard.press("Escape");

  await connectAuthoring();
  assert.equal(await keyButtons.count(), 0);
  for (const [title, x, seconds] of [["Ridge", 100, 3], ["Valley", 200, 4]] as const) {
    await authoring.locator("#timeline-new-shot").click();
    await authoring.locator("#timeline-shot-name").fill(title);
    await authoring.locator("#timeline-shot-name").press("Enter");
    assert.equal(await keyButtons.count(), 0);
    for (const [name, value] of [["Start", x], ["End", x + 2]] as const) {
      for (const [field, coordinate] of [["x", value], ["y", 80], ["z", 0], ["yaw", 0], ["pitch", 0]] as const) {
        await authoring.locator(`#${field}`).fill(String(coordinate));
      }
      await authoring.locator("#key-name").fill(name);
      await authoring.locator("#path-add-current").click();
    }
    await authoring.locator("#path-duration").fill(String(seconds));
    await authoring.locator("#path-duration").press("Tab");
  }
  await shotButtons.filter({ hasText: "Ridge" }).click();
  await keyButtons.last().click();
  assert.equal(await authoring.locator("#x").inputValue(), "102");
  assert.equal(await authoring.locator("#path-duration").inputValue(), "3");
  await authoring.locator("#x").fill("103");
  await authoring.getByRole("button", { name: "Update key" }).click();
  await authoring.locator("#timeline-undo").click();
  await keyButtons.last().click();
  assert.equal(await authoring.locator("#x").inputValue(), "102");

  // Actions use only the visible timeline, not the host or OS clipboard.
  const sequenceText = () => shotButtons.allTextContents();
  const beforeOrder = await sequenceText();
  const ridgeId = await shotButtons.first().getAttribute("data-shot-id");
  const valleyId = await shotButtons.last().getAttribute("data-shot-id");
  const middle = async (locator: Locator) => {
    const rect = await locator.boundingBox();
    assert(rect);
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  };
  async function startTimelineDrag(selector: string) {
    const row = authoring.locator(selector);
    await row.first().scrollIntoViewIfNeeded();
    await row.last().scrollIntoViewIfNeeded();
    // A previous undo can still be animating the shot chips. Wait for every
    // displayed lane item to settle before using raw mouse coordinates.
    await row.evaluateAll(async buttons => {
      await Promise.allSettled(buttons.flatMap(button => button.closest("li")?.getAnimations({ subtree: true }) ?? [])
        .filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map(animation => animation.finished));
    });
    const start = await middle(row.first());
    const end = await middle(row.last());
    await authoring.mouse.move(start.x, start.y);
    await authoring.mouse.down();
    await authoring.mouse.move(end.x, end.y, { steps: 12 });
    await authoring.locator("[data-drop-target=after]").waitFor();
  }
  await startTimelineDrag("#timeline-shot-strip button");
  assert.deepEqual(await sequenceText(), beforeOrder, "dragging only shows a destination, not a mutation");
  await capture(authoring, "livecam-shot-drop-cue.png");
  await authoring.mouse.up();
  assert.equal(await shotButtons.first().getAttribute("data-shot-id"), valleyId);
  assert.equal(await shotButtons.last().getAttribute("data-shot-id"), ridgeId);
  await authoring.locator("#timeline-undo").click();
  assert.deepEqual(await sequenceText(), beforeOrder);

  await shotButtons.first().click();
  await keyButtons.first().press("Control+c");
  await shotButtons.last().click();
  await authoring.locator("#timeline-paste-key").click();
  assert.equal(await keyButtons.count(), 3);
  assert.equal(await authoring.locator("#x").inputValue(), "100", "paste retains copied coordinates from the other shot");
  await authoring.locator("#timeline-undo").click();
  assert.equal(await keyButtons.count(), 2);
  await startTimelineDrag("#keyframes-list button");
  await capture(authoring, "livecam-keyframe-drop-cue.png");
  await authoring.mouse.up();
  assert.match(await keyButtons.first().getAttribute("aria-label") ?? "", /End/);
  await authoring.locator("#timeline-undo").click();
  assert.match(await keyButtons.first().getAttribute("aria-label") ?? "", /Start/);

  await shotButtons.last().press("Meta+c");
  await shotButtons.first().press("Control+v");
  assert.equal(await shotButtons.count(), 3);
  assert.equal(await authoring.locator("#timeline-shot-name").inputValue(), "Valley");
  assert.notEqual(await shotButtons.nth(1).getAttribute("data-shot-id"), valleyId);
  await authoring.locator("#timeline-undo").click();
  await shotButtons.nth(2).waitFor({state: "detached"});
  assert.equal(await shotButtons.count(), 2);
  await shotButtons.first().click();
  await authoring.locator("#timeline-shot-name").press("Control+v");
  assert.equal(await shotButtons.count(), 2, "text-field shortcuts never paste into the timeline");

  await startTimelineDrag("#timeline-shot-strip button");
  await authoring.keyboard.press("Escape");
  await authoring.mouse.up();
  assert.deepEqual(await sequenceText(), beforeOrder, "Escape cancels an active drag");

  // Make the shot strip actually overflow; holding near its edge scrolls
  // into the offscreen slots, still without mutating until drop.
  await authoring.setViewportSize({ width: 700, height: 810 });
  await shotButtons.first().click();
  await authoring.locator("#timeline-copy-shot").click();
  for (let i = 0; i < 11; i++) await authoring.locator("#timeline-paste-shot").click();
  await shotButtons.first().click();
  const lane = authoring.locator(".timeline-shot-strip");
  await lane.evaluate(el => { el.scrollLeft = 0; });
  const laneBox = await lane.boundingBox();
  assert(laneBox);
  const mouseStart = await middle(shotButtons.first());
  await authoring.mouse.move(mouseStart.x, mouseStart.y);
  await authoring.mouse.down();
  await authoring.mouse.move(laneBox.x + laneBox.width - 12, mouseStart.y, { steps: 12 });
  await authoring.waitForFunction(() => (document.querySelector(".timeline-shot-strip")?.scrollLeft ?? 0) > 16);
  await authoring.keyboard.press("Escape");
  await authoring.mouse.up();
  for (let i = 0; i < 11; i++) await authoring.locator("#timeline-undo").click();
  await shotButtons.nth(2).waitFor({state: "detached"});
  await authoring.setViewportSize({ width: 1512, height: 900 });
  assert.deepEqual(await sequenceText(), beforeOrder);

  const mobile = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true,
    reducedMotion: "reduce", locale: "en-US" });
  try {
    const mobileKeys = mobile.locator("#keyframes-list button");
    await mobile.goto(baseUrl);
    await mobile.locator("#timeline-new-shot").tap();
    for (const [x, name] of [["1","One"],["2","Two"],["3","Three"]]) {
      await mobile.locator("#x").fill(x!);
      await mobile.locator("#key-name").fill(name!);
      await mobile.locator("#path-add-current").tap();
    }
    await mobileKeys.first().tap();
    await mobile.locator("#timeline-copy-key").tap();
    await mobile.locator("#timeline-paste-key").tap();
    assert.equal(await mobileKeys.count(), 4);
    await mobile.locator("#timeline-undo").tap();
    await mobileKeys.first().tap();
    await mobile.getByRole("button", {name: "Move selected key later", exact: true}).tap();
    assert.match(await mobileKeys.first().getAttribute("aria-label") ?? "", /Two/);
    const motion = await mobile.locator(".timeline-edit-cue").evaluate(el => getComputedStyle(el).animationName);
    assert.equal(motion, "none", "mobile reduced motion removes cue animation");
    await noPageOverflow(mobile);
    await capture(mobile, "livecam-editing-mobile.png", true);

    // Send genuine touch input through Chromium rather than synthetic DOM
    // events. Confirm the horizontal gesture reorders and leaves scroll APIs
    // free for vertical page gestures and edge-autoscrolling.
    await mobileKeys.last().scrollIntoViewIfNeeded();
    const keyLane = mobile.locator(".timeline-scroll");
    await keyLane.evaluate(el => { el.scrollLeft = 0; });
    const touch = await mobile.context().newCDPSession(mobile);
    const start = await middle(mobileKeys.first());
    const edge = await keyLane.boundingBox();
    assert(edge);
    const finish = { x: edge.x + edge.width - 8, y: start.y };
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
    for (let i = 1; i <= 6; i++) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ y: start.y, x: start.x + (finish.x - start.x) * i / 6 }] });
    }
    await mobile.locator("#keyframes-list li:last-child[data-drop-target=after]").waitFor({timeout: 4000});
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    assert.match(await mobileKeys.last().getAttribute("aria-label") ?? "", /Two/);
    await touch.detach();
  } finally { await mobile.close(); }

  // Recovery is separate from same-session demo: refresh proves autosave.
  await authoring.reload();
  await connectAuthoring();
  await shotButtons.filter({ hasText: "Valley" }).click();
  await keyButtons.last().click();
  assert.equal(await authoring.locator("#x").inputValue(), "202");
  assert.equal(await authoring.locator("#path-duration").inputValue(), "4");
  await authoring.getByRole("button", { name: "Connect viewer", exact: true }).click();
  await authoring.locator("#viewer-url").fill(`http://127.0.0.1:${viewer.port}/viewer`);
  await authoring.locator("#viewer-save").click();
  await authoring.frameLocator("#viewer-frame").getByText("VIEWER FIXTURE · NOT LIVE").waitFor();
  await capture(authoring, "livecam-editable-shots.png");
  if (captureTest) {
    const captures: string[] = [];
    authoring.on("download", download => captures.push(download.suggestedFilename()));
    const beforeRecord = commands.length;
    // A fixed timelapse can own the camera without an active path.
    activeTimelapse = true;
    await authoring.locator("#take-record").click();
    await authoring.getByText("Stop the active camera path or timelapse before playing the sequence.", { exact: true }).waitFor();
    assert(await authoring.locator("#take-sequence").isDisabled());
    await authoring.keyboard.press("Escape");
    activeTimelapse = false;
    await authoring.locator("#take-record").click();
    if (captureAudioTest) {
      const audio = authoring.getByRole("switch", { name: "Include tab audio", exact: true });
      assert(!await audio.isChecked(), "audio starts off in a fresh editor");
      await audio.check();
    }
    await authoring.locator("#take-sequence").click();
    await authoring.locator(".take-indicator").waitFor();
    await authoring.locator("#take-gallery").waitFor();
    const moves = commands.slice(beforeRecord).filter(entry => entry.route === "/v1/camera/path");
    assert.equal(moves.length, 2, "both shots recorded in one run");
    assert.deepEqual(moves.map(entry => (entry.body as { duration_ms: number }).duration_ms), [3000, 4000]);
    await authoring.locator("#take-gallery").click();
    const video = authoring.locator("#take-review");
    await video.waitFor();
    await video.evaluate((el: HTMLVideoElement) => el.play());
    await authoring.waitForFunction(() => {
      const el = document.querySelector<HTMLVideoElement>("#take-review");
      return !!el && el.readyState >= 2 && el.videoWidth > 0;
    });
    assert.equal(captures.length, 0, "review must not require downloading a file");
    await capture(authoring, "livecam-take-review.png");
    if (captureAudioTest) {
      assert.equal(await authoring.locator("#take-audio-status").innerText(), "Tab audio included.");
      const event = authoring.waitForEvent("download");
      await authoring.locator("#take-download").click();
      const audioTake = await event;
      assertAudibleSequence((await audioTake.path())!);
      if (outDir) await audioTake.saveAs(path.join(outDir, "livecam-sequence-audio-fixture.webm"));
    }
    await authoring.keyboard.press("Escape");
    failNextShot = true;
    const beforeFailure = commands.length;
    await authoring.locator("#take-record").click();
    await authoring.locator("#take-sequence").click();
    await authoring.locator(".take-indicator").waitFor();
    await authoring.locator("#take-partial").filter({ hasText: "Valley" }).waitFor();
    await video.evaluate((el: HTMLVideoElement) => el.play());
    await authoring.waitForFunction(() => {
      const el = document.querySelector<HTMLVideoElement>("#take-review");
      return !!el && el.readyState >= 2;
    });
    const attempted = commands.slice(beforeFailure).filter(entry => entry.route === "/v1/camera/path");
    assert(rejectedShot && attempted.length === 2, "failed shot ends capture without automatic retry");
    assert.equal(await authoring.locator("#take-list option").count(), 2, "partial retains the previous full take");
    await capture(authoring, "livecam-take-partial.png");
    await authoring.reload();
    await authoring.locator("#take-gallery").click();
    await authoring.locator("#take-partial").filter({ hasText: "Valley" }).waitFor();
    assert.equal(await authoring.locator("#take-list option").count(), 2, "stored full and partial captures survive reload");
    failNextShot = false;

  }
  await authoring.close();

  const before = await page.locator("#library-rail").boundingBox();
  await page.getByRole("button", { name: "Collapse Scene library" }).click();
  assert((await page.locator("#library-rail").boundingBox())!.width < before!.width);
  await page.getByRole("button", { name: "Expand Scene library" }).click();
  await page.locator("#resize-left-rail").focus();
  await page.keyboard.press("ArrowRight");
  assert((await page.locator("#library-rail").boundingBox())!.width > before!.width);
  await page.keyboard.press("ArrowLeft");
  await page.getByRole("button", { name: "Editor guide", exact: true }).click();
  await page.locator(".driver-popover").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".driver-popover").waitFor({ state: "hidden" });
  await page.mouse.move(1500, 880);
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
  await capture(page, "livecam-studio-desktop.png");

  for (const [width, height, mode] of [[768, 900, "square"], [390, 844, "compact"], [320, 720, "compact"]] as const) {
    await page.setViewportSize({ width, height });
    await page.locator(`[data-viewport-mode="${mode}"]`).waitFor();
    await noPageOverflow(page);
    const preview = await page.locator("#preview-stage").boundingBox();
    const timeline = await page.locator("#editor-timeline").boundingBox();
    const inspector = await page.locator("#inspector-rail").boundingBox();
    assert(preview && timeline && inspector && preview.y < timeline.y && timeline.y < inspector.y);
    if (width === 390) await capture(page, "livecam-studio-mobile.png", true);
  }

  await page.locator("#studio-language").selectOption("es");
  await page.getByRole("button", {name:"Pilotar cámara", exact:true}).click();
  await page.locator("#pilot-surface").waitFor();
  await noPageOverflow(page);
  await page.locator("#pilot-up").scrollIntoViewIfNeeded();
  const up = (await page.locator("#pilot-up").boundingBox())!;
  const beforeY = pilotPose.y;
  await page.mouse.move(up.x+up.width/2,up.y+up.height/2);
  await page.mouse.down();
  await page.waitForTimeout(300);
  await page.mouse.up();
  await page.waitForTimeout(175);
  assert(pilotPose.y > beforeY, `held ascend at ${JSON.stringify(up)} should move ${beforeY} -> ${pilotPose.y}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-viewport-mode="compact"]').waitFor();
  await capture(page, "livecam-pilot-es-mobile.png", true);
  await page.locator("#pilot-surface").focus();
  await page.keyboard.press("Escape");
  await page.locator("#pilot-surface").waitFor({state:"hidden"});

  await page.getByRole("heading", { name: "Línea de tiempo", exact: true }).waitFor();
  await page.getByRole("button", { name: "Tomas", exact: true }).waitFor();
  assert.equal(await page.locator("html").getAttribute("lang"), "es");
  assert.match(await page.title(), /Editor de cámara de Horizon/);
  await noPageOverflow(page);
  await page.getByRole("button", { name: "Ayuda", exact: true }).click();
  await page.locator("#help-lava-portal").click();
  const lava = page.locator("#lava-guide");
  await lava.getByRole("heading", { name: "Prepárate", exact: true }).waitFor();
  await lava.getByRole("button", { name: "Enfría la orilla", exact: true }).click();
  await lava.getByText("Obsidiana oscura donde el agua tocó las fuentes de lava.", { exact: true }).waitFor();
  await noPageOverflow(page);
  await lava.getByRole("button", { name: "Enciéndelo", exact: true }).click();
  assert(await lava.locator("#lava-next").isDisabled());
  await lava.locator("#lava-play").click();
  await lava.getByRole("heading", { name: "Prepárate", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Ayuda", exact: true }).click();
  await page.getByRole("dialog", { name: "Ayuda", exact: true }).waitFor();
  const helpRelayInput = page.locator("#help-relay-url");
  const relay = await helpRelayInput.inputValue();
  await helpRelayInput.fill("https://relay.invalid/");
  await page.locator("#help-url-error").getByText("Introduce una URL del relay que empiece por ws:// o wss://.", {exact: true}).waitFor();
  assert.equal(await page.locator("#help-generated-url").getAttribute("aria-describedby"), "help-url-error");
  await helpRelayInput.fill(relay);
  await page.locator("#help-url-error").waitFor({state: "hidden"});
  await page.getByRole("button", { name: "Expandir Verificación de imagen de Minecraft", exact: true }).click();
  await page.getByText("Minecraft visible en el visor externo", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Guía del editor", exact: true }).click();
  await page.locator(".driver-popover").getByText("Vista previa", { exact: true }).waitFor();
  await page.locator(".driver-popover").getByText(/^Paso 1 de [0-9]+$/).waitFor();
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1512, height: 900 });
  await page.locator('[data-viewport-mode="wide"]').waitFor();
  await page.mouse.move(1500, 880);
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
  await capture(page, "livecam-estudio-es.png");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-viewport-mode="compact"]').waitFor();
  await capture(page, "livecam-estudio-movil-es.png", true);
  await page.reload();
  await page.getByRole("heading", { name: "Línea de tiempo", exact: true }).waitFor();
  await page.locator("#studio-language").selectOption("en");
  assert(!await page.evaluate(() => JSON.stringify(localStorage).includes("fixture-token")));
  denyConnection = true;
  await page.locator("#connection-open").click();
  await page.locator("#token").fill("fixture-token");
  await page.getByRole("button", { name: "Connect / refresh" }).click();
  await page.getByText("Check connection", { exact: true }).waitFor({ state: "attached" });
  assert.equal(await page.locator("#players-body").getByText("No players yet").count(), 1);
  assert.deepEqual(errors, []);
  console.log("Editor smoke passed: strict CSP, viewer, editing, play/stop, JSON file import, pilot, operator permissions, fullscreen, focus, guides and 4 viewport sizes.");
  if (captureTest) console.log("Real Chromium capture passed: full sequence, partial recovery, in-editor playback, persistence and optional download.");
} finally {
  await browser.close();
  clearTimeout(cutTimer);
  server.stop(true);
  viewer.stop(true);
}
