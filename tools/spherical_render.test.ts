/**
 * No game, browser or socket. Fake the Horizon command/reply protocol, then
 * pass real PNGs through the production FFmpeg pipe and decode the result.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureStill, planRender, renderSpherical, sampleEye } from "./spherical_render";
import { formatProject } from "../web/src/lib/studioProject";

const player = { width: 2048, fps: 24, durationMs: 1000, project: null };
const replay = { ...player, replay: true };
function sequence(...durations: number[]) {
  const project = JSON.parse(formatProject({
    id: "project", selectedId: null,
    shots: durations.map((duration, index) => ({
      id: String(index), name: "Lookout " + index, duration: String(duration),
      keyframes: [
        { x: 10 * index, y: 64, z: -4, yaw: 170, pitch: -30 },
        { x: 10 * index + 2, y: 66, z: 0, yaw: -170, pitch: 20 },
      ],
    })),
  }));
  return { project, width: 2048, fps: 24 };
}

describe("360° render plan", () => {
  test("rounds cumulative cut times, preserving length across short shots", () => {
    const plan = planRender(sequence(100, 100, 100, 100, 100));
    expect(plan.total).toBe(12);
    expect(plan.segments.map(s => s.count)).toEqual([2, 3, 2, 3, 2]);
    expect(plan.segments.at(-1)?.shot?.name).toBe("Lookout 4");
    expect(planRender(player).segments).toEqual([{ count: 24, shot: null }]);
    expect(planRender({ ...replay, width: 4096, fps: 30, durationMs: 600000 }).total).toBe(18000);
  });

  test("rejects mixed replay and shot sources, impossible cuts and invalid settings", () => {
    const incomplete = sequence(1000);
    incomplete.project.shots[0].keyframes.pop();
    for (const request of [
      { ...sequence(1000), replay: true }, { ...player, replay: "yes" },
      { ...player, width: 3840 }, { ...player, fps: 60 }, { ...player, durationMs: 999 },
      { ...player, durationMs: 1000.5 }, sequence(), incomplete, sequence(1), sequence(400000, 200001),
    ]) expect(() => planRender(request)).toThrow();
  });

  test("samples all keys at eye height and crosses ±180° by the short arc", () => {
    const shot = planRender(sequence(1000)).segments[0]!.shot!;
    shot.points.push([50, 68, 10, 190, -10]);
    expect(sampleEye(shot, 0, 1)).toEqual({ eye: [0, 65.62, -4], yaw: 170 });
    expect(sampleEye(shot, 1, 5)).toEqual({ eye: [1, 66.62, -2], yaw: -180 });
    expect(sampleEye(shot, 2, 5)).toEqual({ eye: [2, 67.62, 0], yaw: -170 });
    expect(sampleEye(shot, 4, 5)).toEqual({ eye: [50, 69.62, 10], yaw: -170 });
  });
});

// Only the renderer's native command surface is mocked. Echo the pose used for
// each panorama so the same checks apply as for a client with camera support.
class FakeControl {
  commands: string[] = [];
  cameraActive = false;
  replayStatus = { active: true, paused: true, position_ms: 1025, duration_ms: 2025 };
  seekOffset = 0;
  pose = [0, 0, 0, 0, 0];
  panoramaOverride: Record<string, unknown> = {};
  png: () => Buffer | Promise<Buffer> = () => Buffer.alloc(0);

  async command(line: string) {
    this.commands.push(line);
    if (line === "camera status") return { active: this.cameraActive };
    if (line === "studio replay status") return this.replayStatus;
    if (line.startsWith("studio replay seek ")) {
      return { ok: true, position_ms: Number(line.split(" ").at(-1)) + this.seekOffset };
    }
    if (line === "camera off") return { ok: true };
    if (line.startsWith("camera pose ")) {
      this.pose = line.split(" ").slice(2).map(Number);
      return { ok: true };
    }
    const match = /^panorama --size 512 --format equirect -- (.+)$/.exec(line);
    if (!match) throw new Error("Unexpected command: " + line);
    writeFileSync(match[1]!, await this.png());
    return {
      ok: true, width: 2048, height: 1024, format: "equirect", files: [match[1]],
      eye: this.pose.slice(0, 3), yaw: this.pose[3]! + 360, ...this.panoramaOverride,
    };
  }
}

const hasTools = Bun.which("ffprobe") && Bun.which("ffmpeg") &&
  execFileSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" }).includes("libx264 ");
const integration = test.skipIf(!hasTools);
function solidPng(color: string) {
  return execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", `color=${color}:s=2048x1024`,
    "-frames:v", "1", "-threads", "1", "-c:v", "png", "-f", "image2pipe", "-",
  ]);
}

describe("renderSpherical", () => {
  let dir: string, output: string, control: FakeControl, abort: AbortController, frames: number[];
  const run = (request: unknown, progress = (count: number) => { frames.push(count); }) =>
    renderSpherical(planRender(request), control, output, abort.signal, progress);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "livecam -- panorama "));
    output = join(dir, "take.mp4");
    control = new FakeControl();
    abort = new AbortController();
    frames = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  integration("captures one still without moving the active camera or keeping a temporary PNG", async () => {
    control.cameraActive = true;
    const png = solidPng("red");
    control.png = () => png;
    expect((await captureStill(control, dir, 2048)).equals(png)).toBe(true);
    expect(control.commands).toHaveLength(1);
    expect(readdirSync(dir)).toEqual([]);
    control.panoramaOverride = { width: 3000 };
    await expect(captureStill(control, dir, 2048)).rejects.toThrow(/panorama/);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("never moves a pre-existing camera or starts an already cancelled render", async () => {
    control.cameraActive = true;
    await expect(run(sequence(100))).rejects.toThrow(/control camera/);
    abort.abort();
    await expect(run(player)).rejects.toThrow();
    expect(control.commands).toEqual(["camera status"]);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("rejects a multiline output directory before issuing any native command", async () => {
    output = join(dir, "camera\ncontrol", "take.mp4");
    await expect(run(player)).rejects.toThrow(/output directory/);
    expect(control.commands).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("rejects an unpaused or too-short replay before seeking", async () => {
    control.replayStatus.paused = false;
    await expect(run(replay)).rejects.toThrow(/pause/);
    control.replayStatus.paused = true;
    control.replayStatus.duration_ms--;
    await expect(run(replay)).rejects.toThrow(/past the end/);
    expect(control.commands).toEqual(["camera status", "studio replay status", "camera status", "studio replay status"]);
    expect(readdirSync(dir)).toEqual([]);
  });

  integration("captures each level pose, encodes the cuts in order and releases the camera", async () => {
    const red = solidPng("red"), blue = solidPng("blue");
    control.png = () => control.pose[0]! < 10 ? red : blue;
    await run(sequence(125, 83));
    expect(frames).toEqual([1, 2, 3, 4, 5]);
    expect(control.commands.filter(c => c.startsWith("camera pose"))).toEqual([
      "camera pose 0 65.62 -4 170 0", "camera pose 1 66.62 -2 -180 0", "camera pose 2 67.62 0 -170 0",
      "camera pose 10 65.62 -4 170 0", "camera pose 12 67.62 0 -170 0",
    ]);
    expect(control.commands.at(-1)).toBe("camera off");
    expect(readdirSync(dir)).toEqual(["take.mp4"]);
    const { streams } = JSON.parse(execFileSync("ffprobe", [
      "-v", "error", "-of", "json", "-show_entries",
      "stream=codec_name,width,height,avg_frame_rate,pix_fmt,nb_frames", output,
    ], { encoding: "utf8" }));
    expect(streams).toEqual([expect.objectContaining({
      codec_name: "h264", width: 2048, height: 1024, avg_frame_rate: "24/1", pix_fmt: "yuv420p", nb_frames: "5",
    })]);
    const pixels = execFileSync("ffmpeg", [
      "-v", "error", "-xerror", "-i", output, "-vf", "scale=1:1", "-fps_mode", "passthrough",
      "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ]);
    expect(pixels.length).toBe(15);
    expect(frames.map(n => pixels[(n - 1) * 3]! > 128 ? "red" : "blue")).toEqual(["red", "red", "red", "blue", "blue"]);
  }, 20000);

  integration("rejects a client that ignored the eye or yaw and cleans its private frame", async () => {
    for (const mismatch of [{ eye: [0, 64, -4] }, { yaw: 169 }]) {
      control.panoramaOverride = mismatch;
      await expect(run(sequence(125))).rejects.toThrow(/camera pose/);
      expect(control.commands.at(-1)).toBe("camera off");
      expect(readdirSync(dir)).toEqual([]);
      expect(frames).toEqual([]);
    }
  });

  integration("an interrupted first capture releases FFmpeg even when it is waiting for stdin", async () => {
    control.png = async () => {
      // A real panorama takes long enough for FFmpeg to block on pipe:0.
      await Bun.sleep(1000);
      abort.abort();
      throw new Error("capture interrupted");
    };
    await expect(run(sequence(1000))).rejects.toThrow();
    expect(abort.signal.aborted).toBe(true);
    expect(control.commands.at(-1)).toBe("camera off");
    expect(readdirSync(dir)).toEqual([]);
  });

  integration("rejects a mismatched file or invalid PNG before encoding", async () => {
    control.panoramaOverride = { files: [output] };
    await expect(run(player)).rejects.toThrow(/panorama/);
    control.panoramaOverride = {};
    await expect(run(player)).rejects.toThrow(/PNG/);
    expect(readdirSync(dir)).toEqual([]);
    expect(frames).toEqual([]);
  });

  integration("stops capturing after cancellation, releases its pose and preserves an older take", async () => {
    writeFileSync(output, "existing");
    const png = solidPng("black");
    control.png = () => png;
    await expect(run(sequence(1000), n => {
      frames.push(n);
      if (n === 2) abort.abort();
    })).rejects.toThrow();
    expect(frames).toEqual([1, 2]);
    expect(control.commands.at(-1)).toBe("camera off");
    expect(readdirSync(dir)).toEqual(["take.mp4"]);
    expect(readFileSync(output, "utf8")).toBe("existing");
  });

  integration("does not overwrite a take that appeared while the render was running", async () => {
    const png = solidPng("black");
    control.png = () => png;
    await expect(run(sequence(42), () => writeFileSync(output, "other take"))).rejects.toThrow(/EEXIST/);
    expect(control.commands.at(-1)).toBe("camera off");
    expect(readdirSync(dir)).toEqual(["take.mp4"]);
    expect(readFileSync(output, "utf8")).toBe("other take");
  });

  integration("seeks from the paused cursor without accumulating fractional-frame drift", async () => {
    const png = solidPng("black");
    control.png = () => png;
    await run(replay);
    expect(frames.length).toBe(24);
    const seeks = control.commands.filter(c => c.startsWith("studio replay seek "));
    expect(seeks.slice(0, 5)).toEqual([1025, 1067, 1108, 1150, 1192].map(ms => "studio replay seek " + ms));
    expect(seeks[23]).toBe("studio replay seek 1983");
    expect(control.commands.filter(c => c.startsWith("camera "))).toEqual(["camera status"]);
    expect(readdirSync(dir)).toEqual(["take.mp4"]);
  }, 20000);

  integration("rejects an imprecise replay seek before the next panorama", async () => {
    control.seekOffset = 1;
    await expect(run(replay)).rejects.toThrow(/requested replay frame/);
    expect(control.commands.some(c => c.startsWith("panorama "))).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });
});
