import { link, mkdir, mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseProject, playbackShot } from "../web/src/lib/studioProject";
import type { Shot } from "../web/src/lib/shotSequence";
import { PLAYER_EYE_HEIGHT, type NativeControlLike } from "./cinematic_video";
import { tagSphericalMp4 } from "./spherical_mp4";

type Segment = { shot: Shot | null; count: number };
export type RenderPlan = {
  width: number;
  fps: number;
  replay: boolean;
  segments: Segment[];
  total: number;
};

export function planRender(input: unknown): RenderPlan {
  if (!input || typeof input !== "object") throw new Error("Expected a render request");
  const { width, fps, project, durationMs, replay = false } = input as Record<string, unknown>;
  if (width !== 2048 && width !== 4096) throw new Error("Choose a 2048 or 4096 pixel panorama");
  if (fps !== 24 && fps !== 30) throw new Error("Choose 24 or 30 fps");
  if (typeof replay !== "boolean" || (replay && project !== null)) throw new Error("Invalid replay source");
  const shots = project === null ? [null] : parseProject(JSON.stringify(project)).shots;
  if (!shots.length) throw new Error("Add a shot before rendering");
  let elapsed = 0;
  let total = 0;
  const segments = shots.map(draft => {
    const shot = draft && playbackShot(draft);
    if (draft && !shot) throw new Error("Every shot needs a duration and at least two keys");
    const ms = shot?.durationMs ?? durationMs;
    if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 1 || (!shot && ms < 1000)) {
      throw new Error("Invalid duration");
    }
    elapsed += ms;
    if (elapsed > 600_000) throw new Error("Render up to ten minutes at a time");
    // Round the cumulative time so sub-frame remainders do not accumulate across cuts.
    const count = Math.round(elapsed * fps / 1000) - total;
    if (count < 1) throw new Error("Each shot must last at least one frame");
    total += count;
    return { shot, count };
  });
  return { width, fps, replay, segments, total };
}

function degrees(n: number): number {
  return ((n % 360 + 540) % 360) - 180;
}

// Same equal segments and shortest yaw as state.rs. Keep the horizon level.
// Studio stores player feet. Horizon's view-only camera expects an eye.
export function sampleEye(shot: Shot, index: number, count: number) {
  const points = shot.points;
  const scaled = index * (points.length - 1) / Math.max(1, count - 1);
  const i = Math.min(Math.floor(scaled), points.length - 2);
  const a = points[i]!, b = points[i + 1]!;
  const t = scaled - i;
  const eye = [0, 1, 2].map(k => a[k]! + (b[k]! - a[k]!) * t);
  eye[1] += PLAYER_EYE_HEIGHT;
  const yaw = degrees(degrees(a[3]) + degrees(degrees(b[3]) - degrees(a[3])) * t);
  return { eye, yaw };
}

type Control = Pick<NativeControlLike, "command">;

async function replayPosition(control: Control, plan: RenderPlan) {
  const status = await control.command("studio replay status") as Record<string, unknown>;
  if (!status?.active || status.paused !== true || !Number.isSafeInteger(status.position_ms) ||
      !Number.isSafeInteger(status.duration_ms)) throw new Error("Open and pause a Horizon replay first");
  const start = Number(status.position_ms);
  if (start < 0 || start + Math.round(plan.total * 1000 / plan.fps) > Number(status.duration_ms)) {
    throw new Error("The clip extends past the end of the replay");
  }
  return start;
}

async function capture(control: Control, width: number, file: string, pose: ReturnType<typeof sampleEye> | null) {
  const reply = await control.command(
    `panorama --size ${width / 4} --format equirect -- ${file}`, 90,
  ) as Record<string, unknown>;
  if (!reply?.ok || reply.format !== "equirect" || reply.width !== width || reply.height !== width / 2 ||
      !Array.isArray(reply.files) || reply.files.length !== 1 || reply.files[0] !== file) {
    throw new Error("Horizon did not return the requested equirectangular panorama");
  }
  if (pose) {
    const { eye, yaw } = reply;
    if (!Array.isArray(eye) || eye.length !== 3 || !eye.every(Number.isFinite) ||
        eye.some((n, i) => Math.abs(n - pose.eye[i]!) > 0.01) ||
        typeof yaw !== "number" || !Number.isFinite(yaw) || Math.abs(degrees(yaw - pose.yaw)) > 0.01) {
      throw new Error("Horizon ignored the camera pose. Use Player view or a client with panorama camera support.");
    }
  }
  const png = await readFile(file);
  await unlink(file);
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 ||
      png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== width / 2) {
    throw new Error("Invalid panorama PNG or dimensions");
  }
  return png;
}

/** A single panorama without starting FFmpeg, moving the player or retaining a file. */
export async function captureStill(control: Control, folder: string, width: 2048 | 4096) {
  if (/[\r\n]/.test(folder)) throw new Error("Invalid output directory");
  await mkdir(folder, { recursive: true });
  const dir = await mkdtemp(join(folder, ".still-"));
  try {
    return await capture(control, width, join(dir, "panorama.png"), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function renderSpherical(
  plan: RenderPlan, control: Control, output: string,
  signal: AbortSignal, progress: (frames: number) => void,
) {
  signal.throwIfAborted();
  const { width, fps, segments } = plan;
  const folder = resolve(output, "..");
  if (/[\r\n]/.test(folder)) throw new Error("Invalid output directory");
  const camera = await control.command("camera status") as { active: boolean };
  if (camera?.active !== false) throw new Error("Turn off the native control camera before rendering");
  const start = plan.replay ? await replayPosition(control, plan) : null;
  await mkdir(folder, { recursive: true });
  const dir = await mkdtemp(join(folder, ".render-"));
  const raw = join(dir, "encoded.mp4");
  const tagged = join(dir, "tagged.mp4");
  const frame = join(dir, "frame.png");
  try {
    const encoder = Bun.spawn([
      "ffmpeg", "-hide_banner", "-loglevel", "error", "-xerror", "-nostdin",
      "-f", "image2pipe", "-framerate", String(fps), "-c:v", "png", "-i", "pipe:0",
      "-an", "-vf", "scale=out_color_matrix=bt709:out_range=tv,setsar=1",
      "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
      "-c:v", "libx264", "-threads", "4", "-profile:v", "high", "-crf", "17", "-bf", "2",
      "-g", String(fps / 2), "-use_editlist", "0", "-movflags", "+negative_cts_offsets", raw,
    ], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
    const errors = new Response(encoder.stderr).text();
    const stop = () => {
      // FFmpeg can remain blocked on an empty image pipe after SIGTERM.
      if (encoder.exitCode === null && !encoder.killed) encoder.kill("SIGKILL");
    };
    signal.addEventListener("abort", stop, { once: true });
    let frames = 0;
    let posed = false;
    try {
      for (const { shot, count } of segments) {
        for (let i = 0; i < count; i++) {
          signal.throwIfAborted();
          if (start !== null) {
            const ms = start + Math.round(frames * 1000 / fps);
            const seek = await control.command(`studio replay seek ${ms}`, 90) as { position_ms: number };
            if (seek?.position_ms !== ms) throw new Error("Horizon could not reach the requested replay frame");
          }
          const pose = shot && sampleEye(shot, i, count);
          if (pose) {
            posed = true;
            await control.command(`camera pose ${pose.eye.join(" ")} ${pose.yaw} 0`);
          }
          signal.throwIfAborted();
          const png = await capture(control, width, frame, pose);
          signal.throwIfAborted();
          if (encoder.exitCode !== null) throw new Error("FFmpeg exited during capture");
          encoder.stdin.write(png);
          await encoder.stdin.flush();
          progress(++frames);
        }
      }
      await encoder.stdin.end();
      if (await encoder.exited !== 0) throw new Error("Encoding failed");
    } catch (error) {
      if (encoder.exitCode === null) stop();
      await encoder.exited;
      const detail = (await errors).trim().slice(-500);
      if (detail && !signal.aborted) throw new Error(`${error} (FFmpeg: ${detail})`);
      throw error;
    } finally {
      signal.removeEventListener("abort", stop);
      if (posed) await control.command("camera off");
    }
    signal.throwIfAborted();
    await tagSphericalMp4(raw, tagged);
    signal.throwIfAborted();
    // Publish only a complete MP4. link also refuses to overwrite a previous recording.
    await link(tagged, output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
