/**
 * Fast tests for tools/cinematic_video.ts (Bun test).
 *
 * No browser, game server, native client, or ffmpeg is launched: the
 * native control protocol is exercised against a real loopback Unix
 * socket server in a temp dir plus scripted fakes, and ffmpeg is a
 * fake command runner capturing argv. Coverage: orbit/yaw/pitch
 * generation with independently computed expectations, dense baked
 * server camera paths and tick-rate duration compensation, recording
 * path start/stop ordering, both export camera modes (default replay
 * bulk-step with no camera commands, legacy pose stepping only while
 * held), export-status held/idle parsing,
 * shot-fixture validation, timeline/manifest calculations, frame
 * renumbering, raw-line per-connection control replies, scene-aware
 * replay world readiness, proof-frame visual verdicts (near-black/
 * flat and byte-identical static frames), entity evidence, segment
 * sequencing/error handling, and CLI parsing.
 */

import { describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as cp from "./cinematic_video.ts";
import { validateSceneConfig, yawPitchTowards, type Scene } from "./cinematic_probe.ts";
import { answerIsError, HarnessError, InterruptError } from "./validate_browser_recording.ts";

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));

const CENTER = [0, 70, 0];

function baseShot(overrides: Record<string, unknown> = {}): cp.Shot {
  return {
    scene_id: "test_scene",
    record_seconds: 4,
    tick_rate: 20,
    orbit: {
      radius_start: 10,
      radius_end: 10,
      height_start: 10,
      height_end: 10,
      angle_start_deg: 0,
      angle_end_deg: 90,
      keyframes: 2,
      fov: 55,
      roll: 0,
    },
    ...overrides,
  } as cp.Shot;
}

describe("orbit keyframe generation", () => {
  test("angle 0 and 90 positions aim at the center with independent yaw/pitch", () => {
    const keyframes = cp.generateShotKeyframes(baseShot(), CENTER);
    expect(keyframes).toHaveLength(2);
    // angle 0: pos = center + (radius, height, 0) = (10, 80, 0).
    // dx=-10, dz=0 -> yaw = atan2(10, 0) = 90; dy=-10, horiz=10 -> pitch 45.
    expect(keyframes[0]).toEqual({ time_ms: 0, x: 10, y: 80, z: 0, yaw: 90, pitch: 45, roll: 0, fov: 55 });
    // angle 90: pos = (0, 80, 10). dx=0, dz=-10 -> yaw = atan2(0,-10) = 180; pitch 45.
    expect(keyframes[1]).toEqual({ time_ms: 4000, x: 0, y: 80, z: 10, yaw: 180, pitch: 45, roll: 0, fov: 55 });
  });

  test("midpoint interpolates radius, height, and angle", () => {
    const shot = baseShot({
      orbit: {
        radius_start: 10,
        radius_end: 20,
        height_start: 10,
        height_end: 20,
        angle_start_deg: 0,
        angle_end_deg: 90,
        keyframes: 3,
        fov: 60,
        roll: 2,
      },
    });
    const keyframes = cp.generateShotKeyframes(shot, CENTER);
    expect(keyframes).toHaveLength(3);
    const mid = keyframes[1] as cp.ShotKeyframe;
    // t=0.5: radius 15, height 15, angle 45deg -> x=z=15*cos(45)=10.61, y=85.
    expect(mid.time_ms).toBe(2000);
    expect(mid.x).toBeCloseTo(10.61, 2);
    expect(mid.z).toBeCloseTo(10.61, 2);
    expect(mid.y).toBe(85);
    // dx=dz=-10.61 -> yaw=atan2(10.61,-10.61)=135; dy=-15, horiz=15 -> pitch 45.
    expect(mid.yaw).toBe(135);
    expect(mid.pitch).toBe(45);
    expect(mid.fov).toBe(60);
    expect(mid.roll).toBe(2);
  });

  test("fov_start/fov_end interpolate an optical zoom-in and zoom-out over the shot", () => {
    const zoomIn = baseShot({
      orbit: {
        radius_start: 10, radius_end: 20, height_start: 10, height_end: 20,
        angle_start_deg: 0, angle_end_deg: 90, keyframes: 3,
        fov_start: 70, fov_end: 40, roll: 0,
      },
    });
    // Zoom-in: fov decreases linearly 70 -> 55 -> 40 across keyframes.
    const zoomInKeys = cp.generateShotKeyframes(zoomIn, CENTER);
    expect(zoomInKeys.map((keyframe) => keyframe.fov)).toEqual([70, 55, 40]);
    expect(cp.computeOrbitPose(zoomIn, CENTER, 0).fov).toBe(70);
    expect(cp.computeOrbitPose(zoomIn, CENTER, 0.5).fov).toBe(55);
    expect(cp.computeOrbitPose(zoomIn, CENTER, 1).fov).toBe(40);
    expect(cp.orbitFovAt(zoomIn.orbit, 0.25)).toBe(62.5);
    // Per-frame poses interpolate FOV continuously (never jump).
    const poses = cp.generateShotFramePoses(zoomIn, CENTER, 9, 2);
    expect(poses.map((pose) => pose.fov)).toEqual([70, 66.25, 62.5, 58.75, 55, 51.25, 47.5, 43.75, 40]);
    // Deterministic: identical inputs give identical poses.
    expect(cp.generateShotFramePoses(zoomIn, CENTER, 9, 2)).toEqual(poses);
    // Timestamps clamp: past the end lands exactly on fov_end.
    expect(cp.orbitPoseAtTimeMs(zoomIn, CENTER, 999_999).fov).toBe(40);

    const zoomOut = baseShot({
      orbit: {
        radius_start: 20, radius_end: 10, height_start: 20, height_end: 10,
        angle_start_deg: 0, angle_end_deg: 90, keyframes: 3,
        fov_start: 40, fov_end: 70, roll: 0,
      },
    });
    // Zoom-out: fov increases linearly 40 -> 55 -> 70 across keyframes.
    expect(cp.generateShotKeyframes(zoomOut, CENTER).map((keyframe) => keyframe.fov)).toEqual([40, 55, 70]);
    expect(cp.computeOrbitPose(zoomOut, CENTER, 0.5).fov).toBe(55);

    // Interpolated keyframes carry the zoom through the legacy path too.
    const interpolated = cp.interpolateShotKeyframes(zoomInKeys, 3, 1, 4000);
    expect(interpolated.map((pose) => pose.fov)).toEqual([70, 55, 40]);
  });

  test("orbit FOV resolution defaults: constant fov, shot defaults, lone start/end", () => {
    // Constant fov (backwards compatible): start === end === fov.
    expect(cp.resolveOrbitFovRange({ fov: 60 })).toEqual({ fov_start: 60, fov_end: 60 });
    expect(cp.orbitFovAt({ fov: 60 }, 0.5)).toBe(60);
    // Shot defaults supply the framing when the orbit sets no FOV.
    expect(cp.resolveOrbitFovRange({}, { fov: 62 })).toEqual({ fov_start: 62, fov_end: 62 });
    // Neither orbit nor defaults: the historical 55 fallback.
    expect(cp.resolveOrbitFovRange({})).toEqual({ fov_start: 55, fov_end: 55 });
    expect(cp.DEFAULT_ORBIT_FOV_DEG).toBe(55);
    // A lone fov_start holds that framing (fov_end falls back to it).
    expect(cp.resolveOrbitFovRange({ fov_start: 66 }, { fov: 50 })).toEqual({ fov_start: 66, fov_end: 66 });
    expect(cp.orbitFovAt({ fov_start: 66 }, 0.75, { fov: 50 })).toBe(66);
    // A lone fov_end zooms from fov/defaults to fov_end.
    expect(cp.resolveOrbitFovRange({ fov_end: 38 }, { fov: 50 })).toEqual({ fov_start: 50, fov_end: 38 });
    expect(cp.resolveOrbitFovRange({ fov_end: 38 })).toEqual({ fov_start: 55, fov_end: 38 });
    // Explicit start/end win over both fov (constant only) and defaults.
    expect(cp.resolveOrbitFovRange({ fov_start: 70, fov_end: 40 }, { fov: 62 })).toEqual({ fov_start: 70, fov_end: 40 });
    // computeOrbitPose honours defaults.fov when the orbit omits every FOV field.
    const noFov = baseShot({
      orbit: {
        radius_start: 10, radius_end: 10, height_start: 10, height_end: 10,
        angle_start_deg: 0, angle_end_deg: 90, keyframes: 2, roll: 0,
      },
    });
    expect(cp.computeOrbitPose(noFov, CENTER, 1, { fov: 62 }).fov).toBe(62);
    expect(cp.computeOrbitPose(noFov, CENTER, 1).fov).toBe(55);
    // Bounds are shared by every FOV field.
    expect(cp.validateOrbitFov(10)).toBe(10);
    expect(cp.validateOrbitFov(170)).toBe(170);
    expect(() => cp.validateOrbitFov(9.99, "fov_start")).toThrow(/orbit 'fov_start'.*10\.\.170/);
    expect(() => cp.validateOrbitFov(170.01, "fov_end")).toThrow(/orbit 'fov_end'.*10\.\.170/);
    expect(() => cp.validateOrbitFov("50" as unknown as number)).toThrow(/orbit 'fov'.*10\.\.170/);
  });

  test("center_offset shifts the target the camera aims at", () => {
    const shot = baseShot({ center_offset: [0, 4, 0] });
    const keyframes = cp.generateShotKeyframes(shot, CENTER);
    // Target (0,74,0); first pos (10, 84, 0): dy=-10, horiz=10 -> pitch 45.
    expect(keyframes[0]?.y).toBe(84);
    expect(keyframes[0]?.pitch).toBe(45);
    expect(keyframes[0]?.yaw).toBe(90);
  });

  test("camera path add command format", () => {
    const command = cp.buildCameraPathAddCommand({
      time_ms: 1500, x: 10.5, y: 80, z: -3, yaw: 90, pitch: 45, roll: 0, fov: 55,
    });
    expect(command).toBe("camera path add 1500 10.5 80 -3 90 45 --roll 0 --fov 55");
  });

  test("camera pose command format", () => {
    expect(cp.buildCameraPoseCommand({ x: 10.5, y: 80, z: -3, yaw: 90, pitch: 45, roll: 0, fov: 55 })).toBe(
      "camera pose 10.5 80 -3 90 45 --roll 0 --fov 55",
    );
    expect(cp.cameraPoseCommand({ x: 0, y: 80, z: 10, yaw: 180, pitch: 45, roll: 2, fov: 60 })).toBe(
      "camera pose 0 80 10 180 45 --roll 2 --fov 60",
    );
  });

  test("per-frame orbit poses use frame timestamps, interpolate continuously, and always aim at the target", () => {
    const shot = baseShot({
      orbit: {
        radius_start: 10,
        radius_end: 20,
        height_start: 10,
        height_end: 20,
        angle_start_deg: 0,
        angle_end_deg: 90,
        keyframes: 2,
        fov: 60,
        roll: 2,
      },
    });
    // fps=2 over a 4s shot: timestamps 0,500,...,4000ms (t = 0..1 in eighths).
    const poses = cp.generateShotFramePoses(shot, CENTER, 9, 2);
    expect(poses).toHaveLength(9);
    expect(poses[0]).toEqual({ time_ms: 0, x: 10, y: 80, z: 0, yaw: 90, pitch: 45, roll: 2, fov: 60 });
    // Midpoint t=0.5: radius 15, height 15, angle 45deg (independent expectation).
    const mid = poses[4] as cp.ShotKeyframe;
    expect(mid.time_ms).toBe(2000);
    expect(mid.x).toBeCloseTo(10.61, 2);
    expect(mid.z).toBeCloseTo(10.61, 2);
    expect(mid.y).toBe(85);
    expect(mid.yaw).toBe(135);
    expect(mid.pitch).toBe(45);
    // Last timestamped frame lands exactly on the final keyframe pose.
    const keyframes = cp.generateShotKeyframes(shot, CENTER);
    expect(poses[8]).toEqual(keyframes[1]);
    // Radius/height interpolate continuously (never jump between keyframes).
    for (let i = 0; i < poses.length; i += 1) {
      const pose = poses[i] as cp.ShotKeyframe;
      const t = i / (poses.length - 1);
      expect(Math.hypot(pose.x - CENTER[0]!, pose.z - CENTER[2]!)).toBeCloseTo(10 + 10 * t, 1);
      expect(pose.y - CENTER[1]!).toBeCloseTo(10 + 10 * t, 1);
      const [expectedYawRaw, expectedPitch] = yawPitchTowards([pose.x, pose.y, pose.z], CENTER);
      expect(pose.yaw).toBe(expectedYawRaw === -180 ? 180 : expectedYawRaw);
      expect(pose.pitch).toBe(expectedPitch);
      expect(pose.time_ms).toBe(i * 500);
    }
    // Pure helper: identical inputs give identical poses (no wall clock).
    expect(cp.generateShotFramePoses(shot, CENTER, 9, 2)).toEqual(poses);
    // Timestamp helper clamps outside the shot.
    expect(cp.orbitPoseAtTimeMs(shot, CENTER, -500)).toEqual(poses[0]);
    expect(cp.orbitPoseAtTimeMs(shot, CENTER, 999_999).time_ms).toBe(4000);
    expect(cp.orbitPoseAtTimeMs(shot, CENTER, 999_999)).toEqual(poses[8]);
  });

  test("resolveExportFramePoses prefers shot orbit poses over legacy keyframes", () => {
    const poses = cp.resolveExportFramePoses({
      sceneId: "test_scene",
      seekMs: 0,
      durationMs: 4000,
      frames: 2,
      fps: 8,
      width: 640,
      height: 360,
      shot: baseShot(),
      center: CENTER,
      keyframes: [{ time_ms: 0, x: 999, y: 999, z: 999, yaw: 0, pitch: 0, roll: 0, fov: 55 }],
      replaySpeed: 1,
    });
    expect(poses).toHaveLength(2);
    expect(poses[0]).toMatchObject({ x: 10, y: 80, z: 0, yaw: 90, pitch: 45 });
    expect(poses[1]?.time_ms).toBe(125);
  });

  test("sanitizeExportName", () => {
    expect(cp.sanitizeExportName("cherry_meadow")).toBe("cherry_meadow");
    expect(cp.sanitizeExportName("a/b c.d")).toBe("a_b_c_d");
    expect(cp.sanitizeExportName("///")).toBe("scene");
  });
});

describe("server camera path generation & tick-rate compensation", () => {
  test("dense path samples the orbit every 250ms plus the exact final endpoint", () => {
    // 4s shot at the default 250ms interval: 0,250,...,4000ms = 17 points.
    const points = cp.generateServerCameraPath(baseShot(), CENTER);
    expect(points).toHaveLength(17);
    // Angle 0: eye (10, 80, 0) aiming at center -> yaw 90, pitch 45.
    // Server points are body/feet positions: eye Y 80 - 1.62 = 78.38.
    expect(points[0]).toEqual([10, 78.38, 0, 90, 45]);
    // Angle 90: eye (0, 80, 10) -> yaw 180, pitch 45 (body Y 78.38).
    expect(points[16]).toEqual([0, 78.38, 10, 180, 45]);
    // Midpoint t=0.5 (2000ms): angle 45, radius/height still 10.
    const mid = points[8] as cp.ServerCameraPathPoint;
    expect(mid[0]).toBeCloseTo(7.07, 2);
    expect(mid[1]).toBe(78.38);
    expect(mid[2]).toBeCloseTo(7.07, 2);
    expect(mid[3]).toBe(135);
    expect(mid[4]).toBe(45);
    // Every point is a valid server point: 5 finite numbers, sane yaw/pitch.
    for (const point of points) {
      expect(point).toHaveLength(5);
      expect(point.every((value) => Number.isFinite(value))).toBe(true);
      expect(point[3]).toBeGreaterThanOrEqual(-180);
      expect(point[3]).toBeLessThanOrEqual(180);
      expect(point[4]).toBeGreaterThanOrEqual(-90);
      expect(point[4]).toBeLessThanOrEqual(90);
    }
    // Pure helper: identical inputs give identical points.
    expect(cp.generateServerCameraPath(baseShot(), CENTER)).toEqual(points);
  });

  test("non-multiple durations still include the exact final endpoint; tiny shots give 2 points", () => {
    // 4100ms: 0,250,...,4000 plus exact 4100 endpoint = 18 points.
    const ragged = cp.generateServerCameraPath(baseShot({ record_seconds: 4.1 }), CENTER);
    expect(ragged).toHaveLength(18);
    const finalPose = cp.computeOrbitPose(baseShot({ record_seconds: 4.1 }), CENTER, 1);
    // Server point is the eye pose converted to body/feet (Y - 1.62).
    expect(ragged[17]).toEqual([finalPose.x, finalPose.y - cp.PLAYER_EYE_HEIGHT, finalPose.z, finalPose.yaw, finalPose.pitch]);
    // 100ms is shorter than one interval: start + exact endpoint only.
    const tiny = cp.generateServerCameraPath(baseShot({ record_seconds: 0.1 }), CENTER);
    expect(tiny).toHaveLength(2);
    expect(tiny[0]).toEqual([10, 78.38, 0, 90, 45]);
  });

  test("very long shots are capped at the 1024-point server limit with the endpoint kept", () => {
    const points = cp.generateServerCameraPath(baseShot({ record_seconds: 600 }), CENTER);
    expect(points).toHaveLength(1024);
    expect(points[0]).toEqual([10, 78.38, 0, 90, 45]);
    expect(points[1023]).toEqual([0, 78.38, 10, 180, 45]);
  });

  test("roll/fov are not baked into server points, and a bad interval is rejected", () => {
    const shot = baseShot({
      orbit: {
        radius_start: 10, radius_end: 10, height_start: 10, height_end: 10,
        angle_start_deg: 0, angle_end_deg: 90, keyframes: 2, fov: 90, roll: 7,
      },
    });
    for (const point of cp.generateServerCameraPath(shot, CENTER)) expect(point).toHaveLength(5);
    // An optical fov_start/fov_end zoom is export-pose only: the
    // server body path (and therefore the audio listener position)
    // is identical to the same orbit at any constant fov.
    const zoomShot = baseShot({
      orbit: {
        radius_start: 10, radius_end: 10, height_start: 10, height_end: 10,
        angle_start_deg: 0, angle_end_deg: 90, keyframes: 2, fov_start: 90, fov_end: 20, roll: 7,
      },
    });
    expect(cp.generateServerCameraPath(zoomShot, CENTER)).toEqual(cp.generateServerCameraPath(shot, CENTER));
    expect(cp.generateServerCameraPath(zoomShot, CENTER)).toEqual(cp.generateServerCameraPath(baseShot(), CENTER));
    expect(() => cp.generateServerCameraPath(baseShot(), CENTER, {}, 0)).toThrow(/sample interval/);
    expect(() => cp.generateServerCameraPath(baseShot(), CENTER, {}, -250)).toThrow(/sample interval/);
  });

  test("tick-rate compensation sends wall_duration * R / 20 (village 7000ms @80 -> 28000ms)", () => {
    expect(cp.serverCameraPathDurationMs(7000, 80)).toBe(28000);
    expect(cp.serverCameraPathDurationMs(5000, 20)).toBe(5000);
    expect(cp.serverCameraPathDurationMs(5000, 40)).toBe(10000);
    expect(cp.serverCameraPathDurationMs(1000, 30)).toBe(1500);
    expect(cp.serverCameraPathDurationMs(333, 20)).toBe(333);
    expect(cp.serverCameraPathDurationMs(100, 33)).toBe(165);
    expect(() => cp.serverCameraPathDurationMs(0, 20)).toThrow(/wall duration/);
    expect(() => cp.serverCameraPathDurationMs(1000, 0)).toThrow(/tick rate/);
  });

  test("buildServerCameraPath metadata matches the points and the compensation math", () => {
    const shot = baseShot({ record_seconds: 7, tick_rate: 80 });
    const { points, metadata } = cp.buildServerCameraPath(shot, CENTER);
    expect(points).toHaveLength(29); // 7000/250 + 1
    // Village tick-rate math is unchanged by the pre-roll: a 7000ms
    // wall shot at tick rate 80 is still sent as 28000ms, and the
    // sent points still start at the t=0 orbit pose — converted from
    // eye (10, 80, 0) to body/feet (10, 78.38, 0).
    expect(points[0]).toEqual([10, 78.38, 0, 90, 45]);
    const poseAtPreroll = cp.orbitPoseAtTimeMs(shot, CENTER, cp.CAMERA_PATH_PREROLL_MS);
    expect(metadata).toEqual({
      wall_duration_ms: 7000,
      server_duration_ms: 28000,
      tick_rate: 80,
      sample_interval_ms: 250,
      point_count: 29,
      preroll_ms: cp.CAMERA_PATH_PREROLL_MS,
      start_pose: [poseAtPreroll.x, poseAtPreroll.y - cp.PLAYER_EYE_HEIGHT, poseAtPreroll.z, poseAtPreroll.yaw, poseAtPreroll.pitch],
      player_eye_height: cp.PLAYER_EYE_HEIGHT,
    });
    // start_pose is the pose at the pre-roll time, not the t=0 point:
    // the orbit has already moved by 200ms of the 90-degree sweep.
    expect(metadata.start_pose).not.toEqual(points[0]);
    expect(metadata.start_pose[2]).toBeGreaterThan(0);
    expect(cp.buildCameraPathRequest("CameraBot", shot, CENTER).body).toEqual({
      player: "CameraBot",
      duration_ms: 28000,
      points,
    });
  });

  test("pre-roll start_pose samples the orbit at preroll time (independent expectation)", () => {
    expect(cp.CAMERA_PATH_PREROLL_MS).toBe(200);
    const shot = baseShot({ record_seconds: 4, tick_rate: 20 });
    const { points, metadata } = cp.buildServerCameraPath(shot, CENTER);
    // 200ms into a 4s shot: t=0.05, angle = 90deg * 0.05 = 4.5deg,
    // radius/height still 10 -> x = 10*cos(4.5deg), z = 10*sin(4.5deg),
    // eye y = 80 so body start_pose y = 78.38, yaw = 94.5, pitch 45.
    const angleRad = (4.5 * Math.PI) / 180;
    expect(metadata.preroll_ms).toBe(200);
    expect(metadata.start_pose[0]).toBeCloseTo(10 * Math.cos(angleRad), 2);
    expect(metadata.start_pose[1]).toBe(78.38);
    expect(metadata.start_pose[2]).toBeCloseTo(10 * Math.sin(angleRad), 2);
    expect(metadata.start_pose[3]).toBeCloseTo(94.5, 1);
    expect(metadata.start_pose[4]).toBe(45);
    expect(metadata.start_pose).not.toEqual(points[0]);
    // Direct helper agrees, and the no-center metadata fallback
    // interpolates between the dense points (also not the t=0 point,
    // and within a block of the orbit pose over the first segment).
    expect(cp.cameraPathPrerollStartPose(shot, CENTER)).toEqual(metadata.start_pose);
    const fallback = cp.buildCameraPathMetadata(shot, points);
    expect(fallback.preroll_ms).toBe(200);
    expect(fallback.start_pose).not.toEqual(points[0]);
    expect(Math.hypot(fallback.start_pose[0]! - metadata.start_pose[0]!, fallback.start_pose[2]! - metadata.start_pose[2]!)).toBeLessThan(1);
    expect(cp.interpolateServerCameraPathPointAtMs(points, 4000, 0)).toEqual(points[0]);
    // Hold after the post-pre-roll start capture is shot minus pre-roll.
    expect(cp.cameraPathHoldMsAfterPreroll(4000)).toBe(3800);
    expect(cp.shotHoldMsAfterPreroll(shot)).toBe(3800);
    expect(cp.cameraPathHoldMsAfterPreroll(7000, 200)).toBe(6800);
  });

  test("shots too short for the pre-roll fail validation clearly", () => {
    // Equal to the pre-roll leaves no positive segment; shorter is worse.
    for (const recordSeconds of [0.1, 0.2]) {
      const shot = baseShot({ record_seconds: recordSeconds });
      expect(() => cp.buildServerCameraPath(shot, CENTER)).toThrow(/preroll_ms/);
      expect(() => cp.cameraPathPrerollStartPose(shot, CENTER)).toThrow(/preroll_ms/);
      expect(() => cp.validateCameraPathPrerollMs(recordSeconds * 1000)).toThrow(/preroll_ms/);
      expect(() => cp.cameraPathHoldMsAfterPreroll(recordSeconds * 1000)).toThrow(/preroll_ms/);
      expect(() => cp.validateShotConfig({ shots: [shot] })).toThrow(/pre-roll/);
    }
    expect(() => cp.validateCameraPathPrerollMs(5000, -1)).toThrow(/preroll_ms/);
    expect(() => cp.validateCameraPathPrerollMs(5000, 5000)).toThrow(/preroll_ms/);
    // Just over the pre-roll is fine: a 250ms shot holds for 50ms.
    const barely = baseShot({ record_seconds: 0.25 });
    expect(cp.buildServerCameraPath(barely, CENTER).metadata.preroll_ms).toBe(200);
    expect(cp.shotHoldMsAfterPreroll(barely)).toBe(50);
    expect(() => cp.validateShotConfig({ shots: [barely] })).not.toThrow();
  });

  test("eye height converts server path points to body/feet, never export poses or sound cues", () => {
    expect(cp.PLAYER_EYE_HEIGHT).toBe(1.62);
    expect(cp.eyePositionToPlayerBodyPosition([10, 80, 0])).toEqual([10, 78.38, 0]);
    expect(cp.cameraEyeToPlayerBodyPoint([10, 80, 0, 90, 45])).toEqual([10, 78.38, 0, 90, 45]);
    expect(cp.eyeYToPlayerBodyY(80)).toBe(78.38);
    expect(() => cp.eyePositionToPlayerBodyPosition([10, Number.NaN, 0])).toThrow(/eye position/);
    const shot = baseShot();
    // Server path: body/feet (orbit eye Y 80 -> 78.38 on every point).
    const { points, metadata } = cp.buildServerCameraPath(shot, CENTER);
    for (const point of points) expect(point[1]).toBe(78.38);
    expect(metadata.start_pose[1]).toBe(78.38);
    expect(metadata.player_eye_height).toBe(1.62);
    // Export camera poses stay at eye/camera positions (unchanged).
    const exportPoses = cp.generateShotFramePoses(shot, CENTER, 3, 8);
    expect(exportPoses[0]).toMatchObject({ x: 10, y: 80, z: 0, yaw: 90, pitch: 45 });
    expect(cp.computeOrbitPose(shot, CENTER, 0).y).toBe(80);
    // Sound cue positions are world positions: never eye-converted.
    const cue = cp.buildPlaysoundCommand(
      { sound: "minecraft:entity.wolf.ambient", source: "master", target: "CameraBot", pos: [1, 80, 3], volume: 1 },
      {},
    );
    expect(cue).toContain(" 1 80 3 1 ");
    expect(cue).not.toContain("78.38");
  });
});

describe("shot fixture", () => {
  test("seed-1234 shots cover the six scenes with production defaults", () => {
    const sceneData = JSON.parse(readFileSync(path.join(TOOLS_DIR, "cinematic_scenes_seed1234.json"), "utf-8")) as unknown;
    const sceneConfig = validateSceneConfig(sceneData);
    const shotData = JSON.parse(readFileSync(path.join(TOOLS_DIR, "cinematic_shots_seed1234.json"), "utf-8")) as unknown;
    const shotConfig = cp.validateShotConfig(shotData, sceneConfig);
    expect(shotConfig.shots.map((shot) => shot.scene_id)).toEqual([
      "village_plains",
      "forest_river",
      "ice_spikes",
      "cherry_meadow",
      "mountain",
      "desert_longjump",
    ]);
    const byId = cp.shotsBySceneId(shotConfig);
    const village = byId.get("village_plains") as cp.Shot;
    expect(village.record_seconds).toBe(10);
    expect(village.tick_rate).toBe(80);
    // Editorial dark-opening trim: village only (1700ms, just after
    // the observed ~1583ms transition); all other scenes default 0.
    expect(village.trim_start_ms).toBe(1700);
    // Per-shot world times (ticks) and scheduled sound cues.
    const expectedTimeSetById: Record<string, number> = {
      village_plains: 5000,
      forest_river: 7000,
      ice_spikes: 6000,
      cherry_meadow: 9500,
      mountain: 3500,
      desert_longjump: 10000,
    };
    const expectedMusicById: Record<string, string> = {
      village_plains: "minecraft:music.overworld.meadow",
      forest_river: "minecraft:music.overworld.forest",
      ice_spikes: "minecraft:music.overworld.snowy_slopes",
      cherry_meadow: "minecraft:music.overworld.cherry_grove",
      mountain: "minecraft:music.overworld.jagged_peaks",
      desert_longjump: "minecraft:music.overworld.desert",
    };
    const expectedAccentById: Record<string, string> = {
      village_plains: "minecraft:block.bell.use",
      forest_river: "minecraft:entity.wolf.ambient",
      ice_spikes: "minecraft:entity.rabbit.ambient",
      cherry_meadow: "minecraft:entity.bee.loop",
      mountain: "minecraft:entity.goat.ambient",
      desert_longjump: "minecraft:entity.camel.ambient",
    };
    // Second mob-ambience accent around 3s (at_ms varies slightly by scene).
    const expectedSecondAccentById: Record<string, { sound: string; at_ms: number }> = {
      village_plains: { sound: "minecraft:entity.cat.ambient", at_ms: 3200 },
      forest_river: { sound: "minecraft:entity.fox.ambient", at_ms: 3000 },
      ice_spikes: { sound: "minecraft:entity.polar_bear.ambient", at_ms: 3100 },
      cherry_meadow: { sound: "minecraft:entity.sheep.ambient", at_ms: 2900 },
      mountain: { sound: "minecraft:entity.llama.ambient", at_ms: 3200 },
      desert_longjump: { sound: "minecraft:entity.rabbit.ambient", at_ms: 3000 },
    };
    for (const id of ["forest_river", "ice_spikes", "cherry_meadow", "mountain", "desert_longjump"]) {
      const shot = byId.get(id) as cp.Shot;
      expect(shot.record_seconds).toBe(7);
      expect(shot.tick_rate).toBe(20);
      expect(shot.trim_start_ms ?? 0).toBe(0);
    }
    for (const [id, timeSet] of Object.entries(expectedTimeSetById)) {
      const shot = byId.get(id) as cp.Shot;
      expect(shot.time_set).toBe(timeSet);
      expect(cp.buildTimeSetCommand(shot)).toBe(`time set ${timeSet}`);
      // Quiet biome music at 0ms (volume 0.5, min_volume 0.12, music
      // source), a primary accent at 900ms (volume 1, min_volume 0.5,
      // master source), and a second mob-ambience accent around 3s
      // (volume 1, min_volume 0.45, master source); no explicit pos
      // or target, so the scene center / recording player defaults
      // apply. min_volume is the level out-of-range listeners hear
      // beyond the 16-block base range, so the low music min_volume
      // keeps the bed clearly quieter than the accents from the
      // orbiting body (~17-60 blocks out). No hand-added stopsound:
      // the end-of-scene music stop is automatic.
      const secondAccent = expectedSecondAccentById[id] as { sound: string; at_ms: number };
      expect(shot.sound_events).toEqual([
        { at_ms: 0, sound: expectedMusicById[id], source: "music", volume: 0.5, min_volume: 0.12 },
        { at_ms: 900, sound: expectedAccentById[id], source: "master", volume: 1, min_volume: 0.5 },
        { at_ms: secondAccent.at_ms, sound: secondAccent.sound, source: "master", volume: 1, min_volume: 0.45 },
      ]);
    }
    expect(shotConfig.description).toContain("Village records 10s");
    expect(shotConfig.description).not.toContain("records 5s");
    expect(village.center_offset).toEqual([0, 2, 0]);
    // Non-village mob scenes center mob bodies (not the ground at
    // their feet) with a small positive Y offset of 1.
    for (const id of ["forest_river", "ice_spikes", "cherry_meadow", "mountain", "desert_longjump"]) {
      expect(byId.get(id)?.center_offset).toEqual([0, 1, 0]);
    }
    // Scene fixture animal presence (counts per kind, distinct offsets).
    const expectedCountsByScene: Record<string, Record<string, number>> = {
      village_plains: { villager: 4, iron_golem: 1, cow: 2, sheep: 2, pig: 2, chicken: 3, cat: 2 },
      forest_river: { wolf: 2, fox: 2, rabbit: 3, bee: 3, cow: 1 },
      ice_spikes: { rabbit: 3, fox: 2, polar_bear: 2, stray: 1 },
      cherry_meadow: { sheep: 3, horse: 2, rabbit: 3, bee: 3 },
      mountain: { goat: 4, llama: 3 },
      desert_longjump: { camel: 3, rabbit: 3, husk: 2 },
    };
    for (const scene of sceneConfig.scenes) {
      const counts: Record<string, number> = {};
      const offsets = new Set<string>();
      for (const summon of scene.summons) {
        if (typeof summon === "string") throw new Error(`scene ${scene.id} summon must be an object spec`);
        const kind = String(summon.kind);
        counts[kind] = (counts[kind] ?? 0) + 1;
        const key = (summon.offset as unknown[]).join(",");
        expect(offsets.has(key)).toBe(false);
        offsets.add(key);
      }
      expect(counts).toEqual(expectedCountsByScene[scene.id]);
    }
    // Exact tuned orbits from the real pose-mode export review: village
    // starts at -20deg / radius 42 / height 32 above a [0,2,0] target
    // offset (about x=-900.53 y=104 z=135.64). The village dark opening is NOT the deterministic
    // pose being inside terrain: a control experiment with a
    // radically higher camera produced the exact same first
    // kept-frame brightness (mean 7.695), and frames before the
    // bright transition are pixel-identical across camera poses
    // until the transition (~1.58s into the production segment, at
    // the same absolute production time in shifted and unshifted
    // warmup runs). It is tied to replay-time/body movement/
    // lighting; a shifted warmup cannot fix it because that movement
    // has not happened yet (even 4000ms leaves the first production
    // frame dark), and the 5deg tuning did not fix it. Production
    // trims it editorially instead: village trim_start_ms=1700
    // (just after the observed ~1583ms transition at 12fps), every
    // other scene defaults to 0. Cherry uses the scouted -98deg to
    // -82deg move around the corrected [-406,124,750] center (the
    // stale y=69 center sat below the actual surface and occluded
    // the old path). The six moves are
    // deliberately varied trailer-style with genuinely closer
    // mob-centric ends at 640x360 (3D camera-target distances
    // roughly village 53->23, forest 35->24, ice 29->46,
    // cherry 31.2->20.0, mountain 33->55, desert 42->17 blocks;
    // endpoints stay inside plausible safe envelopes): village
    // wide-to-close dolly-in + optical zoom-in, forest reverse
    // wide-to-close pan + optical zoom-in, ice close-to-wide
    // reverse zoom-out reveal, cherry scouted wide-to-close
    // drift with a slight optical zoom-in, mountain close-to-wide
    // reverse zoom-out reveal, and desert wide-to-close low
    // reverse dolly-in + optical zoom-in. Non-village offsets use
    // Y=1 so mob bodies (not the ground at their feet) are centered.
    const expectedOrbitById: Record<string, cp.Shot["orbit"]> = {
      village_plains: {
        radius_start: 42, radius_end: 20, height_start: 32, height_end: 12,
        angle_start_deg: -20, angle_end_deg: 42, keyframes: 6, fov_start: 57, fov_end: 45, roll: 0,
      },
      forest_river: {
        radius_start: 27, radius_end: 20, height_start: 22, height_end: 14,
        angle_start_deg: 180, angle_end_deg: 122, keyframes: 5, fov_start: 54, fov_end: 42, roll: 0,
      },
      ice_spikes: {
        radius_start: 24, radius_end: 39, height_start: 16, height_end: 25,
        angle_start_deg: 262, angle_end_deg: 205, keyframes: 5, fov_start: 44, fov_end: 58, roll: 0,
      },
      cherry_meadow: {
        radius_start: 24, radius_end: 16, height_start: 20, height_end: 12,
        angle_start_deg: -98, angle_end_deg: -82, keyframes: 5, fov_start: 54, fov_end: 48, roll: 0,
      },
      mountain: {
        radius_start: 28, radius_end: 47, height_start: 18, height_end: 29,
        angle_start_deg: 142, angle_end_deg: 84, keyframes: 5, fov_start: 45, fov_end: 59, roll: 0,
      },
      desert_longjump: {
        radius_start: 38, radius_end: 16, height_start: 17, height_end: 7,
        angle_start_deg: -102, angle_end_deg: -158, keyframes: 5, fov_start: 55, fov_end: 42, roll: 0,
      },
    };
    for (const [id, orbit] of Object.entries(expectedOrbitById)) {
      expect(byId.get(id)?.orbit).toEqual(orbit);
    }
    // Village's first keyframe pose arithmetic (center [-940,70,150]
    // + offset [0,2,0], angle -20deg, radius 42, height 32). This pose
    // tuning does not fix the dark opening (see the trim note
    // above) — production trims that opening via trim_start_ms.
    const villageFirst = cp.generateShotKeyframes(village, sceneConfig.scenes[0]?.center ?? [], shotConfig.defaults ?? {})[0];
    expect(villageFirst?.x).toBeCloseTo(-900.53, 2);
    expect(villageFirst?.y).toBeCloseTo(104, 2);
    expect(villageFirst?.z).toBeCloseTo(135.64, 2);
    // Cherry scouted end poses (center [-406,124,750] + offset
    // [0,1,0]): start angle -98deg / radius 24 / height 20 gives eye
    // [-409.34,145,726.23] yaw -8 pitch 39.8 fov 54 at distance
    // sqrt(24^2+20^2)=31.2; end angle -82deg / radius 16 / height 12
    // gives [-403.77,137,734.16] yaw 8 pitch 36.9 fov 48 at distance
    // sqrt(16^2+12^2)=20.0. The scene vantage/path are body positions,
    // so the vantage eye (body y + PLAYER_EYE_HEIGHT) lands on the
    // orbit-start eye.
    const cherryScene = sceneConfig.scenes.find((scene) => scene.id === "cherry_meadow");
    expect(cherryScene?.center).toEqual([-406, 124, 750]);
    const cherryShot = byId.get("cherry_meadow") as cp.Shot;
    const cherryKeys = cp.generateShotKeyframes(cherryShot, cherryScene?.center ?? [], shotConfig.defaults ?? {});
    expect(cherryKeys[0]).toMatchObject({ x: -409.34, y: 145, z: 726.23, yaw: -8, pitch: 39.8, fov: 54 });
    expect(cherryKeys[cherryKeys.length - 1]).toMatchObject({ x: -403.77, y: 137, z: 734.16, yaw: 8, pitch: 36.9, fov: 48 });
    expect(cherryScene?.path[0]).toEqual(cherryScene?.vantage);
    expect(cherryScene?.vantage[0]).toBeCloseTo(cherryKeys[0]?.x ?? Number.NaN, 6);
    expect((cherryScene?.vantage[1] ?? Number.NaN) + cp.PLAYER_EYE_HEIGHT).toBeCloseTo(cherryKeys[0]?.y ?? Number.NaN, 6);
    expect(cherryScene?.vantage[2]).toBeCloseTo(cherryKeys[0]?.z ?? Number.NaN, 6);
    // Every generated keyframe aims at its target within sane pitch bounds.
    for (const scene of sceneConfig.scenes) {
      const shot = byId.get(scene.id) as cp.Shot;
      const keyframes = cp.generateShotKeyframes(shot, scene.center, shotConfig.defaults ?? {});
      expect(keyframes.length).toBe(shot.orbit.keyframes);
      expect(keyframes[0]?.time_ms).toBe(0);
      expect(keyframes[keyframes.length - 1]?.time_ms).toBe(shot.record_seconds * 1000);
      // FOV interpolates from the resolved fov_start to fov_end;
      // first/last keyframes land exactly on the range ends.
      const fovRange = cp.resolveOrbitFovRange(shot.orbit, shotConfig.defaults ?? {});
      keyframes.forEach((keyframe, index) => {
        expect(keyframe.pitch).toBeGreaterThanOrEqual(-90);
        expect(keyframe.pitch).toBeLessThanOrEqual(90);
        const t = keyframes.length > 1 ? index / (keyframes.length - 1) : 0;
        expect(keyframe.fov).toBeCloseTo(fovRange.fov_start + (fovRange.fov_end - fovRange.fov_start) * t, 6);
        expect(keyframe.roll).toBe(0);
      });
      expect(keyframes[0]?.fov).toBe(fovRange.fov_start);
      expect(keyframes[keyframes.length - 1]?.fov).toBe(fovRange.fov_end);
    }
  });

  test("validateShotConfig rejects invalid fixtures", () => {
    const sceneData = JSON.parse(readFileSync(path.join(TOOLS_DIR, "cinematic_scenes_seed1234.json"), "utf-8")) as unknown;
    const sceneConfig = validateSceneConfig(sceneData);
    const fixture = JSON.parse(readFileSync(path.join(TOOLS_DIR, "cinematic_shots_seed1234.json"), "utf-8")) as { shots: Array<Record<string, any>> };

    const duplicate = structuredClone(fixture);
    duplicate.shots[1]!.scene_id = "village_plains";
    expect(() => cp.validateShotConfig(duplicate, sceneConfig)).toThrow(/duplicate shot/);

    const unknownScene = structuredClone(fixture);
    unknownScene.shots[0]!.scene_id = "nope";
    expect(() => cp.validateShotConfig(unknownScene, sceneConfig)).toThrow(/does not match/);

    const missing = structuredClone(fixture);
    missing.shots.pop();
    expect(() => cp.validateShotConfig(missing, sceneConfig)).toThrow(/has no shot/);

    const badTick = structuredClone(fixture);
    badTick.shots[0]!.tick_rate = 0;
    expect(() => cp.validateShotConfig(badTick, sceneConfig)).toThrow(/tick_rate/);

    const badKeyframes = structuredClone(fixture);
    badKeyframes.shots[0]!.orbit.keyframes = 1;
    expect(() => cp.validateShotConfig(badKeyframes, sceneConfig)).toThrow(/keyframes/);

    const badSeconds = structuredClone(fixture);
    badSeconds.shots[0]!.record_seconds = -1;
    expect(() => cp.validateShotConfig(badSeconds, sceneConfig)).toThrow(/record_seconds/);
  });

  test("validateShotConfig validates orbit fov_start/fov_end and rejects ambiguous fov combinations", () => {
    const sceneData = JSON.parse(readFileSync(path.join(TOOLS_DIR, "cinematic_scenes_seed1234.json"), "utf-8")) as unknown;
    const sceneConfig = validateSceneConfig(sceneData);
    const fixture = JSON.parse(readFileSync(path.join(TOOLS_DIR, "cinematic_shots_seed1234.json"), "utf-8")) as { shots: Array<Record<string, any>> };
    // Valid zoom shapes on the village orbit (which itself uses both
    // ends): both ends, a lone start, a lone end, and the 10/170 bounds.
    for (const orbitPatch of [
      { fov_start: 57, fov_end: 47 },
      { fov_start: 57 },
      { fov_end: 47 },
      { fov_start: 10, fov_end: 170 },
      { fov_start: 170, fov_end: 10 },
      {},
    ]) {
      const valid = structuredClone(fixture);
      delete valid.shots[0]!.orbit.fov;
      delete valid.shots[0]!.orbit.fov_start;
      delete valid.shots[0]!.orbit.fov_end;
      Object.assign(valid.shots[0]!.orbit, orbitPatch);
      expect(() => cp.validateShotConfig(valid, sceneConfig)).not.toThrow();
    }
    // Constant fov alone stays valid (backwards compatible).
    const constant = structuredClone(fixture);
    delete constant.shots[0]!.orbit.fov_start;
    delete constant.shots[0]!.orbit.fov_end;
    constant.shots[0]!.orbit.fov = 52;
    expect(() => cp.validateShotConfig(constant, sceneConfig)).not.toThrow();
    // Ambiguous combinations: constant fov plus either zoom end.
    for (const orbitPatch of [{ fov: 52, fov_start: 57 }, { fov: 52, fov_end: 47 }, { fov: 52, fov_start: 57, fov_end: 47 }]) {
      const ambiguous = structuredClone(fixture);
      delete ambiguous.shots[0]!.orbit.fov;
      delete ambiguous.shots[0]!.orbit.fov_start;
      delete ambiguous.shots[0]!.orbit.fov_end;
      Object.assign(ambiguous.shots[0]!.orbit, orbitPatch);
      expect(() => cp.validateShotConfig(ambiguous, sceneConfig)).toThrow(/orbit 'fov' must not be combined with 'fov_start'\/'fov_end'/);
    }
    // Malformed values in any FOV field are rejected with the field named.
    for (const field of ["fov", "fov_start", "fov_end"] as const) {
      for (const bad of [9, 171, -5, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "50", null, true]) {
        const invalid = structuredClone(fixture);
        delete invalid.shots[0]!.orbit.fov;
        delete invalid.shots[0]!.orbit.fov_start;
        delete invalid.shots[0]!.orbit.fov_end;
        invalid.shots[0]!.orbit[field] = bad;
        expect(() => cp.validateShotConfig(invalid, sceneConfig)).toThrow(new RegExp(`orbit '${field}'.*10\\.\\.170`));
      }
    }
  });

  test("validateShotConfig validates trim_start_ms against the shot duration", () => {
    const sceneData = JSON.parse(readFileSync(path.join(TOOLS_DIR, "cinematic_scenes_seed1234.json"), "utf-8")) as unknown;
    const sceneConfig = validateSceneConfig(sceneData);
    const fixture = JSON.parse(readFileSync(path.join(TOOLS_DIR, "cinematic_shots_seed1234.json"), "utf-8")) as { shots: Array<Record<string, any>> };
    // Village is a 10000ms shot: 1700 (fixture), 0, fractional, and
    // just-below-duration values are valid; absent defaults to 0
    // downstream (resolveTrimStartMs).
    expect(cp.validateShotConfig(fixture, sceneConfig).shots[0]?.trim_start_ms).toBe(1700);
    for (const ok of [0, 1700, 9999.5]) {
      const valid = structuredClone(fixture);
      valid.shots[0]!.trim_start_ms = ok;
      expect(() => cp.validateShotConfig(valid, sceneConfig)).not.toThrow();
    }
    const absent = structuredClone(fixture);
    delete absent.shots[0]!.trim_start_ms;
    expect(() => cp.validateShotConfig(absent, sceneConfig)).not.toThrow();
    // Negative, non-finite, non-number, and not-below-duration
    // values are rejected clearly.
    for (const bad of [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "1700", 10000, 10001, 60_000]) {
      const invalid = structuredClone(fixture);
      invalid.shots[0]!.trim_start_ms = bad;
      expect(() => cp.validateShotConfig(invalid, sceneConfig)).toThrow(/trim_start_ms/);
      expect(() => cp.validateShotConfig(invalid, sceneConfig)).toThrow(/less than the shot duration \(10000ms\)/);
    }
    // The pure helper agrees and carries the same bound.
    expect(cp.validateTrimStartMs(1700, 10000)).toBe(1700);
    expect(() => cp.validateTrimStartMs(-1)).toThrow(/trim_start_ms must be a nonnegative finite number/);
    expect(() => cp.validateTrimStartMs(Number.NaN)).toThrow(/trim_start_ms/);
    expect(() => cp.validateTrimStartMs(7000, 7000)).toThrow(/must be less than the shot duration/);
  });

  test("validateShotConfig validates time_set ticks (0..24000) and preserves 'time set day' when absent", () => {
    const sceneData = JSON.parse(readFileSync(path.join(TOOLS_DIR, "cinematic_scenes_seed1234.json"), "utf-8")) as unknown;
    const sceneConfig = validateSceneConfig(sceneData);
    const fixture = JSON.parse(readFileSync(path.join(TOOLS_DIR, "cinematic_shots_seed1234.json"), "utf-8")) as { shots: Array<Record<string, any>> };
    for (const ok of [0, 5000, 24000]) {
      const valid = structuredClone(fixture);
      valid.shots[0]!.time_set = ok;
      expect(() => cp.validateShotConfig(valid, sceneConfig)).not.toThrow();
      expect(cp.validateTimeSet(ok)).toBe(ok);
    }
    const absent = structuredClone(fixture);
    delete absent.shots[0]!.time_set;
    expect(() => cp.validateShotConfig(absent, sceneConfig)).not.toThrow();
    // Default/backwards-compatible command is exactly `time set day`.
    expect(cp.buildTimeSetCommand({})).toBe("time set day");
    expect(cp.buildTimeSetCommand(baseShot())).toBe("time set day");
    expect(cp.buildTimeSetCommand({ time_set: 5000 })).toBe("time set 5000");
    expect(cp.buildTimeSetCommand(0)).toBe("time set 0");
    expect(cp.resolveTimeSetCommand).toBe(cp.buildTimeSetCommand);
    for (const bad of [-1, 24001, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "5000", null]) {
      const invalid = structuredClone(fixture);
      invalid.shots[0]!.time_set = bad;
      expect(() => cp.validateShotConfig(invalid, sceneConfig)).toThrow(/time_set/);
      expect(() => cp.validateTimeSet(bad as number)).toThrow(/time_set must be an integer in 0\.\.24000/);
    }
  });

  test("validateShotConfig validates sound_events strictly against the shot duration", () => {
    const sceneData = JSON.parse(readFileSync(path.join(TOOLS_DIR, "cinematic_scenes_seed1234.json"), "utf-8")) as unknown;
    const sceneConfig = validateSceneConfig(sceneData);
    const fixture = JSON.parse(readFileSync(path.join(TOOLS_DIR, "cinematic_shots_seed1234.json"), "utf-8")) as { shots: Array<Record<string, any>> };
    // Village fixture: 10000ms shot, cues at 0ms, 900ms, and 3200ms are valid.
    expect(cp.validateShotConfig(fixture, sceneConfig).shots[0]?.sound_events).toHaveLength(3);
    const absent = structuredClone(fixture);
    delete absent.shots[0]!.sound_events;
    expect(() => cp.validateShotConfig(absent, sceneConfig)).not.toThrow();
    const empty = structuredClone(fixture);
    empty.shots[0]!.sound_events = [];
    expect(() => cp.validateShotConfig(empty, sceneConfig)).not.toThrow();
    // Defaults: at_ms 0 and source master when omitted.
    expect(cp.validateSoundEvent({ sound: "minecraft:entity.wolf.ambient" })).toEqual({
      at_ms: 0,
      sound: "minecraft:entity.wolf.ambient",
      source: "master",
    });
    expect(cp.validateSoundEvents([{ sound: "block.bell.use", at_ms: 5 }], 10000)).toEqual([
      { at_ms: 5, sound: "block.bell.use", source: "master" },
    ]);
    // min_volume: finite 0..1 inclusive (vanilla minVolume), preserved
    // when supplied and omitted (not defaulted) when absent.
    expect(cp.validateSoundEvent({ sound: "minecraft:music.overworld.meadow", volume: 1, min_volume: 0.35 })).toEqual({
      at_ms: 0,
      sound: "minecraft:music.overworld.meadow",
      source: "master",
      volume: 1,
      min_volume: 0.35,
    });
    expect(cp.validateSoundEvent({ sound: "minecraft:block.bell.use", min_volume: 0 })).toMatchObject({ min_volume: 0 });
    expect(cp.validateSoundEvent({ sound: "minecraft:block.bell.use", min_volume: 1 })).toMatchObject({ min_volume: 1 });
    // A cue exactly at the shot duration is allowed; after it is not.
    const atEnd = structuredClone(fixture);
    atEnd.shots[0]!.sound_events = [{ at_ms: 10000, sound: "minecraft:block.bell.use" }];
    expect(() => cp.validateShotConfig(atEnd, sceneConfig)).not.toThrow();
    const malformed: Array<[unknown, RegExp]> = [
      [{ sound: "minecraft:block.bell.use", at_ms: 10001 }, /at_ms.*must not exceed the shot duration \(10000ms\)/],
      [{ sound: "minecraft:block.bell.use", at_ms: -1 }, /at_ms.*nonnegative/],
      [{ sound: "Bad Sound" }, /sound.*resource location/],
      [{ sound: "minecraft:Bad Sound" }, /sound.*resource location/],
      [{ sound: "has space" }, /sound/],
      [{ sound: "bad\nsound" }, /sound/],
      [{ sound: "" }, /sound/],
      [{ sound: 123 }, /sound/],
      [{}, /sound/],
      [{ sound: "minecraft:block.bell.use", source: "loud" }, /source.*must be one of/],
      [{ sound: "minecraft:block.bell.use", source: "MUSIC" }, /source/],
      [{ sound: "minecraft:block.bell.use", target: "has space" }, /target.*whitespace/],
      [{ sound: "minecraft:block.bell.use", target: "bad\u0001target" }, /target/],
      [{ sound: "minecraft:block.bell.use", target: "" }, /target/],
      [{ sound: "minecraft:block.bell.use", pos: [1, 2] }, /pos.*\[x, y, z\]/],
      [{ sound: "minecraft:block.bell.use", pos: [1, "x", 3] }, /pos/],
      [{ sound: "minecraft:block.bell.use", pos: [1, Number.NaN, 3] }, /pos/],
      [{ sound: "minecraft:block.bell.use", volume: 0 }, /volume.*finite positive/],
      [{ sound: "minecraft:block.bell.use", volume: -1 }, /volume/],
      [{ sound: "minecraft:block.bell.use", volume: 11 }, /volume.*<= 10/],
      [{ sound: "minecraft:block.bell.use", volume: Number.POSITIVE_INFINITY }, /volume/],
      [{ sound: "minecraft:block.bell.use", pitch: 0 }, /pitch.*finite positive/],
      [{ sound: "minecraft:block.bell.use", pitch: -0.5 }, /pitch/],
      [{ sound: "minecraft:block.bell.use", pitch: 42 }, /pitch.*<= 10/],
      [{ sound: "minecraft:block.bell.use", min_volume: -0.1 }, /min_volume.*0\.\.1/],
      [{ sound: "minecraft:block.bell.use", min_volume: 1.1 }, /min_volume.*0\.\.1/],
      [{ sound: "minecraft:block.bell.use", min_volume: 2 }, /min_volume/],
      [{ sound: "minecraft:block.bell.use", min_volume: Number.NaN }, /min_volume.*finite/],
      [{ sound: "minecraft:block.bell.use", min_volume: Number.POSITIVE_INFINITY }, /min_volume/],
      [{ sound: "minecraft:block.bell.use", min_volume: "0.5" }, /min_volume/],
      [{ sound: "minecraft:block.bell.use", min_volume: null }, /min_volume/],
      [{ sound: "minecraft:block.bell.use", bogus: 1 }, /unknown field/],
      ["not-an-object", /sound_events.*must be an object/],
    ];
    for (const [event, pattern] of malformed) {
      const invalid = structuredClone(fixture);
      invalid.shots[0]!.sound_events = [event];
      expect(() => cp.validateShotConfig(invalid, sceneConfig)).toThrow(/sound_events/);
      expect(() => cp.validateShotConfig(invalid, sceneConfig)).toThrow(pattern);
      expect(() => cp.validateSoundEvent(event, { shotDurationMs: 10000 })).toThrow(pattern);
    }
    const notArray = structuredClone(fixture);
    notArray.shots[0]!.sound_events = { sound: "minecraft:block.bell.use" };
    expect(() => cp.validateShotConfig(notArray, sceneConfig)).toThrow(/sound_events.*must be an array/);
  });

  test("playsound command construction: defaults, center pos for volume/pitch, and validation", () => {
    // Bare cue: no trailing group.
    expect(cp.buildPlaysoundCommand({ sound: "minecraft:music.overworld.meadow", source: "music" }, { defaultTarget: "CameraBot" })).toBe(
      "playsound minecraft:music.overworld.meadow music CameraBot",
    );
    // Default source is master, default target is the recording player.
    expect(cp.buildPlaysoundCommand({ sound: "entity.wolf.ambient" }, { defaultTarget: "CameraBot" })).toBe(
      "playsound entity.wolf.ambient master CameraBot",
    );
    // Volume without pos uses the scene center; missing pitch defaults to 1.
    expect(
      cp.buildPlaysoundCommand(
        { sound: "minecraft:music.overworld.meadow", source: "music", volume: 0.35 },
        { defaultTarget: "CameraBot", center: [-940, 70, 150] },
      ),
    ).toBe("playsound minecraft:music.overworld.meadow music CameraBot -940 70 150 0.35 1");
    // Pitch without pos/volume uses the center and vanilla volume 1.
    expect(
      cp.buildPlaysoundCommand(
        { sound: "minecraft:entity.bee.loop", pitch: 1.5 },
        { defaultTarget: "CameraBot", center: [1, 2, 3] },
      ),
    ).toBe("playsound minecraft:entity.bee.loop master CameraBot 1 2 3 1 1.5");
    // Explicit pos/volume/pitch and explicit target win over defaults.
    expect(
      cp.buildPlaysoundCommand(
        { sound: "minecraft:block.bell.use", source: "master", target: "Alex", pos: [10.5, 64, -3], volume: 0.7, pitch: 2 },
        { defaultTarget: "CameraBot", center: [0, 70, 0] },
      ),
    ).toBe("playsound minecraft:block.bell.use master Alex 10.5 64 -3 0.7 2");
    // min_volume appends the full vanilla <minVolume> argument; pos
    // still defaults to the scene center and missing volume/pitch to 1.
    // This is the production form: audible beyond the 16-block base
    // range (quieter) from an orbiting body ~17-60 blocks out.
    expect(
      cp.buildPlaysoundCommand(
        { sound: "minecraft:music.overworld.meadow", source: "music", volume: 1, min_volume: 0.35 },
        { defaultTarget: "CameraBot", center: [-940, 70, 150] },
      ),
    ).toBe("playsound minecraft:music.overworld.meadow music CameraBot -940 70 150 1 1 0.35");
    // min_volume alone also triggers the full trailing group.
    expect(
      cp.buildPlaysoundCommand(
        { sound: "minecraft:block.bell.use", min_volume: 0.7 },
        { defaultTarget: "CameraBot", center: [0, 70, 0] },
      ),
    ).toBe("playsound minecraft:block.bell.use master CameraBot 0 70 0 1 1 0.7");
    // Explicit pos/volume/pitch/min_volume (including min_volume 0).
    expect(
      cp.buildPlaysoundCommand(
        { sound: "minecraft:block.bell.use", target: "Alex", pos: [10.5, 64, -3], volume: 0.7, pitch: 2, min_volume: 0 },
        { defaultTarget: "CameraBot", center: [0, 70, 0] },
      ),
    ).toBe("playsound minecraft:block.bell.use master Alex 10.5 64 -3 0.7 2 0");
    // min_volume without pos and without any center cannot be built.
    expect(() => cp.buildPlaysoundCommand({ sound: "minecraft:block.bell.use", min_volume: 0.7 }, { defaultTarget: "CameraBot" })).toThrow(
      /requires a cue 'pos'.*scene center/,
    );
    // Out-of-range min_volume is rejected by the builder too.
    expect(() => cp.buildPlaysoundCommand({ sound: "minecraft:block.bell.use", min_volume: 1.5 }, { defaultTarget: "CameraBot", center: [0, 70, 0] })).toThrow(
      /min_volume.*0\.\.1/,
    );
    // Aliases agree.
    expect(cp.buildSoundEventCommand).toBe(cp.buildPlaysoundCommand);
    expect(cp.buildSoundCueCommand).toBe(cp.buildPlaysoundCommand);
    // Volume without pos and without any center cannot be built.
    expect(() => cp.buildPlaysoundCommand({ sound: "minecraft:block.bell.use", volume: 0.7 }, { defaultTarget: "CameraBot" })).toThrow(
      /requires a cue 'pos'.*scene center/,
    );
    // No target anywhere cannot be built.
    expect(() => cp.buildPlaysoundCommand({ sound: "minecraft:block.bell.use" })).toThrow(/playsound target is required/);
    // Malformed cues are rejected by the builder too.
    expect(() => cp.buildPlaysoundCommand({ sound: "Bad Sound" }, { defaultTarget: "CameraBot" })).toThrow(/sound/);
    expect(() => cp.buildPlaysoundCommand({ sound: "minecraft:block.bell.use", target: "a b" })).toThrow(/target/);
  });

  test("runSoundEventsDuringHold chunks the hold deterministically, sorts by at_ms, and logs status", async () => {
    const events: string[] = [];
    let now = 0;
    const logs = await cp.runSoundEventsDuringHold({
      events: [
        { at_ms: 900, sound: "minecraft:block.bell.use", source: "master", volume: 0.7 },
        { at_ms: 0, sound: "minecraft:music.overworld.meadow", source: "music", volume: 0.35 },
        { at_ms: 900, sound: "minecraft:entity.wolf.ambient", pitch: 1.25 },
      ],
      holdMs: 4800,
      execute: async (command) => {
        events.push(`exec:${command}@${now}`);
      },
      sleepFn: async (ms) => {
        events.push(`sleep:${ms}`);
        now += ms;
      },
      nowFn: () => now,
      defaultTarget: "CameraBot",
      center: [10, 70, 20],
      sceneId: "village_plains",
      shotDurationMs: 5000,
    });
    // Sorted (stable for the two 900ms cues); execute does not advance
    // the fake clock here, so total sleep == hold. The music cue also
    // schedules an automatic stopsound 250ms before the hold end
    // (4550 of 4800), then only the remaining 250ms is slept.
    expect(events).toEqual([
      "exec:playsound minecraft:music.overworld.meadow music CameraBot 10 70 20 0.35 1@0",
      "sleep:900",
      "exec:playsound minecraft:block.bell.use master CameraBot 10 70 20 0.7 1@900",
      "exec:playsound minecraft:entity.wolf.ambient master CameraBot 10 70 20 1 1.25@900",
      "sleep:3650",
      "exec:stopsound CameraBot music@4550",
      "sleep:250",
    ]);
    expect(now).toBe(4800);
    expect(logs.map((entry) => [entry.at_ms, entry.command, entry.status])).toEqual([
      [0, "playsound minecraft:music.overworld.meadow music CameraBot 10 70 20 0.35 1", "ok"],
      [900, "playsound minecraft:block.bell.use master CameraBot 10 70 20 0.7 1", "ok"],
      [900, "playsound minecraft:entity.wolf.ambient master CameraBot 10 70 20 1 1.25", "ok"],
      [4550, "stopsound CameraBot music", "ok"],
    ]);
    expect(logs[0]).toMatchObject({ sound: "minecraft:music.overworld.meadow", source: "music", target: "CameraBot", error: null });
    // A cue in the pre-roll tail fires at the hold end, still inside.
    const tailEvents: string[] = [];
    await cp.runSoundEventsDuringHold({
      events: [{ at_ms: 5000, sound: "minecraft:block.bell.use" }],
      holdMs: 4800,
      execute: async (command) => {
        tailEvents.push(command);
      },
      sleepFn: async () => {},
      nowFn: () => now,
      defaultTarget: "CameraBot",
      shotDurationMs: 5000,
    });
    expect(tailEvents).toEqual(["playsound minecraft:block.bell.use master CameraBot"]);
    // Aliases agree.
    expect(cp.runSoundCuesDuringHold).toBe(cp.runSoundEventsDuringHold);
    expect(cp.executeSoundEventsDuringHold).toBe(cp.runSoundEventsDuringHold);
  });

  test("runSoundEventsDuringHold logs and throws on a failed cue (never silently ignored)", async () => {
    const logs: cp.SoundCueLogEntry[] = [];
    const sleeps: number[] = [];
    let now = 0;
    await expect(
      cp.runSoundEventsDuringHold({
        events: [
          { at_ms: 0, sound: "minecraft:entity.wolf.ambient" },
          { at_ms: 100, sound: "minecraft:block.bell.use" },
        ],
        holdMs: 1000,
        execute: async (command) => {
          if (command.includes("bell")) throw new Error("admin boom");
        },
        sleepFn: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
        nowFn: () => now,
        defaultTarget: "CameraBot",
        log: logs,
      }),
    ).rejects.toThrow(/sound cue failed.*playsound minecraft:block\.bell\.use.*admin boom/s);
    expect(logs.map((entry) => entry.status)).toEqual(["ok", "failed"]);
    expect(logs[1]?.command).toBe("playsound minecraft:block.bell.use master CameraBot");
    expect(logs[1]?.error).toContain("admin boom");
    expect(sleeps).toEqual([100]);
  });

  test("runSoundEventsDuringHold absorbs execute latency via nowFn (real elapsed, no hold overrun)", async () => {
    const events: string[] = [];
    let now = 0;
    const logs = await cp.runSoundEventsDuringHold({
      events: [
        { at_ms: 0, sound: "minecraft:music.overworld.meadow", source: "music", volume: 1, min_volume: 0.35 },
        { at_ms: 900, sound: "minecraft:block.bell.use", source: "master", volume: 1, min_volume: 0.7 },
        { at_ms: 1000, sound: "minecraft:entity.wolf.ambient", pitch: 1.25 },
      ],
      holdMs: 2000,
      execute: async (command) => {
        events.push(`exec:${command}@${now}`);
        now += 200; // admin command latency advances the real clock
      },
      sleepFn: async (ms) => {
        events.push(`sleep:${ms}`);
        now += ms;
      },
      nowFn: () => now,
      defaultTarget: "CameraBot",
      center: [10, 70, 20],
      sceneId: "village_plains",
      shotDurationMs: 5000,
    });
    // First cue takes 200ms of real time, so only 700ms is slept to
    // reach 900ms. Bell takes another 200ms (clock 1100), past the
    // wolf's 1000ms slot, so the wolf fires late with no sleep. The
    // wolf's 200ms leaves 450ms to the automatic music stopsound at
    // 1750 (250ms before the 2000ms hold end); its own 200ms of
    // latency then leaves only 50ms — not 2000ms of sleeps plus
    // 800ms of execution latency on top.
    expect(events).toEqual([
      "exec:playsound minecraft:music.overworld.meadow music CameraBot 10 70 20 1 1 0.35@0",
      "sleep:700",
      "exec:playsound minecraft:block.bell.use master CameraBot 10 70 20 1 1 0.7@900",
      "exec:playsound minecraft:entity.wolf.ambient master CameraBot 10 70 20 1 1.25@1100",
      "sleep:450",
      "exec:stopsound CameraBot music@1750",
      "sleep:50",
    ]);
    expect(now).toBe(2000);
    // Log entries carry the actual elapsed execution times.
    expect(logs.map((entry) => [entry.at_ms, entry.scheduled_at_ms, entry.elapsed_ms, entry.executed_at_ms])).toEqual([
      [0, 0, 0, 0],
      [900, 900, 900, 900],
      [1000, 1000, 1100, 1100],
      [1750, 1750, 1750, 1750],
    ]);
    expect(logs[3]).toMatchObject({ command: "stopsound CameraBot music", source: "music", target: "CameraBot", status: "ok", error: null });
    expect(logs[0]).toMatchObject({ volume: 1, min_volume: 0.35 });
    expect(logs[1]).toMatchObject({ volume: 1, min_volume: 0.7 });
    // A fake sleepFn that does not advance nowFn cannot hang the
    // runner: exactly one sleep is computed per cue/hold boundary.
    const stuckSleeps: number[] = [];
    const stuckLogs = await cp.runSoundEventsDuringHold({
      events: [
        { at_ms: 0, sound: "minecraft:music.overworld.meadow" },
        { at_ms: 900, sound: "minecraft:block.bell.use" },
      ],
      holdMs: 1000,
      execute: async () => {},
      sleepFn: async (ms) => {
        stuckSleeps.push(ms);
      },
      nowFn: () => 0,
      defaultTarget: "CameraBot",
    });
    expect(stuckLogs.map((entry) => entry.status)).toEqual(["ok", "ok"]);
    expect(stuckSleeps).toEqual([900, 1000]);
  });

  test("runSoundEventsDuringHold auto-stops music near the hold end (custom target, latency absorbed, failure propagates)", async () => {
    expect(cp.buildStopsoundCommand("Alex")).toBe("stopsound Alex music");
    expect(cp.stopsoundCommand).toBe(cp.buildStopsoundCommand);
    // Music cue with an explicit target: the stop uses that target,
    // fires 250ms before the hold end, and fake execute latency is
    // absorbed into the sleeps before it and the remainder after it.
    const events: string[] = [];
    let now = 0;
    const logs = await cp.runSoundEventsDuringHold({
      events: [
        { at_ms: 0, sound: "minecraft:music.overworld.meadow", source: "music", target: "Alex" },
        { at_ms: 900, sound: "minecraft:block.bell.use", source: "master" },
      ],
      holdMs: 2000,
      execute: async (command) => {
        events.push(`exec:${command}@${now}`);
        now += 200; // admin command latency advances the real clock
      },
      sleepFn: async (ms) => {
        events.push(`sleep:${ms}`);
        now += ms;
      },
      nowFn: () => now,
      defaultTarget: "CameraBot",
      sceneId: "village_plains",
    });
    expect(events).toEqual([
      "exec:playsound minecraft:music.overworld.meadow music Alex@0",
      "sleep:700",
      "exec:playsound minecraft:block.bell.use master CameraBot@900",
      "sleep:650",
      "exec:stopsound Alex music@1750",
      "sleep:50",
    ]);
    expect(now).toBe(2000);
    expect(logs[2]).toMatchObject({
      at_ms: 1750,
      scheduled_at_ms: 1750,
      elapsed_ms: 1750,
      executed_at_ms: 1750,
      sound: "minecraft:music.overworld.meadow",
      source: "music",
      target: "Alex",
      command: "stopsound Alex music",
      status: "ok",
      error: null,
    });
    // No music cue => no stopsound (finite accents are untouched).
    const accentEvents: string[] = [];
    let accentNow = 0;
    const accentLogs = await cp.runSoundEventsDuringHold({
      events: [{ at_ms: 100, sound: "minecraft:block.bell.use", source: "master" }],
      holdMs: 1000,
      execute: async (command) => {
        accentEvents.push(`exec:${command}@${accentNow}`);
      },
      sleepFn: async (ms) => {
        accentEvents.push(`sleep:${ms}`);
        accentNow += ms;
      },
      nowFn: () => accentNow,
      defaultTarget: "CameraBot",
    });
    expect(accentEvents).toEqual([
      "sleep:100",
      "exec:playsound minecraft:block.bell.use master CameraBot@100",
      "sleep:900",
    ]);
    expect(accentLogs.map((entry) => entry.command)).toEqual(["playsound minecraft:block.bell.use master CameraBot"]);
    // A hold no longer than the 250ms lead schedules the stop at 0,
    // still after the playsound it stops.
    const shortEvents: string[] = [];
    let shortNow = 0;
    const shortLogs = await cp.runSoundEventsDuringHold({
      events: [{ at_ms: 0, sound: "minecraft:music.overworld.meadow", source: "music" }],
      holdMs: 200,
      execute: async (command) => {
        shortEvents.push(`exec:${command}@${shortNow}`);
      },
      sleepFn: async (ms) => {
        shortEvents.push(`sleep:${ms}`);
        shortNow += ms;
      },
      nowFn: () => shortNow,
      defaultTarget: "CameraBot",
    });
    expect(shortEvents).toEqual([
      "exec:playsound minecraft:music.overworld.meadow music CameraBot@0",
      "exec:stopsound CameraBot music@0",
      "sleep:200",
    ]);
    expect(shortLogs[1]).toMatchObject({ at_ms: 0, scheduled_at_ms: 0, elapsed_ms: 0, executed_at_ms: 0, status: "ok" });
    // A failed stopsound is logged with its actual elapsed time and
    // fails the shot exactly like a failed playsound.
    const failLogs: cp.SoundCueLogEntry[] = [];
    let failNow = 0;
    await expect(
      cp.runSoundEventsDuringHold({
        events: [
          { at_ms: 0, sound: "minecraft:music.overworld.meadow", source: "music", target: "Alex" },
          { at_ms: 900, sound: "minecraft:block.bell.use", source: "master" },
        ],
        holdMs: 1000,
        execute: async (command) => {
          if (command.startsWith("stopsound")) throw new Error("admin stopsound boom");
        },
        sleepFn: async (ms) => {
          failNow += ms;
        },
        nowFn: () => failNow,
        defaultTarget: "CameraBot",
        sceneId: "village_plains",
        log: failLogs,
      }),
    ).rejects.toThrow(/sound cue failed for scene 'village_plains'.*stopsound Alex music.*admin stopsound boom/s);
    expect(failLogs.map((entry) => entry.status)).toEqual(["ok", "ok", "failed"]);
    expect(failLogs[2]).toMatchObject({
      at_ms: 750,
      scheduled_at_ms: 750,
      elapsed_ms: 900,
      executed_at_ms: 900,
      command: "stopsound Alex music",
      target: "Alex",
    });
    expect(failLogs[2]?.error).toContain("admin stopsound boom");
  });
});

describe("timeline / manifest calculations", () => {
  test("frame counts and duration", () => {
    // segmentFrameCount is the FULL-shot count only.
    expect(cp.segmentFrameCount(baseShot({ record_seconds: 7 }), 8)).toBe(56);
    expect(cp.segmentFrameCount(baseShot({ record_seconds: 5 }), 8)).toBe(40);
    expect(cp.segmentFrameCount(baseShot({ record_seconds: 5 }), 12)).toBe(60);
    expect(cp.shotDurationMs(baseShot({ record_seconds: 7 }))).toBe(7000);
    // Duration-based count (actual segment duration) — the regression:
    // a 7000ms shot minus a 200ms pre-roll is a 6800ms segment.
    expect(cp.segmentFrameCountForDurationMs(6800, 12)).toBe(82);
    // A 5000ms shot minus a 200ms pre-roll is a 4800ms segment.
    expect(cp.segmentFrameCountForDurationMs(4800, 12)).toBe(58);
    // Full-duration (old) manifests keep the full-shot counts.
    expect(cp.segmentFrameCountForDurationMs(7000, 12)).toBe(84);
    expect(cp.segmentFrameCountForDurationMs(5000, 12)).toBe(60);
    // At least one frame, even for a degenerate duration.
    expect(cp.segmentFrameCountForDurationMs(0, 12)).toBe(1);
  });

  test("buildRecordingSegment computes span and frames", () => {
    const scene = {
      id: "village_plains",
      label: "Village / plains",
      center: [-940, 70, 150],
      vantage: [-920, 90, 125, 38.7, 32],
      expected_kinds: ["villager"],
      summons: [{ kind: "villager", offset: [0, 0, 0] }],
      path: [[0, 0, 0, 0, 0], [1, 1, 1, 0, 0]],
    } as unknown as Scene;
    const shot = baseShot({ scene_id: "village_plains", record_seconds: 7, tick_rate: 80 });
    const segment = cp.buildRecordingSegment({
      scene,
      shot,
      fps: 8,
      startMs: 1234.6,
      endMs: 8234.2,
      startSource: "studio_record_status",
      endSource: "local_clock",
      stagingAllSucceeded: true,
    });
    expect(segment.start_ms).toBe(1235);
    expect(segment.end_ms).toBe(8234);
    expect(segment.duration_ms).toBe(6999);
    expect(segment.frames_expected).toBe(56);
    expect(segment.tick_rate).toBe(80);
    expect(segment.center).toEqual([-940, 70, 150]);
  });

  test("buildRecordingSegment frames_expected uses the actual span after the pre-roll, not the full shot", () => {
    // Regression: exported segment duration is shot minus preroll_ms,
    // so frames_expected must be endMs-startMs based. At 12 fps the
    // full-shot counts would be 84 (7s) / 60 (5s); the actual 6800ms /
    // 4800ms segment spans give 82 / 58.
    const scene = {
      id: "village_plains",
      label: "Village / plains",
      center: [-940, 70, 150],
      vantage: [-920, 90, 125, 38.7, 32],
      expected_kinds: ["villager"],
      summons: [{ kind: "villager", offset: [0, 0, 0] }],
      path: [[0, 0, 0, 0, 0], [1, 1, 1, 0, 0]],
    } as unknown as Scene;
    const villageShot = baseShot({ scene_id: "village_plains", record_seconds: 7, tick_rate: 80 });
    const village = cp.buildRecordingSegment({
      scene,
      shot: villageShot,
      fps: 12,
      startMs: 1000,
      endMs: 7800, // 6800ms span = 7000ms shot - 200ms pre-roll
      startSource: "studio_record_status",
      endSource: "local_clock",
      stagingAllSucceeded: true,
    });
    expect(village.duration_ms).toBe(6800);
    expect(village.record_seconds).toBe(7);
    expect(village.frames_expected).toBe(82);
    expect(cp.segmentFrameCount(villageShot, 12)).toBe(84); // full shot, for contrast
    expect(cp.segmentFrameCountForDurationMs(Number(village.duration_ms), 12)).toBe(village.frames_expected);
    // Pose mode receives the same (actual exported) frame count.
    expect(cp.generateShotFramePoses(villageShot, CENTER, village.frames_expected, 12)).toHaveLength(82);

    const shortShot = baseShot({ scene_id: "village_plains", record_seconds: 5, tick_rate: 20 });
    const short = cp.buildRecordingSegment({
      scene,
      shot: shortShot,
      fps: 12,
      startMs: 9000,
      endMs: 13800, // 4800ms span = 5000ms shot - 200ms pre-roll
      startSource: "studio_record_status",
      endSource: "local_clock",
      stagingAllSucceeded: true,
    });
    expect(short.duration_ms).toBe(4800);
    expect(short.frames_expected).toBe(58);
    expect(cp.segmentFrameCount(shortShot, 12)).toBe(60); // full shot, for contrast
    expect(cp.segmentFrameCountForDurationMs(Number(short.duration_ms), 12)).toBe(short.frames_expected);
    expect(cp.generateShotFramePoses(shortShot, CENTER, short.frames_expected, 12)).toHaveLength(58);
  });

  test("validateRecordingManifest accepts ordered segments, rejects overlap/bad spans", () => {
    const ok = {
      version: 1,
      segments: [
        { scene_id: "a", start_ms: 0, end_ms: 5000 },
        { scene_id: "b", start_ms: 6000, end_ms: 11000 },
      ],
    };
    expect(cp.validateRecordingManifest(ok).segments).toHaveLength(2);

    const overlap = structuredClone(ok);
    overlap.segments[1]!.start_ms = 4000;
    expect(() => cp.validateRecordingManifest(overlap)).toThrow(/overlaps/);

    const badSpan = structuredClone(ok);
    badSpan.segments[0]!.end_ms = 0;
    expect(() => cp.validateRecordingManifest(badSpan)).toThrow(/end_ms/);

    const duplicate = structuredClone(ok);
    duplicate.segments[1]!.scene_id = "a";
    expect(() => cp.validateRecordingManifest(duplicate)).toThrow(/duplicate/);

    expect(() => cp.validateRecordingManifest({})).toThrow(/segments/);
  });

  test("manifest camera_path metadata is preserved and validated; absent stays valid (old recordings)", () => {
    const goodPath: cp.CameraPathMetadata = {
      wall_duration_ms: 7000,
      server_duration_ms: 28000,
      tick_rate: 80,
      sample_interval_ms: 250,
      point_count: 29,
      preroll_ms: 200,
      start_pose: [9.99, 80, 0.45, 92.6, 45],
    };
    const withPath = {
      version: 1,
      segments: [{ scene_id: "a", start_ms: 0, end_ms: 7000, camera_path: goodPath }, { scene_id: "b", start_ms: 8000, end_ms: 13000 }],
    };
    const validated = cp.validateRecordingManifest(withPath);
    expect(validated.segments[0]?.camera_path).toEqual(goodPath);
    expect(validated.segments[1]?.camera_path).toBeUndefined();
    // buildRecordingSegment carries the metadata through.
    const scene = {
      id: "a", label: "A", center: [0, 70, 0], vantage: [10, 80, 0, 90, 10],
      expected_kinds: ["cow"], summons: [{ kind: "cow", offset: [0, 0, 0] }], path: [[0, 0, 0, 0, 0], [1, 1, 1, 0, 0]],
    } as unknown as Scene;
    const segment = cp.buildRecordingSegment({
      scene, shot: baseShot({ scene_id: "a", record_seconds: 7, tick_rate: 80 }), fps: 8,
      startMs: 0, endMs: 7000, startSource: "s", endSource: "s", stagingAllSucceeded: true,
      cameraPath: goodPath,
    });
    expect(segment.camera_path).toEqual(goodPath);
    // Inconsistent or malformed metadata is rejected.
    const badServer = structuredClone(withPath);
    (badServer.segments[0]!.camera_path as unknown as Record<string, unknown>)["server_duration_ms"] = 7000; // uncompensated
    expect(() => cp.validateRecordingManifest(badServer)).toThrow(/server_duration_ms/);
    const badCount = structuredClone(withPath);
    (badCount.segments[0]!.camera_path as unknown as Record<string, unknown>)["point_count"] = 1025;
    expect(() => cp.validateRecordingManifest(badCount)).toThrow(/point_count/);
    const badPose = structuredClone(withPath);
    (badPose.segments[0]!.camera_path as unknown as Record<string, unknown>)["start_pose"] = [10, 80, 0];
    expect(() => cp.validateRecordingManifest(badPose)).toThrow(/start_pose/);
    const badPitch = structuredClone(withPath);
    (badPitch.segments[0]!.camera_path as unknown as Record<string, unknown>)["start_pose"] = [10, 80, 0, 90, 999];
    expect(() => cp.validateRecordingManifest(badPitch)).toThrow(/pitch/);
    // preroll_ms is required on baked-path metadata and must leave a
    // positive segment: missing, negative, fractional, or >= the wall
    // duration are all rejected (a whole absent camera_path — the
    // legacy pose-only segment "b" above — stays valid).
    const missingPreroll = structuredClone(withPath);
    delete (missingPreroll.segments[0]!.camera_path as unknown as Record<string, unknown>)["preroll_ms"];
    expect(() => cp.validateRecordingManifest(missingPreroll)).toThrow(/preroll_ms/);
    for (const badPreroll of [-1, 200.5, 7000, 8000]) {
      const bad = structuredClone(withPath);
      (bad.segments[0]!.camera_path as unknown as Record<string, unknown>)["preroll_ms"] = badPreroll;
      expect(() => cp.validateRecordingManifest(bad)).toThrow(/preroll_ms/);
    }
    // preroll_ms = 0 (no discarded head) is a valid explicit value.
    const zeroPreroll = structuredClone(withPath);
    (zeroPreroll.segments[0]!.camera_path as unknown as Record<string, unknown>)["preroll_ms"] = 0;
    expect(cp.validateRecordingManifest(zeroPreroll).segments[0]?.camera_path?.preroll_ms).toBe(0);
  });

  test("extractRecordingElapsedMs tolerates status shapes", () => {
    expect(cp.extractRecordingElapsedMs({ elapsed_ms: 1234 })).toBe(1234);
    // Real record-status success shape (`error: null` present).
    expect(cp.extractRecordingElapsedMs({ active: true, elapsed_ms: 1415, error: null, ok: true })).toBe(1415);
    expect(cp.extractRecordingElapsedMs({ nested: { elapsedMs: 42 } })).toBe(42);
    expect(cp.extractRecordingElapsedMs("elapsed 987ms")).toBe(987);
    expect(cp.extractRecordingElapsedMs({ active: true })).toBeNull();
    expect(cp.extractRecordingElapsedMs({ elapsed_ms: -5 })).toBeNull();
    expect(cp.extractRecordingElapsedMs(null)).toBeNull();
  });
});

describe("frame renumbering", () => {
  test("numeric-aware sorting", () => {
    expect(cp.sortFrameFiles(["/x/frame10.png", "/x/frame2.png", "/x/frame1.png"])).toEqual([
      "/x/frame1.png",
      "/x/frame2.png",
      "/x/frame10.png",
    ]);
  });

  test("newImageFiles diffs against the before snapshot", () => {
    const before = new Set(["/s/a.png", "/s/b.png"]);
    expect(cp.newImageFiles(before, ["/s/b.png", "/s/c10.png", "/s/c2.png"])).toEqual(["/s/c2.png", "/s/c10.png"]);
  });

  test("planFrameSequence renumbers one global sequence across segments", () => {
    const plan = cp.planFrameSequence(
      [
        { scene_id: "village_plains", frames: ["/f/v/frame-0001.png", "/f/v/frame-0002.png"] },
        { scene_id: "forest_river", frames: ["/f/f/frame-0001.PNG"] },
      ],
      ".PNG",
    );
    expect(plan.map((entry) => entry.to)).toEqual(["frame-000001.png", "frame-000002.png", "frame-000003.png"]);
    expect(plan.map((entry) => entry.scene_id)).toEqual(["village_plains", "village_plains", "forest_river"]);
    expect(plan.map((entry) => entry.global_index)).toEqual([1, 2, 3]);
    expect(plan[2]?.segment_index).toBe(1);
  });
});

describe("export artifact naming & stale output cleanup", () => {
  test("cleanExportOutputDirs removes stale frames/proof/sequence files but keeps unrelated out-dir files", async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "cinevid-stale-"));
    try {
      // A previous, longer run left high-numbered sequence frames,
      // per-scene copied frames, and proof artifacts behind.
      mkdirSync(path.join(outDir, "frames-sequence"), { recursive: true });
      writeFileSync(path.join(outDir, "frames-sequence", "frame-000001.png"), "stale-1");
      writeFileSync(path.join(outDir, "frames-sequence", "frame-000099.png"), "stale-99");
      mkdirSync(path.join(outDir, "frames", "old_scene"), { recursive: true });
      writeFileSync(path.join(outDir, "frames", "old_scene", "frame-0009.png"), "stale-scene");
      mkdirSync(path.join(outDir, "proof"), { recursive: true });
      writeFileSync(path.join(outDir, "proof", "old_scene-first.png"), "stale-proof");
      // Unrelated files in the reused out-dir must survive.
      writeFileSync(path.join(outDir, "keep.txt"), "keep-me");
      writeFileSync(path.join(outDir, "summary.json"), "{}");

      const dirs = await cp.cleanExportOutputDirs(outDir);

      expect(dirs.framesDir).toBe(path.join(outDir, "frames"));
      expect(dirs.proofDir).toBe(path.join(outDir, "proof"));
      expect(dirs.sequenceDir).toBe(path.join(outDir, "frames-sequence"));
      expect(readdirSync(dirs.sequenceDir)).toEqual([]);
      expect(readdirSync(dirs.framesDir)).toEqual([]);
      expect(readdirSync(dirs.proofDir)).toEqual([]);
      expect(existsSync(path.join(outDir, "frames-sequence", "frame-000099.png"))).toBe(false);
      expect(readFileSync(path.join(outDir, "keep.txt"), "utf-8")).toBe("keep-me");
      expect(readFileSync(path.join(outDir, "summary.json"), "utf-8")).toBe("{}");
      // Resetting an out-dir that has no stale outputs yet also works.
      const again = await cp.cleanExportOutputDirs(outDir);
      expect(readdirSync(again.sequenceDir)).toEqual([]);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("export inputs inside harness-owned frames/proof/sequence dirs are rejected", () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "cinevid-inputs-"));
    try {
      const siblingManifest = path.join(outDir, "recording-manifest.json");
      const siblingMcpr = path.join(outDir, "multibiome.mcpr");
      // --mcpr inside frames/ would be deleted by export cleanup.
      expect(() =>
        cp.assertExportInputsOutsideOutputDirs({
          outDir,
          mcprPath: path.join(outDir, "frames", "multibiome.mcpr"),
          manifestPath: siblingManifest,
        }),
      ).toThrow(/--mcpr.*frames/);
      expect(() =>
        cp.assertExportInputsOutsideOutputDirs({
          outDir,
          mcprPath: path.join(outDir, "frames", "multibiome.mcpr"),
          manifestPath: siblingManifest,
        }),
      ).toThrow(HarnessError);
      // --manifest inside proof/ or frames-sequence/ likewise.
      expect(() =>
        cp.assertExportInputsOutsideOutputDirs({
          outDir,
          mcprPath: siblingMcpr,
          manifestPath: path.join(outDir, "proof", "recording-manifest.json"),
        }),
      ).toThrow(/--manifest.*proof/);
      expect(() =>
        cp.assertExportInputsOutsideOutputDirs({
          outDir,
          mcprPath: siblingMcpr,
          manifestPath: path.join(outDir, "frames-sequence", "recording-manifest.json"),
        }),
      ).toThrow(/--manifest.*frames-sequence/);
      // The harness-owned directory path itself is also rejected.
      expect(() =>
        cp.assertExportInputsOutsideOutputDirs({
          outDir,
          mcprPath: path.join(outDir, "frames"),
          manifestPath: siblingManifest,
        }),
      ).toThrow(/--mcpr.*frames/);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("normal sibling export inputs in --out-dir are accepted", () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "cinevid-inputs-ok-"));
    try {
      expect(() =>
        cp.assertExportInputsOutsideOutputDirs({
          outDir,
          mcprPath: path.join(outDir, "multibiome.mcpr"),
          manifestPath: path.join(outDir, "recording-manifest.json"),
        }),
      ).not.toThrow();
      // A prefix lookalike directory is a sibling, not an output dir.
      expect(() =>
        cp.assertExportInputsOutsideOutputDirs({
          outDir,
          mcprPath: path.join(outDir, "frames2", "multibiome.mcpr"),
          manifestPath: path.join(outDir, "recording-manifest.json"),
        }),
      ).not.toThrow();
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("writeFrameSequence on re-export with fewer frames leaves only the current run's frames (never stale-encoded)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-seq-"));
    try {
      const srcDir = path.join(dir, "src");
      mkdirSync(srcDir, { recursive: true });
      const src = (name: string, content: string): string => {
        const file = path.join(srcDir, name);
        writeFileSync(file, content);
        return file;
      };
      const sequenceDir = path.join(dir, "frames-sequence");
      // First export: 3 frames.
      const first = await cp.writeFrameSequence(
        sequenceDir,
        [{ scene_id: "s", frames: [src("a1.png", "old-1"), src("a2.png", "old-2"), src("a3.png", "old-3")] }],
        ".png",
      );
      expect(first.map((entry) => entry.to)).toEqual(["frame-000001.png", "frame-000002.png", "frame-000003.png"]);
      // Re-export into the same out-dir with only 1 frame: the stale
      // frame-000002/3 must be gone, or ffmpeg's frame-%06d input
      // would append them after the new run's single frame.
      const second = await cp.writeFrameSequence(
        sequenceDir,
        [{ scene_id: "s", frames: [src("b1.png", "new-1")] }],
        ".png",
      );
      expect(second.map((entry) => entry.to)).toEqual(["frame-000001.png"]);
      expect(readdirSync(sequenceDir).sort()).toEqual(["frame-000001.png"]);
      expect(readFileSync(path.join(sequenceDir, "frame-000001.png"), "utf-8")).toBe("new-1");
      expect(existsSync(path.join(sequenceDir, "frame-000002.png"))).toBe(false);
      expect(existsSync(path.join(sequenceDir, "frame-000003.png"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("segment-indexed artifact names keep colliding and repeated scene ids distinct", () => {
    // Root cause: distinct scene ids collapse under sanitization.
    expect(cp.sanitizeExportName("a/b")).toBe("a_b");
    expect(cp.sanitizeExportName("a_b")).toBe("a_b");
    expect(cp.sanitizeExportName("a/b")).toBe(cp.sanitizeExportName("a_b"));
    // The segment index disambiguates them deterministically.
    expect(cp.segmentArtifactName("a/b", 0)).toBe("000-a_b");
    expect(cp.segmentArtifactName("a_b", 1)).toBe("001-a_b");
    expect(cp.segmentArtifactName("a/b", 0)).not.toBe(cp.segmentArtifactName("a_b", 1));
    // Repeated ids are likewise distinguished by index alone.
    expect(cp.segmentArtifactName("a_b", 0)).not.toBe(cp.segmentArtifactName("a_b", 2));
    expect(cp.segmentExportName).toBe(cp.segmentArtifactName);
    // Without an index the legacy sanitized name is preserved.
    expect(cp.resolveSegmentExportName("a/b")).toBe("a_b");
    expect(cp.resolveSegmentExportName("a/b", 3)).toBe("003-a_b");
    // Artifact/export names stay valid single tokens (no separators).
    for (const name of [cp.segmentArtifactName("a/b c", 0), cp.segmentArtifactName("///", 12)]) {
      expect(name).toMatch(/^[A-Za-z0-9_-]+$/);
    }
    expect(() => cp.segmentArtifactName("a_b", -1)).toThrow(/segment index/);
    expect(() => cp.segmentArtifactName("a_b", 1.5)).toThrow(/segment index/);
  });

  test("copySegmentFrames does not overwrite copied/proof frames for colliding or repeated scene ids", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-copy-"));
    try {
      const { framesDir, proofDir } = await cp.cleanExportOutputDirs(dir);
      const srcDir = path.join(dir, "src");
      mkdirSync(srcDir, { recursive: true });
      const src = (name: string, content: string): string => {
        const file = path.join(srcDir, name);
        writeFileSync(file, content);
        return file;
      };
      // Segment 0: "a/b"; segment 1: "a_b" (collides after sanitize);
      // segment 2: "a/b" again (repeated id).
      const seg0 = await cp.copySegmentFrames({
        framesRoot: framesDir,
        proofRoot: proofDir,
        sceneId: "a/b",
        segmentIndex: 0,
        frameFiles: [src("s0-1.png", "seg0-frame1"), src("s0-2.png", "seg0-frame2")],
      });
      const seg1 = await cp.copySegmentFrames({
        framesRoot: framesDir,
        proofRoot: proofDir,
        sceneId: "a_b",
        segmentIndex: 1,
        frameFiles: [src("s1-1.png", "seg1-frame1")],
      });
      const seg2 = await cp.copySegmentFrames({
        framesRoot: framesDir,
        proofRoot: proofDir,
        sceneId: "a/b",
        segmentIndex: 2,
        frameFiles: [src("s2-1.png", "seg2-frame1"), src("s2-2.png", "seg2-frame2"), src("s2-3.png", "seg2-frame3")],
      });

      expect(seg0.artifactName).toBe("000-a_b");
      expect(seg1.artifactName).toBe("001-a_b");
      expect(seg2.artifactName).toBe("002-a_b");
      expect(readdirSync(framesDir).sort()).toEqual(["000-a_b", "001-a_b", "002-a_b"]);
      // Each segment's copied frames keep their own bytes: no overwrite.
      expect(readFileSync(path.join(framesDir, "000-a_b", "frame-0001.png"), "utf-8")).toBe("seg0-frame1");
      expect(readFileSync(path.join(framesDir, "000-a_b", "frame-0002.png"), "utf-8")).toBe("seg0-frame2");
      expect(readFileSync(path.join(framesDir, "001-a_b", "frame-0001.png"), "utf-8")).toBe("seg1-frame1");
      expect(readFileSync(path.join(framesDir, "002-a_b", "frame-0001.png"), "utf-8")).toBe("seg2-frame1");
      expect(readFileSync(path.join(framesDir, "002-a_b", "frame-0003.png"), "utf-8")).toBe("seg2-frame3");
      expect(seg1.frames).toEqual([path.join(framesDir, "001-a_b", "frame-0001.png")]);
      // Proof prefixes are segment-indexed too, so first/middle/last
      // proof artifacts from colliding/repeated ids coexist.
      expect(readdirSync(proofDir).sort()).toEqual([
        "000-a_b-first.png",
        "000-a_b-last.png",
        "000-a_b-middle.png",
        "001-a_b-first.png",
        "001-a_b-last.png",
        "001-a_b-middle.png",
        "002-a_b-first.png",
        "002-a_b-last.png",
        "002-a_b-middle.png",
      ]);
      expect(readFileSync(path.join(proofDir, "000-a_b-first.png"), "utf-8")).toBe("seg0-frame1");
      expect(readFileSync(path.join(proofDir, "001-a_b-first.png"), "utf-8")).toBe("seg1-frame1");
      expect(readFileSync(path.join(proofDir, "002-a_b-last.png"), "utf-8")).toBe("seg2-frame3");
      expect(seg0.proofFiles).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("native control reply parsing", () => {
  test("encodeNativeCommand is the raw command line plus newline", () => {
    expect(cp.encodeNativeCommand("export status")).toBe("export status\n");
    expect(cp.encodeNativeCommand("camera path play")).toBe("camera path play\n");
    expect(cp.encodeNativeCommand("studio replay open /tmp/a.mcpr")).toBe("studio replay open /tmp/a.mcpr\n");
  });

  test("parseNativeReply unwraps envelopes and passes plain replies through", () => {
    expect(cp.parseNativeReply('{"line":"x","reply":{"ok":true}}', "x")).toEqual({ ok: true });
    expect(cp.parseNativeReply('{"result":[1,2]}', "x")).toEqual([1, 2]);
    expect(cp.parseNativeReply('{"state":"idle"}', "x")).toEqual({ state: "idle" });
    expect(cp.parseNativeReply("plain text", "x")).toBe("plain text");
  });

  test("parseNativeReply raises on error envelopes (secrets scrubbed by caller)", () => {
    expect(() => cp.parseNativeReply('{"error":"boom"}', "studio replay open")).toThrow(/studio replay open.*boom/);
    expect(() => cp.parseNativeReply('{"ok":false,"error":"bad"}', "export start")).toThrow(HarnessError);
    expect(() => cp.parseNativeReply("error: nope", "export step")).toThrow(/export step/);
  });

  test("parseNativeReply accepts record-status success with error:null (elapsed consumable)", () => {
    // Regression: real `studio record status` returns
    // `{active:true, elapsed_ms:1415, error:null, ok:true}`. Treating key
    // presence as an error made captureRecordingElapsed fall back to
    // local_clock for every segment, misaligning segment timing.
    const status = { active: true, elapsed_ms: 1415, error: null, ok: true };
    const parsed = cp.parseNativeReply(JSON.stringify(status), "studio record status");
    expect(parsed).toEqual(status);
    expect(cp.extractRecordingElapsedMs(parsed)).toBe(1415);
    // Same payload inside a reply envelope also reaches the extractor.
    const enveloped = cp.parseNativeReply(
      JSON.stringify({ line: "studio record status", reply: status }),
      "studio record status",
    );
    expect(cp.extractRecordingElapsedMs(enveloped)).toBe(1415);
    // Actual errors in the same shape still fail the parse.
    expect(() =>
      cp.parseNativeReply(JSON.stringify({ ...status, error: "boom" }), "studio record status"),
    ).toThrow(/studio record status.*boom/);
    expect(() =>
      cp.parseNativeReply(JSON.stringify({ ...status, ok: false, error: null }), "studio record status"),
    ).toThrow(HarnessError);
  });

  test("exportStatusIsIdle tolerates reply shapes", () => {
    expect(cp.exportStatusIsIdle({ exporting: false })).toBe(true);
    expect(cp.exportStatusIsIdle({ active: true })).toBe(false);
    expect(cp.exportStatusIsIdle({ state: "idle" })).toBe(true);
    expect(cp.exportStatusIsIdle({ status: "running" })).toBe(false);
    expect(cp.exportStatusIsIdle({ frames_remaining: 3 })).toBe(false);
    expect(cp.exportStatusIsIdle({ frames_remaining: 0 })).toBe(true);
    expect(cp.exportStatusIsIdle({ frames_done: 10, total_frames: 10 })).toBe(true);
    expect(cp.exportStatusIsIdle({ frames_done: 4, total_frames: 10 })).toBe(false);
    expect(cp.exportStatusIsIdle({})).toBe(false);
    expect(cp.exportStatusIsIdle("export idle")).toBe(true);
    expect(cp.exportStatusIsIdle('{"state":"done"}')).toBe(true);
  });

  test("parseExportStatus distinguishes held, queued, running, idle, and complete", () => {
    expect(cp.parseExportStatus({ state: "held", queued: false, frames_done: 1, frames_total: 4 })).toMatchObject({
      held: true,
      queued: false,
      running: false,
      idle: false,
      complete: false,
      frames_done: 1,
      frames_total: 4,
    });
    expect(cp.parseExportStatus({ held: true, queued: 0 })).toMatchObject({ held: true, queued: false, idle: false });
    expect(cp.parseExportStatus({ held: true, queued: true })).toMatchObject({ held: false, queued: true, idle: false });
    expect(cp.parseExportStatus({ state: "queued" })).toMatchObject({ held: false, queued: true, running: false, idle: false });
    expect(cp.parseExportStatus({ state: "running", frames_done: 2, frames_total: 4 })).toMatchObject({
      held: false,
      queued: false,
      running: true,
      idle: false,
    });
    expect(cp.parseExportStatus({ active: true })).toMatchObject({ held: false, running: true, idle: false });
    expect(cp.parseExportStatus({ queued_frames: 2 })).toMatchObject({ held: false, queued: true, idle: false });
    expect(cp.parseExportStatus({ state: "idle" })).toMatchObject({ held: false, queued: false, idle: true });
    expect(cp.parseExportStatus({ state: "done", frames_done: 4, frames_total: 4 })).toMatchObject({
      held: false,
      idle: true,
      complete: true,
    });
    // All frames done drains to idle/complete even if the reply still says held.
    expect(cp.parseExportStatus({ state: "held", frames_done: 4, frames_total: 4 })).toMatchObject({
      held: false,
      idle: true,
      complete: true,
    });
    expect(cp.parseExportStatus({ frames_remaining: 2, frames_total: 4 })).toMatchObject({ held: false, idle: false });
    expect(cp.parseExportStatus({ exporting: false })).toMatchObject({ held: false, idle: true });
    expect(cp.parseExportStatus('{"state":"held","queued":false}')).toMatchObject({ held: true, idle: false });
    expect(cp.parseExportStatus("export held")).toMatchObject({ held: true, idle: false });
    expect(cp.parseExportStatus("garbage")).toMatchObject({ held: false, queued: false, running: false, idle: false });
    expect(cp.exportStatusIsHeld({ state: "held", queued: false })).toBe(true);
    expect(cp.exportStatusIsHeld({ state: "idle" })).toBe(false);
    expect(cp.exportStatusIsHeld({ held: true, queued: true })).toBe(false);
    expect(cp.exportStatusIsIdle({ state: "held", queued: false })).toBe(false);
  });

  test("parseExportStatus parses the exact real Horizon held/queued/draining shapes", () => {
    // Exact wire shape while correctly held: `state:"running"`/`active:true`
    // describe the export *session*, while `held:true` + `queued:0` describe
    // the step gate. The step-level fields must win.
    const realHeld = {
      active: true,
      fps: [8, 1],
      frames: 56,
      frames_submitted: 0,
      frames_written: 0,
      held: true,
      ok: true,
      path: "/tmp/cinematic-video/exports/village_plains",
      queued: 0,
      size: [640, 360],
      state: "running",
    };
    expect(cp.parseExportStatus(realHeld)).toMatchObject({
      held: true,
      queued: false,
      running: false,
      active: false,
      idle: false,
      complete: false,
      state: "running",
      frames_done: 0,
      frames_total: 56,
    });
    expect(cp.exportStatusIsHeld(realHeld)).toBe(true);
    expect(cp.exportStatusIsIdle(realHeld)).toBe(false);
    // The same reply as a raw JSON string parses identically.
    expect(cp.parseExportStatus(JSON.stringify(realHeld))).toMatchObject({
      held: true,
      queued: false,
      running: false,
      frames_done: 0,
      frames_total: 56,
    });

    // A queued step: held drops, `queued:1` dominates.
    const realQueued = { ...realHeld, held: false, queued: 1, frames_submitted: 1 };
    expect(cp.parseExportStatus(realQueued)).toMatchObject({
      held: false,
      queued: true,
      running: false,
      active: true,
      idle: false,
      complete: false,
      frames_done: 0,
      frames_total: 56,
    });
    expect(cp.exportStatusIsHeld(realQueued)).toBe(false);

    // Draining output is never held, even with a legacy `held:true` field.
    expect(cp.parseExportStatus({ ...realHeld, state: "draining" })).toMatchObject({
      held: false,
      queued: false,
      running: true,
      active: true,
      idle: false,
      complete: false,
    });
    expect(cp.parseExportStatus({ state: "draining", held: true })).toMatchObject({
      held: false,
      running: true,
      idle: false,
    });
    expect(cp.parseExportStatus("export draining")).toMatchObject({ held: false, running: true, idle: false });
    expect(cp.exportStatusIsHeld({ ...realHeld, state: "draining" })).toBe(false);

    // Real progress fields feed frames_done: written wins over submitted,
    // submitted is the fallback, and written==total completes the export.
    expect(cp.parseExportStatus({ ...realHeld, frames_written: 10, frames_submitted: 12 })).toMatchObject({
      held: true,
      frames_done: 10,
      frames_total: 56,
      complete: false,
    });
    expect(
      cp.parseExportStatus({
        active: true,
        fps: [8, 1],
        frames: 56,
        frames_submitted: 3,
        held: true,
        ok: true,
        path: "/tmp/cinematic-video/exports/village_plains",
        queued: 0,
        size: [640, 360],
        state: "running",
      }),
    ).toMatchObject({ held: true, frames_done: 3, frames_total: 56, complete: false });
    expect(cp.parseExportStatus({ ...realHeld, frames_written: 56, frames_submitted: 56 })).toMatchObject({
      held: false,
      idle: true,
      complete: true,
      frames_done: 56,
      frames_total: 56,
    });
  });

  test("replayStatusIsSettled honors seeking and position", () => {
    expect(cp.replayStatusIsSettled({ seeking: true, position_ms: 5000 }, 5000)).toBe(false);
    expect(cp.replayStatusIsSettled({ position_ms: 1000 }, 5000)).toBe(false);
    expect(cp.replayStatusIsSettled({ position_ms: 5000 }, 5000)).toBe(true);
    expect(cp.replayStatusIsSettled({ state: "paused", position_ms: 4990 }, 5000)).toBe(true);
    expect(cp.replayStatusIsSettled({ state: "buffering" }, 0)).toBe(false);
    expect(cp.replayStatusIsSettled("garbage", 0)).toBe(false);
    // Near the target on either side settles; far past it does not
    // (e.g. a seek that never took effect leaving the end position).
    expect(cp.replayStatusIsSettled({ position_ms: 5900 }, 5000)).toBe(true);
    expect(cp.replayStatusIsSettled({ position_ms: 6001 }, 5000)).toBe(false);
    expect(cp.replayStatusIsSettled({ position_ms: 249060 }, 36485)).toBe(false);
    expect(cp.replayStatusIsSettled({ position_ms: "5000" }, 5000)).toBe(true);
    // No usable position: nothing to verify proximity against.
    expect(cp.replayStatusIsSettled({ state: "paused" }, 5000)).toBe(false);
    expect(cp.replayStatusIsSettled({ ok: true }, 5000)).toBe(false);
    expect(cp.replayStatusPositionMs({ position_ms: 1234 })).toBe(1234);
    expect(cp.replayStatusPositionMs({})).toBeNull();
  });
});

// A scripted NativeControlLike. Error replies are returned as values and
// the harness's tracked-command wrapper converts them to throws, exactly
// like the real client does through parseNativeReply.
class FakeNativeControl implements cp.NativeControlLike {
  lines: string[] = [];
  timeouts: Array<{ line: string; timeout?: number }> = [];
  constructor(private readonly handler: (line: string) => unknown | Promise<unknown>) {}
  async command(line: string, timeout?: number): Promise<unknown> {
    this.lines.push(line);
    this.timeouts.push({ line, timeout });
    return await this.handler(line);
  }
  close(): void {}
}

// Player position [11, 82, 1] is within tolerance of the segment tests'
// expected vantage [10, 80, 0] (horizontal ~1.41 <= 5, vertical 2 <= 8).
const WORLD_READY = {
  player: { name: "CameraBot", position: [11, 82, 1] },
  chunks: 42,
  terrain_loading: false,
  pending_uploads: 0,
};

function fakeClock() {
  let now = 0;
  return {
    nowFn: () => now,
    sleepFn: async (ms: number): Promise<void> => {
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("export warmup head (pure helpers)", () => {
  test("warmup ms validation and conversion to frames at the export fps", () => {
    expect(cp.DEFAULT_EXPORT_WARMUP_MS).toBe(2000);
    expect(cp.MAX_EXPORT_WARMUP_MS).toBe(10000);
    expect(cp.EXPORT_WARMUP_MS_CAP).toBe(10000);
    // Default 2000ms: 24 frames at 12fps, 16 at 8fps (1000ms stays
    // a plain conversion example: 12 frames at 12fps, 8 at 8fps).
    expect(cp.exportWarmupFrameCount(2000, 12)).toBe(24);
    expect(cp.exportWarmupFrameCount(2000, 8)).toBe(16);
    expect(cp.exportWarmupFrameCount(1000, 12)).toBe(12);
    expect(cp.exportWarmupFrameCount(1000, 8)).toBe(8);
    expect(cp.exportWarmupFrameCount(0, 12)).toBe(0);
    expect(cp.exportWarmupFrameCount(500, 12)).toBe(6);
    expect(cp.exportWarmupFrameCount(250, 8)).toBe(2);
    // Rounded like segment frame counts (1.2 -> 1, 1.5 -> 2).
    expect(cp.exportWarmupFrameCount(100, 12)).toBe(1);
    expect(cp.exportWarmupFrameCount(150, 10)).toBe(2);
    expect(cp.warmupFrameCountForMs).toBe(cp.exportWarmupFrameCount);
    expect(cp.exportWarmupFramesForMs).toBe(cp.exportWarmupFrameCount);
    // Validation: nonnegative finite integer, capped.
    for (const bad of [-1, 10001, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => cp.validateExportWarmupMs(bad)).toThrow(/--export-warmup-ms must be a nonnegative finite integer <= 10000/);
      expect(() => cp.exportWarmupFrameCount(bad, 12)).toThrow(/--export-warmup-ms/);
    }
    expect(cp.parseExportWarmupMs(undefined)).toBe(2000);
    expect(cp.parseExportWarmupMs(0)).toBe(0);
    expect(cp.parseExportWarmupMs("250")).toBe(250);
    expect(() => cp.parseExportWarmupMs("abc")).toThrow(/--export-warmup-ms/);
    expect(() => cp.parseExportWarmupMs("")).toThrow(/--export-warmup-ms/);
    expect(cp.exportWarmupMsOf({})).toBe(2000);
    expect(cp.exportWarmupMsOf({ exportWarmupMs: 0 })).toBe(0);
    expect(cp.exportWarmupMsOf({ warmupMs: 500 })).toBe(500);
    // Explicit warmup frames win over the ms conversion.
    expect(cp.resolveExportWarmupFrames({ fps: 12 })).toBe(24);
    expect(cp.resolveExportWarmupFrames({ fps: 8 })).toBe(16);
    expect(cp.resolveExportWarmupFrames({ fps: 12, warmupMs: 500 })).toBe(6);
    expect(cp.resolveExportWarmupFrames({ fps: 12, warmupFrames: 3, warmupMs: 500 })).toBe(3);
    expect(cp.resolveExportWarmupFrames({ fps: 8, exportWarmupFrames: 0 })).toBe(0);
    expect(() => cp.resolveExportWarmupFrames({ fps: 12, warmupFrames: -1 })).toThrow(/warmup frames/);
  });

  test("warmup pose expansion freezes pose0, then plays the kept sequence unchanged", () => {
    const poses = cp.generateShotFramePoses(baseShot(), CENTER, 2, 8);
    const pose0 = poses[0] as cp.ShotKeyframe;
    const pose1 = poses[1] as cp.ShotKeyframe;
    expect(cp.expandExportPosesWithWarmup(poses, 0)).toEqual([pose0, pose1]);
    const expanded = cp.expandExportPosesWithWarmup(poses, 2);
    expect(expanded).toHaveLength(4);
    // Warmup head (discarded) + first kept frame all freeze pose0.
    expect(expanded[0]).toEqual(pose0);
    expect(expanded[1]).toEqual(pose0);
    expect(expanded[2]).toEqual(pose0);
    expect(expanded[3]).toEqual(pose1);
    // Copies, not shared references, so callers cannot mutate pose0 via the head.
    expect(expanded[1]).not.toBe(expanded[0]);
    expect(expanded[2]).not.toBe(pose0);
    expect(cp.withExportWarmupPoses).toBe(cp.expandExportPosesWithWarmup);
    expect(cp.buildExportPoseSequence).toBe(cp.expandExportPosesWithWarmup);
    expect(() => cp.expandExportPosesWithWarmup([], 1)).toThrow(/freeze pose 0/);
    expect(() => cp.expandExportPosesWithWarmup(poses, -1)).toThrow(/warmup frames/);
    expect(() => cp.expandExportPosesWithWarmup(poses, 1.5)).toThrow(/warmup frames/);
  });

  test("discardWarmupFrames drops exactly the warmup head and fails when nothing is kept", () => {
    expect(cp.discardWarmupFrames(["a", "b", "c", "d"], 2)).toEqual(["c", "d"]);
    expect(cp.discardWarmupFrames(["a", "b"], 0)).toEqual(["a", "b"]);
    expect(cp.discardExportWarmupFrames).toBe(cp.discardWarmupFrames);
    expect(() => cp.discardWarmupFrames(["a", "b"], 2)).toThrow(/does not exceed 2 warmup frames.*no kept production frames/);
    expect(() => cp.discardWarmupFrames(["a"], 2)).toThrow(/does not exceed 2 warmup frames/);
    expect(() => cp.discardWarmupFrames([], 0)).toThrow(/does not exceed 0 warmup frames/);
  });

  test("warmup-shifted capture seek uses pre-shot recording time and clamps at 0", () => {
    // Production start minus warmup; warmup 0 means no shift.
    expect(cp.exportWarmupCaptureSeekMs(5000, 2000)).toBe(3000);
    expect(cp.exportWarmupCaptureSeekMs(5000, 250)).toBe(4750);
    expect(cp.exportWarmupCaptureSeekMs(5000, 0)).toBe(5000);
    expect(cp.exportWarmupCaptureSeekMs(1500, 2000)).toBe(0);
    expect(cp.exportWarmupCaptureSeekMs(0, 2000)).toBe(0);
    expect(cp.warmupShiftedSeekMs).toBe(cp.exportWarmupCaptureSeekMs);
    expect(cp.resolveExportCaptureSeekMs).toBe(cp.exportWarmupCaptureSeekMs);
    // Actual shift after clamping: segment-start at 0 has no shift
    // even when a warmup is requested (strict gate stays there).
    expect(cp.exportWarmupShiftMs(5000, 2000)).toBe(2000);
    expect(cp.exportWarmupShiftMs(1500, 2000)).toBe(1500);
    expect(cp.exportWarmupShiftMs(5000, 0)).toBe(0);
    expect(cp.exportWarmupShiftMs(0, 2000)).toBe(0);
    expect(cp.resolveExportWarmupSeek(5000, 2000)).toEqual({
      productionSeekMs: 5000,
      captureSeekMs: 3000,
      warmupSeekMs: 3000,
      warmupShiftMs: 2000,
      warmupShifted: true,
    });
    expect(cp.resolveExportWarmupSeek(5000, 0)).toEqual({
      productionSeekMs: 5000,
      captureSeekMs: 5000,
      warmupSeekMs: 5000,
      warmupShiftMs: 0,
      warmupShifted: false,
    });
    expect(cp.resolveExportWarmupSeek(0, 2000).warmupShifted).toBe(false);
    expect(cp.computeExportWarmupSeek).toBe(cp.resolveExportWarmupSeek);
    expect(() => cp.exportWarmupCaptureSeekMs(5000, -1)).toThrow(/--export-warmup-ms must be a nonnegative finite integer <= 10000/);
  });

  test("ignoreExpectedPosition skips only the position gate in the pure readiness helper", () => {
    const far = { player: { name: "CameraBot", position: [1000, 70, 1000] }, chunks: 42, terrain_loading: false, pending_uploads: 0 };
    // Strict default: a far position is not ready.
    expect(cp.replayWorldIsReady(far, { expectedPosition: [10, 80, 0] })).toBe(false);
    expect(cp.resolveIgnoreExpectedPosition({})).toBe(false);
    expect(cp.resolveIgnoreExpectedPosition({ ignoreExpectedPosition: true })).toBe(true);
    expect(cp.resolveIgnoreExpectedPosition({ skipExpectedPositionCheck: true })).toBe(true);
    // Relaxed: player + chunks still gate, position does not.
    expect(cp.replayWorldIsReady(far, { expectedPosition: [10, 80, 0], ignoreExpectedPosition: true })).toBe(true);
    expect(cp.replayWorldIsReady({ ...far, chunks: 0 }, { expectedPosition: [10, 80, 0], ignoreExpectedPosition: true })).toBe(false);
    expect(cp.replayWorldIsReady(far, { expectedPosition: [10, 80, 0], skipExpectedPositionCheck: true })).toBe(true);
  });

  test("export outcome warmup metadata for summary.json covers totals and discarded counts", () => {
    expect(
      cp.exportOutcomeWarmupMetadata({
        warmupMs: 1000,
        warmupFrames: 12,
        totalFramesExported: 94,
        totalFramesCollected: 94,
        framesDiscarded: 12,
      }),
    ).toEqual({
      warmup_ms: 1000,
      warmup_frames: 12,
      export_warmup_ms: 1000,
      export_warmup_frames: 12,
      total_frames_exported: 94,
      frames_exported_total: 94,
      total_frames_collected: 94,
      frames_collected_total: 94,
      frames_discarded: 12,
      discarded_frames: 12,
      total_frames_discarded: 12,
    });
  });
});

describe("export trim_start_ms (pure helpers)", () => {
  test("trim_start_ms validation and ceil conversion to frames at the export fps", () => {
    // Village fixture value: 1700ms at 12fps -> ceil(20.4) = 21
    // frames, just past the observed ~1583ms transition (19 frames).
    expect(cp.trimStartFrameCount(1700, 12)).toBe(21);
    expect(cp.trimStartFrameCount(1583, 12)).toBe(19);
    expect(cp.trimStartFrameCount(0, 12)).toBe(0);
    expect(cp.trimStartFrameCount(1000, 8)).toBe(8);
    expect(cp.trimStartFrameCount(250, 8)).toBe(2);
    // Ceil, not round: any positive sub-frame overlap discards a frame.
    expect(cp.trimStartFrameCount(1, 12)).toBe(1);
    expect(cp.trimStartFrameCount(83, 12)).toBe(1);
    expect(cp.trimStartFrameCount(84, 12)).toBe(2);
    expect(cp.trimStartFramesForMs).toBe(cp.trimStartFrameCount);
    for (const bad of [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => cp.validateTrimStartMs(bad)).toThrow(/trim_start_ms must be a nonnegative finite number/);
      expect(() => cp.trimStartFrameCount(bad, 12)).toThrow(/trim_start_ms/);
    }
    expect(() => cp.trimStartFrameCount(1700, 0)).toThrow(/--fps/);
    // Resolution: explicit wins, then the shot, then the 0 default.
    expect(cp.resolveTrimStartMs({})).toBe(0);
    expect(cp.resolveTrimStartMs({ shot: baseShot() })).toBe(0);
    expect(cp.resolveTrimStartMs({ shot: baseShot({ trim_start_ms: 1700 }) })).toBe(1700);
    expect(cp.resolveTrimStartMs({ trimStartMs: 250, shot: baseShot({ trim_start_ms: 1700 }) })).toBe(250);
    expect(cp.resolveTrimStartMs({ trim_start_ms: 500 })).toBe(500);
    expect(() => cp.resolveTrimStartMs({ trimStartMs: -1 })).toThrow(/trim_start_ms/);
    // Aggregate snake-case metadata stays separate from warmup totals.
    expect(cp.exportOutcomeTrimMetadata({ totalFramesTrimmed: 21 })).toEqual({
      total_frames_trimmed: 21,
      frames_trimmed: 21,
    });
  });

  test("discardTrimStartFrames drops exactly the trim head and fails when nothing is kept", () => {
    expect(cp.discardTrimStartFrames(["a", "b", "c", "d"], 2)).toEqual(["c", "d"]);
    expect(cp.discardTrimStartFrames(["a", "b"], 0)).toEqual(["a", "b"]);
    // Ms form converts with ceil: 250ms at 8fps = 2 frames.
    expect(cp.discardTrimStartFrames(["a", "b", "c", "d"], 250, 8)).toEqual(["c", "d"]);
    expect(cp.discardExportTrimStartFrames).toBe(cp.discardTrimStartFrames);
    // Trimming every frame (or more) fails clearly instead of
    // silently capping to one (dark) frame.
    expect(() => cp.discardTrimStartFrames(["a", "b"], 2)).toThrow(/trim_start_ms would consume all 2 production frames/);
    expect(() => cp.discardTrimStartFrames(["a", "b"], 250, 8)).toThrow(/leaves no kept production frames/);
    expect(() => cp.discardTrimStartFrames([], 0)).toThrow(/trim_start_ms would consume all 0 production frames/);
    expect(() => cp.discardTrimStartFrames(["a"], -1)).toThrow(/trim_start_frames must be a nonnegative integer/);
  });
});

describe("exportSceneSegment (fake native client)", () => {
  const keyframes: cp.ShotKeyframe[] = [
    { time_ms: 0, x: 10, y: 80, z: 0, yaw: 90, pitch: 45, roll: 0, fov: 55 },
    { time_ms: 4000, x: 0, y: 80, z: 10, yaw: 180, pitch: 45, roll: 0, fov: 55 },
  ];

  // Scripted hold-mode export: after `export start` it is held; each
  // `export step 1` queues (the next status poll reports queued) before
  // returning to held, and after the final frame it drains to idle.
  // A camera pose sent while a queued poll is still pending is flagged.
  interface SteppedExportState {
    started: boolean;
    stepped: number;
    queuedPolls: number;
    poseWhileQueued: boolean;
  }

  function steppedExportReply(state: SteppedExportState, frames: number, line: string): unknown | undefined {
    if (line.startsWith("export start")) {
      state.started = true;
      state.stepped = 0;
      state.queuedPolls = 0;
      return { state: "held", held: true, queued: false };
    }
    if (line.startsWith("camera pose")) {
      if (state.queuedPolls > 0) state.poseWhileQueued = true;
      return { ok: true };
    }
    if (line === "export step 1") {
      state.stepped += 1;
      state.queuedPolls = 1;
      return { ok: true, stepped: state.stepped };
    }
    if (line === "export status") {
      if (!state.started) return { state: "idle" };
      if (state.queuedPolls > 0) {
        state.queuedPolls -= 1;
        return state.stepped >= frames
          ? { state: "running", queued: true, held: false, frames_done: state.stepped, frames_total: frames }
          : { state: "queued", queued: true, held: false, frames_done: state.stepped, frames_total: frames };
      }
      if (state.stepped >= frames) {
        return { state: "idle", held: false, queued: false, frames_done: state.stepped, frames_total: frames };
      }
      return { state: "held", held: true, queued: false, frames_done: state.stepped, frames_total: frames };
    }
    return undefined;
  }

  // Scripted bulk export (replay mode): one `export step N` queues the
  // whole segment, the next status poll still reports queued, then idle.
  function bulkExportReply(state: SteppedExportState, frames: number, line: string): unknown | undefined {
    if (line.startsWith("export start")) {
      state.started = true;
      state.stepped = 0;
      state.queuedPolls = 0;
      return { state: "held", held: true, queued: false };
    }
    if (line.startsWith("export step")) {
      const count = Number.parseInt(line.replace("export step", "").trim(), 10) || 0;
      state.stepped += count;
      state.queuedPolls = 1;
      return { ok: true, stepped: state.stepped };
    }
    if (line === "export status") {
      if (!state.started) return { state: "idle" };
      if (state.queuedPolls > 0) {
        state.queuedPolls -= 1;
        return { state: "running", queued: true, held: false, frames_done: state.stepped, frames_total: frames };
      }
      if (state.stepped >= frames) {
        return { state: "idle", held: false, queued: false, frames_done: state.stepped, frames_total: frames };
      }
      return { state: "held", held: true, queued: false, frames_done: state.stepped, frames_total: frames };
    }
    return undefined;
  }

  function segmentInput(): cp.ExportSegmentInput {
    return {
      // Legacy pose mode for the stepped-export tests; replay-mode
      // tests below override this (and replay is the default).
      exportCamera: "pose",
      // Most legacy tests isolate their original behaviour with the
      // warmup head disabled; dedicated warmup tests below override
      // this (and one deletes it to cover the 2000ms default).
      warmupMs: 0,
      sceneId: "test_scene",
      seekMs: 5000,
      durationMs: 4000,
      frames: 2,
      fps: 8,
      width: 640,
      height: 360,
      shot: baseShot(),
      center: CENTER,
      shotDefaults: { fov: 55, roll: 0 },
      expectedPlayerPosition: [10, 80, 0],
      keyframes,
      replaySpeed: 1,
    };
  }

  test("poses camera per frame while held, steps by 1, and never overlaps a queued step", async () => {
    const clock = fakeClock();
    let replayStatusCalls = 0;
    let statusCalls = 0;
    const stepped: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const steppedReply = steppedExportReply(stepped, 2, line);
      if (steppedReply !== undefined) return steppedReply;
      if (line === "studio replay status") {
        replayStatusCalls += 1;
        return replayStatusCalls < 3 ? { seeking: true } : { position_ms: 5000 };
      }
      if (line === "status") {
        statusCalls += 1;
        // First poll looks ready but reports the previous scene's body
        // position: scene-aware readiness must reject it as stale.
        return statusCalls < 2
          ? { player: { name: "CameraBot", position: [1000, 70, 1000] }, chunks: 42, terrain_loading: false, pending_uploads: 0 }
          : WORLD_READY;
      }
      return { ok: true };
    });

    const result = await cp.exportSceneSegment(client, segmentInput(), {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 100,
      pollMs: 50,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/frame10.png", "/frames/frame2.png"],
    });

    expect(result.passed).toBe(true);
    expect(result.error).toBeNull();
    expect(result.play_error).toBeNull();
    expect(result.export_camera).toBe("pose");
    expect(result.poses_sent).toBe(2);
    expect(stepped.poseWhileQueued).toBe(false);
    expect(stepped.stepped).toBe(2);
    expect(result.frame_files).toEqual(["/frames/frame2.png", "/frames/frame10.png"]);
    expect(result.frames_found).toBe(2);
    // Warmup disabled in this legacy fixture: kept == total, nothing discarded.
    expect(result.warmup_ms).toBe(0);
    expect(result.warmup_frames).toBe(0);
    // ...and the seek is unshifted (production == capture).
    expect(result.seek_ms).toBe(5000);
    expect(result.segment_start_ms).toBe(5000);
    expect(result.capture_seek_ms).toBe(5000);
    expect(result.warmup_seek_ms).toBe(5000);
    expect(result.warmup_shift_ms).toBe(0);
    expect(result.frames_exported_total).toBe(2);
    expect(result.total_frames_exported).toBe(2);
    expect(result.frames_collected_total).toBe(2);
    expect(result.total_frames_collected).toBe(2);
    expect(result.frames_discarded).toBe(0);
    expect(result.discarded_frames).toBe(0);
    expect(result.export_name).toBe("test_scene");

    const lines = result.commands;
    const indexOf = (needle: string) => lines.indexOf(needle);
    expect(lines[0]).toBe("studio replay pause");
    expect(indexOf("studio replay pause")).toBeLessThan(indexOf("studio replay seek 5000"));
    expect(indexOf("studio replay seek 5000")).toBeLessThan(indexOf("studio replay speed 1"));
    // No camera-path playback at all: export poses directly per frame.
    expect(lines.some((line) => line.startsWith("camera path"))).toBe(false);
    expect(lines.filter((line) => line === "export step 1")).toHaveLength(2);
    expect(lines.some((line) => line === "export step 2")).toBe(false);
    const poseCommands = lines.filter((line) => line.startsWith("camera pose"));
    const expectedPoses = cp.generateShotFramePoses(baseShot(), CENTER, 2, 8);
    expect(poseCommands).toEqual(expectedPoses.map((pose) => cp.buildCameraPoseCommand(pose)));
    expect(poseCommands[0]).toBe("camera pose 10 80 0 90 45 --roll 0 --fov 55");
    const exportStart = "export start test_scene --size 640x360 --fps 8 --frames 2 --hold --no-settle";
    // Production exports pass `--no-settle` (native settle advances
    // the segmented replay clock while waiting for terrain and can
    // destroy the segment); the discarded warmup head handles
    // meshing instead — here warmup is disabled, so total == kept.
    expect(lines).toContain(exportStart);
    expect(lines.some((line) => line.includes("--no-settle"))).toBe(true);
    const firstStep = lines.indexOf("export step 1");
    const secondStep = lines.indexOf("export step 1", firstStep + 1);
    expect(indexOf(exportStart)).toBeLessThan(indexOf(poseCommands[0] as string));
    expect(indexOf(poseCommands[0] as string)).toBeLessThan(firstStep);
    expect(firstStep).toBeLessThan(indexOf(poseCommands[1] as string));
    expect(indexOf(poseCommands[1] as string)).toBeLessThan(secondStep);
    // Between each step and the next pose, `export status` is polled
    // (queued -> held); after the final step it polls queued -> idle.
    expect(lines.slice(firstStep, indexOf(poseCommands[1] as string))).toContain("export status");
    expect(lines.slice(secondStep)).toContain("export status");
    expect(lines.slice(indexOf(exportStart), indexOf(poseCommands[0] as string))).toContain("export status");
    expect(replayStatusCalls).toBeGreaterThanOrEqual(3);
    // Stale-position poll plus consecutive-ready polls at the vantage.
    expect(statusCalls).toBeGreaterThanOrEqual(3);
    expect(indexOf("status")).toBeGreaterThan(indexOf("studio replay speed 1"));
    expect(indexOf("status")).toBeLessThan(indexOf(exportStart));
    // Large forward seeks get the generous 120s timeout.
    expect(client.timeouts.find((entry) => entry.line === "studio replay seek 5000")?.timeout).toBe(120);
    expect(cp.REPLAY_SEEK_TIMEOUT_SECONDS).toBeGreaterThanOrEqual(120);
    expect(cp.REPLAY_OPEN_TIMEOUT_SECONDS).toBeGreaterThanOrEqual(120);
    // Proof frames were sampled and recorded (fake missing files are
    // size-only "unknown" analyses, not near-black/flat evidence).
    expect(result.proof_frames).toHaveLength(2);
    expect(result.proof_frame_evaluation?.passed).toBe(true);
    expect(result.visual_suspicious).toBe(false);
  });

  test("pose mode accepts the drained idle after a step instead of waiting for held forever", async () => {
    // Regression (real pose-mode export): after a step the native
    // export drains (`state:"draining"`, frames_done lagging
    // frames_total) directly to `state:"idle"`/`held:false` and
    // never becomes held again. The segment must treat that drained
    // complete state as finished — not poll for held until the
    // 600s timeout — and must not send any further camera pose or
    // step into the finished export. Here the native side reports
    // the export complete (3/3) after the second harness step, so
    // the third pose is never sent.
    const clock = fakeClock();
    let stepped = 0;
    let statusPollsForStep = 0;
    let drained = false;
    let poseAfterDrain = false;
    let stepAfterDrain = false;
    const drainingReply = { state: "draining", held: false, queued: 0, frames_done: 2, frames_total: 3 };
    const drainedIdleReply = { state: "idle", held: false, queued: false, frames_done: 3, frames_total: 3 };
    const client = new FakeNativeControl(async (line) => {
      if (line.startsWith("export start")) {
        return { state: "held", held: true, queued: false, frames_done: 0, frames_total: 3 };
      }
      if (line.startsWith("camera pose")) {
        if (drained) poseAfterDrain = true;
        return { ok: true };
      }
      if (line === "export step 1") {
        if (drained) stepAfterDrain = true;
        stepped += 1;
        statusPollsForStep = 0;
        return { ok: true };
      }
      if (line === "export status") {
        statusPollsForStep += 1;
        if (stepped === 0) {
          return { state: "held", held: true, queued: false, frames_done: 0, frames_total: 3 };
        }
        if (stepped === 1) {
          return statusPollsForStep === 1
            ? { state: "queued", queued: true, held: false, frames_done: 1, frames_total: 3 }
            : { state: "held", held: true, queued: false, frames_done: 1, frames_total: 3 };
        }
        // Second step: queued -> draining (written lags total) ->
        // drained idle/complete, then idle forever. No held again.
        if (statusPollsForStep === 1) {
          return { state: "queued", queued: true, held: false, frames_done: 2, frames_total: 3 };
        }
        if (statusPollsForStep === 2) return drainingReply;
        drained = true;
        return drainedIdleReply;
      }
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });

    const result = await cp.exportSceneSegment(client, { ...segmentInput(), frames: 3 }, {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      pollMs: 50,
      timeoutMs: 5000,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/f01.png", "/frames/f02.png", "/frames/f03.png"],
    });

    expect(result.error).toBeNull();
    expect(result.passed).toBe(true);
    // The loop stopped at the drained state: the third pose/step
    // were never sent, and nothing was sent after the drain.
    expect(result.poses_sent).toBe(2);
    expect(stepped).toBe(2);
    expect(poseAfterDrain).toBe(false);
    expect(stepAfterDrain).toBe(false);
    const lines = result.commands;
    expect(lines.filter((line) => line.startsWith("camera pose"))).toHaveLength(2);
    expect(lines.filter((line) => line === "export step 1")).toHaveLength(2);
    expect(result.frames_found).toBe(3);
    expect(result.frames_collected_total).toBe(3);
  });

  test("replay mode (default export camera) bulk-steps with no camera commands and ignores shot poses", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 2, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const input = segmentInput();
    delete input.exportCamera;
    input.shot = undefined;
    input.poses = undefined;
    input.keyframes = undefined;
    const result = await cp.exportSceneSegment(client, input, {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      pollMs: 50,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/frame2.png", "/frames/frame10.png"],
    });
    expect(result.passed).toBe(true);
    expect(result.error).toBeNull();
    expect(result.export_camera).toBe("replay");
    expect(result.poses_sent).toBe(0);
    const lines = result.commands;
    expect(lines.some((line) => line.startsWith("camera pose"))).toBe(false);
    expect(lines.some((line) => line.startsWith("camera path"))).toBe(false);
    expect(lines.filter((line) => line.startsWith("export step"))).toEqual(["export step 2"]);
    const exportStart = "export start test_scene --size 640x360 --fps 8 --frames 2 --hold --no-settle";
    expect(lines).toContain(exportStart);
    expect(lines.some((line) => line.includes("--no-settle"))).toBe(true);
    expect(result.warmup_ms).toBe(0);
    expect(result.warmup_frames).toBe(0);
    expect(result.frames_exported_total).toBe(2);
    expect(result.frames_collected_total).toBe(2);
    expect(result.frames_discarded).toBe(0);
    expect(lines.indexOf(exportStart)).toBeLessThan(lines.indexOf("export step 2"));
    expect(lines.slice(lines.indexOf("export step 2"))).toContain("export status");
    expect(result.frames_found).toBe(2);
    // Proof/static detection still runs in replay mode.
    expect(result.proof_frames).toHaveLength(2);
    expect(result.proof_frame_evaluation?.passed).toBe(true);
  });

  test("segmentIndex gives colliding scene ids distinct valid native export names", async () => {
    async function runColliding(sceneId: string, segmentIndex: number) {
      const clock = fakeClock();
      const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
      const client = new FakeNativeControl(async (line) => {
        const bulkReply = bulkExportReply(bulk, 2, line);
        if (bulkReply !== undefined) return bulkReply;
        if (line === "studio replay status") return { position_ms: 5000 };
        if (line === "status") return WORLD_READY;
        return { ok: true };
      });
      const input = segmentInput();
      delete input.exportCamera; // replay mode (bulk step) like the test above
      input.sceneId = sceneId;
      input.segmentIndex = segmentIndex;
      return cp.exportSceneSegment(client, input, {
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        minWaitMs: 0,
        pollMs: 50,
        snapshotFrames: async () => new Set<string>(),
        collectFrames: async () => ["/frames/frame2.png", "/frames/frame10.png"],
      });
    }

    // "a/b" and "a_b" both sanitize to "a_b"; the segment index must
    // keep their native export names (and thus export dirs) apart.
    const first = await runColliding("a/b", 0);
    const second = await runColliding("a_b", 1);
    expect(first.passed).toBe(true);
    expect(second.passed).toBe(true);
    expect(first.export_name).toBe("000-a_b");
    expect(second.export_name).toBe("001-a_b");
    expect(first.export_name).not.toBe(second.export_name);
    // Native export names remain valid single-token arguments.
    expect(first.commands).toContain("export start 000-a_b --size 640x360 --fps 8 --frames 2 --hold --no-settle");
    expect(second.commands).toContain("export start 001-a_b --size 640x360 --fps 8 --frames 2 --hold --no-settle");
    for (const result of [first, second]) {
      expect(result.export_name).toMatch(/^[A-Za-z0-9_-]+$/);
      const startLine = result.commands.find((line) => line.startsWith("export start")) as string;
      expect(startLine.split(" ")[2]).toBe(result.export_name);
    }
    // A repeated id with a later index is likewise distinct.
    const repeated = await runColliding("a/b", 2);
    expect(repeated.export_name).toBe("002-a_b");
    expect(repeated.export_name).not.toBe(first.export_name);
  });

  test("pose mode warmup freezes pose0, exports kept+warmup total with --no-settle, and discards the warmup head before proof", async () => {
    const clock = fakeClock();
    const stepped: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      // Total exported = 2 kept + 2 warmup (250ms at 8fps).
      const steppedReply = steppedExportReply(stepped, 4, line);
      if (steppedReply !== undefined) return steppedReply;
      // Capture seek is shifted 250ms before the production start.
      if (line === "studio replay status") return { position_ms: 4750 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const proofSeen: string[][] = [];
    const result = await cp.exportSceneSegment(client, { ...segmentInput(), warmupMs: 250 }, {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      pollMs: 50,
      snapshotFrames: async () => new Set<string>(),
      // Scrambled collection order: discard must happen after ordering.
      collectFrames: async () => ["/frames/f03.png", "/frames/f01.png", "/frames/f04.png", "/frames/f02.png"],
      proofFrameAnalyzer: (files) => {
        proofSeen.push([...files]);
        return files.map((file, index) => ({
          path: file,
          label: index === 0 ? "first" : "last",
          index,
          mean_brightness: 120,
          stddev: 40,
          classification: "ok",
          suspicious: false,
          hash: `hash-${file}`,
        }));
      },
    });
    expect(result.passed).toBe(true);
    expect(result.error).toBeNull();
    const lines = result.commands;
    expect(lines).toContain("export start test_scene --size 640x360 --fps 8 --frames 4 --hold --no-settle");
    // Pose sequence: warmup pose0 x2 (discarded), then kept pose0, pose1.
    const expectedPoses = cp.generateShotFramePoses(baseShot(), CENTER, 2, 8);
    const poseCommands = lines.filter((line) => line.startsWith("camera pose"));
    expect(poseCommands).toEqual([
      cp.buildCameraPoseCommand(expectedPoses[0] as cp.ShotKeyframe),
      cp.buildCameraPoseCommand(expectedPoses[0] as cp.ShotKeyframe),
      cp.buildCameraPoseCommand(expectedPoses[0] as cp.ShotKeyframe),
      cp.buildCameraPoseCommand(expectedPoses[1] as cp.ShotKeyframe),
    ]);
    expect(result.poses_sent).toBe(4);
    expect(stepped.stepped).toBe(4);
    expect(lines.filter((line) => line === "export step 1")).toHaveLength(4);
    // Kept frames only: f01/f02 were the discarded warmup head.
    expect(result.frame_files).toEqual(["/frames/f03.png", "/frames/f04.png"]);
    expect(result.frames_found).toBe(2);
    expect(result.frames_requested).toBe(2);
    expect(result.warmup_ms).toBe(250);
    expect(result.warmup_frames).toBe(2);
    // Shifted capture seek: replay seeks 250ms before the segment,
    // production seek_ms stays the segment start.
    expect(result.seek_ms).toBe(5000);
    expect(result.segment_start_ms).toBe(5000);
    expect(result.production_seek_ms).toBe(5000);
    expect(result.capture_seek_ms).toBe(4750);
    expect(result.warmup_seek_ms).toBe(4750);
    expect(result.warmup_shift_ms).toBe(250);
    expect(lines).toContain("studio replay seek 4750");
    expect(lines).not.toContain("studio replay seek 5000");
    expect(result.frames_exported_total).toBe(4);
    expect(result.total_frames_exported).toBe(4);
    expect(result.frames_collected_total).toBe(4);
    expect(result.total_frames_collected).toBe(4);
    expect(result.frames_discarded).toBe(2);
    expect(result.discarded_frames).toBe(2);
    // Proof analysis ran on kept frames only.
    expect(proofSeen).toEqual([["/frames/f03.png", "/frames/f04.png"]]);
    expect(result.proof_frames?.map((frame) => frame.path)).toEqual(["/frames/f03.png", "/frames/f04.png"]);
    expect(result.proof_frame_evaluation?.passed).toBe(true);
  });

  test("replay mode warmup captures extra bulk frames with no camera commands and discards them", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 4, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 4750 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const input = { ...segmentInput(), exportCamera: "replay", warmupMs: 250, shot: undefined, poses: undefined, keyframes: undefined };
    const result = await cp.exportSceneSegment(client, input, {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      pollMs: 50,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/f02.png", "/frames/f04.png", "/frames/f01.png", "/frames/f03.png"],
    });
    expect(result.passed).toBe(true);
    expect(result.error).toBeNull();
    const lines = result.commands;
    expect(lines).toContain("export start test_scene --size 640x360 --fps 8 --frames 4 --hold --no-settle");
    expect(lines.some((line) => line.startsWith("camera pose"))).toBe(false);
    expect(lines.some((line) => line.startsWith("camera path"))).toBe(false);
    expect(lines.filter((line) => line.startsWith("export step"))).toEqual(["export step 4"]);
    expect(result.poses_sent).toBe(0);
    expect(result.frame_files).toEqual(["/frames/f03.png", "/frames/f04.png"]);
    expect(result.frames_found).toBe(2);
    expect(result.warmup_ms).toBe(250);
    expect(result.warmup_frames).toBe(2);
    expect(result.seek_ms).toBe(5000);
    expect(result.capture_seek_ms).toBe(4750);
    expect(result.warmup_seek_ms).toBe(4750);
    expect(result.warmup_shift_ms).toBe(250);
    expect(lines).toContain("studio replay seek 4750");
    expect(lines).not.toContain("studio replay seek 5000");
    expect(result.frames_exported_total).toBe(4);
    expect(result.frames_collected_total).toBe(4);
    expect(result.frames_discarded).toBe(2);
  });

  test("explicit warmupFrames wins over the ms default and reports the back-converted warmup_ms", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 4, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(
      client,
      { ...segmentInput(), exportCamera: "replay", warmupMs: undefined, warmupFrames: 2 },
      {
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        minWaitMs: 0,
        pollMs: 50,
        snapshotFrames: async () => new Set<string>(),
        collectFrames: async () => ["/frames/f01.png", "/frames/f02.png", "/frames/f03.png", "/frames/f04.png"],
      },
    );
    expect(result.passed).toBe(true);
    expect(result.commands).toContain("export start test_scene --size 640x360 --fps 8 --frames 4 --hold --no-settle");
    expect(result.warmup_frames).toBe(2);
    // 2 frames at 8fps back-convert to 250ms (not the 2000ms default),
    // and the capture seek shifts by that back-converted head.
    expect(result.warmup_ms).toBe(250);
    expect(result.seek_ms).toBe(5000);
    expect(result.capture_seek_ms).toBe(4750);
    expect(result.warmup_shift_ms).toBe(250);
    expect(result.commands).toContain("studio replay seek 4750");
    expect(result.frames_discarded).toBe(2);
    expect(result.frame_files).toEqual(["/frames/f03.png", "/frames/f04.png"]);
  });

  test("exportSceneSegment defaults to a 2000ms warmup head when no warmup is specified", async () => {
    const clock = fakeClock();
    const stepped: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      // Total exported = 2 kept + 16 warmup (2000ms at 8fps).
      const steppedReply = steppedExportReply(stepped, 18, line);
      if (steppedReply !== undefined) return steppedReply;
      // Capture seek shifted 2000ms before the production start.
      if (line === "studio replay status") return { position_ms: 3000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const input = segmentInput();
    delete input.warmupMs;
    const files = Array.from({ length: 18 }, (_, index) => `/frames/f${String(index + 1).padStart(2, "0")}.png`);
    const result = await cp.exportSceneSegment(client, input, {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      pollMs: 50,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => files,
    });
    expect(result.passed).toBe(true);
    expect(result.commands).toContain("export start test_scene --size 640x360 --fps 8 --frames 18 --hold --no-settle");
    expect(result.warmup_ms).toBe(2000);
    expect(result.warmup_frames).toBe(16);
    expect(result.seek_ms).toBe(5000);
    expect(result.capture_seek_ms).toBe(3000);
    expect(result.warmup_seek_ms).toBe(3000);
    expect(result.warmup_shift_ms).toBe(2000);
    expect(result.commands).toContain("studio replay seek 3000");
    expect(result.commands).not.toContain("studio replay seek 5000");
    expect(result.frames_exported_total).toBe(18);
    expect(result.frames_collected_total).toBe(18);
    expect(result.frames_discarded).toBe(16);
    expect(result.frames_found).toBe(2);
    expect(result.frame_files).toEqual(files.slice(16));
    expect(result.poses_sent).toBe(18);
    const poseCommands = result.commands.filter((line) => line.startsWith("camera pose"));
    expect(poseCommands).toHaveLength(18);
    // 16 discarded warmup poses + kept pose0 all freeze the first pose.
    expect(new Set(poseCommands.slice(0, 17)).size).toBe(1);
  });

  test("warmup-shifted seek skips the shot-start position gate but keeps chunk readiness", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    // Body is far from the shot-start pose (it is still pre-path at
    // the shifted capture position), but a player and chunks are
    // present: only the position gate may be skipped.
    const farButChunky = { player: { name: "CameraBot", position: [1000, 70, 1000] }, chunks: 42, terrain_loading: false, pending_uploads: 0 };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 4, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 4750 };
      if (line === "status") return farButChunky;
      return { ok: true };
    });
    const input = { ...segmentInput(), exportCamera: "replay", warmupMs: 250, shot: undefined, poses: undefined, keyframes: undefined };
    const result = await cp.exportSceneSegment(client, input, {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      pollMs: 50,
      timeoutMs: 5000,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/f01.png", "/frames/f02.png", "/frames/f03.png", "/frames/f04.png"],
    });
    expect(result.passed).toBe(true);
    expect(result.error).toBeNull();
    expect(result.commands).toContain("studio replay seek 4750");
    expect(result.commands).not.toContain("studio replay seek 5000");
    expect(result.commands).toContain("status");
    expect(result.seek_ms).toBe(5000);
    expect(result.segment_start_ms).toBe(5000);
    expect(result.capture_seek_ms).toBe(4750);
    expect(result.warmup_seek_ms).toBe(4750);
    expect(result.warmup_shift_ms).toBe(250);
    expect(result.frame_files).toEqual(["/frames/f03.png", "/frames/f04.png"]);
  });

  test("pose mode trims trim_start_ms production frames after the warmup head, with explicit metadata", async () => {
    const clock = fakeClock();
    const stepped: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      // Total exported = 4 production (pre-trim) + 2 warmup; the
      // 250ms trim at 8fps discards 2 further production frames.
      const steppedReply = steppedExportReply(stepped, 6, line);
      if (steppedReply !== undefined) return steppedReply;
      if (line === "studio replay status") return { position_ms: 4750 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const proofSeen: string[][] = [];
    const result = await cp.exportSceneSegment(
      client,
      { ...segmentInput(), frames: 4, warmupMs: 250, shot: baseShot({ trim_start_ms: 250 }) },
      {
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        minWaitMs: 0,
        pollMs: 50,
        snapshotFrames: async () => new Set<string>(),
        collectFrames: async () => ["/frames/f04.png", "/frames/f01.png", "/frames/f06.png", "/frames/f02.png", "/frames/f05.png", "/frames/f03.png"],
        proofFrameAnalyzer: (files) => {
          proofSeen.push([...files]);
          return files.map((file, index) => ({
            path: file,
            label: index === 0 ? "first" : "last",
            index,
            mean_brightness: 120,
            stddev: 40,
            classification: "ok",
            suspicious: false,
            hash: `hash-${file}`,
          }));
        },
      },
    );
    expect(result.passed).toBe(true);
    expect(result.error).toBeNull();
    expect(result.commands).toContain("export start test_scene --size 640x360 --fps 8 --frames 6 --hold --no-settle");
    expect(result.poses_sent).toBe(6);
    expect(result.commands.filter((line) => line.startsWith("camera pose"))).toHaveLength(6);
    // f01/f02 warmup discarded, then f03/f04 trimmed: only f05/f06 kept.
    expect(result.frame_files).toEqual(["/frames/f05.png", "/frames/f06.png"]);
    expect(result.frames_requested).toBe(4);
    expect(result.frames_found).toBe(2);
    expect(result.trim_start_ms).toBe(250);
    expect(result.trim_start_frames).toBe(2);
    expect(result.frames_trimmed).toBe(2);
    expect(result.warmup_ms).toBe(250);
    expect(result.warmup_frames).toBe(2);
    expect(result.frames_discarded).toBe(2);
    expect(result.frames_collected_total).toBe(6);
    expect(result.frames_exported_total).toBe(6);
    expect(proofSeen).toEqual([["/frames/f05.png", "/frames/f06.png"]]);
  });

  test("proof validation runs on post-trim frames: a dark pre-trim opening no longer fails the segment", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 4, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const proofSeen: string[][] = [];
    const result = await cp.exportSceneSegment(
      client,
      { ...segmentInput(), exportCamera: "replay", frames: 4, warmupMs: 0, trimStartMs: 250, shot: undefined, poses: undefined, keyframes: undefined },
      {
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        minWaitMs: 0,
        pollMs: 50,
        snapshotFrames: async () => new Set<string>(),
        collectFrames: async () => ["/frames/f01.png", "/frames/f02.png", "/frames/f03.png", "/frames/f04.png"],
        proofFrameAnalyzer: (files) => {
          proofSeen.push([...files]);
          // f01/f02 are the dark opening (near-black); f03/f04 healthy.
          return files.map((file, index) => {
            const dark = file.endsWith("f01.png") || file.endsWith("f02.png");
            return {
              path: file,
              label: index === 0 ? "first" : "last",
              index,
              mean_brightness: dark ? 3 : 120,
              stddev: dark ? 10 : 40,
              classification: dark ? "near_black" : "ok",
              suspicious: dark,
              hash: `hash-${file}`,
            };
          });
        },
      },
    );
    expect(result.passed).toBe(true);
    expect(result.error).toBeNull();
    expect(result.frames_found).toBe(2);
    expect(result.frames_trimmed).toBe(2);
    expect(result.frame_files).toEqual(["/frames/f03.png", "/frames/f04.png"]);
    // Proof/first-frame validation saw only post-trim frames.
    expect(proofSeen).toEqual([["/frames/f03.png", "/frames/f04.png"]]);
    expect(result.proof_frames?.map((frame) => frame.path)).toEqual(["/frames/f03.png", "/frames/f04.png"]);
    expect(result.proof_frame_evaluation?.first_suspicious).toBe(false);
    expect(result.proof_frame_evaluation?.passed).toBe(true);
  });

  test("a trim that would consume all production frames fails the segment clearly", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 2, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const proofSeen: string[][] = [];
    const result = await cp.exportSceneSegment(
      client,
      { ...segmentInput(), exportCamera: "replay", warmupMs: 0, trimStartMs: 1000, shot: undefined, poses: undefined, keyframes: undefined },
      {
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        minWaitMs: 0,
        pollMs: 50,
        snapshotFrames: async () => new Set<string>(),
        collectFrames: async () => ["/frames/f01.png", "/frames/f02.png"],
        proofFrameAnalyzer: (files) => {
          proofSeen.push([...files]);
          return [];
        },
      },
    );
    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/trim_start_ms=1000/);
    expect(result.error).toMatch(/would consume all 2 production frames/);
    expect(result.error).toMatch(/no kept production frames remain after trimming/);
    expect(result.frames_found).toBe(0);
    expect(result.frame_files).toEqual([]);
    expect(result.frames_trimmed).toBe(0);
    expect(result.trim_start_ms).toBe(1000);
    expect(result.trim_start_frames).toBe(8);
    expect(result.frames_requested).toBe(2);
    expect(result.frames_collected_total).toBe(2);
    expect(result.frames_exported_total).toBe(2);
    expect(proofSeen).toEqual([]);
    expect(result.proof_frames).toBeUndefined();
  });

  test("frame count validation compares the collected total with production + warmup before trimming", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 6, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 4750 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(
      client,
      { ...segmentInput(), exportCamera: "replay", frames: 4, warmupMs: 250, trimStartMs: 250, shot: undefined, poses: undefined, keyframes: undefined },
      {
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        minWaitMs: 0,
        pollMs: 50,
        snapshotFrames: async () => new Set<string>(),
        // Only 5 of 6 total frames arrived: 2 warmup + 3 production,
        // of which the 250ms trim discards 2, leaving 1.
        collectFrames: async () => ["/frames/f01.png", "/frames/f02.png", "/frames/f03.png", "/frames/f04.png", "/frames/f05.png"],
      },
    );
    expect(result.passed).toBe(false);
    expect(result.error).toMatch(
      /expected 6 exported frames in total \(4 kept \+ 2 warmup\), collected 5 \(1 kept after discarding 2 warmup frames and trimming 2 start frames \(trim_start_ms=250\)\)/,
    );
    expect(result.frames_found).toBe(1);
    expect(result.frame_files).toEqual(["/frames/f05.png"]);
    expect(result.frames_requested).toBe(4);
    expect(result.frames_trimmed).toBe(2);
    expect(result.frames_discarded).toBe(2);
    expect(result.frames_collected_total).toBe(5);
    expect(result.frames_exported_total).toBe(6);
  });

  test("warmup 0 keeps the strict shot-start position gate and the unshifted seek", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const farButChunky = { player: { name: "CameraBot", position: [1000, 70, 1000] }, chunks: 42, terrain_loading: false, pending_uploads: 0 };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 2, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return farButChunky;
      return { ok: true };
    });
    const input = { ...segmentInput(), exportCamera: "replay", warmupMs: 0, shot: undefined, poses: undefined, keyframes: undefined };
    const result = await cp.exportSceneSegment(client, input, {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      pollMs: 50,
      timeoutMs: 1000,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/a.png", "/frames/b.png"],
    });
    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/expected player position \[10,80,0\].*last player position \[1000,70,1000\]/);
    expect(result.commands).toContain("studio replay seek 5000");
    expect(result.seek_ms).toBe(5000);
    expect(result.capture_seek_ms).toBe(5000);
    expect(result.warmup_seek_ms).toBe(5000);
    expect(result.warmup_shift_ms).toBe(0);
    expect(result.commands.some((line) => line.startsWith("export start"))).toBe(false);
  });

  test("warmup shift clamps the capture seek at 0 and reports the actual shift", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const farButChunky = { player: { name: "CameraBot", position: [1000, 70, 1000] }, chunks: 42, terrain_loading: false, pending_uploads: 0 };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 4, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 0 };
      if (line === "status") return farButChunky;
      return { ok: true };
    });
    const input = { ...segmentInput(), exportCamera: "replay", seekMs: 100, warmupMs: 250, shot: undefined, poses: undefined, keyframes: undefined };
    const result = await cp.exportSceneSegment(client, input, {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      pollMs: 50,
      timeoutMs: 5000,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/f01.png", "/frames/f02.png", "/frames/f03.png", "/frames/f04.png"],
    });
    expect(result.passed).toBe(true);
    expect(result.commands).toContain("studio replay seek 0");
    expect(result.seek_ms).toBe(100);
    expect(result.segment_start_ms).toBe(100);
    expect(result.capture_seek_ms).toBe(0);
    expect(result.warmup_seek_ms).toBe(0);
    // Actual (clamped) shift, not the requested 250ms.
    expect(result.warmup_shift_ms).toBe(100);
  });

  test("a segment starting at 0 has no shift and keeps the strict position gate despite a warmup", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const farButChunky = { player: { name: "CameraBot", position: [1000, 70, 1000] }, chunks: 42, terrain_loading: false, pending_uploads: 0 };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 18, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 0 };
      if (line === "status") return farButChunky;
      return { ok: true };
    });
    const input = { ...segmentInput(), exportCamera: "replay", seekMs: 0, warmupMs: 2000, shot: undefined, poses: undefined, keyframes: undefined };
    const result = await cp.exportSceneSegment(client, input, {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      pollMs: 50,
      timeoutMs: 1000,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => [],
    });
    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/expected player position \[10,80,0\]/);
    expect(result.commands).toContain("studio replay seek 0");
    expect(result.seek_ms).toBe(0);
    expect(result.capture_seek_ms).toBe(0);
    expect(result.warmup_shift_ms).toBe(0);
    expect(result.warmup_ms).toBe(2000);
    expect(result.commands.some((line) => line.startsWith("export start"))).toBe(false);
  });

  test("collecting no more than the warmup head fails clearly and keeps nothing", async () => {
    for (const collected of [["/frames/f01.png", "/frames/f02.png"], ["/frames/f01.png"]]) {
      const clock = fakeClock();
      const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
      const client = new FakeNativeControl(async (line) => {
        const bulkReply = bulkExportReply(bulk, 4, line);
        if (bulkReply !== undefined) return bulkReply;
        if (line === "studio replay status") return { position_ms: 5000 };
        if (line === "status") return WORLD_READY;
        return { ok: true };
      });
      const result = await cp.exportSceneSegment(
        client,
        { ...segmentInput(), exportCamera: "replay", warmupMs: 250 },
        {
          sleepFn: clock.sleepFn,
          nowFn: clock.nowFn,
          minWaitMs: 0,
          pollMs: 50,
          snapshotFrames: async () => new Set<string>(),
          collectFrames: async () => collected,
        },
      );
      expect(result.passed).toBe(false);
      expect(result.frames_found).toBe(0);
      expect(result.frame_files).toEqual([]);
      expect(result.frames_collected_total).toBe(collected.length);
      expect(result.total_frames_collected).toBe(collected.length);
      expect(result.frames_discarded).toBe(0);
      expect(result.warmup_frames).toBe(2);
      expect(result.error).toMatch(/does not exceed 2 warmup frames/);
      expect(result.error).toMatch(/no kept production frames remain after discarding the warmup head/);
      expect(result.error).toMatch(/expected 4 exported frames in total/);
    }
  });

  test("frame count mismatch is validated against the total exported, then warmup is discarded from what was collected", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 4, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(
      client,
      { ...segmentInput(), exportCamera: "replay", warmupMs: 250 },
      {
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        minWaitMs: 0,
        pollMs: 50,
        snapshotFrames: async () => new Set<string>(),
        // Only 3 of the 4 total frames arrived: 2 warmup + 1 kept.
        collectFrames: async () => ["/frames/f01.png", "/frames/f02.png", "/frames/f03.png"],
      },
    );
    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/expected 4 exported frames in total \(2 kept \+ 2 warmup\), collected 3 \(1 kept after discarding 2 warmup frames\)/);
    expect(result.frames_found).toBe(1);
    expect(result.frame_files).toEqual(["/frames/f03.png"]);
    expect(result.frames_exported_total).toBe(4);
    expect(result.frames_collected_total).toBe(3);
    expect(result.frames_discarded).toBe(2);
  });

  test("replay mode readiness expects the baked camera_path start_pose, not the scene vantage", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    // Player is near the baked start pose [200, 90, 200] and far from
    // the vantage [10, 80, 0] in both axes: only start-pose readiness passes.
    const atStartPose = { player: { name: "CameraBot", position: [201, 92, 201] }, chunks: 42, terrain_loading: false, pending_uploads: 0 };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 2, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return atStartPose;
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(
      client,
      {
        ...segmentInput(),
        exportCamera: "replay",
        cameraPath: {
          wall_duration_ms: 5000,
          server_duration_ms: 5000,
          tick_rate: 20,
          sample_interval_ms: 250,
          point_count: 21,
          preroll_ms: 200,
          start_pose: [200, 90, 200, 0, 0],
        },
        expectedPlayerPosition: [10, 80, 0],
        vantage: [10, 80, 0],
      },
      {
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        minWaitMs: 0,
        pollMs: 50,
        timeoutMs: 5000,
        snapshotFrames: async () => new Set<string>(),
        collectFrames: async () => ["/frames/a.png", "/frames/b.png"],
      },
    );
    expect(result.passed).toBe(true);
    expect(result.export_camera).toBe("replay");
    // Pure helper: start pose wins, vantage is the fallback, malformed falls back.
    expect(
      cp.expectedReplayPositionForSegment({ camera_path: { start_pose: [1, 2, 3, 4, 5] } as cp.CameraPathMetadata }, [9, 9, 9]),
    ).toEqual([1, 2, 3]);
    expect(cp.expectedReplayPositionForSegment({}, [9, 8, 7, 0, 0])).toEqual([9, 8, 7]);
    expect(cp.expectedReplayPositionForSegment(undefined, [9, 8, 7])).toEqual([9, 8, 7]);
  });

  test("pose-mode export readiness passes when the paused replay body fell vertically but x/z matches", async () => {
    const clock = fakeClock();
    const stepped: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    // Evidence shape: expected y=95, status y=68, exactly correct x/z.
    // Pose mode renders from deterministic client camera poses, so the
    // fallen simulated body must not gate (or corrupt) the export.
    const fallen = { player: { name: "CameraBot", position: [10, 68, 0] }, chunks: 42, terrain_loading: false, pending_uploads: 0 };
    const client = new FakeNativeControl(async (line) => {
      const steppedReply = steppedExportReply(stepped, 2, line);
      if (steppedReply !== undefined) return steppedReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return fallen;
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(
      client,
      { ...segmentInput(), expectedPlayerPosition: [10, 95, 0] },
      {
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        minWaitMs: 0,
        pollMs: 50,
        timeoutMs: 5000,
        snapshotFrames: async () => new Set<string>(),
        collectFrames: async () => ["/frames/a.png", "/frames/b.png"],
      },
    );
    expect(result.passed).toBe(true);
    expect(result.error).toBeNull();
    expect(result.export_camera).toBe("pose");
    expect(result.poses_sent).toBe(2);
    expect(result.frames_found).toBe(2);
  });

  test("export proceeds despite stuck terrain_loading/pending_uploads when chunks and x/z are right (paused replay)", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    // Evidence shape: village x/z exact, body fallen, chunks 213,
    // uploads drained, but terrain_loading stuck true in the paused
    // replay. Readiness ignores terrain-busy (the discarded warmup
    // head handles meshing after export start; native settle is
    // intentionally not used), so the harness must start the export
    // instead of waiting forever.
    const busy = {
      player: { name: "CameraBot", position: [10, 68, 0] },
      chunks: 213,
      terrain_loading: true,
      pending_uploads: 2,
    };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 2, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return busy;
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(
      client,
      { ...segmentInput(), exportCamera: "replay", expectedPlayerPosition: [10, 95, 0] },
      {
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        minWaitMs: 0,
        pollMs: 50,
        timeoutMs: 5000,
        snapshotFrames: async () => new Set<string>(),
        collectFrames: async () => ["/frames/a.png", "/frames/b.png"],
      },
    );
    expect(result.passed).toBe(true);
    expect(result.error).toBeNull();
    expect(result.commands.some((line) => line.startsWith("export start"))).toBe(true);
    expect(result.frames_found).toBe(2);
  });

  test("export terrain strictness remains available when explicitly required via deps", async () => {
    const clock = fakeClock();
    const client = new FakeNativeControl(async (line) => {
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") {
        return {
          player: { name: "CameraBot", position: [10, 95, 0] },
          chunks: 213,
          terrain_loading: true,
          pending_uploads: 0,
        };
      }
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(
      client,
      { ...segmentInput(), exportCamera: "replay", expectedPlayerPosition: [10, 95, 0] },
      {
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        minWaitMs: 0,
        pollMs: 250,
        timeoutMs: 1000,
        requireTerrainIdle: true,
        snapshotFrames: async () => new Set<string>(),
        collectFrames: async () => ["/frames/a.png", "/frames/b.png"],
      },
    );
    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/did not become ready/);
    expect(result.commands.some((line) => line.startsWith("export start"))).toBe(false);
  });

  test("exportSceneSegment emits concise progress logs for seek, readiness, export start, and frame counts", async () => {
    const clock = fakeClock();
    const stepped: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const logs: string[] = [];
    const client = new FakeNativeControl(async (line) => {
      const steppedReply = steppedExportReply(stepped, 2, line);
      if (steppedReply !== undefined) return steppedReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      if (line.startsWith("studio replay seek")) return { ok: true, position_ms: 5000 };
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(client, segmentInput(), {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      pollMs: 50,
      timeoutMs: 5000,
      logFn: (message) => logs.push(message),
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/a.png", "/frames/b.png"],
    });
    expect(result.passed).toBe(true);
    const joined = logs.join("\n");
    expect(joined).toContain("scene test_scene start");
    expect(joined).toContain("replay seek start");
    expect(joined).toContain("replay seek reply");
    expect(joined).toContain("replay settle pass");
    expect(joined).toContain("readiness start");
    expect(joined).toContain("readiness pass");
    expect(joined).toContain("export start reply");
    expect(joined).toContain("export held");
    expect(joined).toContain("export idle pass");
    expect(joined).toContain("frames_found=2");
    expect(joined).toContain("warmup_ms=0");
    expect(joined).toContain("warmup_frames=0");
    // Unshifted (warmup 0): capture seek equals the production seek.
    expect(joined).toContain("seek_ms=5000 capture_seek_ms=5000 warmup_shift_ms=0");
    expect(joined).toContain("expected_position_gate=strict");
    expect(joined).toContain("ignore_expected_position=false");
    expect(joined).toContain("warmup discarded");
    expect(joined).toContain("--no-settle");
    expect(joined).toContain("scene test_scene done");
  });

  test("export readiness still fails the segment on a horizontal mismatch despite the fallen body", async () => {
    const clock = fakeClock();
    const bulk: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const bulkReply = bulkExportReply(bulk, 2, line);
      if (bulkReply !== undefined) return bulkReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      // y fell (ignored), but x/z is the wrong scene (must gate).
      if (line === "status") return { player: { name: "CameraBot", position: [100, 68, 0] }, chunks: 42, terrain_loading: false, pending_uploads: 0 };
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(
      client,
      { ...segmentInput(), exportCamera: "replay", expectedPlayerPosition: [10, 95, 0] },
      {
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        minWaitMs: 0,
        pollMs: 250,
        timeoutMs: 1000,
        snapshotFrames: async () => new Set<string>(),
        collectFrames: async () => ["/frames/a.png", "/frames/b.png"],
      },
    );
    expect(result.passed).toBe(false);
    expect(result.frames_found).toBe(0);
    expect(result.error).toMatch(/expected player position \[10,95,0\] \(horizontal tolerance 5 blocks, vertical tolerance unbounded\), last player position \[100,68,0\]/);
  });

  test("error reply from export start fails the segment with the error recorded", async () => {
    const clock = fakeClock();
    const client = new FakeNativeControl(async (line) => {
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      if (line.startsWith("export start")) return { error: "boom start" };
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(client, segmentInput(), {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/a.png"],
    });
    expect(result.passed).toBe(false);
    expect(result.error).toContain("boom start");
    expect(result.frames_found).toBe(0);
  });

  test("zero collected frames fails the segment", async () => {
    const clock = fakeClock();
    const stepped: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const steppedReply = steppedExportReply(stepped, 2, line);
      if (steppedReply !== undefined) return steppedReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(client, segmentInput(), {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => [],
    });
    expect(result.passed).toBe(false);
    expect(result.error).toContain("no frame files");
  });

  test("waitForExportIdle times out with a fake clock", async () => {
    const clock = fakeClock();
    const client = new FakeNativeControl(async () => ({ exporting: true }));
    await expect(
      cp.waitForExportIdle(client, { timeoutMs: 1000, pollMs: 250, sleepFn: clock.sleepFn, nowFn: clock.nowFn }),
    ).rejects.toThrow(/did not become idle/);
  });

  test("waitForExportHeld polls through queued/running until held", async () => {
    const clock = fakeClock();
    const replies: unknown[] = [
      { state: "queued", queued: true },
      { state: "running", frames_done: 0, frames_total: 2 },
      { state: "held", held: true, queued: false, frames_done: 0, frames_total: 2 },
    ];
    let calls = 0;
    const client = new FakeNativeControl(async (line) => {
      expect(line).toBe("export status");
      calls += 1;
      return replies[Math.min(calls - 1, replies.length - 1)];
    });
    const reply = await cp.waitForExportHeld(client, {
      timeoutMs: 5000,
      pollMs: 100,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });
    expect(reply).toEqual(replies[2]);
    expect(calls).toBe(3);
  });

  test("waitForExportHeld accepts the exact real Horizon held shape after a queued step", async () => {
    const clock = fakeClock();
    const realHeld = {
      active: true,
      fps: [8, 1],
      frames: 56,
      frames_submitted: 1,
      frames_written: 1,
      held: true,
      ok: true,
      path: "/tmp/cinematic-video/exports/test_scene",
      queued: 0,
      size: [640, 360],
      state: "running",
    };
    const realQueued = { ...realHeld, held: false, queued: 1, frames_written: 0 };
    const replies: unknown[] = [realQueued, realHeld];
    let calls = 0;
    const client = new FakeNativeControl(async (line) => {
      expect(line).toBe("export status");
      calls += 1;
      return replies[Math.min(calls - 1, replies.length - 1)];
    });
    const reply = await cp.waitForExportHeld(client, {
      timeoutMs: 5000,
      pollMs: 100,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });
    expect(reply).toEqual(realHeld);
    expect(calls).toBe(2);
  });

  test("waitForExportHeld never accepts a draining real-shape reply", async () => {
    const clock = fakeClock();
    const client = new FakeNativeControl(async () => ({
      active: true,
      fps: [8, 1],
      frames: 56,
      frames_submitted: 56,
      frames_written: 55,
      held: true,
      ok: true,
      path: "/tmp/cinematic-video/exports/test_scene",
      queued: 0,
      size: [640, 360],
      state: "draining",
    }));
    await expect(
      cp.waitForExportHeld(client, { timeoutMs: 1000, pollMs: 250, sleepFn: clock.sleepFn, nowFn: clock.nowFn }),
    ).rejects.toThrow(/did not become held/);
  });

  test("waitForExportHeld times out on drained idle and on permanently queued replies", async () => {
    const idleClock = fakeClock();
    const idleClient = new FakeNativeControl(async () => ({ state: "idle", frames_done: 2, frames_total: 2 }));
    await expect(
      cp.waitForExportHeld(idleClient, { timeoutMs: 1000, pollMs: 250, sleepFn: idleClock.sleepFn, nowFn: idleClock.nowFn }),
    ).rejects.toThrow(/did not become held/);

    const queuedClock = fakeClock();
    const queuedClient = new FakeNativeControl(async () => ({ state: "queued", queued: true }));
    await expect(
      cp.waitForExportHeld(queuedClient, { timeoutMs: 1000, pollMs: 250, sleepFn: queuedClock.sleepFn, nowFn: queuedClock.nowFn }),
    ).rejects.toThrow(/did not become held/);
  });

  test("waitForExportHeld with acceptIdleComplete polls through draining to the final drained idle", async () => {
    // Regression (real pose-mode export): after the final
    // `export step 1` the native export never becomes held again —
    // it drains (`state:"draining"`, frames_done=64 of 66 still
    // being written) directly to `state:"idle"`/`held:false`. A
    // held-only wait there hangs until the 600s export timeout.
    const clock = fakeClock();
    const draining = {
      active: true,
      fps: [8, 1],
      frames: 66,
      frames_submitted: 66,
      frames_written: 64,
      held: false,
      ok: true,
      path: "/tmp/cinematic-video/exports/test_scene",
      queued: 0,
      size: [640, 360],
      state: "draining",
    };
    const drainedIdle = { ...draining, active: false, frames_written: 66, state: "idle" };
    expect(cp.parseExportStatus(draining)).toMatchObject({ held: false, running: true, idle: false, frames_done: 64, frames_total: 66 });
    expect(cp.parseExportStatus(drainedIdle)).toMatchObject({ held: false, idle: true, complete: true, frames_done: 66, frames_total: 66 });
    const replies: unknown[] = [draining, drainedIdle];
    let calls = 0;
    const client = new FakeNativeControl(async (line) => {
      expect(line).toBe("export status");
      calls += 1;
      return replies[Math.min(calls - 1, replies.length - 1)];
    });
    const reply = await cp.waitForExportHeld(client, {
      timeoutMs: 5000,
      pollMs: 100,
      acceptIdleComplete: true,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });
    // Draining alone is not accepted (poll 1); the drained idle
    // reply (poll 2) completes the wait and is reported as not held,
    // so the caller must not pose another frame.
    expect(reply).toEqual(drainedIdle);
    expect(calls).toBe(2);
    expect(cp.parseExportStatus(reply).held).toBe(false);
  });

  test("waitForExportHeldOrIdle accepts held for intermediate frames and drained idle only when complete", async () => {
    // Intermediate frames still resume on a genuinely held reply.
    const heldClock = fakeClock();
    const heldReply = { state: "held", held: true, queued: false, frames_done: 1, frames_total: 66 };
    const heldReplies: unknown[] = [{ state: "queued", queued: true, held: false }, heldReply];
    let heldCalls = 0;
    const heldClient = new FakeNativeControl(async (line) => {
      expect(line).toBe("export status");
      heldCalls += 1;
      return heldReplies[Math.min(heldCalls - 1, heldReplies.length - 1)];
    });
    const heldResult = await cp.waitForExportHeldOrIdle(heldClient, {
      timeoutMs: 5000,
      pollMs: 100,
      sleepFn: heldClock.sleepFn,
      nowFn: heldClock.nowFn,
    });
    expect(heldResult).toEqual(heldReply);
    expect(cp.parseExportStatus(heldResult).held).toBe(true);

    // The default held-only wait still times out on the exact
    // draining -> idle sequence (the pose gate before a next frame).
    const strictClock = fakeClock();
    const strictReplies: unknown[] = [
      { state: "draining", held: false, queued: 0, frames_done: 64, frames_total: 66 },
      { state: "idle", held: false, queued: false, frames_done: 66, frames_total: 66 },
    ];
    let strictCalls = 0;
    const strictClient = new FakeNativeControl(async (line) => {
      expect(line).toBe("export status");
      strictCalls += 1;
      return strictReplies[Math.min(strictCalls - 1, strictReplies.length - 1)];
    });
    await expect(
      cp.waitForExportHeld(strictClient, { timeoutMs: 1000, pollMs: 250, sleepFn: strictClock.sleepFn, nowFn: strictClock.nowFn }),
    ).rejects.toThrow(/did not become held/);

    // Even with acceptIdleComplete, a permanently draining export
    // and a legacy incomplete idle shape (`exporting:false`, idle
    // but not complete) never satisfy the wait.
    const drainingClock = fakeClock();
    const drainingClient = new FakeNativeControl(async () => ({
      state: "draining",
      held: false,
      queued: 0,
      frames_done: 64,
      frames_total: 66,
    }));
    await expect(
      cp.waitForExportHeldOrIdle(drainingClient, {
        timeoutMs: 1000,
        pollMs: 250,
        sleepFn: drainingClock.sleepFn,
        nowFn: drainingClock.nowFn,
      }),
    ).rejects.toThrow(/did not become held/);

    const legacyClock = fakeClock();
    const legacyClient = new FakeNativeControl(async () => ({ exporting: false }));
    await expect(
      cp.waitForExportHeldOrIdle(legacyClient, {
        timeoutMs: 1000,
        pollMs: 250,
        sleepFn: legacyClock.sleepFn,
        nowFn: legacyClock.nowFn,
      }),
    ).rejects.toThrow(/did not become held/);
  });

  test("waitForExportIdle does not accept the intermediate held state", async () => {
    const clock = fakeClock();
    const client = new FakeNativeControl(async () => ({
      state: "held",
      held: true,
      queued: false,
      frames_done: 1,
      frames_total: 2,
    }));
    await expect(
      cp.waitForExportIdle(client, { timeoutMs: 1000, pollMs: 250, sleepFn: clock.sleepFn, nowFn: clock.nowFn }),
    ).rejects.toThrow(/did not become idle/);
  });

  test("waitForReplayWorldReady rejects a stale previous-scene position, then accepts the vantage", async () => {
    const clock = fakeClock();
    let calls = 0;
    const stale = { player: { name: "CameraBot", position: [1000, 70, 1000] }, chunks: 42, terrain_loading: false, pending_uploads: 0 };
    const client = new FakeNativeControl(async (line) => {
      expect(line).toBe("status");
      calls += 1;
      return calls < 3 ? stale : WORLD_READY;
    });
    const reply = await cp.waitForReplayWorldReady(client, {
      expectedPlayerPosition: [10, 80, 0],
      timeoutMs: 5000,
      pollMs: 100,
      minWaitMs: 100,
      minConsecutiveReady: 2,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });
    expect(reply).toEqual(WORLD_READY);
    expect(calls).toBeGreaterThanOrEqual(4);
  });

  test("scene-aware replay readiness requires consecutive polls over a minimum elapsed time by default", async () => {
    const clock = fakeClock();
    let calls = 0;
    const client = new FakeNativeControl(async () => {
      calls += 1;
      return WORLD_READY;
    });
    await cp.waitForReplayWorldReady(client, {
      expectedPlayerPosition: [10, 80, 0],
      timeoutMs: 10_000,
      pollMs: 250,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(clock.nowFn()).toBeGreaterThanOrEqual(cp.REPLAY_READY_MIN_ELAPSED_MS);
  });

  test("scene-aware replay readiness timeout reports expected and last player positions", async () => {
    const clock = fakeClock();
    const client = new FakeNativeControl(async () => ({
      player: { name: "CameraBot", position: [1000, 70, 1000] },
      chunks: 42,
      terrain_loading: false,
      pending_uploads: 0,
    }));
    await expect(
      cp.waitForReplayWorldReady(client, {
        expectedPlayerPosition: [10, 80, 0],
        timeoutMs: 1000,
        pollMs: 250,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      }),
    ).rejects.toThrow(/expected player position \[10,80,0\].*last player position \[1000,70,1000\]/);
  });

  test("export replay readiness ignores a fallen vertical position when x/z matches by default", async () => {
    const clock = fakeClock();
    let calls = 0;
    // Same x/z as expected [10, 95, 0], but the paused replay body has
    // fallen hugely (y=-1000): export readiness must still pass.
    const fallen = { player: { name: "CameraBot", position: [10, -1000, 0] }, chunks: 42, terrain_loading: false, pending_uploads: 0 };
    const client = new FakeNativeControl(async () => {
      calls += 1;
      return fallen;
    });
    const reply = await cp.waitForReplayWorldReady(client, {
      expectedPlayerPosition: [10, 95, 0],
      timeoutMs: 10_000,
      pollMs: 250,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });
    expect(reply).toEqual(fallen);
    // Scene-aware defaults still apply: consecutive polls over the
    // minimum elapsed time (readiness is horizontal-only, not laxer
    // about staleness).
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(clock.nowFn()).toBeGreaterThanOrEqual(cp.REPLAY_READY_MIN_ELAPSED_MS);
  });

  test("export replay readiness still rejects a horizontal mismatch with an unbounded vertical tolerance", async () => {
    const clock = fakeClock();
    const client = new FakeNativeControl(async () => ({
      player: { name: "CameraBot", position: [100, 68, 0] },
      chunks: 42,
      terrain_loading: false,
      pending_uploads: 0,
    }));
    await expect(
      cp.waitForReplayWorldReady(client, {
        expectedPlayerPosition: [10, 95, 0],
        timeoutMs: 1000,
        pollMs: 250,
        minWaitMs: 0,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      }),
    ).rejects.toThrow(/expected player position \[10,95,0\] \(horizontal tolerance 5 blocks, vertical tolerance unbounded\), last player position \[100,68,0\]/);
  });

  test("export replay readiness honours an explicitly requested strict vertical tolerance", async () => {
    const clock = fakeClock();
    const fallen = { player: { name: "CameraBot", position: [10, 68, 0] }, chunks: 42, terrain_loading: false, pending_uploads: 0 };
    const client = new FakeNativeControl(async () => fallen);
    await expect(
      cp.waitForReplayWorldReady(client, {
        expectedPlayerPosition: [10, 95, 0],
        verticalTolerance: 8,
        timeoutMs: 1000,
        pollMs: 250,
        minWaitMs: 0,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      }),
    ).rejects.toThrow(/expected player position \[10,95,0\] \(horizontal tolerance 5 blocks, vertical tolerance 8 blocks\), last player position \[10,68,0\]/);
  });

  test("waitForReplaySettled times out while still seeking", async () => {
    const clock = fakeClock();
    const client = new FakeNativeControl(async () => ({ seeking: true }));
    await expect(
      cp.waitForReplaySettled(client, 5000, { timeoutMs: 1000, pollMs: 250, minWaitMs: 0, sleepFn: clock.sleepFn, nowFn: clock.nowFn }),
    ).rejects.toThrow(/did not settle/);
  });

  test("waitForReplaySettled requires the position near the seek target, not merely past it", async () => {
    const clock = fakeClock();
    // Seek never took effect: replay still sits at the end position.
    const client = new FakeNativeControl(async () => ({ active: true, paused: true, finished: true, position_ms: 249060 }));
    await expect(
      cp.waitForReplaySettled(client, 36485, { timeoutMs: 1000, pollMs: 250, minWaitMs: 0, sleepFn: clock.sleepFn, nowFn: clock.nowFn }),
    ).rejects.toThrow(/did not settle after seek to 36485ms.*last position_ms=249060/);
    // Near the target (within tolerance, either side) settles.
    const clock2 = fakeClock();
    const near = new FakeNativeControl(async () => ({ position_ms: 37000 }));
    const reply = await cp.waitForReplaySettled(near, 36485, {
      timeoutMs: 1000,
      pollMs: 250,
      minWaitMs: 0,
      sleepFn: clock2.sleepFn,
      nowFn: clock2.nowFn,
    });
    expect(reply).toEqual({ position_ms: 37000 });
  });

  test("replayStatusIsActive recognizes an open replay driver and rejects inactive shapes", () => {
    // Real end-of-replay evidence: finished + paused but still open.
    expect(cp.replayStatusIsActive({ active: true, paused: true, finished: true, position_ms: 249060 })).toBe(true);
    expect(cp.replayStatusIsActive({ active: false, position_ms: 0 })).toBe(false);
    expect(cp.replayStatusIsActive({ state: "paused", position_ms: 36485 })).toBe(true);
    expect(cp.replayStatusIsActive({ state: "idle" })).toBe(false);
    expect(cp.replayStatusIsActive({ ok: true })).toBe(false);
    expect(cp.replayStatusIsActive({})).toBe(false);
    expect(cp.replayStatusIsActive('{"active":true,"paused":true}')).toBe(true);
    expect(cp.replayStatusIsActive(null)).toBe(false);
  });

  test("waitForReplayActive polls through inactive replies until the driver is active, with progress logs", async () => {
    const clock = fakeClock();
    const replies: unknown[] = [{ active: false }, { ok: true }, { active: true, paused: true, position_ms: 0 }];
    let calls = 0;
    const logs: string[] = [];
    const client = new FakeNativeControl(async (line) => {
      expect(line).toBe("studio replay status");
      calls += 1;
      return replies[Math.min(calls - 1, replies.length - 1)];
    });
    const reply = await cp.waitForReplayActive(client, {
      timeoutMs: 5000,
      pollMs: 100,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      logFn: (message) => logs.push(message),
    });
    expect(reply).toEqual(replies[2]);
    expect(calls).toBe(3);
    expect(logs.some((line) => line.includes("replay active wait start"))).toBe(true);
    expect(logs.some((line) => line.includes("replay active pass"))).toBe(true);
  });

  test("waitForReplayActive times out when no driver ever becomes active", async () => {
    const clock = fakeClock();
    const client = new FakeNativeControl(async () => ({ active: false }));
    await expect(
      cp.waitForReplayActive(client, { timeoutMs: 1000, pollMs: 250, sleepFn: clock.sleepFn, nowFn: clock.nowFn }),
    ).rejects.toThrow(/did not become active/);
  });

  test("waitForReplayWorldReady polls native status until chunks are ready", async () => {
    const clock = fakeClock();
    let statusCalls = 0;
    const client = new FakeNativeControl(async (line) => {
      if (line !== "status") throw new Error(`unexpected command ${line}`);
      statusCalls += 1;
      return statusCalls < 3 ? { player: "CameraBot", chunks: 0, terrain_loading: true, pending_uploads: 1 } : WORLD_READY;
    });
    const reply = await cp.waitForReplayWorldReady(client, {
      timeoutMs: 5000,
      pollMs: 250,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });
    expect(reply).toEqual(WORLD_READY);
    expect(statusCalls).toBe(3);
  });

  test("waitForReplayWorldReady times out while terrain is still loading only when terrain-idle is explicitly required", async () => {
    const clock = fakeClock();
    const client = new FakeNativeControl(async () => ({ player: "CameraBot", chunks: 9, terrain_loading: true, pending_uploads: 0 }));
    await expect(
      cp.waitForReplayWorldReady(client, {
        timeoutMs: 1000,
        pollMs: 250,
        requireTerrainIdle: true,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      }),
    ).rejects.toThrow(/did not become ready/);
    const clock2 = fakeClock();
    const client2 = new FakeNativeControl(async () => ({ player: "CameraBot", chunks: 9, terrain_loading: false, pending_uploads: 3 }));
    await expect(
      cp.waitForReplayWorldReady(client2, {
        timeoutMs: 1000,
        pollMs: 250,
        ignoreTerrainBusy: false,
        sleepFn: clock2.sleepFn,
        nowFn: clock2.nowFn,
      }),
    ).rejects.toThrow(/did not become ready/);
  });

  test("export replay readiness ignores terrain_loading/pending_uploads by default but still requires chunks", async () => {
    const clock = fakeClock();
    // Real paused-replay evidence shape: chunks present (213), uploads
    // drained, but terrain_loading stuck true. Export readiness must
    // pass (readiness ignores terrain-busy; the discarded warmup
    // head handles meshing after export start) as long as x/z
    // matches; the fallen Y is already ignored by default.
    const busyButPresent = {
      player: { name: "CameraBot", position: [-907.83, 68, 123] },
      chunks: 213,
      terrain_loading: true,
      pending_uploads: 2,
    };
    const client = new FakeNativeControl(async () => busyButPresent);
    const reply = await cp.waitForReplayWorldReady(client, {
      expectedPlayerPosition: [-907.83, 91, 123],
      timeoutMs: 5000,
      pollMs: 250,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });
    expect(reply).toEqual(busyButPresent);

    // chunks == 0 still gates even when terrain fields are ignored.
    const clock2 = fakeClock();
    const noChunks = new FakeNativeControl(async () => ({ ...busyButPresent, chunks: 0 }));
    await expect(
      cp.waitForReplayWorldReady(noChunks, {
        expectedPlayerPosition: [-907.83, 91, 123],
        timeoutMs: 1000,
        pollMs: 250,
        minWaitMs: 0,
        sleepFn: clock2.sleepFn,
        nowFn: clock2.nowFn,
      }),
    ).rejects.toThrow(/did not become ready/);
  });

  test("live native readiness (waitForNativeWorldReady) stays strict about terrain by default", async () => {
    const clock = fakeClock();
    const client = new FakeNativeControl(async () => ({
      player: { name: "CameraBot", position: [10, 68, 0] },
      chunks: 42,
      terrain_loading: true,
      pending_uploads: 0,
    }));
    await expect(
      cp.waitForNativeWorldReady(client, {
        timeoutMs: 1000,
        pollMs: 250,
        minWaitMs: 0,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      }),
    ).rejects.toThrow(/did not become ready/);
  });

  test("all near-black proof frames fail the segment and are recorded", async () => {
    const clock = fakeClock();
    const stepped: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const steppedReply = steppedExportReply(stepped, 2, line);
      if (steppedReply !== undefined) return steppedReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const proof = (label: string, index: number): cp.ProofFrameAnalysis => ({
      path: `/frames/${label}.png`,
      label,
      index,
      mean_brightness: 2,
      stddev: 12,
      classification: "near_black",
      suspicious: true,
    });
    const result = await cp.exportSceneSegment(client, segmentInput(), {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/first.png", "/frames/middle.png"],
      proofFrameAnalyzer: (files) => files.map((file, index) => proof(index === 0 ? "first" : "last", index)),
    });
    expect(result.passed).toBe(false);
    expect(result.visual_suspicious).toBe(true);
    expect(result.error).toContain("near-black/flat");
    expect(result.error).toContain("opening frame near-black/flat");
    expect(result.proof_frame_evaluation?.all_suspicious).toBe(true);
    expect(result.proof_frame_evaluation?.first_suspicious).toBe(true);
    expect(result.proof_frames).toHaveLength(2);
    expect(result.proof_frames?.[0]).toMatchObject({ mean_brightness: 2, stddev: 12, classification: "near_black" });
  });

  test("byte-identical (static) healthy proof frames fail the segment", async () => {
    const clock = fakeClock();
    const stepped: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const steppedReply = steppedExportReply(stepped, 2, line);
      if (steppedReply !== undefined) return steppedReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(client, segmentInput(), {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/first.png", "/frames/middle.png"],
      proofFrameAnalyzer: (files) =>
        files.map((file, index) => ({
          path: file,
          label: index === 0 ? "first" : "last",
          index,
          mean_brightness: 120,
          stddev: 40,
          classification: "ok",
          suspicious: false,
          hash: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        })),
    });
    expect(result.passed).toBe(false);
    expect(result.visual_suspicious).toBe(true);
    expect(result.error).toContain("byte-identical");
    expect(result.error).toContain("static");
    expect(result.proof_frame_evaluation?.all_identical).toBe(true);
    expect(result.proof_frame_evaluation?.all_suspicious).toBe(false);
    expect(result.proof_frame_evaluation?.first_suspicious).toBe(false);
  });

  test("one suspicious non-first proof frame among healthy frames does not fail the segment", async () => {
    const clock = fakeClock();
    const stepped: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const steppedReply = steppedExportReply(stepped, 2, line);
      if (steppedReply !== undefined) return steppedReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(client, segmentInput(), {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/first.png", "/frames/middle.png"],
      proofFrameAnalyzer: (files) =>
        files.map((file, index) => ({
          path: file,
          label: index === 0 ? "first" : "last",
          index,
          mean_brightness: index === 0 ? 120 : 3,
          stddev: index === 0 ? 40 : 30,
          classification: index === 0 ? "ok" : "near_black",
          suspicious: index !== 0,
        })),
    });
    expect(result.passed).toBe(true);
    expect(result.visual_suspicious).toBe(false);
    expect(result.proof_frame_evaluation?.suspicious_count).toBe(1);
    expect(result.proof_frame_evaluation?.first_suspicious).toBe(false);
    expect(result.proof_frame_evaluation?.all_suspicious).toBe(false);
  });

  test("suspicious first kept proof frame fails the segment even when later frames are healthy", async () => {
    const clock = fakeClock();
    const stepped: SteppedExportState = { started: false, stepped: 0, queuedPolls: 0, poseWhileQueued: false };
    const client = new FakeNativeControl(async (line) => {
      const steppedReply = steppedExportReply(stepped, 2, line);
      if (steppedReply !== undefined) return steppedReply;
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    const result = await cp.exportSceneSegment(client, segmentInput(), {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/first.png", "/frames/middle.png"],
      proofFrameAnalyzer: (files) =>
        files.map((file, index) => ({
          path: file,
          label: index === 0 ? "first" : "last",
          index,
          mean_brightness: index === 0 ? 3 : 120,
          stddev: index === 0 ? 30 : 40,
          classification: index === 0 ? "near_black" : "ok",
          suspicious: index === 0,
        })),
    });
    expect(result.passed).toBe(false);
    expect(result.visual_suspicious).toBe(true);
    expect(result.error).toContain("opening frame near-black/flat");
    expect(result.proof_frame_evaluation?.first_suspicious).toBe(true);
    expect(result.proof_frame_evaluation?.all_suspicious).toBe(false);
    expect(result.proof_frame_evaluation?.suspicious_count).toBe(1);
    expect(result.proof_frames).toHaveLength(2);
  });
});

describe("Unix socket control client (real loopback socket)", () => {
  test("raw line per command on independent connections; delayed play does not block step", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-sock-"));
    const socketPath = path.join(dir, "c.sock");
    const received: string[] = [];
    const receivedOnConnection: Array<{ connection: number; line: string }> = [];
    let connectionCount = 0;
    const resolveOrder: string[] = [];
    const server: Server = createServer((socket) => {
      connectionCount += 1;
      const connectionId = connectionCount;
      socket.setEncoding("utf-8");
      let buffer = "";
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf("\n");
          if (line.trim() === "") continue;
          received.push(line);
          receivedOnConnection.push({ connection: connectionId, line });
          // Raw-line protocol: the line is the command itself, not JSON.
          if (line === "camera path play") {
            // Reply late on this connection only: the step command on its
            // own connection must not be stuck behind the blocking play.
            setTimeout(() => {
              socket.write(`${JSON.stringify({ playing: true })}\n`);
            }, 60);
          } else if (line === "bogus") {
            socket.write(`${JSON.stringify({ error: "nope" })}\n`);
          } else {
            socket.write(`${JSON.stringify({ ok: true })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = await cp.UnixSocketControlClient.connect(socketPath, 5000);
    try {
      const playPromise = client.command("camera path play", 10).then(() => {
        resolveOrder.push("play");
      });
      const stepResult = await client.command("export step 2", 10).then((value) => {
        resolveOrder.push("step");
        return value;
      });
      expect(stepResult).toEqual({ ok: true });
      await playPromise;
      expect(resolveOrder).toEqual(["step", "play"]);
      // Exactly one fresh connection per command, raw lines on the wire.
      expect(connectionCount).toBe(2);
      expect(received).toEqual(["camera path play", "export step 2"]);
      expect(receivedOnConnection[0]?.line).toBe("camera path play");
      expect(receivedOnConnection[1]?.line).toBe("export step 2");
      expect(receivedOnConnection[0]?.connection).not.toBe(receivedOnConnection[1]?.connection);
      await expect(client.command("bogus", 10)).rejects.toThrow(/bogus.*nope/);
      expect(connectionCount).toBe(3);
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("command timeout rejects", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-sock-"));
    const socketPath = path.join(dir, "c.sock");
    const server: Server = createServer((socket) => {
      socket.on("data", () => {
        // never reply
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = await cp.UnixSocketControlClient.connect(socketPath, 5000);
    try {
      await expect(client.command("never answered", 0.05)).rejects.toThrow(
        /timed out after 50ms waiting for native control reply to 'never answered'/,
      );
      await expect(client.command("never answered", 0.05)).rejects.toThrow(/stage: 'never answered'/);
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("newline-less JSON reply on a kept-open socket resolves without waiting for the timeout", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-sock-"));
    const socketPath = path.join(dir, "c.sock");
    const server: Server = createServer((socket) => {
      socket.setEncoding("utf-8");
      let buffer = "";
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        if (!buffer.includes("\n")) return;
        const line = buffer.split("\n")[0] ?? "";
        buffer = "";
        if (line === "status") {
          // No trailing newline, socket stays open.
          socket.write(JSON.stringify({ ok: true, position_ms: 36485 }));
        } else if (line === "chunked") {
          socket.write('{"ok":true,"part":');
          setTimeout(() => socket.write("1}"), 30);
        } else if (line === "plain") {
          socket.write("plain reply");
        } else {
          socket.write(`${JSON.stringify({ ok: true })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = await cp.UnixSocketControlClient.connect(socketPath, 5000);
    try {
      // Generous timeout: resolution must come from framing, not timeout.
      await expect(client.command("status", 5)).resolves.toEqual({ ok: true, position_ms: 36485 });
      await expect(client.command("chunked", 5)).resolves.toEqual({ ok: true, part: 1 });
      await expect(client.command("plain", 5)).resolves.toBe("plain reply");
      // Normal newline framing is unchanged.
      await expect(client.command("normal", 5)).resolves.toEqual({ ok: true });
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ffmpeg invocation (fake runner)", () => {
  test("buildFfmpegEncodeArgs is libx264/yuv420p with configurable CRF", () => {
    expect(
      cp.buildFfmpegEncodeArgs({ ffmpegPath: "ffmpeg", fps: 8, pattern: "/seq/frame-%06d.png", crf: 21, outPath: "/out/cinematic.mp4" }),
    ).toEqual([
      "ffmpeg", "-y", "-framerate", "8", "-i", "/seq/frame-%06d.png",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "21", "-r", "8", "/out/cinematic.mp4",
    ]);
  });

  test("ensureFfmpeg fails clearly when ffmpeg is absent", async () => {
    const missingRunner: cp.CommandRunnerFn = async () => {
      const error = new Error("spawn ffmpeg ENOENT") as Error & { code?: string };
      error.code = "ENOENT";
      throw error;
    };
    await expect(cp.ensureFfmpeg(missingRunner, "ffmpeg")).rejects.toThrow(/ffmpeg not found/);
    const failingRunner: cp.CommandRunnerFn = async () => ({ code: 1, stdout: "", stderr: "nope" });
    await expect(cp.ensureFfmpeg(failingRunner, "ffmpeg")).rejects.toThrow(/exited with code 1/);
  });

  test("encodeVideoWithFfmpeg surfaces nonzero exits", async () => {
    const okRunner: cp.CommandRunnerFn = async (cmd) => {
      expect(cmd[0]).toBe("ffmpeg");
      return { code: 0, stdout: "", stderr: "" };
    };
    const argv = await cp.encodeVideoWithFfmpeg(okRunner, {
      ffmpegPath: "ffmpeg", fps: 8, pattern: "/s/frame-%06d.png", crf: 18, outPath: "/o/cinematic.mp4",
    });
    expect(argv).toContain("libx264");
    const badRunner: cp.CommandRunnerFn = async () => ({ code: 2, stdout: "", stderr: "encode blew up" });
    await expect(
      cp.encodeVideoWithFfmpeg(badRunner, { ffmpegPath: "ffmpeg", fps: 8, pattern: "/s/frame-%06d.png", crf: 18, outPath: "/o/cinematic.mp4" }),
    ).rejects.toThrow(/exited with code 2.*encode blew up/s);
  });
});

describe("native client launch command", () => {
  test("preserves caller HOME (X authority), passes --home, isolates via HORIZON_HOME/XDG", () => {
    const launch = cp.buildNativeClientCommand({
      binary: "/bin/horizon-client",
      gameDir: "/scratch/game",
      homeDir: "/scratch/home",
      resourcesDir: "/res/26.3",
      socketPath: "/scratch/control.sock",
      extraArgs: ["--extra", "1"],
      baseEnv: { PATH: "/usr/bin", SECRET_TOKEN: "x", HOME: "/real/caller-home" },
    });
    expect(launch.cmd).toEqual([
      "/bin/horizon-client", "--offscreen", "--game-dir", "/scratch/game",
      "--home", "/scratch/home",
      "--resources", "/res/26.3", "--control-socket", "/scratch/control.sock", "--extra", "1",
    ]);
    expect(launch.cmd).not.toContain("--dir");
    expect(launch.cmd).not.toContain("--server");
    expect(launch.cwd).toBe("/scratch/game");
    // HOME must NOT be overwritten with the scratch dir (breaks X/EGL auth).
    expect(launch.env["HOME"]).toBe("/real/caller-home");
    expect(launch.env["HORIZON_HOME"]).toBe("/scratch/home");
    expect(launch.env["HORIZON_NO_AUDIO"]).toBe("1");
    expect(launch.env["HORIZON_LAUNCHER_NO_SELF_UPDATE"]).toBe("1");
    expect(launch.env["XDG_CONFIG_HOME"]).toBe("/scratch/xdg-config");
    expect(launch.env["XDG_DATA_HOME"]).toBe("/scratch/xdg-data");
    expect(launch.env["XDG_CACHE_HOME"]).toBe("/scratch/xdg-cache");
    expect(launch.env["PATH"]).toBe("/usr/bin");
  });

  test("HOME is not invented when the caller env has none", () => {
    const launch = cp.buildNativeClientCommand({
      binary: "/bin/horizon-client",
      gameDir: "/scratch/game",
      homeDir: "/scratch/home",
      resourcesDir: "/res/26.3",
      socketPath: "/scratch/control.sock",
      baseEnv: { PATH: "/usr/bin" },
    });
    expect(launch.env["HOME"]).toBeUndefined();
    expect(launch.env["HORIZON_HOME"]).toBe("/scratch/home");
    expect(launch.cmd).toContain("--home");
  });

  test("native recording launch joins the server with render distance and size", () => {
    const launch = cp.buildNativeClientCommand({
      binary: "/bin/horizon-client",
      gameDir: "/scratch/game",
      homeDir: "/scratch/home",
      resourcesDir: "/res/26.3",
      socketPath: "/scratch/control.sock",
      server: "HOST:25565",
      name: "CameraBot",
      renderDistance: 6,
      width: 640,
      height: 360,
      baseEnv: { HOME: "/real/caller-home" },
    });
    expect(launch.cmd).toEqual([
      "/bin/horizon-client", "--offscreen", "--game-dir", "/scratch/game",
      "--home", "/scratch/home",
      "--resources", "/res/26.3", "--control-socket", "/scratch/control.sock",
      "--server", "HOST:25565", "--name", "CameraBot",
      "--render-distance", "6", "--width", "640", "--height", "360",
    ]);
    expect(launch.env["HOME"]).toBe("/real/caller-home");
  });
});

describe("native recording path resolution", () => {
  test("relative recording path resolves under the game dir", () => {
    expect(cp.resolveNativeRecordingPath("recordings/name.mcpr", "/scratch/game")).toBe("/scratch/game/recordings/name.mcpr");
    expect(cp.resolveNativeRecordingPath("recordings/sub/a.mcpr", "/scratch/game")).toBe("/scratch/game/recordings/sub/a.mcpr");
  });

  test("absolute recording path is used as-is", () => {
    expect(cp.resolveNativeRecordingPath("/elsewhere/a.mcpr", "/scratch/game")).toBe("/elsewhere/a.mcpr");
  });

  test("path traversal is rejected", () => {
    expect(() => cp.resolveNativeRecordingPath("../evil.mcpr", "/scratch/game")).toThrow(/escapes/);
    expect(() => cp.resolveNativeRecordingPath("recordings/../../evil.mcpr", "/scratch/game")).toThrow(/escapes/);
    expect(() => cp.resolveNativeRecordingPath("..", "/scratch/game")).toThrow(/escapes/);
    expect(() => cp.resolveNativeRecordingPath("", "/scratch/game")).toThrow(/empty/);
  });
});

describe("CLI parsing", () => {
  const FULL = [
    "--server", "HOST:25565",
    "--server-api", "/srv/.horizon/api.json",
    "--web-root", "/web",
    "--resources", "/res.zip",
    "--horizon-client", "/bin/horizon-client",
    "--horizon-resources", "/bin/26.3",
    "--out-dir", "/tmp/cinematic-video",
    "--fps", "8",
    "--width", "640",
    "--height", "360",
  ];

  test("parses the documented command shape", () => {
    const args = cp.parseCinematicVideoArgs(FULL);
    expect(args.server).toBe("HOST:25565");
    expect(args.horizonClient).toBe("/bin/horizon-client");
    expect(args.fps).toBe(8);
    expect(args.width).toBe(640);
    expect(args.height).toBe(360);
    expect(args.name).toBe("CameraBot");
    expect(args.ffmpegPath).toBe("ffmpeg");
    expect(args.skipRecord).toBe(false);
    expect(args.recordOnly).toBe(false);
    expect(path.isAbsolute(args.mcpr)).toBe(true);
    expect(args.mcpr.endsWith("multibiome.mcpr")).toBe(true);
    expect(args.manifest.endsWith("recording-manifest.json")).toBe(true);
    // New defaults: native recorder, render distance 6, small browser viewport.
    expect(args.recorder).toBe("native");
    expect(args.exportCamera).toBe("replay");
    expect(args.exportWarmupMs).toBe(2000);
    expect(args.renderDistance).toBe(6);
    expect(args.browserWidth).toBe(320);
    expect(args.browserHeight).toBe(180);
  });

  test("--skip-record needs no server/web flags; browser --record-only needs no client flags", () => {
    const skipped = cp.parseCinematicVideoArgs(["--skip-record", "--horizon-client", "/b", "--horizon-resources", "/r", "--out-dir", "/tmp/x"]);
    expect(skipped.skipRecord).toBe(true);
    expect(skipped.server).toBe("");
    const recorded = cp.parseCinematicVideoArgs([
      "--recorder", "browser",
      "--record-only", "--server", "h:1", "--server-api", "/a", "--web-root", "/w", "--resources", "/r", "--out-dir", "/tmp/x",
    ]);
    expect(recorded.recordOnly).toBe(true);
    expect(recorded.horizonClient).toBe("");
    expect(recorded.recorder).toBe("browser");
  });

  test("native recording needs client/resources even with --record-only, and no web flags", () => {
    const recorded = cp.parseCinematicVideoArgs([
      "--recorder", "native", "--record-only",
      "--server", "h:1", "--server-api", "/a",
      "--horizon-client", "/b", "--horizon-resources", "/r", "--out-dir", "/tmp/x",
      "--render-distance", "8",
    ]);
    expect(recorded.recorder).toBe("native");
    expect(recorded.webRoot).toBe("");
    expect(recorded.resources).toBe("");
    expect(recorded.renderDistance).toBe(8);
    // Default recorder is native, so omitting --recorder behaves the same.
    expect(() =>
      cp.parseCinematicVideoArgs([
        "--record-only", "--server", "h:1", "--server-api", "/a", "--web-root", "/w", "--resources", "/r", "--out-dir", "/tmp/x",
      ]),
    ).toThrow(/horizon-client/);
    expect(() =>
      cp.parseCinematicVideoArgs([
        "--recorder", "native", "--record-only", "--server", "h:1", "--server-api", "/a", "--horizon-client", "/b", "--out-dir", "/tmp/x",
      ]),
    ).toThrow(/horizon-resources/);
  });

  test("browser recording needs server/web/resources (+ client/resources for export)", () => {
    expect(() =>
      cp.parseCinematicVideoArgs([
        "--recorder", "browser", "--record-only", "--server", "h:1", "--server-api", "/a", "--resources", "/r", "--out-dir", "/tmp/x",
      ]),
    ).toThrow(/web-root/);
    expect(() =>
      cp.parseCinematicVideoArgs([
        "--recorder", "browser", "--record-only", "--server", "h:1", "--server-api", "/a", "--web-root", "/w", "--out-dir", "/tmp/x",
      ]),
    ).toThrow(/resources/);
    // Browser recording followed by export needs the native client too.
    expect(() =>
      cp.parseCinematicVideoArgs([
        "--recorder", "browser", "--server", "h:1", "--server-api", "/a", "--web-root", "/w", "--resources", "/r", "--out-dir", "/tmp/x",
      ]),
    ).toThrow(/horizon-client/);
  });

  test("--skip-record still needs native client/resources for export", () => {
    expect(() => cp.parseCinematicVideoArgs(["--skip-record", "--out-dir", "/tmp/x"])).toThrow(/horizon-client/);
    expect(() => cp.parseCinematicVideoArgs(["--skip-record", "--horizon-client", "/b", "--out-dir", "/tmp/x"])).toThrow(/horizon-resources/);
  });

  test("--export-camera defaults to replay, accepts pose, and rejects invalid values clearly", () => {
    // Compatibility-preserving default: production exports pass
    // `--export-camera pose` explicitly (see docs); the default is
    // not silently flipped to pose.
    expect(cp.DEFAULT_EXPORT_CAMERA).toBe("replay");
    expect(cp.parseCinematicVideoArgs(FULL).exportCamera).toBe("replay");
    expect(cp.parseCinematicVideoArgs([...FULL, "--export-camera", "replay"]).exportCamera).toBe("replay");
    expect(cp.parseCinematicVideoArgs([...FULL, "--export-camera", "pose"]).exportCamera).toBe("pose");
    expect(cp.parseCinematicVideoArgs([...FULL, "--export-camera", "POSE"]).exportCamera).toBe("pose");
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--export-camera", "tape"])).toThrow(/--export-camera must be 'replay' or 'pose'/);
    expect(() => cp.parseExportCameraMode("bogus")).toThrow(/--export-camera/);
    expect(cp.exportCameraModeOf({})).toBe("replay");
    expect(cp.exportCameraModeOf({ exportCamera: "pose" })).toBe("pose");
    expect(cp.CINEMATIC_VIDEO_USAGE).toContain("--export-camera replay|pose");
  });

  test("--export-warmup-ms defaults to 2000, accepts 0..10000, and rejects invalid values clearly", () => {
    expect(cp.DEFAULT_EXPORT_WARMUP_MS).toBe(2000);
    expect(cp.parseCinematicVideoArgs(FULL).exportWarmupMs).toBe(2000);
    // At 12fps the default settle head is 24 frames. (The 19
    // near-black *production* frames observed after a discarded
    // 24-frame warmup head are the village replay-time dark
    // opening — invariant under camera pose, tied to replay
    // movement/lighting, not settle and not a pose inside terrain.
    // A shifted warmup cannot fix it because that movement has not
    // happened yet; production trims it via village trim_start_ms.
    // See the shot fixture.)
    expect(cp.exportWarmupFrameCount(cp.parseCinematicVideoArgs(FULL).exportWarmupMs as number, 12)).toBe(24);
    expect(cp.parseCinematicVideoArgs([...FULL, "--export-warmup-ms", "0"]).exportWarmupMs).toBe(0);
    expect(cp.parseCinematicVideoArgs([...FULL, "--export-warmup-ms", "250"]).exportWarmupMs).toBe(250);
    expect(cp.parseCinematicVideoArgs([...FULL, "--export-warmup-ms", "10000"]).exportWarmupMs).toBe(10000);
    expect(cp.parseCinematicVideoArgs([...FULL, "--export-warmup-ms=500"]).exportWarmupMs).toBe(500);
    expect(cp.parseCinematicVideoArgs([...FULL, "--export-warmup-ms", "1000.0"]).exportWarmupMs).toBe(1000);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--export-warmup-ms", "-1"])).toThrow(
      /--export-warmup-ms must be a nonnegative finite integer <= 10000/,
    );
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--export-warmup-ms", "10001"])).toThrow(
      /--export-warmup-ms must be a nonnegative finite integer <= 10000/,
    );
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--export-warmup-ms", "1.5"])).toThrow(
      /--export-warmup-ms must be a nonnegative finite integer <= 10000/,
    );
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--export-warmup-ms", "abc"])).toThrow(/--export-warmup-ms: invalid float value/);
    expect(cp.CINEMATIC_VIDEO_USAGE).toContain("[--export-warmup-ms N]");
  });

  test("invalid recorder and render-distance values are usage errors", () => {
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--recorder", "tape"])).toThrow(/--recorder/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--render-distance", "1"])).toThrow(/render-distance.*2\.\.32/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--render-distance", "33"])).toThrow(/render-distance.*2\.\.32/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--render-distance", "abc"])).toThrow(/invalid int/);
    expect(cp.parseCinematicVideoArgs([...FULL, "--render-distance", "2"]).renderDistance).toBe(2);
    expect(cp.parseCinematicVideoArgs([...FULL, "--render-distance", "32"]).renderDistance).toBe(32);
  });

  test("browser viewport defaults are decoupled from export size", () => {
    const args = cp.parseCinematicVideoArgs([...FULL, "--width", "1280", "--height", "720"]);
    expect(args.width).toBe(1280);
    expect(args.height).toBe(720);
    expect(args.browserWidth).toBe(320);
    expect(args.browserHeight).toBe(180);
    const custom = cp.parseCinematicVideoArgs([...FULL, "--browser-width", "480", "--browser-height", "270"]);
    expect(custom.browserWidth).toBe(480);
    expect(custom.browserHeight).toBe(270);
    expect(custom.width).toBe(640);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--browser-width", "0"])).toThrow(/browser-width/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--browser-height", "-1"])).toThrow(/browser-height/);
  });

  test("odd or non-positive --width/--height are usage errors before any recording/export work", () => {
    // parseCinematicVideoArgs is the first thing main() runs: a
    // UsageError here exits 2 before run() (mkdir/recording/export/
    // ffmpeg) is ever reached. Odd sizes such as 853x480 would
    // otherwise only fail at the final libx264/yuv420p encode.
    for (const bad of ["853", "641", "1", "0", "-2"]) {
      expect(() => cp.parseCinematicVideoArgs([...FULL, "--width", bad])).toThrow(
        /--width must be a positive even integer.*libx264\/yuv420p/,
      );
      expect(() => cp.parseCinematicVideoArgs([...FULL, "--height", bad])).toThrow(
        /--height must be a positive even integer.*libx264\/yuv420p/,
      );
    }
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--width", "853", "--height", "480"])).toThrow(/--width/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--width", "854", "--height", "481"])).toThrow(/--height/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--width", "640.5"])).toThrow(/invalid int/);
    // Even positive sizes (including the documented 853-adjacent
    // 854x480) are accepted unchanged.
    const even = cp.parseCinematicVideoArgs([...FULL, "--width", "854", "--height", "480"]);
    expect(even.width).toBe(854);
    expect(even.height).toBe(480);
    // The pure helper agrees and is what run() applies to the
    // resolved size (CLI args or shot-config defaults alike).
    expect(cp.validateExportDimension("--width", 640)).toBe(640);
    expect(cp.validateExportDimensions(854, 480)).toEqual({ width: 854, height: 480 });
    expect(() => cp.validateExportDimension("--width", 853)).toThrow(/--width must be a positive even integer/);
    expect(() => cp.validateExportDimension("--height", 0)).toThrow(/--height must be a positive even integer/);
    expect(() => cp.validateExportDimensions(640, 361)).toThrow(/--height/);
    // Minimal adjacent fps/crf validation on the CLI surface.
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--fps", "0"])).toThrow(/--fps must be a positive integer/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--fps", "-8"])).toThrow(/--fps must be a positive integer/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--crf", "-1"])).toThrow(/--crf must be an integer in 0\.\.51/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--crf", "52"])).toThrow(/--crf must be an integer in 0\.\.51/);
    expect(cp.parseCinematicVideoArgs([...FULL, "--fps", "12", "--crf", "51"]).crf).toBe(51);
    expect(cp.parseCinematicVideoArgs([...FULL, "--crf", "0"]).crf).toBe(0);
  });

  test("missing required flags and unknown options are usage errors", () => {
    expect(() => cp.parseCinematicVideoArgs(["--server", "h:1"])).toThrow(/required/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--bogus", "1"])).toThrow(/--bogus/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "positional"])).toThrow(/unrecognized/);
    expect(() => cp.parseCinematicVideoArgs(["--skip-record", "--record-only"])).toThrow(/cannot be combined/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--fps", "abc"])).toThrow(/invalid int/);
  });

  test("--horizon-args splits into extra launch flags", () => {
    const args = cp.parseCinematicVideoArgs([...FULL, "--horizon-args", "--foo 1 --bar"]);
    expect(args.horizonArgs).toEqual(["--foo", "1", "--bar"]);
  });
});

describe("replay world readiness (native status)", () => {
  test("ready requires player, chunks > 0, and idle loading/upload fields", () => {
    expect(cp.replayWorldIsReady({ player: "CameraBot", chunks: 42, terrain_loading: false, pending_uploads: 0 })).toBe(true);
    expect(cp.replayWorldIsReady({ player: { name: "CameraBot" }, chunks: 1, terrain_loading: false, pending_uploads: 0 })).toBe(true);
    expect(cp.replayWorldIsReady({ player: "CameraBot", chunks: "7" })).toBe(true);
    expect(cp.replayWorldIsReady(JSON.stringify(WORLD_READY))).toBe(true);
    expect(cp.replayWorldIsReady({ reply: WORLD_READY })).toBe(true);
  });

  test("not ready when player missing, no chunks, still loading, or uploads pending", () => {
    expect(cp.replayWorldIsReady({ chunks: 42, terrain_loading: false, pending_uploads: 0 })).toBe(false);
    expect(cp.replayWorldIsReady({ player: null, chunks: 42, terrain_loading: false, pending_uploads: 0 })).toBe(false);
    expect(cp.replayWorldIsReady({ player: false, chunks: 42 })).toBe(false);
    expect(cp.replayWorldIsReady({ player: "CameraBot", chunks: 0, terrain_loading: false, pending_uploads: 0 })).toBe(false);
    expect(cp.replayWorldIsReady({ player: "CameraBot", terrain_loading: false, pending_uploads: 0 })).toBe(false);
    expect(cp.replayWorldIsReady({ player: "CameraBot", chunks: 42, terrain_loading: true, pending_uploads: 0 })).toBe(false);
    expect(cp.replayWorldIsReady({ player: "CameraBot", chunks: 42, terrain_loading: false, pending_uploads: 3 })).toBe(false);
    expect(cp.replayWorldIsReady("garbage")).toBe(false);
    expect(cp.replayWorldIsReady(null)).toBe(false);
  });

  test("ignoreTerrainBusy / requireTerrainIdle:false skip terrain fields in the pure helper; default stays strict", () => {
    const busy = { player: "CameraBot", chunks: 213, terrain_loading: true, pending_uploads: 3 };
    // Default strict (existing behavior preserved).
    expect(cp.replayWorldIsReady(busy)).toBe(false);
    expect(cp.replayWorldIsReady(busy, { requireTerrainIdle: true })).toBe(false);
    expect(cp.replayWorldIsReady(busy, { ignoreTerrainBusy: false })).toBe(false);
    // Explicit opt-ins skip both terrain fields.
    expect(cp.replayWorldIsReady(busy, { ignoreTerrainBusy: true })).toBe(true);
    expect(cp.replayWorldIsReady(busy, { requireTerrainIdle: false })).toBe(true);
    expect(cp.resolveIgnoreTerrainBusy({})).toBe(false);
    expect(cp.resolveIgnoreTerrainBusy({ ignoreTerrainBusy: true })).toBe(true);
    expect(cp.resolveIgnoreTerrainBusy({ requireTerrainIdle: false })).toBe(true);
    expect(cp.resolveIgnoreTerrainBusy({ requireTerrainIdle: true })).toBe(false);
    // Player/chunks/position still gate when terrain is ignored.
    expect(cp.replayWorldIsReady({ ...busy, chunks: 0 }, { ignoreTerrainBusy: true })).toBe(false);
    expect(cp.replayWorldIsReady({ chunks: 213, terrain_loading: true }, { ignoreTerrainBusy: true })).toBe(false);
    const at = (position: number[]) => ({
      player: { name: "CameraBot", position },
      chunks: 213,
      terrain_loading: true,
      pending_uploads: 3,
    });
    expect(
      cp.replayWorldIsReady(at([10, 68, 0]), {
        expectedPlayerPosition: [10, 95, 0],
        ignoreTerrainBusy: true,
        verticalTolerance: cp.EXPORT_REPLAY_VERTICAL_TOLERANCE,
      }),
    ).toBe(true);
    expect(
      cp.replayWorldIsReady(at([100, 68, 0]), {
        expectedPlayerPosition: [10, 95, 0],
        ignoreTerrainBusy: true,
        verticalTolerance: cp.EXPORT_REPLAY_VERTICAL_TOLERANCE,
      }),
    ).toBe(false);
  });

  test("extractPlayerPosition reads status.player.position shapes", () => {
    expect(cp.extractPlayerPosition({ player: { position: [1, 2, 3] } })).toEqual([1, 2, 3]);
    expect(cp.extractPlayerPosition({ player: { name: "CameraBot", position: { x: 4, y: 5, z: 6 } } }, "CameraBot")).toEqual([4, 5, 6]);
    expect(
      cp.extractPlayerPosition({ players: [{ name: "Other", position: [9, 9, 9] }, { name: "CameraBot", pos: [7, 8, 9] }] }, "CameraBot"),
    ).toEqual([7, 8, 9]);
    expect(cp.extractPlayerPosition({ position: [10, 11, 12] })).toEqual([10, 11, 12]);
    expect(cp.extractPlayerPosition({ player: "CameraBot", chunks: 3 })).toBeNull();
    expect(cp.extractPlayerPosition("garbage")).toBeNull();
  });

  test("scene-aware ready requires the player position near the expected vantage", () => {
    const readyAt = (position: number[]) => ({ player: { name: "CameraBot", position }, chunks: 42, terrain_loading: false, pending_uploads: 0 });
    const expected = [10, 80, 0];
    // Close, boundary (3-4-5 horizontal, exactly 8 vertical), object shape.
    expect(cp.replayWorldIsReady(readyAt([11, 82, 1]), expected)).toBe(true);
    expect(cp.replayWorldIsReady(readyAt([13, 88, 4]), expected)).toBe(true);
    expect(cp.replayWorldIsReady({ player: { position: { x: 10, y: 80, z: 0 } }, chunks: 1 }, { expectedPlayerPosition: expected })).toBe(true);
    // Too far horizontally, too far vertically, missing position, stale scene.
    expect(cp.replayWorldIsReady(readyAt([16, 80, 0]), expected)).toBe(false);
    expect(cp.replayWorldIsReady(readyAt([10, 89, 0]), expected)).toBe(false);
    expect(cp.replayWorldIsReady({ player: "CameraBot", chunks: 42, terrain_loading: false, pending_uploads: 0 }, expected)).toBe(false);
    expect(cp.replayWorldIsReady(readyAt([1000, 70, 1000]), expected)).toBe(false);
    // Without an expected position the base check is unchanged.
    expect(cp.replayWorldIsReady(readyAt([1000, 70, 1000]))).toBe(true);
    expect(cp.playerPositionIsClose([13, 88, 4], expected)).toBe(true);
    expect(cp.playerPositionIsClose([13, 89, 4], expected)).toBe(false);
    expect(cp.playerPositionIsClose(null, expected)).toBe(false);
  });

  test("pure helpers stay strict by default; the export tolerance ignores huge Y but not horizontal", () => {
    const readyAt = (position: number[]) => ({ player: { name: "CameraBot", position }, chunks: 42, terrain_loading: false, pending_uploads: 0 });
    // Evidence shape: same x/z, body fallen from y=95 to y=68.
    const expected = [10, 95, 0];
    const fallen = readyAt([10, 68, 0]);
    const hugeFall = readyAt([10, -1000, 0]);
    expect(cp.EXPORT_REPLAY_VERTICAL_TOLERANCE).toBe(Number.POSITIVE_INFINITY);
    expect(cp.REPLAY_EXPORT_VERTICAL_TOLERANCE).toBe(cp.EXPORT_REPLAY_VERTICAL_TOLERANCE);
    // Strict pure-helper default (8 vertical) is unchanged.
    expect(cp.replayWorldIsReady(fallen, expected)).toBe(false);
    expect(cp.playerPositionIsClose([10, 68, 0], expected)).toBe(false);
    expect(cp.replayWorldIsReady(fallen, { expectedPlayerPosition: expected, verticalTolerance: 8 })).toBe(false);
    // Explicit unbounded vertical tolerance: x/z matches, huge dy passes.
    expect(cp.replayWorldIsReady(fallen, { expectedPlayerPosition: expected, verticalTolerance: cp.EXPORT_REPLAY_VERTICAL_TOLERANCE })).toBe(true);
    expect(cp.replayWorldIsReady(hugeFall, { expectedPlayerPosition: expected, verticalTolerance: cp.EXPORT_REPLAY_VERTICAL_TOLERANCE })).toBe(true);
    expect(cp.playerPositionIsClose([10, -1000, 0], expected, { vertical: cp.EXPORT_REPLAY_VERTICAL_TOLERANCE })).toBe(true);
    // Horizontal mismatch still fails even with unbounded vertical tolerance.
    expect(cp.replayWorldIsReady(readyAt([100, 68, 0]), { expectedPlayerPosition: expected, verticalTolerance: cp.EXPORT_REPLAY_VERTICAL_TOLERANCE })).toBe(
      false,
    );
    expect(cp.playerPositionIsClose([100, 68, 0], expected, { vertical: cp.EXPORT_REPLAY_VERTICAL_TOLERANCE })).toBe(false);
  });
});

describe("proof-frame visual validation", () => {
  const nearBlack = { mean_brightness: 4, stddev: 30, classification: "near_black" };
  const flat = { mean_brightness: 120, stddev: 1, classification: "low_variance" };
  const healthy = { mean_brightness: 120, stddev: 40, classification: "ok" };
  // Merely dark (mean 18 > near-black threshold 10) but varied (stddev 25).
  const darkButVaried = { mean_brightness: 18, stddev: 25 };

  test("per-frame suspicion from independent metric values", () => {
    expect(cp.isSuspiciousProofFrame(nearBlack)).toBe(true);
    expect(cp.isSuspiciousProofFrame({ mean_brightness: 2, stddev: 1 })).toBe(true);
    expect(cp.isSuspiciousProofFrame({ mean: 2, stddev: 10 })).toBe(true);
    expect(cp.isSuspiciousProofFrame(flat)).toBe(true);
    expect(cp.isSuspiciousProofFrame("flat")).toBe(true);
    expect(cp.isSuspiciousProofFrame("near_black_low_variance")).toBe(true);
    expect(cp.isSuspiciousProofFrame(healthy)).toBe(false);
    expect(cp.isSuspiciousProofFrame(darkButVaried)).toBe(false);
    expect(cp.isSuspiciousProofFrame({ classification: "unknown" })).toBe(false);
    expect(cp.isSuspiciousProofFrame({ mean_brightness: null, stddev: null, classification: "suspicious_small_file" })).toBe(false);
    expect(cp.isSuspiciousProofFrame(null)).toBe(false);
  });

  test("segment fails when every sampled frame is suspicious (existing all-suspicious check)", () => {
    expect(cp.evaluateProofFrames([nearBlack, nearBlack, nearBlack])).toMatchObject({
      failed: true,
      all_suspicious: true,
      first_suspicious: true,
      suspicious_count: 3,
      sampled_count: 3,
    });
    expect(cp.evaluateProofFrames([flat, flat, flat]).failed).toBe(true);
    expect(cp.evaluateProofFrames([nearBlack, flat, nearBlack]).failed).toBe(true);
    expect(cp.evaluateProofFrames([darkButVaried, darkButVaried, darkButVaried]).failed).toBe(false);
    expect(cp.evaluateProofFrames([])).toMatchObject({ failed: false, first_suspicious: false, sampled_count: 0 });
    expect(cp.proofFramesIndicateFailure([nearBlack, nearBlack])).toBe(true);
  });

  test("suspicious first kept frame fails the segment even when middle/last are healthy", () => {
    // Opening frame near-black: previously passed because not every
    // sampled frame was suspicious (the village dark-opening gap).
    expect(cp.evaluateProofFrames([nearBlack, healthy, healthy])).toMatchObject({
      failed: true,
      passed: false,
      first_suspicious: true,
      first_frame_suspicious: true,
      opening_suspicious: true,
      all_suspicious: false,
      suspicious_count: 1,
      sampled_count: 3,
    });
    expect(cp.proofFramesIndicateFailure([nearBlack, healthy, healthy])).toBe(true);
    // Opening frame flat (low variance) fails the same way.
    expect(cp.evaluateProofFrames([flat, healthy, healthy])).toMatchObject({
      failed: true,
      first_suspicious: true,
      all_suspicious: false,
      suspicious_count: 1,
    });
    expect(cp.evaluateProofFrames([flat, flat, healthy]).failed).toBe(true);
    // A labelled/indexed first proof frame is the opening frame.
    expect(
      cp.evaluateProofFrames([
        { ...healthy, label: "middle", index: 1 },
        { ...nearBlack, label: "first", index: 0 },
      ]),
    ).toMatchObject({ failed: true, first_suspicious: true, all_suspicious: false });
  });

  test("healthy first kept frame passes even when a later sampled frame is suspicious", () => {
    expect(cp.evaluateProofFrames([healthy, nearBlack, healthy])).toMatchObject({
      failed: false,
      passed: true,
      first_suspicious: false,
      opening_suspicious: false,
      all_suspicious: false,
      suspicious_count: 1,
    });
    expect(cp.evaluateProofFrames([healthy, flat, healthy]).failed).toBe(false);
    expect(cp.evaluateProofFrames([healthy, healthy, nearBlack]).failed).toBe(false);
    expect(cp.evaluateProofFrames([healthy, healthy, healthy]).failed).toBe(false);
    expect(cp.proofFramesIndicateFailure([healthy, nearBlack])).toBe(false);
  });

  test("all byte-identical healthy frames fail as static even when bright and varied", () => {
    const sameHash = "abc123abc123abc123abc123abc123abc123abc123abc123abc123abc123abcd";
    const identicalHealthy = [
      { ...healthy, hash: sameHash },
      { ...healthy, sha256: sameHash.toUpperCase() },
      { ...healthy, hash: sameHash },
    ];
    expect(cp.evaluateProofFrames(identicalHealthy)).toMatchObject({
      failed: true,
      all_identical: true,
      static: true,
      all_suspicious: false,
      distinct_hashes: 1,
    });
    expect(cp.allProofFramesIdentical(identicalHealthy)).toBe(true);
    expect(cp.proofFramesAreStatic(identicalHealthy)).toBe(true);
    // Differing hashes pass; a single frame cannot be static.
    expect(cp.evaluateProofFrames([{ ...healthy, hash: sameHash }, { ...healthy, hash: "fff" }]).failed).toBe(false);
    expect(cp.evaluateProofFrames([{ ...healthy, hash: sameHash }]).failed).toBe(false);
    expect(cp.evaluateProofFrames([{ ...healthy, hash: sameHash }]).all_identical).toBe(false);
    // Exact raw bytes also count as identity.
    const bytes = new TextEncoder().encode("identical-frame-bytes");
    expect(cp.evaluateProofFrames([{ ...healthy, data: bytes }, { ...healthy, data: new TextEncoder().encode("identical-frame-bytes") }]).failed).toBe(
      true,
    );
    expect(
      cp.evaluateProofFrames([{ ...healthy, data: bytes }, { ...healthy, data: new TextEncoder().encode("different-frame-bytes!") }]).failed,
    ).toBe(false);
    // No hash/content identity: repeated healthy metrics alone stay healthy.
    expect(cp.evaluateProofFrames([healthy, healthy, healthy]).failed).toBe(false);
  });

  test("selectProofFrames picks first/middle/last without duplicates", () => {
    expect(cp.selectProofFrames(["a", "b", "c", "d", "e"])).toEqual([
      { path: "a", label: "first", index: 0 },
      { path: "c", label: "middle", index: 2 },
      { path: "e", label: "last", index: 4 },
    ]);
    expect(cp.selectProofFrames(["only"])).toEqual([{ path: "only", label: "first", index: 0 }]);
    expect(cp.selectProofFrames(["a", "b"]).map((pick) => pick.label)).toEqual(["first", "last"]);
    expect(cp.selectProofFrames([])).toEqual([]);
  });

  test("analyzeProofFrames records metrics/classification via the screenshot decoder", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-proof-"));
    try {
      const missing = path.join(dir, "missing.png");
      const analyses = cp.analyzeProofFrames([missing]);
      expect(analyses).toHaveLength(1);
      expect(analyses[0]).toMatchObject({ path: missing, label: "first", index: 0, mean_brightness: null, stddev: null });
      expect(analyses[0]?.classification).toBe("suspicious_small_file");
      expect(analyses[0]?.suspicious).toBe(false);
      expect(analyses[0]?.hash).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("analyzeProofFrames hashes exact file bytes and identical files evaluate as static", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-proof-static-"));
    try {
      const a = path.join(dir, "a.png");
      const b = path.join(dir, "b.png");
      const c = path.join(dir, "c.png");
      writeFileSync(a, "x".repeat(5000));
      writeFileSync(b, "x".repeat(5000));
      writeFileSync(c, "y".repeat(5000));
      const analyses = cp.analyzeProofFrames([a, b, c]);
      expect(analyses).toHaveLength(3);
      expect(analyses[0]?.hash).toBeTruthy();
      expect(analyses[0]?.hash).toBe(analyses[1]?.hash);
      expect(analyses[0]?.hash).not.toBe(analyses[2]?.hash);
      expect(cp.evaluateProofFrames(analyses.slice(0, 2))).toMatchObject({ failed: true, all_identical: true });
      expect(cp.evaluateProofFrames(analyses).failed).toBe(false);
      expect(analyses[0]?.hash).toBe(cp.hashFrameBytes(new TextEncoder().encode("x".repeat(5000))));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scene entity evidence (mobs 100000)", () => {
  const scene = {
    id: "village_plains",
    center: [0, 70, 0],
    expected_kinds: ["villager", "cow", "pig"],
  } as unknown as Scene;

  test("present kinds near center are recorded; missing kinds warn without failing", () => {
    const payload = {
      near: [
        { id: 1, kind: "minecraft:villager", pos: [1, 70, 1] },
        { id: 2, kind: "cow", pos: [3, 70, 0] },
        { id: 3, kind: "pig", pos: [100, 70, 0] },
        { id: 4, kind: "zombie", pos: [1, 70, 1] },
      ],
    };
    const evidence = cp.evaluateSceneEntityEvidence(payload, scene);
    expect(evidence.present_kinds).toEqual(["cow", "villager"]);
    expect(evidence.missing_kinds).toEqual(["pig"]);
    expect(evidence.count_by_kind).toEqual({ villager: 1, cow: 1 });
    expect(evidence.failed).toBe(false);
    expect(evidence.warnings).toHaveLength(1);
    expect(evidence.warnings[0]).toContain("pig");
  });

  test("no expected kinds visible fails (the missed-AddEntity failure mode)", () => {
    const payload = { near: [{ id: 4, kind: "zombie", pos: [1, 70, 1] }] };
    const evidence = cp.evaluateSceneEntityEvidence(payload, scene);
    expect(evidence.present_kinds).toEqual([]);
    expect(evidence.missing_kinds).toEqual(["villager", "cow", "pig"]);
    expect(evidence.failed).toBe(true);
    expect(cp.evaluateSceneEntityEvidence({ near: [] }, scene).failed).toBe(true);
    expect(cp.evaluateSceneEntityEvidence([], scene).failed).toBe(true);
  });

  test("JSON-string payloads and a bare kinds/center call also work", () => {
    const payload = JSON.stringify([{ id: 1, kind: "cow", pos: [0, 70, 2] }]);
    const evidence = cp.evaluateSceneEntityEvidence(payload, ["cow"], [0, 70, 0]);
    expect(evidence.present_kinds).toEqual(["cow"]);
    expect(evidence.failed).toBe(false);
  });
});

describe("mcpr path whitespace rejection for studio replay open", () => {
  test("paths without whitespace pass through unchanged", () => {
    expect(cp.assertMcprPathHasNoWhitespace("/tmp/cinematic-video/multibiome.mcpr")).toBe("/tmp/cinematic-video/multibiome.mcpr");
  });

  test("space/tab paths are rejected with a clear error, never quoted", () => {
    expect(() => cp.assertMcprPathHasNoWhitespace("/tmp/with space/a.mcpr")).toThrow(/whitespace.*studio replay open/);
    expect(() => cp.assertMcprPathHasNoWhitespace("/tmp/with\ttab/a.mcpr")).toThrow(/whitespace/);
    expect(() => cp.assertMcprPathHasNoWhitespace("/tmp/with space/a.mcpr")).toThrow(HarnessError);
  });

  test("CLI parsing rejects a whitespace --mcpr path", () => {
    expect(() =>
      cp.parseCinematicVideoArgs(["--skip-record", "--horizon-client", "/b", "--horizon-resources", "/r", "--mcpr", "/tmp/a b.mcpr"]),
    ).toThrow(/whitespace/);
  });
});

describe("native recording scene sequencing (fake clients)", () => {
  const scene = {
    id: "village_plains",
    label: "Village / plains",
    center: [0, 70, 0],
    vantage: [10, 80, 0, 90, 10],
    expected_kinds: ["cow"],
    summons: [{ kind: "cow", offset: [1, 0, 0] }],
    path: [[0, 0, 0, 0, 0]],
    chunk_area_radius: 3,
  } as unknown as Scene;

  function nativeArgs(): cp.CinematicVideoArgs {
    return cp.parseCinematicVideoArgs([
      "--recorder", "native",
      "--server", "h:25565", "--server-api", "/a/api.json",
      "--horizon-client", "/b/horizon-client", "--horizon-resources", "/b/26.3",
      "--out-dir", "/tmp/x", "--name", "CameraBot",
    ]);
  }

  test("adaptNativeControl delegates command/close to the native client", async () => {
    const client = new FakeNativeControl(async (line) => ({ line }));
    const adapted = cp.adaptNativeControl(client);
    await expect(adapted.control("status", 5)).resolves.toEqual({ line: "status" });
    adapted.close();
    expect(client.lines).toEqual(["status"]);
  });

  test("waitForNativeWorldReady polls status until player/chunks ready", async () => {
    const clock = fakeClock();
    let calls = 0;
    const client = new FakeNativeControl(async (line) => {
      expect(line).toBe("status");
      calls += 1;
      return calls < 3 ? { player: null, chunks: 0, terrain_loading: true, pending_uploads: 1 } : WORLD_READY;
    });
    const reply = await cp.waitForNativeWorldReady(client, { timeoutMs: 5000, pollMs: 100, sleepFn: clock.sleepFn, nowFn: clock.nowFn });
    expect(reply).toEqual(WORLD_READY);
    expect(calls).toBe(3);
  });

  test("waitForNativeWorldReady honors consecutive-ready + minimum elapsed (stale-ready guard)", async () => {
    const clock = fakeClock();
    let calls = 0;
    const client = new FakeNativeControl(async () => {
      calls += 1;
      return WORLD_READY;
    });
    await cp.waitForNativeWorldReady(client, {
      timeoutMs: 5000,
      pollMs: 100,
      minWaitMs: 250,
      minConsecutiveReady: 2,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });
    // Ready immediately, but the wait must still poll again and let the
    // minimum elapsed time pass before trusting the ready answer.
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(clock.nowFn()).toBeGreaterThanOrEqual(250);
  });

  test("recordScenes stages, checks mobs evidence, captures elapsed, and cleans up per scene", async () => {
    const clock = fakeClock();
    const events: string[] = [];
    let statusCalls = 0;
    let worldCalls = 0;
    const nativeClient = new FakeNativeControl(async (line) => {
      events.push(`control:${line}`);
      if (line === "status") {
        worldCalls += 1;
        return worldCalls < 2 ? { player: "CameraBot", chunks: 0, terrain_loading: true, pending_uploads: 0 } : WORLD_READY;
      }
      if (line === "mobs 100000") {
        return { near: [{ id: 1, kind: "cow", pos: [1, 70, 0] }] };
      }
      if (line === "studio record status") {
        statusCalls += 1;
        return { elapsed_ms: statusCalls === 1 ? 1000 : 6000 };
      }
      return { ok: true };
    });
    const control = cp.adaptNativeControl(nativeClient);
    const shot = baseShot({ scene_id: "village_plains", record_seconds: 5, tick_rate: 80 });
    const result = await cp.recordScenes(nativeArgs(), [scene], new Map([["village_plains", shot]]), 8, {
      control,
      waitSceneReady: async (readyScene, sceneLog) => {
        events.push(`wait:${readyScene.id}`);
        await cp.waitForNativeWorldReady(nativeClient, {
          timeoutMs: 5000,
          pollMs: 100,
          sleepFn: clock.sleepFn,
          nowFn: clock.nowFn,
        });
        sceneLog["loaded"] = { passed: true };
      },
      adminChecked: async (line) => {
        events.push(`admin:${line}`);
      },
      modChecked: async (_method, reqPath, body, label) => {
        events.push(`mod:${label}:${reqPath}:${JSON.stringify(body)}`);
        return { ok: true };
      },
      modSoft: async (_method, reqPath, _body, _sink, label) => {
        events.push(`soft:${label}:${reqPath}`);
        return { ok: true };
      },
      stageEntities: async (stageScene, log) => {
        events.push(`stage:${stageScene.id}`);
        log.push({ kind: "cow", success: true });
        return true;
      },
      killTagged: async () => {
        events.push("kill");
        return { http_status: 200, success: true };
      },
      recordStartedAt: clock.nowFn(),
      nowFn: clock.nowFn,
      sleepFn: async (ms: number) => {
        events.push(`sleep:${ms}`);
        await clock.sleepFn(ms);
      },
    });

    expect(result.segments).toHaveLength(1);
    expect(result.segments[0]).toMatchObject({
      scene_id: "village_plains",
      start_ms: 1000,
      end_ms: 6000,
      duration_ms: 5000,
      record_seconds: 5,
      tick_rate: 80,
      staging_all_succeeded: true,
      start_elapsed_source: "studio_record_status",
      end_elapsed_source: "studio_record_status",
    });
    expect(result.segments[0]?.entity_evidence?.present_kinds).toEqual(["cow"]);
    // Baked camera path: 5s wall at tick rate 80 -> 20000ms sent, 21 points.
    // The sent duration/points are unchanged by the pre-roll, but the
    // manifest start_pose is the pose at the pre-roll time (200ms
    // into the orbit), not the t=0 first point.
    const poseAtPreroll = cp.orbitPoseAtTimeMs(shot, CENTER, cp.CAMERA_PATH_PREROLL_MS);
    expect(result.segments[0]?.camera_path).toEqual({
      wall_duration_ms: 5000,
      server_duration_ms: 20000,
      tick_rate: 80,
      sample_interval_ms: 250,
      point_count: 21,
      preroll_ms: cp.CAMERA_PATH_PREROLL_MS,
      // Body/feet start pose: eye Y minus PLAYER_EYE_HEIGHT (1.62).
      start_pose: [poseAtPreroll.x, poseAtPreroll.y - cp.PLAYER_EYE_HEIGHT, poseAtPreroll.z, poseAtPreroll.yaw, poseAtPreroll.pitch],
      player_eye_height: cp.PLAYER_EYE_HEIGHT,
    });
    expect(result.segments[0]?.camera_path?.start_pose).not.toEqual([10, 78.38, 0, 90, 45]);
    expect(result.sceneLogs[0]?.["loaded"]).toEqual({ passed: true });
    expect(result.cleanupErrors).toEqual([]);

    const indexOf = (needle: string) => events.indexOf(needle);
    expect(indexOf("admin:weather clear 1000000")).toBe(0);
    expect(indexOf("admin:time set day")).toBe(1);
    expect(events.some((e) => e.startsWith("mod:tick-rate:/v1/tick-rate:{\"rate\":80}"))).toBe(true);
    expect(events.some((e) => e.startsWith("mod:camera/teleport:/v1/camera/teleport:"))).toBe(true);
    expect(events.some((e) => e.includes("\"player\":\"CameraBot\""))).toBe(true);
    // Readiness (native status polls) happens before staging/mobs; mobs
    // evidence is captured before the segment start elapsed.
    expect(indexOf("wait:village_plains")).toBeGreaterThan(indexOf("admin:time set day"));
    expect(indexOf("wait:village_plains")).toBeLessThan(indexOf("stage:village_plains"));
    expect(indexOf("stage:village_plains")).toBeLessThan(indexOf("control:mobs 100000"));
    expect(indexOf("control:mobs 100000")).toBeLessThan(indexOf("control:studio record status"));
    expect(indexOf("control:studio record status")).toBeLessThan(indexOf("kill"));
    // Baked path: started, then the pre-roll sleep, then the segment-start
    // elapsed capture, then the shortened hold (shot minus pre-roll),
    // then the segment-end capture, then stop (before cleanup).
    const pathPrefix = "mod:camera/path:/v1/camera/path:";
    const pathEvent = events.find((e) => e.startsWith(pathPrefix));
    expect(pathEvent).toBeDefined();
    const pathBody = JSON.parse((pathEvent as string).slice(pathPrefix.length)) as {
      player: string;
      duration_ms: number;
      points: number[][];
    };
    expect(pathBody.player).toBe("CameraBot");
    expect(pathBody.duration_ms).toBe(20000); // 5000ms wall * tick_rate 80 / 20
    expect(pathBody.points).toHaveLength(21);
    // Sent points still start at t=0 (as body/feet: eye Y 80 - 1.62):
    // only the segment-start capture is delayed by the pre-roll.
    expect(pathBody.points[0]).toEqual([10, 78.38, 0, 90, 45]);
    expect(pathBody.points[20]).toEqual([0, 78.38, 10, 180, 45]);
    for (const point of pathBody.points) {
      expect(point).toHaveLength(5);
      expect(point[4]).toBeGreaterThanOrEqual(-90);
      expect(point[4]).toBeLessThanOrEqual(90);
    }
    const pathIndex = events.indexOf(pathEvent as string);
    const firstStatus = indexOf("control:studio record status");
    const secondStatus = events.indexOf("control:studio record status", firstStatus + 1);
    const stopIndex = indexOf("soft:camera/stop after segment:/v1/camera/stop");
    // Exact pre-roll order: path start -> preroll sleep -> start capture
    // -> shortened hold -> end capture -> stop.
    const prerollSleep = `sleep:${cp.CAMERA_PATH_PREROLL_MS}`;
    const prerollIndex = indexOf(prerollSleep);
    const holdSleep = `sleep:${5000 - cp.CAMERA_PATH_PREROLL_MS}`;
    const holdIndex = indexOf(holdSleep);
    expect(prerollIndex).toBeGreaterThan(pathIndex);
    expect(firstStatus).toBeGreaterThan(prerollIndex);
    expect(holdIndex).toBeGreaterThan(firstStatus);
    expect(secondStatus).toBeGreaterThan(holdIndex);
    expect(stopIndex).toBeGreaterThan(secondStatus);
    // The full shot duration is not slept after the delayed start
    // (that would leave a static tail after the path finished).
    expect(events).not.toContain("sleep:5000");
    expect(pathIndex).toBeGreaterThan(indexOf("control:mobs 100000"));
    expect(pathIndex).toBeLessThan(firstStatus);
    expect(secondStatus).toBeGreaterThan(firstStatus);
    expect(stopIndex).toBeLessThan(indexOf("kill"));
    // Per-scene cleanup: kill, chunk-area off, view-center off, tick-rate reset (80 -> 20).
    expect(events).toContain("kill");
    expect(events.some((e) => e === "soft:chunk-area off after segment:/v1/camera/chunk-area")).toBe(true);
    expect(events.some((e) => e === "soft:view-center off after segment:/v1/camera/view-center")).toBe(true);
    expect(events.some((e) => e === "soft:tick-rate reset after segment:/v1/tick-rate")).toBe(true);
  });

  test("recordScenes fails loudly when no expected entities are visible after staging", async () => {
    const clock = fakeClock();
    const control = cp.adaptNativeControl(
      new FakeNativeControl(async (line) => {
        if (line === "mobs 100000") return { near: [{ id: 9, kind: "zombie", pos: [0, 70, 0] }] };
        return { ok: true };
      }),
    );
    const shot = baseShot({ scene_id: "village_plains", record_seconds: 5, tick_rate: 20 });
    await expect(
      cp.recordScenes(nativeArgs(), [scene], new Map([["village_plains", shot]]), 8, {
        control,
        waitSceneReady: async (_s, log) => {
          log["loaded"] = { passed: true };
        },
        adminChecked: async () => {},
        modChecked: async () => ({}),
        modSoft: async () => ({}),
        stageEntities: async () => true,
        killTagged: async () => ({ http_status: 200, success: true }),
        recordStartedAt: 0,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
      }),
    ).rejects.toThrow(/no expected entity kinds visible/);
  });

  test("recordScenes stops the baked path when the hold fails (error cleanup)", async () => {
    const clock = fakeClock();
    const events: string[] = [];
    const control = cp.adaptNativeControl(
      new FakeNativeControl(async (line) => {
        events.push(`control:${line}`);
        if (line === "mobs 100000") return { near: [{ id: 1, kind: "cow", pos: [1, 70, 0] }] };
        if (line === "studio record status") return { elapsed_ms: 1000 };
        return { ok: true };
      }),
    );
    const shot = baseShot({ scene_id: "village_plains", record_seconds: 5, tick_rate: 20 });
    await expect(
      cp.recordScenes(nativeArgs(), [scene], new Map([["village_plains", shot]]), 8, {
        control,
        waitSceneReady: async (_s, log) => {
          log["loaded"] = { passed: true };
        },
        adminChecked: async (line) => {
          events.push(`admin:${line}`);
        },
        modChecked: async (_method, reqPath, _body, label) => {
          events.push(`mod:${label}:${reqPath}`);
          return { ok: true };
        },
        modSoft: async (_method, reqPath, _body, _sink, label) => {
          events.push(`soft:${label}:${reqPath}`);
          return { ok: true };
        },
        stageEntities: async () => true,
        killTagged: async () => ({ http_status: 200, success: true }),
        recordStartedAt: 0,
        nowFn: clock.nowFn,
        sleepFn: async (ms) => {
          events.push(`sleep:${ms}`);
          // The hold after the segment-start capture is the shot
          // duration minus the pre-roll; failing it exercises the
          // error cleanup after path start + pre-roll + start capture.
          if (ms === 5000 - cp.CAMERA_PATH_PREROLL_MS) throw new Error("hold blew up");
          clock.advance(ms);
        },
      }),
    ).rejects.toThrow(/hold blew up/);
    const pathIndex = events.findIndex((e) => e.startsWith("mod:camera/path:/v1/camera/path"));
    const stopIndex = events.indexOf("soft:camera/stop error cleanup:/v1/camera/stop");
    expect(pathIndex).toBeGreaterThanOrEqual(0);
    expect(events.indexOf(`sleep:${cp.CAMERA_PATH_PREROLL_MS}`)).toBeGreaterThan(pathIndex);
    expect(events.indexOf("control:studio record status")).toBeGreaterThan(events.indexOf(`sleep:${cp.CAMERA_PATH_PREROLL_MS}`));
    expect(stopIndex).toBeGreaterThan(pathIndex);
  });

  test("recordScenes rejects a shot too short for the pre-roll before starting any path", async () => {
    const clock = fakeClock();
    const events: string[] = [];
    const control = cp.adaptNativeControl(
      new FakeNativeControl(async (line) => {
        events.push(`control:${line}`);
        if (line === "mobs 100000") return { near: [{ id: 1, kind: "cow", pos: [1, 70, 0] }] };
        return { ok: true };
      }),
    );
    const shot = baseShot({ scene_id: "village_plains", record_seconds: 0.2, tick_rate: 20 });
    await expect(
      cp.recordScenes(nativeArgs(), [scene], new Map([["village_plains", shot]]), 8, {
        control,
        waitSceneReady: async (_s, log) => {
          log["loaded"] = { passed: true };
        },
        adminChecked: async () => {},
        modChecked: async (_method, reqPath, _body, label) => {
          events.push(`mod:${label}:${reqPath}`);
          return { ok: true };
        },
        modSoft: async () => ({}),
        stageEntities: async () => true,
        killTagged: async () => ({ http_status: 200, success: true }),
        recordStartedAt: 0,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
      }),
    ).rejects.toThrow(/preroll_ms/);
    // Validation fails while building the path metadata: the camera
    // path was never started (and so needs no stop).
    expect(events.some((e) => e.startsWith("mod:camera/path:/v1/camera/path"))).toBe(false);
  });

  test("recordScenes treats a camera/stop failure as a cleanup error, not a recording failure", async () => {
    const clock = fakeClock();
    let statusCalls = 0;
    const control = cp.adaptNativeControl(
      new FakeNativeControl(async (line) => {
        if (line === "mobs 100000") return { near: [{ id: 1, kind: "cow", pos: [1, 70, 0] }] };
        if (line === "studio record status") {
          statusCalls += 1;
          return { elapsed_ms: statusCalls === 1 ? 1000 : 6000 };
        }
        return { ok: true };
      }),
    );
    const shot = baseShot({ scene_id: "village_plains", record_seconds: 5, tick_rate: 20 });
    const result = await cp.recordScenes(nativeArgs(), [scene], new Map([["village_plains", shot]]), 8, {
      control,
      waitSceneReady: async (_s, log) => {
        log["loaded"] = { passed: true };
      },
      adminChecked: async () => {},
      modChecked: async () => ({ ok: true }),
      modSoft: async (_method, reqPath, _body, sink, label) => {
        if (reqPath === "/v1/camera/stop") {
          sink.push(`${label}: HTTP 500: stop broke`);
          return null;
        }
        return { ok: true };
      },
      stageEntities: async () => true,
      killTagged: async () => ({ http_status: 200, success: true }),
      recordStartedAt: clock.nowFn(),
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
    });
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0]?.camera_path?.server_duration_ms).toBe(5000);
    expect(result.segments[0]?.camera_path?.preroll_ms).toBe(cp.CAMERA_PATH_PREROLL_MS);
    expect(result.cleanupErrors).toContain("village_plains: camera/stop after segment: HTTP 500: stop broke");
  });

  test("recordScenes uses time_set and fires sound cues only after startCap, during the hold", async () => {
    const clock = fakeClock();
    const events: string[] = [];
    let statusCalls = 0;
    const control = cp.adaptNativeControl(
      new FakeNativeControl(async (line) => {
        events.push(`control:${line}`);
        if (line === "mobs 100000") return { near: [{ id: 1, kind: "cow", pos: [1, 70, 0] }] };
        if (line === "studio record status") {
          statusCalls += 1;
          return { elapsed_ms: statusCalls === 1 ? 1000 : 6000 };
        }
        return { ok: true };
      }),
    );
    // Deliberately unsorted cues: execution must sort by at_ms.
    const shot = baseShot({
      scene_id: "village_plains",
      record_seconds: 5,
      tick_rate: 20,
      time_set: 6000,
      sound_events: [
        { at_ms: 900, sound: "minecraft:block.bell.use", source: "master", volume: 1, min_volume: 0.7 },
        { at_ms: 0, sound: "minecraft:music.overworld.meadow", source: "music", volume: 1, min_volume: 0.35 },
      ],
    });
    const result = await cp.recordScenes(nativeArgs(), [scene], new Map([["village_plains", shot]]), 8, {
      control,
      waitSceneReady: async (_s, log) => {
        events.push("wait:village_plains");
        log["loaded"] = { passed: true };
      },
      adminChecked: async (line) => {
        events.push(`admin:${line}`);
      },
      modChecked: async (_method, reqPath, _body, label) => {
        events.push(`mod:${label}:${reqPath}`);
        return { ok: true };
      },
      modSoft: async (_method, reqPath, _body, _sink, label) => {
        events.push(`soft:${label}:${reqPath}`);
        return { ok: true };
      },
      stageEntities: async () => true,
      killTagged: async () => ({ http_status: 200, success: true }),
      recordStartedAt: clock.nowFn(),
      nowFn: clock.nowFn,
      sleepFn: async (ms: number) => {
        events.push(`sleep:${ms}`);
        clock.advance(ms);
      },
    });
    expect(result.segments).toHaveLength(1);
    expect(result.sceneLogs[0]?.["time_set"]).toBe(6000);
    expect(result.sceneLogs[0]?.["time_command"]).toBe("time set 6000");
    expect(events).toContain("admin:time set 6000");
    expect(events).not.toContain("admin:time set day");
    const musicCommand = "admin:playsound minecraft:music.overworld.meadow music CameraBot 0 70 0 1 1 0.35";
    const bellCommand = "admin:playsound minecraft:block.bell.use master CameraBot 0 70 0 1 1 0.7";
    const stopCommand = "admin:stopsound CameraBot music";
    expect(events).toContain(musicCommand);
    expect(events).toContain(bellCommand);
    expect(events).toContain(stopCommand);
    const firstStatus = events.indexOf("control:studio record status");
    const secondStatus = events.indexOf("control:studio record status", firstStatus + 1);
    const musicIndex = events.indexOf(musicCommand);
    const bellIndex = events.indexOf(bellCommand);
    const stopIndex = events.indexOf(stopCommand);
    // Both cues and the automatic music stop run after startCap
    // (first status) and before endCap (second status), in at_ms
    // order, using the scene center as pos.
    expect(musicIndex).toBeGreaterThan(firstStatus);
    expect(bellIndex).toBeGreaterThan(musicIndex);
    expect(bellIndex).toBeLessThan(secondStatus);
    expect(stopIndex).toBeGreaterThan(bellIndex);
    expect(stopIndex).toBeLessThan(secondStatus);
    // The hold is chunked: 900ms to the accent, 3650ms more to the
    // stopsound 250ms before the 4800ms hold end, then the remaining
    // 250ms; no single 4800ms hold sleep.
    expect(events.indexOf("sleep:900")).toBeGreaterThan(musicIndex);
    expect(events.indexOf("sleep:900")).toBeLessThan(bellIndex);
    expect(events.indexOf("sleep:3650")).toBeGreaterThan(bellIndex);
    expect(events.indexOf("sleep:3650")).toBeLessThan(stopIndex);
    expect(events.indexOf("sleep:250")).toBeGreaterThan(stopIndex);
    expect(events.indexOf("sleep:250")).toBeLessThan(secondStatus);
    expect(events).not.toContain(`sleep:${5000 - cp.CAMERA_PATH_PREROLL_MS}`);
    // Cue commands/status are recorded in the scene log, including
    // the automatic stopsound entry at 4550ms of the 4800ms hold.
    const cueLog = result.sceneLogs[0]?.["sound_events"] as Array<Record<string, unknown>>;
    expect(cueLog.map((entry) => [entry["at_ms"], entry["status"]])).toEqual([
      [0, "ok"],
      [900, "ok"],
      [4550, "ok"],
    ]);
    expect(cueLog[0]?.["command"]).toBe("playsound minecraft:music.overworld.meadow music CameraBot 0 70 0 1 1 0.35");
    expect(cueLog[1]?.["command"]).toBe("playsound minecraft:block.bell.use master CameraBot 0 70 0 1 1 0.7");
    expect(cueLog[2]?.["command"]).toBe("stopsound CameraBot music");
    expect(result.sceneLogs[0]?.["sound_cues"]).toBe(result.sceneLogs[0]?.["sound_events"]);
  });

  test("recordScenes fails the scene clearly when a sound cue fails (path stopped, cue logged)", async () => {
    const clock = fakeClock();
    const events: string[] = [];
    let capturedLog: Record<string, any> | undefined;
    const control = cp.adaptNativeControl(
      new FakeNativeControl(async (line) => {
        events.push(`control:${line}`);
        if (line === "mobs 100000") return { near: [{ id: 1, kind: "cow", pos: [1, 70, 0] }] };
        if (line === "studio record status") return { elapsed_ms: 1000 };
        return { ok: true };
      }),
    );
    const shot = baseShot({
      scene_id: "village_plains",
      record_seconds: 5,
      tick_rate: 20,
      sound_events: [{ at_ms: 0, sound: "minecraft:block.bell.use", source: "master", volume: 1, min_volume: 0.7 }],
    });
    await expect(
      cp.recordScenes(nativeArgs(), [scene], new Map([["village_plains", shot]]), 8, {
        control,
        waitSceneReady: async (_s, log) => {
          capturedLog = log as Record<string, any>;
          log["loaded"] = { passed: true };
        },
        adminChecked: async (line) => {
          events.push(`admin:${line}`);
          if (line.startsWith("playsound")) throw new Error("admin playsound boom");
        },
        modChecked: async (_method, reqPath, _body, label) => {
          events.push(`mod:${label}:${reqPath}`);
          return { ok: true };
        },
        modSoft: async (_method, reqPath, _body, _sink, label) => {
          events.push(`soft:${label}:${reqPath}`);
          return { ok: true };
        },
        stageEntities: async () => true,
        killTagged: async () => ({ http_status: 200, success: true }),
        recordStartedAt: 0,
        nowFn: clock.nowFn,
        sleepFn: async (ms: number) => {
          events.push(`sleep:${ms}`);
          clock.advance(ms);
        },
      }),
    ).rejects.toThrow(/sound cue failed for scene 'village_plains'.*playsound minecraft:block\.bell\.use.*admin playsound boom/s);
    // The failed cue is logged in the scene log and the started path
    // is stopped by the error cleanup instead of leaking onward.
    const cueLog = capturedLog?.["sound_events"] as Array<Record<string, unknown>>;
    expect(cueLog).toHaveLength(1);
    expect(cueLog[0]?.["status"]).toBe("failed");
    expect(cueLog[0]?.["command"]).toBe("playsound minecraft:block.bell.use master CameraBot 0 70 0 1 1 0.7");
    expect(cueLog[0]?.["error"]).toContain("admin playsound boom");
    expect(events).toContain("soft:camera/stop error cleanup:/v1/camera/stop");
    const cueIndex = events.findIndex((e) => e.startsWith("admin:playsound"));
    const firstStatus = events.indexOf("control:studio record status");
    expect(cueIndex).toBeGreaterThan(firstStatus);
  });
});

describe("error-helper sanity", () => {
  test("answerIsError shapes used by the segment wrapper", () => {
    expect(answerIsError({ error: "x" })).toBe(true);
    expect(answerIsError({ ok: true })).toBe(false);
    expect(answerIsError({ active: true, elapsed_ms: 1415, error: null, ok: true })).toBe(false);
    expect(answerIsError({ error: "" })).toBe(false);
    expect(answerIsError({ ok: false, error: null })).toBe(true);
  });
});

describe("opt-in audio: CLI parsing & validation", () => {
  const FULL = [
    "--server", "HOST:25565",
    "--server-api", "/srv/.horizon/api.json",
    "--web-root", "/web",
    "--resources", "/res.zip",
    "--horizon-client", "/bin/horizon-client",
    "--horizon-resources", "/bin/26.3",
    "--out-dir", "/tmp/cinematic-video",
    "--fps", "8",
    "--width", "640",
    "--height", "360",
  ];

  test("audio defaults off with a 160k bitrate default and no source", () => {
    const args = cp.parseCinematicVideoArgs(FULL);
    expect(args.audio).toBe(false);
    expect(args.audioEnabled).toBe(false);
    expect(args.audioSource).toBeUndefined();
    expect(args.audioBitrate).toBe("160k");
    expect(args.audioCapture).toBe("auto");
    expect(args.audioCaptureBackend).toBe("auto");
    expect(cp.DEFAULT_AUDIO_BITRATE).toBe("160k");
    expect(cp.DEFAULT_AUDIO_ENABLED).toBe(false);
    expect(cp.DEFAULT_AUDIO_CAPTURE_BACKEND).toBe("auto");
    expect(cp.CINEMATIC_VIDEO_USAGE).toContain("[--audio]");
    expect(cp.CINEMATIC_VIDEO_USAGE).toContain("[--audio-capture auto|control|pulse]");
    expect(cp.CINEMATIC_VIDEO_USAGE).toContain("[--audio-source SOURCE]");
    const noAudio = cp.parseCinematicVideoArgs([...FULL, "--no-audio"]);
    expect(noAudio.audioEnabled).toBe(false);
  });

  test("--audio with pose export enables capture with source/bitrate options", () => {
    const args = cp.parseCinematicVideoArgs([
      ...FULL, "--audio", "--export-camera", "pose",
      "--audio-source", "devin_output.monitor", "--audio-bitrate", "128k",
    ]);
    expect(args.audio).toBe(true);
    expect(args.audioEnabled).toBe(true);
    expect(args.audioSource).toBe("devin_output.monitor");
    expect(args.audioBitrate).toBe("128k");
    // Bitrate spellings normalize to kbps.
    expect(cp.parseCinematicVideoArgs([...FULL, "--audio", "--export-camera", "pose", "--audio-bitrate", "160"]).audioBitrate).toBe("160k");
    expect(cp.parseCinematicVideoArgs([...FULL, "--audio", "--export-camera", "pose", "--audio-bitrate=192kbps"]).audioBitrate).toBe("192k");
    expect(cp.validateAudioBitrate(96)).toBe("96k");
    expect(cp.normalizeAudioBitrate).toBe(cp.validateAudioBitrate);
  });

  test("audio conflicts and invalid values are early usage errors", () => {
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--audio", "--no-audio", "--export-camera", "pose"]))
      .toThrow(/--audio and --no-audio cannot be combined/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--audio-source", "devin_output.monitor"]))
      .toThrow(/--audio-source requires --audio/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--audio-bitrate", "128k"]))
      .toThrow(/--audio-bitrate requires --audio/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--no-audio", "--audio-source", "x.monitor"]))
      .toThrow(/--audio-source requires --audio/);
    for (const bad of ["0k", "999k", "abc", "160.5k", "-5"]) {
      expect(() => cp.parseCinematicVideoArgs([...FULL, "--audio", "--export-camera", "pose", "--audio-bitrate", bad]))
        .toThrow(/--audio-bitrate/);
    }
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--audio", "--export-camera", "pose", "--audio-source", "bad source"]))
      .toThrow(/--audio-source/);
    expect(() => cp.validateAudioSource("")).toThrow(/--audio-source/);
    expect(() => cp.validateAudioSource("has space")).toThrow(/--audio-source/);
  });

  test("--audio-capture backend parsing: values, defaults, invalid values, and --audio requirement", () => {
    for (const backend of ["auto", "control", "pulse"] as const) {
      const args = cp.parseCinematicVideoArgs([...FULL, "--audio", "--audio-capture", backend]);
      expect(args.audioCapture).toBe(backend);
      expect(args.audioCaptureBackend).toBe(backend);
      expect(cp.audioCaptureBackendOf(args)).toBe(backend);
    }
    expect(cp.parseCinematicVideoArgs([...FULL, "--audio", "--audio-capture=control"]).audioCapture).toBe("control");
    expect(cp.parseCinematicVideoArgs([...FULL, "--audio"]).audioCapture).toBe("auto");
    expect(cp.validateAudioCaptureBackend(undefined)).toBe("auto");
    expect(cp.validateAudioCaptureBackend("")).toBe("auto");
    expect(cp.validateAudioCaptureBackend("CONTROL")).toBe("control");
    expect(cp.validateAudioCaptureBackend(" Pulse ")).toBe("pulse");
    expect(cp.parseAudioCaptureBackend).toBe(cp.validateAudioCaptureBackend);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--audio", "--audio-capture", "bogus"]))
      .toThrow(/--audio-capture must be one of auto, control, pulse/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--audio-capture", "control"]))
      .toThrow(/--audio-capture requires --audio/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--no-audio", "--audio-capture", "pulse"]))
      .toThrow(/--audio-capture requires --audio/);
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--audio-capture", "bogus"]))
      .toThrow(/--audio-capture must be one of auto, control, pulse/);
    expect(() => cp.validateAudioExportOptions({ audioCaptureBackend: "control" }))
      .toThrow(/--audio-capture requires --audio/);
    expect(() => cp.validateAudioExportOptions({ audioEnabled: true, audioCapture: "bogus" }))
      .toThrow(/--audio-capture must be one of auto, control, pulse/);
    expect(cp.validateAudioExportOptions({ audioEnabled: true, audioCaptureBackend: "pulse" }).captureBackend).toBe("pulse");
    expect(cp.validateAudioExportOptions({ audioEnabled: true, audioCapture: "control" }).backend).toBe("control");
    // Mode/filename constants for both backends.
    expect(cp.CONTROL_RECORDING_AUDIO_CAPTURE_MODE).toBe("horizon_control_audio_api");
    expect(cp.HORIZON_CONTROL_AUDIO_CAPTURE_MODE).toBe("horizon_control_audio_api");
    expect(cp.RECORDING_AUDIO_CONTROL_FILENAME).toBe("recording-audio.wav");
    expect(cp.RECORDING_AUDIO_FILENAME).toBe("recording-audio.raw");
    expect(cp.audioBytesPerSampleForCaptureMode(cp.CONTROL_RECORDING_AUDIO_CAPTURE_MODE)).toBe(4);
    expect(cp.audioBytesPerSampleForCaptureMode(cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE)).toBe(2);
    expect(cp.audioBackendForCaptureMode(cp.CONTROL_RECORDING_AUDIO_CAPTURE_MODE)).toBe("control");
    expect(cp.audioBackendForCaptureMode(cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE)).toBe("pulse");
    expect(cp.recordingAudioFilenameForBackend("control")).toBe("recording-audio.wav");
    expect(cp.recordingAudioFilenameForBackend("pulse")).toBe("recording-audio.raw");
  });

  test("--audio is live recording audio: any export camera and --record-only are fine, browser recording is not", () => {
    // Audio no longer depends on export mode (export only trims the
    // sidecar), so bare --audio (default replay export) is allowed.
    expect(cp.parseCinematicVideoArgs([...FULL, "--audio"]).audioEnabled).toBe(true);
    expect(cp.parseCinematicVideoArgs([...FULL, "--audio", "--export-camera", "replay"]).audioEnabled).toBe(true);
    // --record-only records the live sidecar + manifest for later export.
    expect(cp.parseCinematicVideoArgs([...FULL, "--audio", "--record-only"]).audioEnabled).toBe(true);
    // A fresh browser recording cannot supply native live player audio.
    expect(() => cp.parseCinematicVideoArgs([...FULL, "--audio", "--recorder", "browser"]))
      .toThrow(/--audio requires --recorder native.*browser recording is unsupported/s);
    expect(() => cp.validateAudioExportOptions({ audioEnabled: true, recorder: "browser" }))
      .toThrow(/--recorder native/);
    expect(cp.validateAudioExportOptions({ audioEnabled: true, exportCamera: "replay" }))
      .toEqual({
        enabled: true,
        source: undefined,
        bitrate: "160k",
        captureBackend: "auto",
        audioCapture: "auto",
        audioCaptureBackend: "auto",
        backend: "auto",
      });
    expect(cp.validateAudioExportOptions({ audioEnabled: true, exportCamera: "pose", recordOnly: true }))
      .toEqual({
        enabled: true,
        source: undefined,
        bitrate: "160k",
        captureBackend: "auto",
        audioCapture: "auto",
        audioCaptureBackend: "auto",
        backend: "auto",
      });
    expect(cp.validateAudioExportOptions({ audioEnabled: true, recorder: "native" }).enabled).toBe(true);
    // --skip-record with the browser flag still reuses a native sidecar.
    expect(cp.validateAudioExportOptions({ audioEnabled: true, recorder: "browser", skipRecord: true }).enabled).toBe(true);
  });
});

describe("opt-in audio: source resolution & PULSE_SERVER resolver", () => {
  test("pactl output parsing falls back to devin_output.monitor", () => {
    expect(cp.DEFAULT_AUDIO_SOURCE_FALLBACK).toBe("devin_output.monitor");
    expect(cp.audioSourceFromPactlOutput("  alsa_output.pci.monitor\n")).toBe("alsa_output.pci.monitor");
    expect(cp.audioSourceFromPactlOutput("")).toBe("devin_output.monitor");
    expect(cp.audioSourceFromPactlOutput(undefined)).toBe("devin_output.monitor");
    expect(cp.audioSourceFromPactlOutput("two words")).toBe("devin_output.monitor");
    expect(cp.audioSourceFromPactlOutput("", "custom.monitor")).toBe("custom.monitor");
  });

  test("resolveAudioSource: explicit wins without pactl, pactl result next, fallback on failure", async () => {
    let calls = 0;
    const runner: cp.CommandRunnerFn = async () => {
      calls += 1;
      return { code: 0, stdout: "pactl.monitor\n", stderr: "" };
    };
    expect(await cp.resolveAudioSource({ audioSource: "explicit.monitor", runner })).toBe("explicit.monitor");
    expect(calls).toBe(0);
    expect(await cp.resolveAudioSource({ runner })).toBe("pactl.monitor");
    expect(calls).toBe(1);
    const failing: cp.CommandRunnerFn = async () => {
      throw new Error("spawn pactl ENOENT");
    };
    expect(await cp.resolveAudioSource({ runner: failing })).toBe("devin_output.monitor");
    const badCode: cp.CommandRunnerFn = async () => ({ code: 1, stdout: "", stderr: "no" });
    expect(await cp.resolveAudioSource({ runner: badCode })).toBe("devin_output.monitor");
    expect(await cp.resolveAudioSource("direct.monitor")).toBe("direct.monitor");
  });

  test("PULSE_SERVER env/explicit wins; runtime symlinks prefer the first existing native socket", () => {
    expect(cp.resolvePulseServer({ env: { PULSE_SERVER: "/tmp/pulse-x/native", HOME: "/h" } })).toBe("/tmp/pulse-x/native");
    expect(
      cp.resolvePulseServer({ pulseServer: " /explicit/native ", env: { PULSE_SERVER: "/env/native" } }),
    ).toBe("/explicit/native");
    const links: Record<string, string> = {
      "a-runtime": "/tmp/pulse-a",
      "b-runtime": "/tmp/pulse-b",
    };
    const resolved = cp.resolvePulseServer({
      env: { HOME: "/home/tester" },
      readdirFn: () => ["b-runtime", "notes.txt", "a-runtime"],
      readlinkFn: (link) => links[link.split("/").pop() as string] as string,
      existsFn: (candidate) => candidate === "/tmp/pulse-b/native",
    });
    // Sorted: a-runtime is tried first but its socket is missing, so b wins.
    expect(resolved).toBe("/tmp/pulse-b/native");
    // Nothing exists -> undefined (never a dead socket), unless XDG runtime exists.
    expect(
      cp.resolvePulseServer({
        env: { HOME: "/home/tester" },
        readdirFn: () => ["a-runtime"],
        readlinkFn: () => "/tmp/pulse-a",
        existsFn: () => false,
      }),
    ).toBeUndefined();
    expect(
      cp.resolvePulseServer({
        env: { HOME: "/home/tester", XDG_RUNTIME_DIR: "/run/user/1000" },
        readdirFn: () => [],
        existsFn: (candidate) => candidate === "/run/user/1000/pulse/native",
      }),
    ).toBe("/run/user/1000/pulse/native");
    // A target already ending in /native is used as-is.
    expect(
      cp.resolvePulseServer({
        env: { HOME: "/home/tester" },
        readdirFn: () => ["x-runtime"],
        readlinkFn: () => "/tmp/pulse-x/native",
        existsFn: () => true,
      }),
    ).toBe("/tmp/pulse-x/native");
    expect(cp.resolvePulseServerFromEnv).toBe(cp.resolvePulseServer);
  });

  test("PULSE_SERVER resolves through a real ~/.config/pulse/*-runtime symlink", () => {
    const home = mkdtempSync(path.join(tmpdir(), "cinevid-home-"));
    const pulseTarget = mkdtempSync(path.join(tmpdir(), "pulse-"));
    try {
      writeFileSync(path.join(pulseTarget, "native"), "socket-placeholder");
      mkdirSync(path.join(home, ".config", "pulse"), { recursive: true });
      symlinkSync(pulseTarget, path.join(home, ".config", "pulse", "abc123-runtime"));
      expect(cp.resolvePulseServer({ env: { HOME: home } })).toBe(path.join(pulseTarget, "native"));
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(pulseTarget, { recursive: true, force: true });
    }
  });
});

describe("opt-in audio: native client launch env", () => {
  const base = {
    binary: "/bin/horizon-client",
    gameDir: "/scratch/game",
    homeDir: "/scratch/home",
    resourcesDir: "/res/26.3",
    socketPath: "/scratch/control.sock",
  };

  test("audio enabled: HORIZON_AUDIO=1, HORIZON_NO_AUDIO removed, PULSE_SERVER preserved/resolved", () => {
    const preserved = cp.buildNativeClientCommand({
      ...base,
      audio: true,
      baseEnv: { HOME: "/real/home", HORIZON_NO_AUDIO: "1", PULSE_SERVER: "/tmp/pulse-keep/native" },
    });
    expect(preserved.env["HORIZON_AUDIO"]).toBe("1");
    expect(preserved.env["HORIZON_NO_AUDIO"]).toBeUndefined();
    expect(preserved.env["PULSE_SERVER"]).toBe("/tmp/pulse-keep/native");
    // Isolation env is preserved alongside the audio env.
    expect(preserved.env["HOME"]).toBe("/real/home");
    expect(preserved.env["HORIZON_HOME"]).toBe("/scratch/home");
    expect(preserved.env["XDG_CONFIG_HOME"]).toBe("/scratch/xdg-config");

    // Resolver runs from the caller's original HOME even though the
    // launch overrides XDG_CONFIG_HOME with the scratch dir.
    const home = mkdtempSync(path.join(tmpdir(), "cinevid-home-"));
    const pulseTarget = mkdtempSync(path.join(tmpdir(), "pulse-"));
    try {
      writeFileSync(path.join(pulseTarget, "native"), "socket-placeholder");
      mkdirSync(path.join(home, ".config", "pulse"), { recursive: true });
      symlinkSync(pulseTarget, path.join(home, ".config", "pulse", "hash-runtime"));
      const resolvedLaunch = cp.buildNativeClientCommand({
        ...base,
        audioEnabled: true,
        baseEnv: { HOME: home, HORIZON_NO_AUDIO: "1" },
      });
      expect(resolvedLaunch.env["HORIZON_AUDIO"]).toBe("1");
      expect(resolvedLaunch.env["HORIZON_NO_AUDIO"]).toBeUndefined();
      expect(resolvedLaunch.env["PULSE_SERVER"]).toBe(path.join(pulseTarget, "native"));
      expect(resolvedLaunch.env["XDG_CONFIG_HOME"]).toBe("/scratch/xdg-config");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(pulseTarget, { recursive: true, force: true });
    }
  });

  test("audio disabled (default): legacy HORIZON_NO_AUDIO=1 and no HORIZON_AUDIO", () => {
    const launch = cp.buildNativeClientCommand({
      ...base,
      baseEnv: { HOME: "/real/home", HORIZON_AUDIO: "1", HORIZON_NO_AUDIO: "0" },
    });
    expect(launch.env["HORIZON_NO_AUDIO"]).toBe("1");
    expect(launch.env["HORIZON_AUDIO"]).toBeUndefined();
    const explicit = cp.buildNativeClientCommand({ ...base, audio: false, baseEnv: { HOME: "/real/home" } });
    expect(explicit.env["HORIZON_NO_AUDIO"]).toBe("1");
  });

  test("recording-shaped launch with --audio plays game audio; export-shaped launch stays silent", () => {
    // The shape runNativeRecordingPhase builds: server join + name +
    // render distance. With --audio the recording client must receive
    // HORIZON_AUDIO=1 (its listener follows the body/eye) — this is
    // the launch the live sidecar is captured from.
    const recording = cp.buildNativeClientCommand({
      ...base,
      server: "HOST:25565",
      name: "CameraBot",
      renderDistance: 6,
      width: 640,
      height: 360,
      audioEnabled: true,
      baseEnv: { HOME: "/real/home", HORIZON_NO_AUDIO: "1", PULSE_SERVER: "/tmp/pulse/native" },
    });
    expect(recording.env["HORIZON_AUDIO"]).toBe("1");
    expect(recording.env["HORIZON_NO_AUDIO"]).toBeUndefined();
    expect(recording.env["PULSE_SERVER"]).toBe("/tmp/pulse/native");
    expect(recording.cmd).toContain("--server");
    expect(recording.cmd).toContain("HOST:25565");
    // Same recording shape without --audio keeps the legacy silent env.
    const silentRecording = cp.buildNativeClientCommand({
      ...base,
      server: "HOST:25565",
      name: "CameraBot",
      renderDistance: 6,
      baseEnv: { HOME: "/real/home", HORIZON_AUDIO: "1" },
    });
    expect(silentRecording.env["HORIZON_AUDIO"]).toBeUndefined();
    expect(silentRecording.env["HORIZON_NO_AUDIO"]).toBe("1");
  });
});

describe("live recording audio: clock-sync math (pure)", () => {
  function liveSync(captureStartedAtMs: number, captureStoppedAtMs: number): cp.RecordingAudioClockSync {
    return cp.buildRecordingAudioClockSync({
      captureStartedAtMs,
      captureStoppedAtMs,
      samples: [{ elapsed_ms: 0, wall_before_ms: captureStartedAtMs, wall_after_ms: captureStartedAtMs }],
    });
  }

  function liveMeta(bytes: number): cp.RecordingAudioMetadata {
    return {
      capture_mode: cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE,
      source: "devin_output.monitor",
      sample_rate: cp.DEFAULT_AUDIO_SAMPLE_RATE,
      channels: cp.DEFAULT_AUDIO_CHANNELS,
      file: cp.RECORDING_AUDIO_FILENAME,
      raw_path: "/recordings/recording-audio.raw",
      bytes,
      capture_started_at_ms: 50000,
      capture_stopped_at_ms: 80000,
      clock_sync: cp.buildRecordingAudioClockSync({
        captureStartedAtMs: 50000,
        captureStoppedAtMs: 80000,
        samples: [{ elapsed_ms: 2000, wall_before_ms: 52000, wall_after_ms: 52010 }],
      }),
    };
  }

  test("recording-zero intersects per-sample zero intervals; inconsistent input falls back to the clamped median", () => {
    const estimate = cp.estimateRecordingZeroWallMs([
      // zero interval [99000, 99010]; midpoint zero 99005 (audit only)
      { elapsed_ms: 1000, wall_before_ms: 100000, wall_after_ms: 100010 },
      // zero interval [99000, 99004]; midpoint zero 99002
      { elapsed_ms: 1100, wall_before_ms: 100100, wall_after_ms: 100104 },
      // outlier interval [99700, 99900] makes the intersection empty (gap 696):
      // fallback is the median midpoint-zero (99005), uncertainty covers the gap.
      { elapsed_ms: 1200, wall_before_ms: 100900, wall_after_ms: 101100 },
    ]);
    expect(estimate.recording_zero_wall_ms).toBe(99005);
    expect(estimate.offset_uncertainty_ms).toBe(348);
    expect(estimate.interval_consistent).toBe(false);
    expect(estimate.samples).toHaveLength(3);
    expect(estimate.samples[0]).toMatchObject({
      wall_midpoint_ms: 100005,
      roundtrip_ms: 10,
      estimated_zero_wall_ms: 99005,
      zero_interval_low_ms: 99000,
      zero_interval_high_ms: 99010,
    });
    // Consistent pair: intersection [99000, 99004], midpoint 99002, half-width 2.
    const consistent = cp.estimateRecordingZeroWallMs([
      { elapsed_ms: 1000, wall_before_ms: 100000, wall_after_ms: 100010 },
      { elapsed_ms: 1100, wall_before_ms: 100100, wall_after_ms: 100104 },
    ]);
    expect(consistent).toMatchObject({
      recording_zero_wall_ms: 99002,
      offset_uncertainty_ms: 2,
      zero_interval_low_ms: 99000,
      zero_interval_high_ms: 99004,
      interval_consistent: true,
    });
    // Single sample: interval midpoint estimate, half-roundtrip uncertainty.
    const single = cp.estimateRecordingZeroWallMs([{ elapsed_ms: 500, wall_before_ms: 10000, wall_after_ms: 10020 }]);
    expect(single.recording_zero_wall_ms).toBe(9510);
    expect(single.offset_uncertainty_ms).toBe(10);
    // Even count, degenerate disjoint points: median fallback (mean of the
    // two middle midpoint-zeros), uncertainty covers the 100ms gap.
    const even = cp.estimateRecordingZeroWallMs([
      { elapsed_ms: 0, wall_before_ms: 9000, wall_after_ms: 9000 },
      { elapsed_ms: 0, wall_before_ms: 9100, wall_after_ms: 9100 },
    ]);
    expect(even.recording_zero_wall_ms).toBe(9050);
    expect(even.offset_uncertainty_ms).toBe(50);
    expect(even.interval_consistent).toBe(false);
    expect(() => cp.estimateRecordingZeroWallMs([])).toThrow(/at least one studio record status sample/);
    expect(() => cp.estimateRecordingZeroWallMs([{ elapsed_ms: -1, wall_before_ms: 0, wall_after_ms: 0 }])).toThrow(/elapsed_ms/);
    expect(() => cp.estimateRecordingZeroWallMs([{ elapsed_ms: 0, wall_before_ms: 10, wall_after_ms: 9 }])).toThrow(/wall-clock bracket/);
  });

  test("real run samples: interval intersection gives a physically possible zero after capture start", () => {
    // Captured live: capture stream start 1796826287189. Per-sample zero
    // intervals are [..7205,..7231], [..7131,..7232], [..7126,..7231];
    // intersection [1796826287205, 1796826287231], midpoint ..7218.
    // (The old median-of-midpoints estimate ..7182 was before capture start.)
    const samples = [
      { elapsed_ms: 641, wall_before_ms: 1796826287846, wall_after_ms: 1796826287872 },
      { elapsed_ms: 741, wall_before_ms: 1796826287872, wall_after_ms: 1796826287973 },
      { elapsed_ms: 847, wall_before_ms: 1796826287973, wall_after_ms: 1796826288078 },
    ];
    const estimate = cp.estimateRecordingZeroWallMs(samples);
    expect(estimate).toMatchObject({
      recording_zero_wall_ms: 1796826287218,
      offset_uncertainty_ms: 13,
      zero_interval_low_ms: 1796826287205,
      zero_interval_high_ms: 1796826287231,
      interval_consistent: true,
    });
    const sync = cp.buildRecordingAudioClockSync({
      captureStartedAtMs: 1796826287189,
      captureStoppedAtMs: 1796826287189 + 30000,
      samples,
    });
    expect(sync).toMatchObject({
      recording_zero_wall_ms: 1796826287218,
      capture_offset_ms: 29,
      offset_uncertainty_ms: 13,
      method: "studio_record_status_interval_intersection",
      interval_consistent: true,
    });
    // The record-start bracket tightens the same intersection.
    const bracketed = cp.buildRecordingAudioClockSync({
      captureStartedAtMs: 1796826287189,
      captureStoppedAtMs: 1796826287189 + 30000,
      samples,
      recordStartBracket: { wall_before_ms: 1796826287210, wall_after_ms: 1796826287226 },
    });
    expect(bracketed).toMatchObject({
      recording_zero_wall_ms: 1796826287218,
      capture_offset_ms: 29,
      offset_uncertainty_ms: 8,
      zero_interval_low_ms: 1796826287210,
      zero_interval_high_ms: 1796826287226,
      record_start_bracket: { wall_before_ms: 1796826287210, wall_after_ms: 1796826287226 },
    });
  });

  test("capture-start lower bound and tolerance rescue never produce a pre-capture zero", () => {
    // Intersection entirely before the lower bound: median fallback is
    // clamped up to the bound instead of reporting the impossible zero.
    const clamped = cp.estimateRecordingZeroWallMs([{ elapsed_ms: 500, wall_before_ms: 10000, wall_after_ms: 10020 }], {
      lowerBoundWallMs: 9600,
    });
    expect(clamped.recording_zero_wall_ms).toBe(9600);
    expect(clamped.interval_consistent).toBe(false);
    // Lower bound inside the intersection trims its low end.
    const trimmed = cp.estimateRecordingZeroWallMs([{ elapsed_ms: 500, wall_before_ms: 10000, wall_after_ms: 10020 }], {
      lowerBoundWallMs: 9510,
    });
    expect(trimmed).toMatchObject({ recording_zero_wall_ms: 9515, offset_uncertainty_ms: 5, interval_consistent: true });
    // Near-miss empty intersection (gap 3ms ≤ 2×2ms tolerance): rescued at
    // the gap midpoint with uncertainty gap/2 + tolerance.
    const rescued = cp.estimateRecordingZeroWallMs([
      { elapsed_ms: 0, wall_before_ms: 1000, wall_after_ms: 1000 },
      { elapsed_ms: 0, wall_before_ms: 1003, wall_after_ms: 1003 },
    ]);
    expect(rescued.recording_zero_wall_ms).toBe(1002);
    expect(rescued.interval_consistent).toBe(true);
    expect(Number(rescued.offset_uncertainty_ms)).toBeGreaterThanOrEqual(2);
    // Near-miss against the lower bound itself: clamped up to the bound.
    const boundRescued = cp.estimateRecordingZeroWallMs([{ elapsed_ms: 0, wall_before_ms: 1000, wall_after_ms: 1000 }], {
      lowerBoundWallMs: 1003,
    });
    expect(boundRescued.recording_zero_wall_ms).toBe(1003);
  });

  test("recomputeRecordingAudioClockSync upgrades legacy midpoint metadata from raw samples", () => {
    // Legacy sync as persisted by the old median estimator for the real
    // run above: zero 1796826287182 (pre-capture), offset -7ms.
    const legacy = {
      capture_mode: cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE,
      method: "studio_record_status_midpoint_median",
      authoritative_elapsed_source: "studio_record_status",
      capture_started_at_ms: 1796826287189,
      capture_stopped_at_ms: 1796826287189 + 30000,
      recording_zero_wall_ms: 1796826287182,
      capture_offset_ms: -7,
      offset_uncertainty_ms: 53,
      samples: [
        { elapsed_ms: 641, wall_before_ms: 1796826287846, wall_after_ms: 1796826287872 },
        { elapsed_ms: 741, wall_before_ms: 1796826287872, wall_after_ms: 1796826287973 },
        { elapsed_ms: 847, wall_before_ms: 1796826287973, wall_after_ms: 1796826288078 },
      ],
    } as unknown as cp.RecordingAudioClockSync;
    // Legacy shape still validates (so --skip-record can load it)...
    expect(cp.validateRecordingAudioClockSync(structuredClone(legacy))).toMatchObject({ capture_offset_ms: -7 });
    // ...but recompute replaces the stored offset with the interval estimate.
    const recomputed = cp.recomputeRecordingAudioClockSync(structuredClone(legacy));
    expect(recomputed).toMatchObject({
      recording_zero_wall_ms: 1796826287218,
      capture_offset_ms: 29,
      offset_uncertainty_ms: 13,
      method: "studio_record_status_interval_intersection",
      interval_consistent: true,
    });
    // Idempotent for already-current metadata.
    expect(cp.recomputeRecordingAudioClockSync(structuredClone(recomputed))).toEqual(recomputed);
    // Trimming directly with a legacy sync uses the recomputed offset (+29ms).
    const trim = cp.computeLiveRecordingAudioTrim({ segmentStartMs: 0, framesFound: 8, fps: 8, clockSync: structuredClone(legacy) });
    expect(trim.capture_offset_ms).toBe(29);
    expect(trim.trimStartSec).toBeCloseTo(0.029, 9);
  });

  test("buildRecordingAudioClockSync: capture_offset_ms maps recording elapsed onto capture time", () => {
    const sync = cp.buildRecordingAudioClockSync({
      captureStartedAtMs: 50000,
      captureStoppedAtMs: 80000,
      samples: [{ elapsed_ms: 2000, wall_before_ms: 52000, wall_after_ms: 52010 }],
    });
    // zero interval [50000, 50010] (midpoint-elapsed 50005); offset = 50005 - 50000 = 5ms.
    expect(sync).toMatchObject({
      capture_mode: "live_recording_player_audio",
      method: "studio_record_status_interval_intersection",
      authoritative_elapsed_source: "studio_record_status",
      recording_zero_wall_ms: 50005,
      capture_offset_ms: 5,
      offset_uncertainty_ms: 5,
    });
    // Recording elapsed 10000ms lands at capture (5 + 10000)/1000 = 10.005s exactly.
    const trim = cp.computeLiveRecordingAudioTrim({
      segmentStartMs: 10000,
      framesFound: 8,
      fps: 8,
      clockSync: sync,
    });
    expect(trim.trimStartSec).toBeCloseTo(10.005, 9);
    expect(trim.trimEndSec).toBeCloseTo(11.005, 9);
    expect(trim.targetDurationSec).toBe(1);
    expect(() =>
      cp.buildRecordingAudioClockSync({ captureStartedAtMs: 10, captureStoppedAtMs: 9, samples: [{ elapsed_ms: 0, wall_before_ms: 0, wall_after_ms: 0 }] }),
    ).toThrow(/stop >= start/);
  });

  test("sampleRecordingClockSync brackets status replies, skips unusable ones, propagates interrupts", async () => {
    let now = 100000;
    const answers: unknown[] = [{ active: true }, { elapsed_ms: 1000, error: null }, { elapsed_ms: 1100 }];
    const control = {
      control: async (line: string) => {
        expect(line).toBe("studio record status");
        now += 6; // simulate a 6ms roundtrip inside the bracket
        return answers.shift();
      },
      close: () => {},
    };
    const samples = await cp.sampleRecordingClockSync(control as unknown as Parameters<typeof cp.sampleRecordingClockSync>[0], {
      count: 3,
      nowFn: () => now,
    });
    // First reply carried no elapsed_ms and was skipped; brackets are 6ms.
    expect(samples).toEqual([
      { elapsed_ms: 1000, wall_before_ms: 100006, wall_after_ms: 100012 },
      { elapsed_ms: 1100, wall_before_ms: 100012, wall_after_ms: 100018 },
    ]);
    const interrupting = {
      control: async () => {
        throw new InterruptError();
      },
      close: () => {},
    };
    await expect(
      cp.sampleRecordingClockSync(interrupting as unknown as Parameters<typeof cp.sampleRecordingClockSync>[0], { count: 1, nowFn: () => now }),
    ).rejects.toThrow(/interrupted/i);
    // Default poll count is 5 (interval intersection tightens with samples).
    let polls = 0;
    const always = {
      control: async () => {
        polls += 1;
        now += 1;
        return { elapsed_ms: 1000 };
      },
      close: () => {},
    };
    const defaulted = await cp.sampleRecordingClockSync(always as unknown as Parameters<typeof cp.sampleRecordingClockSync>[0], {
      nowFn: () => now,
    });
    expect(polls).toBe(5);
    expect(defaulted).toHaveLength(5);
  });

  test("manifest recording_audio metadata validates; inconsistent sync is rejected", () => {
    const meta = liveMeta(176400);
    const manifest = {
      version: 1,
      segments: [{ scene_id: "a", start_ms: 0, end_ms: 5000 }],
      recording_audio: structuredClone(meta),
    };
    const validated = cp.validateRecordingManifest(manifest);
    expect(validated.recording_audio?.capture_mode).toBe("live_recording_player_audio");
    expect(validated.recording_audio?.clock_sync.capture_offset_ms).toBe(5);
    const badOffset = structuredClone(manifest);
    (badOffset.recording_audio.clock_sync as unknown as Record<string, unknown>)["capture_offset_ms"] = 999;
    expect(() => cp.validateRecordingManifest(badOffset)).toThrow(/capture_offset_ms/);
    const badMode = structuredClone(manifest);
    (badMode.recording_audio as unknown as Record<string, unknown>)["capture_mode"] = "export_stepped_atempo";
    expect(() => cp.validateRecordingManifest(badMode)).toThrow(/capture_mode.*live_recording_player_audio/);
    const badBytes = structuredClone(manifest);
    (badBytes.recording_audio as unknown as Record<string, unknown>)["bytes"] = 0;
    expect(() => cp.validateRecordingManifest(badBytes)).toThrow(/bytes/);
    expect(cp.validateRecordingAudioMetadata(structuredClone(meta))).toMatchObject({ bytes: 176400, sample_rate: 44100, channels: 2 });
    expect(liveSync(0, 1000).capture_offset_ms).toBe(0);
  });
});

describe("live recording audio: sidecar trim math (pure)", () => {
  test("trim window is the kept-frame recording interval incl. trim_start_ms; warmup never shifts it", () => {
    // Village-shaped trim: trim_start_ms 1700 at 12fps -> 21 frames.
    // Segment start 5000ms, capture began 250ms before recording-zero,
    // 24 kept frames (2s): kept interval recording 6750..8750ms.
    const trim = cp.computeLiveRecordingAudioTrim({
      segmentStartMs: 5000,
      trimStartMs: 1700,
      framesFound: 24,
      fps: 12,
      captureOffsetMs: 250,
    });
    expect(trim.trimStartFrames).toBe(21);
    expect(trim.recordingStartMs).toBe(6750);
    expect(trim.recordingEndMs).toBe(8750);
    expect(trim.trimStartSec).toBeCloseTo(7, 9);
    expect(trim.trimEndSec).toBeCloseTo(9, 9);
    expect(trim.targetDurationSec).toBe(2);
    expect(trim.capturedDurationSec).toBe(2);
    expect(trim.paddedSec).toBe(0);
    // Explicit frame count (what export passes) agrees exactly.
    const byFrames = cp.computeLiveRecordingAudioTrim({
      segmentStartMs: 5000,
      trimStartFrames: 21,
      framesFound: 24,
      fps: 12,
      captureOffsetMs: 250,
    });
    expect(byFrames).toEqual(trim);
    // The export warmup head is export-only: it is not an input here,
    // so recomputing for the same kept interval is always identical.
    expect(
      cp.computeLiveRecordingAudioTrim({ segmentStartMs: 5000, trimStartFrames: 21, framesFound: 24, fps: 12, captureOffsetMs: 250 }),
    ).toEqual(trim);
    expect(cp.computeLiveAudioTrim).toBe(cp.computeLiveRecordingAudioTrim);
  });

  test("a short sidecar reports exact padding shortfall (no tempo warp is invented)", () => {
    // 1.5s of stereo s16le at 44100Hz = 44100 * 1.5 * 4 bytes.
    const bytes_1_5s = 44100 * 1.5 * 4;
    const trim = cp.computeLiveRecordingAudioTrim({
      segmentStartMs: 0,
      framesFound: 24,
      fps: 12,
      captureOffsetMs: 0,
      captureBytes: bytes_1_5s,
    });
    expect(trim.availableDurationSec).toBeCloseTo(1.5, 9);
    expect(trim.shortfallSec).toBeCloseTo(0.5, 9);
    expect(trim.paddedSec).toBeCloseTo(0.5, 9);
    expect(trim.targetDurationSec).toBe(2);
  });

  test("windows before the capture and bad inputs fail clearly; the old tempo API is removed", () => {
    expect(() =>
      cp.computeLiveRecordingAudioTrim({ segmentStartMs: 0, framesFound: 8, fps: 8, captureOffsetMs: -10000 }),
    ).toThrow(/before the whole-record capture started/);
    expect(() => cp.computeLiveRecordingAudioTrim({ segmentStartMs: 0, framesFound: 0, fps: 8, captureOffsetMs: 0 })).toThrow(/framesFound/);
    expect(() => cp.computeLiveRecordingAudioTrim({ segmentStartMs: 0, framesFound: 1, fps: 0, captureOffsetMs: 0 })).toThrow(/fps/);
    expect(() => cp.computeLiveRecordingAudioTrim({ segmentStartMs: 0, framesFound: 1, fps: 8 })).toThrow(/clock-sync/);
    const ns = cp as unknown as Record<string, unknown>;
    expect(ns["atempoChainForTempo"]).toBeUndefined();
    expect(ns["buildAtempoFilter"]).toBeUndefined();
    expect(ns["computeAudioAlignment"]).toBeUndefined();
    expect(ns["ATEMPO_MIN"]).toBeUndefined();
    expect(cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE).toBe("live_recording_player_audio");
    expect(cp.RECORDING_AUDIO_FILENAME).toBe("recording-audio.raw");
  });
});

describe("live recording audio: sidecar resolution for --skip-record", () => {
  function manifestWithMeta(bytes: number): cp.RecordingManifest {
    return {
      version: 1,
      recording_name: "multibiome",
      mcpr_path: "/x/multibiome.mcpr",
      generated_at: "2026-01-01T00:00:00.000Z",
      segments: [{ scene_id: "a", start_ms: 0, end_ms: 5000 } as cp.RecordingSegment],
      recording_audio: {
        capture_mode: cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE,
        source: "devin_output.monitor",
        sample_rate: 44100,
        channels: 2,
        file: cp.RECORDING_AUDIO_FILENAME,
        raw_path: "/recordings/recording-audio.raw",
        bytes,
        capture_started_at_ms: 50000,
        capture_stopped_at_ms: 80000,
        clock_sync: cp.buildRecordingAudioClockSync({
          captureStartedAtMs: 50000,
          captureStoppedAtMs: 80000,
          samples: [{ elapsed_ms: 2000, wall_before_ms: 52000, wall_after_ms: 52010 }],
        }),
      },
    };
  }

  test("missing metadata, missing sidecar, and byte mismatch all fail with re-record instructions", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-sidecar-"));
    try {
      const outDir = path.join(dir, "out");
      mkdirSync(outDir, { recursive: true });
      const manifestPath = path.join(dir, "recording-manifest.json");
      const mcprPath = path.join(dir, "multibiome.mcpr");
      // No recording_audio at all (video-only / legacy recording).
      const bare = { ...manifestWithMeta(400), recording_audio: undefined } as cp.RecordingManifest;
      delete bare.recording_audio;
      await expect(cp.assertRecordingAudioSidecarForExport({ outDir, manifestPath, mcprPath, manifest: bare })).rejects.toThrow(
        /no live recording-audio metadata.*Re-record with --audio/s,
      );
      // Metadata present but the sidecar file is nowhere to be found.
      const withMeta = manifestWithMeta(400);
      expect(cp.resolveRecordingAudioSidecarPath({ outDir, manifestPath, mcprPath, manifest: withMeta })).toBeNull();
      await expect(cp.assertRecordingAudioSidecarForExport({ outDir, manifestPath, mcprPath, manifest: withMeta })).rejects.toThrow(
        /sidecar recording-audio\.raw was not found.*Re-record with --audio/s,
      );
      // Sidecar present but wrong size: not the recorded capture.
      writeFileSync(path.join(outDir, cp.RECORDING_AUDIO_FILENAME), Buffer.alloc(200));
      await expect(cp.assertRecordingAudioSidecarForExport({ outDir, manifestPath, mcprPath, manifest: withMeta })).rejects.toThrow(/does not match the manifest/);
      // Exact-size sidecar in --out-dir resolves and passes.
      writeFileSync(path.join(outDir, cp.RECORDING_AUDIO_FILENAME), Buffer.alloc(400));
      const ok = await cp.assertRecordingAudioSidecarForExport({ outDir, manifestPath, mcprPath, manifest: withMeta });
      expect(ok.sidecarPath).toBe(path.join(outDir, cp.RECORDING_AUDIO_FILENAME));
      expect(ok.bytes).toBe(400);
      expect(ok.metadata.source).toBe("devin_output.monitor");
      expect(ok.metadata.clock_sync.capture_offset_ms).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a relocated sidecar alongside the manifest is found from a different --out-dir", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-sidecar-reloc-"));
    try {
      const manifestDir = path.join(dir, "take");
      const otherOut = path.join(dir, "elsewhere");
      mkdirSync(manifestDir, { recursive: true });
      mkdirSync(otherOut, { recursive: true });
      writeFileSync(path.join(manifestDir, cp.RECORDING_AUDIO_FILENAME), Buffer.alloc(1234));
      const manifest = manifestWithMeta(1234);
      const resolved = cp.resolveRecordingAudioSidecarPath({
        outDir: otherOut,
        manifestPath: path.join(manifestDir, "recording-manifest.json"),
        mcprPath: path.join(manifestDir, "multibiome.mcpr"),
        manifest,
      });
      expect(resolved).toBe(path.join(manifestDir, cp.RECORDING_AUDIO_FILENAME));
      const ok = await cp.assertRecordingAudioSidecarForExport({
        outDir: otherOut,
        manifestPath: path.join(manifestDir, "recording-manifest.json"),
        mcprPath: path.join(manifestDir, "multibiome.mcpr"),
        manifest,
      });
      expect(ok.bytes).toBe(1234);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--skip-record export recomputes a legacy midpoint sync from its raw samples", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-sidecar-legacy-"));
    try {
      const outDir = path.join(dir, "out");
      mkdirSync(outDir, { recursive: true });
      const manifestPath = path.join(dir, "recording-manifest.json");
      const mcprPath = path.join(dir, "multibiome.mcpr");
      writeFileSync(path.join(outDir, cp.RECORDING_AUDIO_FILENAME), Buffer.alloc(400));
      const manifest = manifestWithMeta(400);
      // Legacy midpoint-era sync for the real run (pre-capture zero, -7ms).
      manifest.recording_audio = {
        ...(manifest.recording_audio as cp.RecordingAudioMetadata),
        capture_started_at_ms: 1796826287189,
        capture_stopped_at_ms: 1796826287189 + 30000,
        clock_sync: {
          capture_mode: cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE,
          method: "studio_record_status_midpoint_median",
          authoritative_elapsed_source: "studio_record_status",
          capture_started_at_ms: 1796826287189,
          capture_stopped_at_ms: 1796826287189 + 30000,
          recording_zero_wall_ms: 1796826287182,
          capture_offset_ms: -7,
          offset_uncertainty_ms: 53,
          samples: [
            { elapsed_ms: 641, wall_before_ms: 1796826287846, wall_after_ms: 1796826287872 },
            { elapsed_ms: 741, wall_before_ms: 1796826287872, wall_after_ms: 1796826287973 },
            { elapsed_ms: 847, wall_before_ms: 1796826287973, wall_after_ms: 1796826288078 },
          ],
        } as unknown as cp.RecordingAudioClockSync,
      };
      const ok = await cp.assertRecordingAudioSidecarForExport({ outDir, manifestPath, mcprPath, manifest });
      expect(ok.metadata.clock_sync).toMatchObject({
        recording_zero_wall_ms: 1796826287218,
        capture_offset_ms: 29,
        offset_uncertainty_ms: 13,
        method: "studio_record_status_interval_intersection",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("opt-in audio: ffmpeg argv construction", () => {
  test("capture args are raw s16le PulseAudio for the whole-record sidecar (no shell)", () => {
    const argv = cp.buildAudioCaptureArgs({ ffmpegPath: "ffmpeg", source: "devin_output.monitor", rawPath: "/out/recording-audio.raw" });
    expect(argv).toEqual([
      "ffmpeg", "-y", "-f", "pulse", "-wallclock", "1", "-fragment_size", "4096", "-frame_size", "1024",
      "-i", "devin_output.monitor",
      "-f", "s16le", "-ac", "2", "-ar", "44100", "/out/recording-audio.raw",
    ]);
    // The low-latency/wallclock Pulse input options must precede `-i`
    // (input options), while the output stays plain raw s16le.
    const inputAt = argv.indexOf("-i");
    expect(argv.slice(0, inputAt)).toContain("-wallclock");
    expect(argv.slice(0, inputAt)).toContain("-fragment_size");
    expect(argv.slice(0, inputAt)).toContain("-frame_size");
    expect(argv.indexOf("-wallclock")).toBeLessThan(inputAt);
    expect(argv.indexOf("-fragment_size")).toBeLessThan(inputAt);
    expect(argv.indexOf("-frame_size")).toBeLessThan(inputAt);
    expect(() => cp.buildAudioCaptureArgs({ ffmpegPath: "ffmpeg", source: "bad source", rawPath: "/x.raw" }))
      .toThrow(/--audio-source/);
    expect(cp.buildPulseAudioCaptureArgs).toBe(cp.buildAudioCaptureArgs);
  });

  test("segment processing args trim the sidecar, pad to exact duration, and never tempo-adjust", () => {
    const argv = cp.buildAudioSegmentProcessingArgs({
      ffmpegPath: "ffmpeg",
      rawPath: "/out/recording-audio.raw",
      outPath: "/out/audio/segment-000-village.wav",
      trim: { trimStartSec: 0.6, trimEndSec: 0.85, targetDurationSec: 0.25 },
    });
    expect(argv).toEqual([
      "ffmpeg", "-y", "-f", "s16le", "-ar", "44100", "-ac", "2",
      "-i", "/out/recording-audio.raw",
      "-af", "atrim=start=0.6:end=0.85,asetpts=PTS-STARTPTS,apad,atrim=end=0.25,asetpts=PTS-STARTPTS,aresample=44100",
      "-c:a", "pcm_s16le", "/out/audio/segment-000-village.wav",
    ]);
    // No tempo filter anywhere in the normal processing chain.
    expect(argv.join(" ")).not.toContain("atempo");
    const long = cp.buildAudioSegmentProcessingArgs({
      ffmpegPath: "ffmpeg", rawPath: "/r.raw", outPath: "/o.wav",
      trim: { trimStartSec: 7, trimEndSec: 9, targetDurationSec: 2 },
    });
    expect(long).toContain("atrim=start=7:end=9,asetpts=PTS-STARTPTS,apad,atrim=end=2,asetpts=PTS-STARTPTS,aresample=44100");
    expect(long.join(" ")).not.toContain("atempo");
    // A trim window that disagrees with the exact target duration is rejected.
    expect(() =>
      cp.buildAudioSegmentProcessingArgs({
        ffmpegPath: "ffmpeg", rawPath: "/r.raw", outPath: "/o.wav",
        trim: { trimStartSec: 0, trimEndSec: 4, targetDurationSec: 1 },
      }),
    ).toThrow(/exact kept-frame target duration/);
  });

  test("concat args chain per-segment wavs in order", () => {
    expect(cp.buildAudioConcatArgs({ ffmpegPath: "ffmpeg", inputs: ["/a.wav"], outPath: "/combined.wav" }))
      .toEqual(["ffmpeg", "-y", "-i", "/a.wav", "-c:a", "pcm_s16le", "/combined.wav"]);
    expect(cp.buildAudioConcatArgs({ ffmpegPath: "ffmpeg", inputs: ["/a.wav", "/b.wav", "/c.wav"], outPath: "/combined.wav" }))
      .toEqual([
        "ffmpeg", "-y", "-i", "/a.wav", "-i", "/b.wav", "-i", "/c.wav",
        "-filter_complex", "[0:a][1:a][2:a]concat=n=3:v=0:a=1[aout]",
        "-map", "[aout]", "-c:a", "pcm_s16le", "/combined.wav",
      ]);
    expect(() => cp.buildAudioConcatArgs({ ffmpegPath: "ffmpeg", inputs: [], outPath: "/c.wav" })).toThrow(/at least one/);
  });

  test("encode args with audio map 0:v/1:a as AAC; without audio argv is unchanged", () => {
    expect(
      cp.buildFfmpegEncodeArgs({ ffmpegPath: "ffmpeg", fps: 8, pattern: "/seq/frame-%06d.png", crf: 21, outPath: "/out/cinematic.mp4" }),
    ).toEqual([
      "ffmpeg", "-y", "-framerate", "8", "-i", "/seq/frame-%06d.png",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "21", "-r", "8", "/out/cinematic.mp4",
    ]);
    expect(
      cp.buildFfmpegEncodeArgs({
        ffmpegPath: "ffmpeg", fps: 8, pattern: "/seq/frame-%06d.png", crf: 21,
        outPath: "/out/cinematic.mp4", audioPath: "/out/audio/combined.wav",
      }),
    ).toEqual([
      "ffmpeg", "-y", "-framerate", "8", "-i", "/seq/frame-%06d.png", "-i", "/out/audio/combined.wav",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "21", "-r", "8",
      "-map", "0:v", "-map", "1:a", "-c:a", "aac", "-b:a", "160k", "/out/cinematic.mp4",
    ]);
    expect(() =>
      cp.buildFfmpegEncodeArgs({
        ffmpegPath: "ffmpeg", fps: 8, pattern: "/s.png", crf: 18, outPath: "/o.mp4", audioPath: "/a.wav", audioBitrate: "999k",
      }),
    ).toThrow(/--audio-bitrate/);
    expect(() =>
      cp.buildFfmpegEncodeArgs({
        ffmpegPath: "ffmpeg", fps: 8, pattern: "/s.png", crf: 18, outPath: "/o.mp4", audioPath: "  ",
      }),
    ).toThrow(/audio path/);
  });

  test("raw PCM peak analysis reads s16le slices", () => {
    const samples = [0, 16384, -32768, 8192];
    const buffer = Buffer.alloc(samples.length * 2);
    samples.forEach((value, i) => buffer.writeInt16LE(value, i * 2));
    const all = cp.analyzeRawS16lePeak(buffer);
    expect(all.peak).toBe(1);
    expect(all.peak_dbfs).toBe(0);
    expect(all.samples).toBe(4);
    const slice = cp.analyzeRawS16lePeak(buffer, { offsetBytes: 6, byteLength: 2 });
    expect(slice.peak).toBeCloseTo(8192 / 32768, 9);
    const silent = cp.analyzeRawS16lePeak(Buffer.alloc(8));
    expect(silent.peak).toBe(0);
    expect(silent.peak_dbfs).toBeNull();
    expect(cp.computeRawPcmPeak).toBe(cp.analyzeRawS16lePeak);
  });
});

describe("live recording audio: segment processing with a fake runner", () => {
  function pcmBuffer(values: number[]): Buffer {
    const buffer = Buffer.alloc(values.length * 2);
    values.forEach((value, i) => buffer.writeInt16LE(value, i * 2));
    return buffer;
  }

  test("processAudioSegments trims the whole-record sidecar per segment, warns on silence, never tempo warps", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-audio-proc-"));
    try {
      // One sidecar, mono 8kHz for a compact fixture: 1s loud + 1s silent.
      const sidecar = path.join(dir, cp.RECORDING_AUDIO_FILENAME);
      const loud = Buffer.alloc(8000 * 2);
      for (let i = 0; i < 8000; i += 1) loud.writeInt16LE(12000, i * 2);
      writeFileSync(sidecar, Buffer.concat([loud, Buffer.alloc(8000 * 2)]));
      const trimA = cp.computeLiveRecordingAudioTrim({
        segmentStartMs: 0, framesFound: 8, fps: 8, captureOffsetMs: 0, sampleRate: 8000, channels: 1, captureBytes: 32000,
      });
      const trimB = cp.computeLiveRecordingAudioTrim({
        segmentStartMs: 1000, framesFound: 8, fps: 8, captureOffsetMs: 0, sampleRate: 8000, channels: 1, captureBytes: 32000,
      });
      expect(trimA.trimStartSec).toBe(0);
      expect(trimB.trimStartSec).toBe(1);
      const calls: string[][] = [];
      const runner: cp.CommandRunnerFn = async (cmd) => {
        calls.push([...cmd]);
        writeFileSync(cmd[cmd.length - 1] as string, "wav-bytes");
        return { code: 0, stdout: "", stderr: "" };
      };
      const combined = path.join(dir, "combined.wav");
      const outcome = await cp.processAudioSegments(runner, {
        ffmpegPath: "ffmpeg",
        sampleRate: 8000,
        channels: 1,
        segments: [
          {
            sceneId: "a", segmentIndex: 0, source: "devin_output.monitor",
            rawPath: sidecar, processedPath: path.join(dir, "segment-000-a.wav"), trim: trimA,
          },
          {
            sceneId: "b", segmentIndex: 1, source: "devin_output.monitor",
            rawPath: sidecar, processedPath: path.join(dir, "segment-001-b.wav"), trim: trimB,
          },
        ],
        combinedPath: combined,
      });
      expect(calls).toHaveLength(3);
      expect((calls[2] ?? []).join(" ")).toContain("concat=n=2:v=0:a=1[aout]");
      // The normal chain contains no tempo filter anywhere.
      for (const call of calls) expect(call.join(" ")).not.toContain("atempo");
      expect(outcome.enabled).toBe(true);
      expect(outcome.capture_mode).toBe("live_recording_player_audio");
      expect(outcome.source).toBe("devin_output.monitor");
      expect(outcome.bitrate).toBe("160k");
      expect(outcome.recording_audio_path).toBe(sidecar);
      expect(outcome.combined_path).toBe(combined);
      expect(outcome.final_audio_path).toBe(combined);
      expect(outcome.duration_sec).toBeCloseTo(2, 9);
      expect(outcome.segments[0]?.peak).toBeGreaterThan(0);
      expect(outcome.segments[0]?.trim_start_sec).toBe(0);
      expect(outcome.segments[1]?.peak).toBe(0);
      expect(outcome.segments[1]?.trim_start_sec).toBe(1);
      expect(outcome.segments[1]?.recording_start_ms).toBe(1000);
      // Silent recorded audio warns (with re-record remedy) but never fails.
      expect(outcome.segments[1]?.warnings.join(" ")).toMatch(/silent audio.*re-record with --audio/s);
      expect(outcome.warnings.join(" ")).toMatch(/silent/);
      // Both segments trim the ONE whole-record sidecar; no tempo metadata exists.
      expect(outcome.raw_files).toEqual([sidecar]);
      for (const seg of outcome.segments) {
        expect("tempo" in seg).toBe(false);
        expect("atempo_filter" in seg).toBe(false);
        expect(seg.capture_mode).toBe("live_recording_player_audio");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("processAudioSegments fails clearly on ffmpeg errors and missing trims", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-audio-proc-"));
    try {
      const raw = path.join(dir, cp.RECORDING_AUDIO_FILENAME);
      writeFileSync(raw, pcmBuffer([100, 200]));
      const trim = cp.computeLiveRecordingAudioTrim({
        segmentStartMs: 0, framesFound: 1, fps: 8, captureOffsetMs: 0, sampleRate: 8000, channels: 1,
      });
      const badRunner: cp.CommandRunnerFn = async () => ({ code: 2, stdout: "", stderr: "boom processing" });
      await expect(
        cp.processAudioSegments(badRunner, {
          ffmpegPath: "ffmpeg",
          segments: [{ sceneId: "a", segmentIndex: 0, source: "s.monitor", rawPath: raw, processedPath: path.join(dir, "a.wav"), trim }],
          combinedPath: path.join(dir, "combined.wav"),
        }),
      ).rejects.toThrow(/audio processing failed.*boom processing/s);
      await expect(
        cp.processAudioSegments(badRunner, {
          ffmpegPath: "ffmpeg",
          segments: [{
            sceneId: "a", segmentIndex: 0, source: "s.monitor", rawPath: raw,
            processedPath: path.join(dir, "a.wav"),
            trim: undefined as unknown as cp.LiveRecordingAudioTrim,
          }],
          combinedPath: path.join(dir, "combined.wav"),
        }),
      ).rejects.toThrow(/trim is missing/);
      await expect(
        cp.processAudioSegments(badRunner, { ffmpegPath: "ffmpeg", segments: [], combinedPath: path.join(dir, "c.wav") }),
      ).rejects.toThrow(/at least one live recording segment trim/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("control audio API: hello, backend selection, and capture parsing", () => {
  const STARTED_UNIX_MS = 1796880000000;

  function controlCapture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      active: true,
      failed: false,
      error: null,
      path: "/abs/recording-audio.wav",
      sample_rate: 44100,
      channels: 2,
      frames_written: 123,
      frames_pushed: 123,
      bytes_written: 984,
      started_stream_frame: 1000,
      ended_stream_frame: null,
      started_unix_ms: STARTED_UNIX_MS,
      started_tick: 123,
      duration_seconds: 0.00279,
      ...overrides,
    };
  }

  function controlClockSync(): cp.RecordingAudioClockSync {
    return cp.buildRecordingAudioClockSync({
      captureStartedAtMs: STARTED_UNIX_MS,
      captureStoppedAtMs: STARTED_UNIX_MS + 30000,
      samples: [{ elapsed_ms: 2000, wall_before_ms: STARTED_UNIX_MS + 2000, wall_after_ms: STARTED_UNIX_MS + 2010 }],
      captureMode: cp.CONTROL_RECORDING_AUDIO_CAPTURE_MODE,
    });
  }

  function controlMeta(fileBytes: number, overrides: Record<string, unknown> = {}): cp.RecordingAudioMetadata {
    return cp.buildControlRecordingAudioMetadata({
      capture: controlCapture(overrides.capture as Record<string, unknown> | undefined),
      fileBytes,
      stoppedAtMs: STARTED_UNIX_MS + 30000,
      clockSync: controlClockSync(),
      outputDevice: "devin_output",
      sampleFormat: "f32le",
      rawPath: "/out/recording-audio.wav",
    });
  }

  test("hello feature detection accepts objects, JSON strings, and envelopes", async () => {
    expect(cp.helloHasAudioFeature({ protocol: "0.1.2", release: "x", features: ["video", "audio"] })).toBe(true);
    expect(cp.helloHasAudioFeature({ protocol: "0.1.2", features: ["video"] })).toBe(false);
    expect(cp.helloHasAudioFeature({ features: "audio" })).toBe(false);
    expect(cp.helloHasAudioFeature(JSON.stringify({ features: ["audio"] }))).toBe(true);
    expect(cp.helloHasAudioFeature({ reply: { features: ["audio"] } })).toBe(true);
    expect(cp.helloHasAudioFeature(null)).toBe(false);
    expect(cp.helloHasAudioFeature("nope")).toBe(false);
    expect(cp.hasControlAudioFeature).toBe(cp.helloHasAudioFeature);
    expect(cp.helloFeatures({ features: ["a", 1, "audio"] })).toEqual(["a", "audio"]);
    const lines: string[] = [];
    const probed = await cp.fetchHelloAudioSupport({
      control: async (line: string) => {
        lines.push(line);
        return { protocol: "0.1.2", features: ["audio"] };
      },
    });
    expect(lines).toEqual(["hello"]);
    expect(probed).toMatchObject({ supported: true, features: ["audio"], error: null });
    const failed = await cp.fetchHelloAudioSupport(async () => {
      throw new Error("socket gone");
    });
    expect(failed.supported).toBe(false);
    expect(failed.error).toContain("socket gone");
  });

  test("backend resolution: pulse forced, control requires the feature, auto prefers control", () => {
    expect(cp.resolveAudioCaptureBackend("pulse", false)).toBe("pulse");
    expect(cp.resolveAudioCaptureBackend("pulse", true)).toBe("pulse");
    expect(cp.resolveAudioCaptureBackend("control", true)).toBe("control");
    expect(() => cp.resolveAudioCaptureBackend("control", false))
      .toThrow(/--audio-capture control requires the recording client's control API audio feature.*custom Horizon client/s);
    expect(cp.resolveAudioCaptureBackend("auto", true)).toBe("control");
    expect(cp.resolveAudioCaptureBackend("auto", false)).toBe("pulse");
    expect(cp.resolveAudioCaptureBackend(undefined, true)).toBe("control");
    expect(cp.selectAudioCaptureBackend).toBe(cp.resolveAudioCaptureBackend);
    expect(() => cp.resolveAudioCaptureBackend("bogus", true)).toThrow(/--audio-capture must be one of/);
  });

  test("capture parsing accepts direct and status-nested shapes and rejects failed/error captures", () => {
    const direct = cp.parseControlAudioCapture({ ok: true, ...controlCapture() });
    expect(direct).toMatchObject({
      active: true,
      failed: false,
      error: null,
      path: "/abs/recording-audio.wav",
      sample_rate: 44100,
      channels: 2,
      frames_written: 123,
      frames_pushed: 123,
      bytes_written: 984,
      started_stream_frame: 1000,
      ended_stream_frame: null,
      started_unix_ms: STARTED_UNIX_MS,
      started_tick: 123,
    });
    expect(direct.duration_seconds).toBeCloseTo(0.00279, 9);
    const nested = cp.parseControlAudioCapture({
      ok: true,
      live: true,
      output: { device: "devin_output", sample_rate: 44100, channels: 2, sample_format: "f32le" },
      capture: controlCapture({ active: false, ended_stream_frame: 1123 }),
    });
    expect(nested.active).toBe(false);
    expect(nested.ended_stream_frame).toBe(1123);
    expect(cp.parseControlAudioStatus({ ok: true, live: true, output: { device: "devin_output", sample_format: "f32le" }, capture: controlCapture() }))
      .toMatchObject({ live: true, output: { device: "devin_output", sample_format: "f32le" } });
    // failed/error captures fail even when the envelope says ok:true.
    expect(() => cp.parseControlAudioCapture({ ok: true, ...controlCapture({ failed: true }) })).toThrow(/failed=true/);
    expect(() => cp.parseControlAudioCapture({ ok: true, ...controlCapture({ error: "no live output" }) })).toThrow(/no live output/);
    expect(() => cp.parseControlAudioCapture({ ok: true, ...controlCapture({ error: "" }) })).not.toThrow();
    expect(() => cp.parseControlAudioCapture(controlCapture({ sample_rate: 0 }))).toThrow(/sample rate/);
    expect(() => cp.parseControlAudioCapture(controlCapture({ started_unix_ms: null }))).toThrow(/started_unix_ms/);
    expect(() => cp.parseControlAudioCapture(controlCapture({ frames_written: -1 }))).toThrow(/frames_written/);
    expect(() => cp.parseControlAudioCapture("not json")).toThrow(/must be a JSON object/);
  });

  test("metadata mapping keeps file bytes distinct from data bytes and copies counters", () => {
    const meta = controlMeta(1028); // 984 data bytes + 44-byte WAV header
    expect(meta).toMatchObject({
      capture_mode: "horizon_control_audio_api",
      audio_backend: "control",
      source: "devin_output",
      output_device: "devin_output",
      sample_format: "f32le",
      sample_rate: 44100,
      channels: 2,
      file: "recording-audio.wav",
      raw_path: "/out/recording-audio.wav",
      bytes: 1028,
      data_bytes: 984,
      bytes_written: 984,
      frames_written: 123,
      frames_pushed: 123,
      started_stream_frame: 1000,
      ended_stream_frame: null,
      started_tick: 123,
      capture_started_at_ms: STARTED_UNIX_MS,
      capture_stopped_at_ms: STARTED_UNIX_MS + 30000,
    });
    expect(meta.duration_seconds).toBeCloseTo(0.00279, 9);
    expect(meta.clock_sync.capture_mode).toBe("horizon_control_audio_api");
    expect(() => controlMeta(1028, { capture: { bytes_written: 0, frames_written: 0 } })).toThrow(/no audio data/);
    expect(() => controlMeta(100, { capture: { bytes_written: 984, frames_written: 123 } })).toThrow(/exceeds the WAV file size/);
  });

  test("manifest validation accepts control metadata and legacy pulse metadata unchanged", () => {
    const control = controlMeta(1028);
    const manifest = {
      version: 1,
      segments: [{ scene_id: "a", start_ms: 0, end_ms: 5000 }],
      recording_audio: structuredClone(control),
    };
    const validated = cp.validateRecordingManifest(structuredClone(manifest));
    expect(validated.recording_audio?.capture_mode).toBe("horizon_control_audio_api");
    expect(validated.recording_audio?.data_bytes).toBe(984);
    expect(validated.recording_audio?.bytes).toBe(1028);
    // Legacy pulse manifest (no new fields) still validates byte-for-byte.
    const legacy = structuredClone(control) as unknown as Record<string, unknown>;
    legacy["capture_mode"] = cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE;
    legacy["file"] = cp.RECORDING_AUDIO_FILENAME;
    delete legacy["data_bytes"];
    delete legacy["bytes_written"];
    delete legacy["frames_written"];
    delete legacy["frames_pushed"];
    delete legacy["started_stream_frame"];
    delete legacy["ended_stream_frame"];
    delete legacy["started_tick"];
    delete legacy["duration_seconds"];
    delete legacy["audio_backend"];
    delete legacy["output_device"];
    delete legacy["sample_format"];
    (legacy["clock_sync"] as Record<string, unknown>)["capture_mode"] = cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE;
    expect(cp.validateRecordingAudioMetadata(structuredClone(legacy))).toMatchObject({
      capture_mode: "live_recording_player_audio",
      bytes: 1028,
    });
    // Present-but-invalid optional counters are rejected.
    const badFrames = structuredClone(control) as unknown as { frames_written: number };
    badFrames.frames_written = -1;
    expect(() => cp.validateRecordingAudioMetadata(badFrames)).toThrow(/frames_written/);
    const oversizedData = structuredClone(control);
    oversizedData.data_bytes = 99999;
    expect(() => cp.validateRecordingAudioMetadata(oversizedData)).toThrow(/data_bytes.*<=.*bytes/s);
    const mismatchedSync = structuredClone(control);
    mismatchedSync.clock_sync.capture_mode = cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE;
    expect(() => cp.validateRecordingAudioMetadata(mismatchedSync)).toThrow(/must match the metadata capture_mode/);
  });

  test("manifest validation enforces control counter invariants only for control manifests", () => {
    // Consistent control counters validate: span 1000..1123 = 123
    // frames, 123 * 2ch * 4 = 984 data bytes = bytes_written.
    const consistent = controlMeta(1028, { capture: { ended_stream_frame: 1123 } });
    expect(cp.validateRecordingAudioMetadata(structuredClone(consistent))).toMatchObject({
      capture_mode: "horizon_control_audio_api",
      frames_written: 123,
      data_bytes: 984,
      bytes_written: 984,
      started_stream_frame: 1000,
      ended_stream_frame: 1123,
    });
    // Stream-frame span must equal frames_written.
    const badSpan = structuredClone(consistent);
    badSpan.ended_stream_frame = 9999;
    expect(() => cp.validateRecordingAudioMetadata(badSpan)).toThrow(/'ended_stream_frame' - 'started_stream_frame'.*must equal 'frames_written'/s);
    // data_bytes must equal frames_written * channels * 4.
    const badData = structuredClone(consistent);
    badData.data_bytes = 100;
    expect(() => cp.validateRecordingAudioMetadata(badData)).toThrow(/'data_bytes'.*must equal 'frames_written' \* channels \* 4/s);
    // bytes_written must equal data_bytes.
    const badWritten = structuredClone(consistent);
    badWritten.bytes_written = 100;
    expect(() => cp.validateRecordingAudioMetadata(badWritten)).toThrow(/'bytes_written'.*must equal 'data_bytes'/s);
    // The same inconsistencies are tolerated on legacy pulse manifests.
    const legacy = structuredClone(consistent) as unknown as Record<string, unknown>;
    legacy["capture_mode"] = cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE;
    legacy["ended_stream_frame"] = 9999;
    legacy["data_bytes"] = 100;
    legacy["bytes_written"] = 100;
    delete legacy["audio_backend"];
    (legacy["clock_sync"] as Record<string, unknown>)["capture_mode"] = cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE;
    expect(cp.validateRecordingAudioMetadata(structuredClone(legacy))).toMatchObject({
      capture_mode: "live_recording_player_audio",
    });
  });

  function makeFloatWav(
    samples: number[],
    opts: { sampleRate?: number; channels?: number; extraOddChunk?: boolean } = {},
  ): Buffer {
    const sampleRate = opts.sampleRate ?? 44100;
    const channels = opts.channels ?? 2;
    const data = Buffer.alloc(samples.length * 4);
    samples.forEach((value, i) => data.writeFloatLE(value, i * 4));
    const blockAlign = channels * 4;
    const fmt = Buffer.alloc(24);
    fmt.write("fmt ", 0, "ascii");
    fmt.writeUInt32LE(16, 4);
    fmt.writeUInt16LE(3, 8); // IEEE float
    fmt.writeUInt16LE(channels, 10);
    fmt.writeUInt32LE(sampleRate, 12);
    fmt.writeUInt32LE(sampleRate * blockAlign, 16);
    fmt.writeUInt16LE(blockAlign, 20);
    fmt.writeUInt16LE(32, 22);
    let extra = Buffer.alloc(0);
    if (opts.extraOddChunk) {
      extra = Buffer.alloc(12);
      extra.write("LIST", 0, "ascii");
      extra.writeUInt32LE(3, 4);
      extra.write("abc", 8, "ascii");
      extra[11] = 0; // pad byte for the odd chunk size
    }
    const dataHeader = Buffer.alloc(8);
    dataHeader.write("data", 0, "ascii");
    dataHeader.writeUInt32LE(data.length, 4);
    const riff = Buffer.alloc(12);
    riff.write("RIFF", 0, "ascii");
    riff.writeUInt32LE(36 + extra.length + data.length, 4);
    riff.write("WAVE", 8, "ascii");
    return Buffer.concat([riff, fmt, extra, dataHeader, data]);
  }

  test("WAV header parsing chunk-walks past extra chunks and reads float peak/RMS", () => {
    const canonical = makeFloatWav([0, 0.5, -1, 0.25], { sampleRate: 8000, channels: 1 });
    const info = cp.parseWavHeader(canonical);
    expect(info).toMatchObject({
      formatTag: 3,
      isFloat: true,
      channels: 1,
      sampleRate: 8000,
      bitsPerSample: 32,
      bytesPerSample: 4,
      dataOffset: 44,
      dataBytes: 16,
      frames: 4,
    });
    const withExtra = makeFloatWav([0.25, -0.5], { sampleRate: 8000, channels: 1, extraOddChunk: true });
    const extraInfo = cp.parseWavHeader(withExtra);
    expect(extraInfo.dataOffset).toBe(56);
    expect(extraInfo.dataBytes).toBe(8);
    expect(extraInfo.frames).toBe(2);
    const peak = cp.analyzeFloat32LePeak(canonical.subarray(44));
    expect(peak.peak).toBe(1);
    expect(peak.peak_dbfs).toBe(0);
    expect(peak.samples).toBe(4);
    const slice = cp.analyzeRecordingAudioPeak(canonical, {
      captureMode: cp.CONTROL_RECORDING_AUDIO_CAPTURE_MODE,
      offsetBytes: 4,
      byteLength: 4,
    });
    expect(slice.peak).toBeCloseTo(0.5, 9);
    expect(slice.samples).toBe(1);
    expect(cp.analyzeFloat32Peak).toBe(cp.analyzeFloat32LePeak);
    expect(() => cp.parseWavHeader(Buffer.from("not a wav file at all, nope nope"))).toThrow(/RIFF\/WAVE/);
  });

  test("float WAV trim math uses data bytes at 4 bytes/sample and excludes the header", () => {
    // 1.5s of stereo float32 at 44100Hz = 44100 * 1.5 * 2ch * 4 bytes.
    const dataBytes = 44100 * 1.5 * 8;
    const meta = controlMeta(dataBytes + 44, {
      capture: { bytes_written: dataBytes, frames_written: dataBytes / 8, frames_pushed: dataBytes / 8 },
    });
    const trim = cp.computeLiveRecordingAudioTrim({
      segmentStartMs: 0,
      framesFound: 24,
      fps: 12,
      captureOffsetMs: 0,
      recordingAudio: meta,
      captureBytes: meta.bytes,
    });
    expect(trim.capture_mode).toBe("horizon_control_audio_api");
    expect(trim.bytesPerSample).toBe(4);
    expect(trim.dataBytes).toBe(dataBytes);
    expect(trim.availableDurationSec).toBeCloseTo(1.5, 9);
    expect(trim.shortfallSec).toBeCloseTo(0.5, 9);
    // Without `data_bytes` metadata, the 44-byte upstream header is excluded.
    const bareMeta = structuredClone(meta);
    delete bareMeta.data_bytes;
    delete bareMeta.bytes_written;
    const fallback = cp.computeLiveRecordingAudioTrim({
      segmentStartMs: 0,
      framesFound: 24,
      fps: 12,
      captureOffsetMs: 0,
      recordingAudio: bareMeta,
      captureBytes: dataBytes + 44,
    });
    expect(fallback.availableDurationSec).toBeCloseTo(1.5, 9);
    // Explicit dataBytes wins over a whole-file captureBytes value.
    const explicit = cp.computeLiveRecordingAudioTrim({
      segmentStartMs: 0,
      framesFound: 24,
      fps: 12,
      captureOffsetMs: 0,
      captureMode: cp.CONTROL_RECORDING_AUDIO_CAPTURE_MODE,
      captureBytes: 44,
      dataBytes,
      sampleRate: 44100,
      channels: 2,
    });
    expect(explicit.availableDurationSec).toBeCloseTo(1.5, 9);
  });

  test("computeLiveRecordingAudioTrim returns the effective capture mode used for byte math", () => {
    // Explicit control mode with no sync/meta carrying a mode: the
    // returned capture_mode is control (not the pulse fallback), and
    // the byte math uses 4 bytes/sample.
    const explicitOnly = cp.computeLiveRecordingAudioTrim({
      segmentStartMs: 0,
      framesFound: 24,
      fps: 12,
      captureOffsetMs: 0,
      captureMode: cp.CONTROL_RECORDING_AUDIO_CAPTURE_MODE,
      captureBytes: 44 + 8000,
      sampleRate: 8000,
      channels: 1,
    });
    expect(explicitOnly.capture_mode).toBe("horizon_control_audio_api");
    expect(explicitOnly.bytesPerSample).toBe(4);
    expect(explicitOnly.dataBytes).toBe(8000);
    // An explicit mode wins over a sync carrying a different mode.
    const pulseSync = cp.buildRecordingAudioClockSync({
      captureStartedAtMs: STARTED_UNIX_MS,
      captureStoppedAtMs: STARTED_UNIX_MS + 30000,
      samples: [{ elapsed_ms: 0, wall_before_ms: STARTED_UNIX_MS, wall_after_ms: STARTED_UNIX_MS + 10 }],
      captureMode: cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE,
    });
    const explicitWins = cp.computeLiveRecordingAudioTrim({
      segmentStartMs: 0,
      framesFound: 8,
      fps: 8,
      clockSync: pulseSync,
      captureMode: cp.CONTROL_RECORDING_AUDIO_CAPTURE_MODE,
    });
    expect(explicitWins.capture_mode).toBe("horizon_control_audio_api");
    // Without an explicit mode the sync mode still propagates.
    const fromSync = cp.computeLiveRecordingAudioTrim({
      segmentStartMs: 0,
      framesFound: 8,
      fps: 8,
      clockSync: structuredClone(pulseSync),
    });
    expect(fromSync.capture_mode).toBe(cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE);
  });

  test("control WAV segment argv omits raw input overrides; legacy raw argv is unchanged", () => {
    const argv = cp.buildAudioSegmentProcessingArgs({
      ffmpegPath: "ffmpeg",
      rawPath: "/out/recording-audio.wav",
      outPath: "/out/audio/segment-000-village.wav",
      trim: { trimStartSec: 0.6, trimEndSec: 0.85, targetDurationSec: 0.25 },
      captureMode: cp.CONTROL_RECORDING_AUDIO_CAPTURE_MODE,
    });
    expect(argv).toEqual([
      "ffmpeg", "-y",
      "-i", "/out/recording-audio.wav",
      "-af", "atrim=start=0.6:end=0.85,asetpts=PTS-STARTPTS,apad,atrim=end=0.25,asetpts=PTS-STARTPTS,aresample=44100",
      "-c:a", "pcm_s16le", "/out/audio/segment-000-village.wav",
    ]);
    expect(argv.slice(0, argv.indexOf("-i"))).toEqual(["ffmpeg", "-y"]);
    expect(argv.join(" ")).not.toContain("atempo");
    // Detection also works from the trim's capture_mode + .wav suffix alone.
    const byTrimMode = cp.buildAudioSegmentProcessingArgs({
      ffmpegPath: "ffmpeg",
      rawPath: "/out/recording-audio.wav",
      outPath: "/o.wav",
      trim: { trimStartSec: 0, trimEndSec: 1, targetDurationSec: 1, capture_mode: cp.CONTROL_RECORDING_AUDIO_CAPTURE_MODE },
    });
    expect(byTrimMode.slice(0, byTrimMode.indexOf("-i"))).toEqual(["ffmpeg", "-y"]);
    // Legacy pulse argv keeps its exact historical shape.
    const legacy = cp.buildAudioSegmentProcessingArgs({
      ffmpegPath: "ffmpeg",
      rawPath: "/out/recording-audio.raw",
      outPath: "/out/audio/segment-000-village.wav",
      trim: { trimStartSec: 0.6, trimEndSec: 0.85, targetDurationSec: 0.25 },
      captureMode: cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE,
    });
    expect(legacy).toEqual([
      "ffmpeg", "-y", "-f", "s16le", "-ar", "44100", "-ac", "2",
      "-i", "/out/recording-audio.raw",
      "-af", "atrim=start=0.6:end=0.85,asetpts=PTS-STARTPTS,apad,atrim=end=0.25,asetpts=PTS-STARTPTS,aresample=44100",
      "-c:a", "pcm_s16le", "/out/audio/segment-000-village.wav",
    ]);
  });

  test("ControlAudioCapture start/stop drives audio record commands and reports file vs data bytes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-control-audio-"));
    try {
      const wavPath = path.join(dir, cp.RECORDING_AUDIO_CONTROL_FILENAME);
      const samples = new Array<number>(123 * 2).fill(0.25);
      const commands: string[] = [];
      const control = async (line: string) => {
        commands.push(line);
        if (line.startsWith("audio record start ")) {
          const target = line.slice("audio record start ".length);
          expect(target).toBe(wavPath);
          return { ok: true, ...controlCapture({ path: target, frames_written: 0, frames_pushed: 0, bytes_written: 0, duration_seconds: 0 }) };
        }
        if (line === "audio record stop") {
          writeFileSync(wavPath, makeFloatWav(samples));
          return {
            ok: true,
            ...controlCapture({ path: wavPath, active: false, frames_written: 123, frames_pushed: 123, bytes_written: 984, ended_stream_frame: 1123 }),
          };
        }
        throw new Error(`unexpected command ${line}`);
      };
      const handle = await cp.startControlAudioCapture({ control, wavPath, nowFn: () => STARTED_UNIX_MS + 30000 });
      expect(handle.startedAtMs).toBe(STARTED_UNIX_MS);
      expect(handle.sampleRate).toBe(44100);
      expect(handle.channels).toBe(2);
      expect(handle.captureMode).toBe("horizon_control_audio_api");
      const stopped = await handle.stop();
      expect(stopped.bytes).toBe(44 + 984);
      expect(stopped.dataBytes).toBe(984);
      expect(stopped.startedAtMs).toBe(STARTED_UNIX_MS);
      expect(stopped.capture?.frames_written).toBe(123);
      expect(stopped.capture?.ended_stream_frame).toBe(1123);
      const again = await handle.stop();
      expect(again).toBe(stopped);
      expect(commands).toEqual([`audio record start ${wavPath}`, "audio record stop"]);
      expect(cp.startHorizonControlAudioCapture).toBe(cp.startControlAudioCapture);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ControlAudioCapture rejects failed starts, zero-data stops, and terminate cleans up", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-control-audio-fail-"));
    try {
      const wavPath = path.join(dir, "recording-audio.wav");
      const failedCommands: string[] = [];
      const failing = async (line: string) => {
        failedCommands.push(line);
        return { ok: true, ...controlCapture({ path: wavPath, failed: true, error: "no live output stream" }) };
      };
      await expect(cp.startControlAudioCapture({ control: failing, wavPath })).rejects.toThrow(/no live output stream/);
      // The start command was sent but its reply failed validation, so
      // cleanup still makes a best-effort direct stop attempt.
      expect(failedCommands).toEqual([`audio record start ${wavPath}`, "audio record stop"]);

      // Zero-data stop: header-only WAV with bytes_written=0 is rejected.
      const zeroCommands: string[] = [];
      const zeroControl = async (line: string) => {
        zeroCommands.push(line);
        if (line.startsWith("audio record start ")) {
          return { ok: true, ...controlCapture({ path: wavPath, frames_written: 0, bytes_written: 0 }) };
        }
        writeFileSync(wavPath, makeFloatWav([]));
        return { ok: true, ...controlCapture({ path: wavPath, active: false, frames_written: 0, frames_pushed: 0, bytes_written: 0 }) };
      };
      const zeroHandle = await cp.startControlAudioCapture({ control: zeroControl, wavPath });
      await expect(zeroHandle.stop()).rejects.toThrow(/no audio data/);
      expect(zeroCommands).toEqual([`audio record start ${wavPath}`, "audio record stop"]);

      // terminate() on an active capture asks the client to stop (best-effort).
      const termCommands: string[] = [];
      const termControl = async (line: string) => {
        termCommands.push(line);
        if (line.startsWith("audio record start ")) return { ok: true, ...controlCapture({ path: wavPath }) };
        writeFileSync(wavPath, makeFloatWav([0.1, 0.1]));
        return { ok: true, ...controlCapture({ path: wavPath, active: false, frames_written: 1, bytes_written: 8 }) };
      };
      const termHandle = await cp.startControlAudioCapture({ control: termControl, wavPath });
      await termHandle.terminate();
      expect(termCommands).toEqual([`audio record start ${wavPath}`, "audio record stop"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ControlAudioCapture path validation rejects newline injection and non-round-trippable whitespace, allows single spaces", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-control-path-"));
    try {
      const neverCalled = async () => {
        throw new Error("control must not be called for an invalid path");
      };
      // Newline/CR/NUL injection into the newline-delimited control line.
      for (const bad of [`${dir}/a.wav\n audio record stop`, `${dir}/a.wav\revil`, `${dir}/a\u0000.wav`]) {
        expect(() => new cp.ControlAudioCapture({ control: neverCalled, wavPath: bad })).toThrow(/must not contain NUL, CR, or LF/);
        await expect(cp.startControlAudioCapture({ control: neverCalled, wavPath: bad })).rejects.toThrow(/must not contain NUL, CR, or LF/);
      }
      // Remaining control characters.
      expect(() => new cp.ControlAudioCapture({ control: neverCalled, wavPath: `${dir}/a\u0007.wav` })).toThrow(/control characters/);
      // Tabs/other non-space whitespace cannot round-trip split_whitespace + join(" ").
      expect(() => new cp.ControlAudioCapture({ control: neverCalled, wavPath: `${dir}/a\tb.wav` })).toThrow(/non-space whitespace/);
      // Leading/trailing and repeated spaces cannot round-trip either.
      expect(() => new cp.ControlAudioCapture({ control: neverCalled, wavPath: ` ${dir}/a.wav` })).toThrow(/leading or trailing spaces/);
      expect(() => new cp.ControlAudioCapture({ control: neverCalled, wavPath: `${dir}/a.wav ` })).toThrow(/leading or trailing spaces/);
      expect(() => new cp.ControlAudioCapture({ control: neverCalled, wavPath: `${dir}/a  b.wav` })).toThrow(/repeated spaces/);
      // The exported validator agrees and returns valid paths unchanged.
      expect(cp.validateControlAudioCapturePath(`${dir}/recording-audio.wav`)).toBe(`${dir}/recording-audio.wav`);
      expect(() => cp.validateControlAudioCapturePath(`${dir}/a\nb.wav`)).toThrow(/NUL, CR, or LF/);

      // Ordinary single spaces inside the path are supported end to end.
      const spacedPath = path.join(dir, "my recording audio.wav");
      const commands: string[] = [];
      const control = async (line: string) => {
        commands.push(line);
        if (line.startsWith("audio record start ")) {
          const target = line.slice("audio record start ".length);
          expect(target).toBe(spacedPath);
          return { ok: true, ...controlCapture({ path: target, frames_written: 0, frames_pushed: 0, bytes_written: 0 }) };
        }
        writeFileSync(spacedPath, makeFloatWav([0.25, 0.25]));
        return { ok: true, ...controlCapture({ path: spacedPath, active: false, frames_written: 1, frames_pushed: 1, bytes_written: 8, ended_stream_frame: 1001 }) };
      };
      const handle = await cp.startControlAudioCapture({ control, wavPath: spacedPath });
      expect(handle.wavPath).toBe(spacedPath);
      const stopped = await handle.stop();
      expect(stopped.bytes).toBe(44 + 8);
      expect(commands).toEqual([`audio record start ${spacedPath}`, "audio record stop"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ControlAudioCapture rejects a start reply path that canonicalizes elsewhere and stops the capture", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-control-mismatch-"));
    try {
      const wavPath = path.join(dir, "recording-audio.wav");
      const otherPath = path.join(dir, "elsewhere.wav");
      const commands: string[] = [];
      const control = async (line: string) => {
        commands.push(line);
        // Start reply names a different destination than requested.
        return { ok: true, ...controlCapture({ path: otherPath }) };
      };
      await expect(cp.startControlAudioCapture({ control, wavPath })).rejects.toThrow(/does not match the requested WAV path/);
      expect(commands).toEqual([`audio record start ${wavPath}`, "audio record stop"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ControlAudioCapture malformed start reply still sends a best-effort stop and keeps the original error", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-control-malformed-"));
    try {
      const wavPath = path.join(dir, "recording-audio.wav");
      const commands: string[] = [];
      const control = async (line: string) => {
        commands.push(line);
        if (line.startsWith("audio record start ")) return "this is not a capture object";
        return { ok: true, ...controlCapture({ path: wavPath, active: false }) };
      };
      await expect(cp.startControlAudioCapture({ control, wavPath })).rejects.toThrow(/must be a JSON object/);
      expect(commands).toEqual([`audio record start ${wavPath}`, "audio record stop"]);

      // A failing cleanup stop must not mask the original start error.
      const commands2: string[] = [];
      const control2 = async (line: string) => {
        commands2.push(line);
        if (line.startsWith("audio record start ")) return { ok: true, ...controlCapture({ path: wavPath, failed: true, error: "no live output stream" }) };
        throw new Error("stop exploded");
      };
      await expect(cp.startControlAudioCapture({ control: control2, wavPath })).rejects.toThrow(/no live output stream/);
      expect(commands2).toEqual([`audio record start ${wavPath}`, "audio record stop"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("processAudioSegments trims a float WAV sidecar, measures peaks, and keeps the control mode", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-control-proc-"));
    try {
      // Mono 8kHz float WAV: 1s loud (0.5) + 1s silent.
      const sidecar = path.join(dir, cp.RECORDING_AUDIO_CONTROL_FILENAME);
      const samples = [...new Array<number>(8000).fill(0.5), ...new Array<number>(8000).fill(0)];
      const wav = makeFloatWav(samples, { sampleRate: 8000, channels: 1 });
      writeFileSync(sidecar, wav);
      const meta = cp.buildControlRecordingAudioMetadata({
        capture: controlCapture({
          path: sidecar,
          sample_rate: 8000,
          channels: 1,
          frames_written: 16000,
          frames_pushed: 16000,
          bytes_written: 64000,
          duration_seconds: 2,
        }),
        fileBytes: wav.length,
        stoppedAtMs: STARTED_UNIX_MS + 30000,
        clockSync: controlClockSync(),
        rawPath: sidecar,
      });
      const trimA = cp.computeLiveRecordingAudioTrim({
        segmentStartMs: 0, framesFound: 8, fps: 8, captureOffsetMs: 0,
        recordingAudio: meta, captureBytes: wav.length,
      });
      const trimB = cp.computeLiveRecordingAudioTrim({
        segmentStartMs: 1000, framesFound: 8, fps: 8, captureOffsetMs: 0,
        recordingAudio: meta, captureBytes: wav.length,
      });
      expect(trimA.availableDurationSec).toBeCloseTo(2, 9);
      expect(trimA.shortfallSec).toBe(0);
      const calls: string[][] = [];
      const runner: cp.CommandRunnerFn = async (cmd) => {
        calls.push([...cmd]);
        writeFileSync(cmd[cmd.length - 1] as string, "wav-bytes");
        return { code: 0, stdout: "", stderr: "" };
      };
      const combined = path.join(dir, "combined.wav");
      const outcome = await cp.processAudioSegments(runner, {
        ffmpegPath: "ffmpeg",
        segments: [
          { sceneId: "a", segmentIndex: 0, source: meta.source, rawPath: sidecar, processedPath: path.join(dir, "s0.wav"), trim: trimA },
          { sceneId: "b", segmentIndex: 1, source: meta.source, rawPath: sidecar, processedPath: path.join(dir, "s1.wav"), trim: trimB },
        ],
        combinedPath: combined,
        recordingAudio: meta,
      });
      expect(outcome.capture_mode).toBe("horizon_control_audio_api");
      expect(outcome.audio_backend).toBe("control");
      expect(outcome.backend).toBe("control");
      expect(outcome.sample_rate).toBe(8000);
      expect(outcome.segments[0]?.peak).toBeCloseTo(0.5, 9);
      expect(outcome.segments[1]?.peak).toBe(0);
      expect(outcome.segments[1]?.warnings.join(" ")).toMatch(/silent audio/);
      for (const call of calls.slice(0, 2)) {
        expect(call.slice(0, call.indexOf("-i"))).toEqual(["ffmpeg", "-y"]);
        expect(call.join(" ")).not.toContain("atempo");
      }
      // A 1s window at the very end of a 2s capture has no shortfall;
      // the header is never counted as audio (available stays 2s).
      expect(outcome.segments[0]?.padded_sec).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("processAudioSegments segment metadata uses the effective capture mode when the trim lacks one", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-control-segmode-"));
    try {
      const sidecar = path.join(dir, cp.RECORDING_AUDIO_CONTROL_FILENAME);
      const samples = new Array<number>(8000).fill(0.5);
      const wav = makeFloatWav(samples, { sampleRate: 8000, channels: 1 });
      writeFileSync(sidecar, wav);
      const meta = cp.buildControlRecordingAudioMetadata({
        capture: controlCapture({
          path: sidecar,
          sample_rate: 8000,
          channels: 1,
          frames_written: 8000,
          frames_pushed: 8000,
          bytes_written: 32000,
          duration_seconds: 1,
        }),
        fileBytes: wav.length,
        stoppedAtMs: STARTED_UNIX_MS + 30000,
        clockSync: controlClockSync(),
        rawPath: sidecar,
      });
      const trim = cp.computeLiveRecordingAudioTrim({
        segmentStartMs: 0, framesFound: 8, fps: 8, captureOffsetMs: 0,
        recordingAudio: meta, captureBytes: wav.length,
      });
      const trimNoMode = { ...trim, capture_mode: undefined } as unknown as cp.LiveRecordingAudioTrim;
      const runner: cp.CommandRunnerFn = async (cmd) => {
        writeFileSync(cmd[cmd.length - 1] as string, "wav-bytes");
        return { code: 0, stdout: "", stderr: "" };
      };
      const outcome = await cp.processAudioSegments(runner, {
        ffmpegPath: "ffmpeg",
        segments: [
          { sceneId: "a", segmentIndex: 0, source: meta.source, rawPath: sidecar, processedPath: path.join(dir, "s0.wav"), trim: trimNoMode },
        ],
        combinedPath: path.join(dir, "combined.wav"),
        recordingAudio: meta,
        captureMode: cp.CONTROL_RECORDING_AUDIO_CAPTURE_MODE,
      });
      expect(outcome.capture_mode).toBe("horizon_control_audio_api");
      expect(outcome.segments[0]?.capture_mode).toBe("horizon_control_audio_api");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("control sidecar resolution requires the exact WAV file size", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-control-sidecar-"));
    try {
      const outDir = path.join(dir, "out");
      mkdirSync(outDir, { recursive: true });
      const manifestPath = path.join(dir, "recording-manifest.json");
      const mcprPath = path.join(dir, "multibiome.mcpr");
      const wav = makeFloatWav([0.1, 0.2], { sampleRate: 8000, channels: 1 });
      const meta = cp.buildControlRecordingAudioMetadata({
        capture: controlCapture({ path: path.join(outDir, "recording-audio.wav"), sample_rate: 8000, channels: 1, bytes_written: 8, frames_written: 2, frames_pushed: 2 }),
        fileBytes: wav.length,
        stoppedAtMs: STARTED_UNIX_MS + 30000,
        clockSync: controlClockSync(),
        rawPath: path.join(outDir, "recording-audio.wav"),
      });
      const manifest: cp.RecordingManifest = {
        version: 1,
        recording_name: "multibiome",
        mcpr_path: mcprPath,
        generated_at: "2026-01-01T00:00:00.000Z",
        segments: [{ scene_id: "a", start_ms: 0, end_ms: 5000 } as cp.RecordingSegment],
        recording_audio: meta,
      };
      await expect(cp.assertRecordingAudioSidecarForExport({ outDir, manifestPath, mcprPath, manifest })).rejects.toThrow(
        /sidecar recording-audio\.wav was not found/,
      );
      writeFileSync(path.join(outDir, "recording-audio.wav"), wav.subarray(0, wav.length - 4));
      await expect(cp.assertRecordingAudioSidecarForExport({ outDir, manifestPath, mcprPath, manifest })).rejects.toThrow(/does not match/);
      writeFileSync(path.join(outDir, "recording-audio.wav"), wav);
      const ok = await cp.assertRecordingAudioSidecarForExport({ outDir, manifestPath, mcprPath, manifest });
      // `bytes` is the exact file size (header included), as for pulse.
      expect(ok.bytes).toBe(wav.length);
      expect(ok.metadata.data_bytes).toBe(8);
      expect(ok.metadata.capture_mode).toBe("horizon_control_audio_api");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("opt-in audio: PulseAudioCapture wrapper (fake spawn)", () => {
  // ffmpeg reports the Pulse input origin in its stderr header under
  // `-wallclock 1`: start 50.005s => 50005 epoch ms, deliberately
  // distinct from the fake process-spawn times below (49000).
  const HEADER_50005 =
    "Input #0, pulse, from 'devin_output.monitor':\n" +
    "  Duration: N/A, start: 50.005, bitrate: 1411 kb/s\n" +
    "    Stream #0:0: Audio: pcm_s16le, 44100 Hz, stereo, s16, 1411 kb/s\n";

  function fakeProc(onKill?: (proc: EventEmitter) => void) {
    const proc = new EventEmitter() as EventEmitter & {
      pid: number;
      stdout: EventEmitter;
      stderr: EventEmitter;
      killedWith: string | null;
    };
    proc.pid = 4242;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.killedWith = null;
    (proc as unknown as { kill: (signal: string) => boolean }).kill = (signal: string) => {
      proc.killedWith = signal;
      setTimeout(() => proc.emit("exit", null), 0);
      onKill?.(proc);
      return true;
    };
    return proc;
  }

  function emitSoon(proc: ReturnType<typeof fakeProc>, text: string): void {
    setTimeout(() => proc.stderr.emit("data", Buffer.from(text)), 0);
  }

  function sequenceNow(values: number[]): () => number {
    let index = 0;
    return () => values[Math.min(index++, values.length - 1)] as number;
  }

  type FakeProc = ReturnType<typeof fakeProc>;
  function asSpawnFn(proc: FakeProc): NonNullable<cp.AudioCaptureStartOptions["spawnFn"]> {
    return (() => proc) as unknown as NonNullable<cp.AudioCaptureStartOptions["spawnFn"]>;
  }

  test("ffmpeg Pulse input header start: parses to epoch ms; missing/malformed parses to null", () => {
    expect(
      cp.parseFfmpegPulseStreamStartMs(
        "Input #0, pulse, from 'devin_output.monitor':\n  Duration: N/A, start: 1796825786.353872, bitrate: 1411 kb/s\n",
      ),
    ).toBe(1796825786354);
    expect(cp.parseFfmpegPulseStreamStartMs("  Duration: 00:00:02.00, start: 1796825786, bitrate: 1411 kb/s")).toBe(1796825786000);
    expect(cp.parseFfmpegPulseStreamStartMs(HEADER_50005)).toBe(50005);
    expect(cp.parseFfmpegPulseStreamStartMs("Connection refused")).toBeNull();
    expect(cp.parseFfmpegPulseStreamStartMs("")).toBeNull();
    expect(cp.parseFfmpegPulseStreamStartMs("  Duration: N/A, start: N/A, bitrate: 0 kb/s")).toBeNull();
    expect(cp.parseFfmpegPulseStreamStartMs("  Duration: N/A, start: -1.5, bitrate: 0 kb/s")).toBeNull();
    expect(cp.parseFfmpegPulseStreamStartMs("  Duration: N/A, start: 0, bitrate: 0 kb/s")).toBeNull();
    expect(cp.parsePulseAudioStreamStartMs).toBe(cp.parseFfmpegPulseStreamStartMs);
    expect(cp.parseAudioCaptureStreamStartMs).toBe(cp.parseFfmpegPulseStreamStartMs);
    expect(cp.parseFfmpegStreamStartMs).toBe(cp.parseFfmpegPulseStreamStartMs);
  });

  test("stop() terminates, reports bytes, uses the parsed stream-start (not spawn), and feeds clock-sync/trim", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-cap-"));
    try {
      const rawPath = path.join(dir, "segment-000-a.raw");
      writeFileSync(rawPath, Buffer.alloc(1764));
      const proc = fakeProc();
      let seenCmd: string[] = [];
      const capture = await cp.startPulseAudioCapture({
        ffmpegPath: "ffmpeg",
        source: "devin_output.monitor",
        rawPath,
        streamStartTimeoutMs: 1000,
        // 49000 at spawn (constructor), then 80000 at stop: the parsed
        // 50005 origin must be used, never either spawn/stop read.
        nowFn: sequenceNow([49000, 80000]),
        spawnFn: (cmd) => {
          seenCmd = [...cmd];
          emitSoon(proc, HEADER_50005);
          return proc as unknown as ReturnType<NonNullable<cp.AudioCaptureStartOptions["spawnFn"]>>;
        },
      });
      expect(seenCmd).toEqual([
        "ffmpeg", "-y", "-f", "pulse", "-wallclock", "1", "-fragment_size", "4096", "-frame_size", "1024",
        "-i", "devin_output.monitor",
        "-f", "s16le", "-ac", "2", "-ar", "44100", rawPath,
      ]);
      // Process spawn stays distinct from the parsed stream origin.
      expect(capture.processSpawnedAtMs).toBe(49000);
      expect(capture.process_spawned_at_ms).toBe(49000);
      expect(capture.startedAtMs).toBe(50005);
      expect(capture.streamStartedAtMs).toBe(50005);
      expect(capture.stream_started_at_ms).toBe(50005);
      const stopped = await capture.stop();
      expect(proc.killedWith).toBe("SIGTERM");
      expect(stopped.bytes).toBe(1764);
      expect(stopped.rawPath).toBe(rawPath);
      expect(stopped.startedAtMs).toBe(50005);
      expect(stopped.started_at_ms).toBe(50005);
      expect(stopped.streamStartedAtMs).toBe(50005);
      expect(stopped.stream_started_at_ms).toBe(50005);
      expect(stopped.processSpawnedAtMs).toBe(49000);
      expect(stopped.process_spawned_at_ms).toBe(49000);
      expect(stopped.stoppedAtMs).toBe(80000);
      // Clock-sync/trim is anchored on the parsed 50005 origin: the
      // sample's zero interval is [52000, 52010] at elapsed 2000ms, so
      // recording-zero is its midpoint 52005 and capture_offset_ms is
      // 52005 - 50005 = 2000ms. A
      // spawn-time origin (49000) would wrongly give 3005ms / 3.005s.
      const sync = cp.buildRecordingAudioClockSync({
        captureStartedAtMs: stopped.startedAtMs,
        captureStoppedAtMs: stopped.stoppedAtMs,
        samples: [{ elapsed_ms: 2000, wall_before_ms: 54000, wall_after_ms: 54010 }],
      });
      expect(sync).toMatchObject({ capture_started_at_ms: 50005, recording_zero_wall_ms: 52005, capture_offset_ms: 2000 });
      const trim = cp.computeLiveRecordingAudioTrim({ segmentStartMs: 0, framesFound: 8, fps: 8, clockSync: sync });
      expect(trim.trimStartSec).toBeCloseTo(2, 9);
      expect(trim.captureOffsetMs).toBe(2000);
      // The persisted metadata carries the parsed origin, with spawn kept separate.
      const meta = cp.validateRecordingAudioMetadata({
        capture_mode: cp.LIVE_RECORDING_AUDIO_CAPTURE_MODE,
        source: "devin_output.monitor",
        sample_rate: 44100,
        channels: 2,
        file: cp.RECORDING_AUDIO_FILENAME,
        raw_path: rawPath,
        bytes: stopped.bytes,
        capture_started_at_ms: stopped.startedAtMs,
        capture_stopped_at_ms: stopped.stoppedAtMs,
        process_spawned_at_ms: stopped.process_spawned_at_ms,
        clock_sync: sync,
      });
      expect(meta.capture_started_at_ms).toBe(50005);
      expect(meta.process_spawned_at_ms).toBe(49000);
      expect(meta.clock_sync.capture_started_at_ms).toBe(50005);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stop() fails clearly when the capture produced no bytes (valid header present)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-cap-"));
    try {
      const rawPath = path.join(dir, "segment-000-a.raw");
      const proc = fakeProc();
      const capture = new cp.PulseAudioCapture({
        ffmpegPath: "ffmpeg",
        source: "devin_output.monitor",
        rawPath,
        nowFn: sequenceNow([49000, 80000]),
        spawnFn: () => {
          emitSoon(proc, HEADER_50005);
          return proc as unknown as ReturnType<NonNullable<cp.AudioCaptureStartOptions["spawnFn"]>>;
        },
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(capture.startedAtMs).toBe(50005);
      await expect(capture.stop()).rejects.toThrow(/produced no bytes.*devin_output\.monitor/s);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("start fails (bounded) when no stream-start header arrives, rather than falling back to spawn", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-cap-"));
    try {
      const proc = fakeProc();
      await expect(
        cp.startPulseAudioCapture({
          ffmpegPath: "ffmpeg",
          source: "devin_output.monitor",
          rawPath: path.join(dir, "x.raw"),
          streamStartTimeoutMs: 60,
          nowFn: () => 49000,
          spawnFn: asSpawnFn(proc),
        }),
      ).rejects.toThrow(
        /stream-start timed out after 60ms: missing ffmpeg Pulse input header.*process_spawned_at_ms=49000.*refusing to fall back to process spawn time/s,
      );
      // The failed start terminates the recorder instead of leaving it running.
      expect(proc.killedWith).toBe("SIGKILL");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("start fails clearly on a malformed stream-start header, rather than falling back to spawn", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-cap-"));
    try {
      const proc = fakeProc();
      await expect(
        cp.startPulseAudioCapture({
          ffmpegPath: "ffmpeg",
          source: "devin_output.monitor",
          rawPath: path.join(dir, "x.raw"),
          streamStartTimeoutMs: 1000,
          nowFn: () => 49000,
          spawnFn: () => {
            emitSoon(proc, "  Duration: N/A, start: N/A, bitrate: 0 kb/s\n");
            return proc as unknown as ReturnType<NonNullable<cp.AudioCaptureStartOptions["spawnFn"]>>;
          },
        }),
      ).rejects.toThrow(/malformed ffmpeg Pulse input stream-start header.*N\/A.*refusing to fall back to process spawn time/s);
      expect(proc.killedWith).toBe("SIGKILL");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stop() with bytes but no stream-start header fails rather than using spawn time", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-cap-"));
    try {
      const rawPath = path.join(dir, "segment-000-a.raw");
      writeFileSync(rawPath, Buffer.alloc(1764));
      const proc = fakeProc();
      const capture = new cp.PulseAudioCapture({
        ffmpegPath: "ffmpeg",
        source: "devin_output.monitor",
        rawPath,
        nowFn: sequenceNow([49000, 80000]),
        spawnFn: asSpawnFn(proc),
      });
      expect(capture.processSpawnedAtMs).toBe(49000);
      expect(capture.streamStartedAtMs).toBeNull();
      await expect(capture.stop()).rejects.toThrow(
        /missing ffmpeg Pulse input stream-start header.*process_spawned_at_ms=49000.*refusing to fall back to process spawn time/s,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("start fails when ffmpeg exits during startup even after a valid header arrived", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-cap-"));
    try {
      const proc = fakeProc();
      await expect(
        cp.startPulseAudioCapture({
          ffmpegPath: "ffmpeg",
          source: "devin_output.monitor",
          rawPath: path.join(dir, "x.raw"),
          streamStartTimeoutMs: 1000,
          spawnFn: () => {
            emitSoon(proc, HEADER_50005);
            setTimeout(() => proc.emit("exit", 1), 0);
            return proc as unknown as ReturnType<NonNullable<cp.AudioCaptureStartOptions["spawnFn"]>>;
          },
        }),
      ).rejects.toThrow(/exited during startup/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("startup failure (ffmpeg exits before the header during the wait) fails the start", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cinevid-cap-"));
    try {
      const proc = fakeProc();
      await expect(
        cp.startPulseAudioCapture({
          ffmpegPath: "ffmpeg",
          source: "devin_output.monitor",
          rawPath: path.join(dir, "x.raw"),
          startupGraceMs: 1000,
          spawnFn: () => {
            emitSoon(proc, "Connection refused\n");
            setTimeout(() => proc.emit("exit", 1), 0);
            return proc as unknown as ReturnType<NonNullable<cp.AudioCaptureStartOptions["spawnFn"]>>;
          },
        }),
      ).rejects.toThrow(/exited during startup.*missing ffmpeg Pulse input stream-start header/s);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("exportSceneSegment: no audio capture during export (fake native client)", () => {
  // Export never captures game audio anymore: live recording audio
  // is captured during native recording and only trimmed (by the
  // export phase, after all segments) from the whole-record sidecar.
  // The old per-step capture/timestamp/alignment path is removed.
  function segmentInput(): cp.ExportSegmentInput {
    return {
      exportCamera: "pose",
      warmupMs: 0,
      sceneId: "test_scene",
      segmentIndex: 0,
      seekMs: 5000,
      durationMs: 4000,
      frames: 2,
      fps: 8,
      width: 640,
      height: 360,
      shot: baseShot(),
      center: CENTER,
      shotDefaults: { fov: 55, roll: 0 },
      expectedPlayerPosition: [10, 80, 0],
      replaySpeed: 1,
    };
  }

  function poseClient(totalFrames: number) {
    const state = { started: false, stepped: 0, polls: 0 };
    const client = new FakeNativeControl(async (line) => {
      if (line.startsWith("export start")) {
        state.started = true;
        state.stepped = 0;
        state.polls = 0;
        return { state: "held", held: true, queued: false };
      }
      if (line.startsWith("camera pose")) return { ok: true };
      if (line === "export step 1") {
        state.stepped += 1;
        state.polls = 0;
        return { ok: true };
      }
      if (line === "export status") {
        if (!state.started) return { state: "idle" };
        if (state.stepped === 0) return { state: "held", held: true, queued: false };
        state.polls += 1;
        if (state.polls === 1) {
          return { state: "queued", queued: true, held: false, frames_done: state.stepped, frames_total: totalFrames };
        }
        if (state.stepped >= totalFrames) {
          return { state: "idle", held: false, queued: false, frames_done: state.stepped, frames_total: totalFrames };
        }
        return { state: "held", held: true, queued: false, frames_done: state.stepped, frames_total: totalFrames };
      }
      if (line === "studio replay status") return { position_ms: 5000 };
      if (line === "status") return WORLD_READY;
      return { ok: true };
    });
    return { client, state };
  }

  test("pose export completes with no audio field and no capture side effects", async () => {
    const clock = fakeClock();
    const { client } = poseClient(2);
    const result = await cp.exportSceneSegment(client, segmentInput(), {
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      minWaitMs: 0,
      pollMs: 10,
      timeoutMs: 5000,
      snapshotFrames: async () => new Set<string>(),
      collectFrames: async () => ["/frames/frame2.png", "/frames/frame10.png"],
    });
    expect(result.passed).toBe(true);
    expect(result.error).toBeNull();
    expect("audio" in result).toBe(false);
    expect(result.commands.filter((line) => line.startsWith("camera pose"))).toHaveLength(2);
    expect(result.commands.filter((line) => line === "export step 1")).toHaveLength(2);
  });
});
{}