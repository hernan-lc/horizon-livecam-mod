/**
 * Tests for tools/verify_audio_parity.ts (Bun test).
 *
 * Pure/synthetic only: no Horizon client, server, ffmpeg, or PulseAudio
 * is launched. PCM fixtures are deterministic stereo s16le sine bursts
 * (with optional low-level noise, sparse clicks, and sustained
 * low-level noise bursts shaped like the observed misdetection)
 * shaped like the fixed cue matrix, fed through the production detector
 * and comparator. Coverage: CLI parsing/validation, eye-pose cue-matrix
 * and priming-command construction (prime-only positive `min_volume`
 * delivery floor vs no-`min_volume` matrix cues), priming-slack/pose-tolerance
 * constants, observed-pose parsing/gating from status replies,
 * noise-aware cue detection, the pre-cue guard measurement and
 * early-onset rejection, report shape, and pass/failure comparisons
 * for cue count, onset intervals, level tolerances, stereo reversal,
 * and centeredness warnings. (Priming itself is integration behavior;
 * only its pure command builder and timing constants are covered here.)
 */

import { describe, expect, test } from "bun:test";
import {
  analyzeStereoPcm,
  assertObservedPoseMatches,
  buildCueCommands,
  buildCueMatrix,
  buildParityReport,
  buildPrimeCommands,
  buildPrimeStopCommand,
  compareCueParity,
  compactParitySummary,
  CUE_MIN_RMS_THRESHOLD,
  CUE_VOLUME,
  DEFAULT_VERIFY_POSE,
  EARLY_CUE_TOLERANCE_MS,
  expectedEyePosition,
  main,
  measurePreCueAudio,
  PARITY_TOLERANCES,
  parseObservedPose,
  parseVerifyAudioParityArgs,
  POSE_READY_MIN_WAIT_MS,
  POSE_TOLERANCE_HORIZONTAL_BLOCKS,
  POSE_TOLERANCE_VERTICAL_BLOCKS,
  preCueIsSignificant,
  PRIME_CUE_COUNT,
  PRIME_MIN_VOLUME,
  PRIME_SETTLE_MS,
  PRIME_SLACK_MS,
  PRIME_SPACING_MS,
  PRIME_TAIL_WAIT_MS,
  ROTATION_TOLERANCE_DEG,
  yawDifferenceDeg,
  type CueSpec,
  type ParityPassOutcome,
} from "./verify_audio_parity.ts";

const SAMPLE_RATE = 44100;

interface SynthCue {
  atMs: number;
  left: number;
  right: number;
  durationMs?: number;
  /** Exponential decay time constant (ms); default constant amplitude. */
  decayMs?: number;
}

interface SynthOptions {
  durationMs?: number;
  noiseAmp?: number;
  clicks?: Array<{ atMs: number; amp: number; durationMs?: number }>;
  /**
   * Sustained low-level pseudo-noise bursts (uniform in ±amp, so window
   * RMS ≈ amp/√3) — shaped like the observed Pulse/client noise that
   * the old −60dB detection floor misdetected as long cues.
   */
  bursts?: Array<{ atMs: number; amp: number; durationMs?: number }>;
}

/** Deterministic stereo s16le PCM: sine bursts (1kHz) over optional noise. */
function synthPcm(cues: readonly SynthCue[], options: SynthOptions = {}): Buffer {
  const durationMs = options.durationMs ?? 11000;
  const noiseAmp = options.noiseAmp ?? 0.002;
  const clicks = options.clicks ?? [];
  const bursts = options.bursts ?? [];
  const totalFrames = Math.round((SAMPLE_RATE * durationMs) / 1000);
  const buffer = Buffer.alloc(totalFrames * 4);
  let seed = 123456789;
  const nextNoise = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) | 0;
    return (((seed >>> 0) / 4294967296) * 2 - 1) * noiseAmp;
  };
  let burstSeed = 987654321;
  const nextBurstNoise = (): number => {
    burstSeed = (Math.imul(burstSeed, 48271) + 12345) | 0;
    return (burstSeed >>> 0) / 4294967296 * 2 - 1;
  };
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const tMs = (frame / SAMPLE_RATE) * 1000;
    const sine = Math.sin(2 * Math.PI * 1000 * (frame / SAMPLE_RATE));
    let left = nextNoise();
    let right = nextNoise();
    for (const cue of cues) {
      const duration = cue.durationMs ?? 400;
      if (tMs >= cue.atMs && tMs < cue.atMs + duration) {
        const envelope = cue.decayMs === undefined ? 1 : Math.exp(-(tMs - cue.atMs) / cue.decayMs);
        left += cue.left * envelope * sine;
        right += cue.right * envelope * sine;
      }
    }
    for (const click of clicks) {
      const duration = click.durationMs ?? 5;
      if (tMs >= click.atMs && tMs < click.atMs + duration) {
        left += click.amp * sine;
        right += click.amp * sine;
      }
    }
    for (const burst of bursts) {
      const duration = burst.durationMs ?? 300;
      if (tMs >= burst.atMs && tMs < burst.atMs + duration) {
        left += burst.amp * nextBurstNoise();
        right += burst.amp * nextBurstNoise();
      }
    }
    const quantize = (value: number): number => {
      const clamped = Math.max(-1, Math.min(1, value));
      return Math.round(clamped * 32767);
    };
    buffer.writeInt16LE(quantize(left), frame * 4);
    buffer.writeInt16LE(quantize(right), frame * 4 + 2);
  }
  return buffer;
}

/** Camera-pass fixture matching the cue matrix (east = left-loud, west = right-loud). */
function baseCues(shiftMs = 0, scale = 1): SynthCue[] {
  const at = (ms: number): number => ms + shiftMs;
  return [
    { atMs: at(500), left: 0.5 * scale, right: 0.5 * scale },
    { atMs: at(2000), left: 0.7 * scale, right: 0.25 * scale },
    { atMs: at(3500), left: 0.25 * scale, right: 0.7 * scale },
    { atMs: at(5000), left: 0.45 * scale, right: 0.45 * scale },
    { atMs: at(6500), left: 0.35 * scale, right: 0.35 * scale },
    { atMs: at(8000), left: 0.15 * scale, right: 0.15 * scale },
  ];
}

function expectedCues(): CueSpec[] {
  return buildCueMatrix(DEFAULT_VERIFY_POSE, "VerifyBot");
}

const VALID_ARGV = [
  "--server",
  "127.0.0.1:25565",
  "--server-api",
  "/tmp/server/.horizon/api.json",
  "--horizon-client",
  "/opt/horizon-client",
  "--horizon-resources",
  "/opt/horizon-client/26.3",
  "--out-dir",
  "/tmp/audio-parity",
];

describe("parseVerifyAudioParityArgs", () => {
  test("defaults: seed-1234 sky pose, CameraBot/VerifyBot, env token", () => {
    const args = parseVerifyAudioParityArgs(VALID_ARGV, { LIVECAM_TOKEN: "env-token" });
    expect(args.pose).toEqual({ x: 0, y: 180, z: 0, yaw: 0, pitch: 0 });
    expect(args.cameraName).toBe("CameraBot");
    expect(args.verificationName).toBe("VerifyBot");
    expect(args.modToken).toBe("env-token");
    expect(args.modBase).toBe("http://127.0.0.1:8765");
    expect(args.ffmpegPath).toBe("ffmpeg");
  });

  test("explicit pose and names parse strictly", () => {
    const args = parseVerifyAudioParityArgs(
      [
        ...VALID_ARGV,
        "--mod-token",
        "tok",
        "--camera-name",
        "Cam",
        "--verification-name",
        "Ver",
        "--x",
        "1.5",
        "--y",
        "181",
        "--z",
        "-2",
        "--yaw",
        "90",
        "--pitch",
        "-10",
      ],
      {},
    );
    expect(args.pose).toEqual({ x: 1.5, y: 181, z: -2, yaw: 90, pitch: -10 });
    expect(args.cameraName).toBe("Cam");
    expect(args.verificationName).toBe("Ver");
    expect(args.modToken).toBe("tok");
  });

  test("rejects invalid numerics, pitch range, missing token, duplicates, unknowns", () => {
    const env = { LIVECAM_TOKEN: "tok" };
    expect(() => parseVerifyAudioParityArgs([...VALID_ARGV, "--x", "abc"], env)).toThrow(/invalid float/);
    expect(() => parseVerifyAudioParityArgs([...VALID_ARGV, "--x", "1e999"], env)).toThrow(/finite/);
    expect(() => parseVerifyAudioParityArgs([...VALID_ARGV, "--pitch", "120"], env)).toThrow(/-90\.\.90/);
    expect(() => parseVerifyAudioParityArgs(VALID_ARGV, {})).toThrow(/no mod token/);
    expect(() =>
      parseVerifyAudioParityArgs([...VALID_ARGV, "--camera-name", "Same", "--verification-name", "Same"], env),
    ).toThrow(/must differ/);
    expect(() => parseVerifyAudioParityArgs([...VALID_ARGV, "--bogus", "1"], env)).toThrow(/unrecognized/);
    expect(() => parseVerifyAudioParityArgs(["--server", "127.0.0.1:25565"], env)).toThrow(/server-api/);
    expect(() => parseVerifyAudioParityArgs([...VALID_ARGV, "positional"], env)).toThrow(/unrecognized/);
  });

  test("help exits 0", async () => {
    expect(await main(["--help"])).toBe(0);
  });
});

describe("cue matrix", () => {
  test("eye position derives from bodyY + 1.62", () => {
    const eye = expectedEyePosition(DEFAULT_VERIFY_POSE);
    expect(eye[0]).toBe(0);
    expect(eye[1]).toBeCloseTo(181.62, 10);
    expect(eye[2]).toBe(0);
  });

  test("labels, times, offsets, and volume-2 matrix match the controlled design", () => {
    const cues = expectedCues();
    expect(cues.map((cue) => cue.label)).toEqual(["center", "east", "west", "above", "mid", "far"]);
    expect(cues.map((cue) => cue.atMs)).toEqual([500, 2000, 3500, 5000, 6500, 8000]);
    expect(cues.map((cue) => cue.offset)).toEqual([
      [0, 0, 0],
      [8, 0, 0],
      [-8, 0, 0],
      [0, 12, 0],
      [0, 0, 16],
      [0, 0, 24],
    ]);
    const center = cues[0] as CueSpec;
    expect(center.pos[0]).toBe(0);
    expect(center.pos[1]).toBeCloseTo(181.62, 10);
    expect(center.pos[2]).toBe(0);
    // Volume 2 for every cue, no min_volume floor: the extended
    // 32-block attenuation range keeps +16z off the old zero boundary
    // and +24z at pure positional gain instead of a min_volume floor.
    expect(cues.every((cue) => cue.volume === CUE_VOLUME && CUE_VOLUME === 2)).toBe(true);
    expect(cues.every((cue) => !("minVolume" in cue) && !("min_volume" in cue))).toBe(true);
    expect(cues.every((cue) => cue.sound === "minecraft:block.note_block.bell")).toBe(true);
    expect(cues.every((cue) => cue.pitch === 1 && cue.source === "master")).toBe(true);
  });

  test("playsound commands target only the pass player with explicit pos", () => {
    const commands = buildCueCommands(expectedCues());
    expect(commands[0]).toBe(
      "playsound minecraft:block.note_block.bell master VerifyBot 0 181.62 0 2 1",
    );
    expect(commands[1]).toContain("VerifyBot 8 181.62 0 2 1");
    // Far cue: volume 2, pitch 1, and no trailing min_volume argument.
    expect(commands[5]).toBe(
      "playsound minecraft:block.note_block.bell master VerifyBot 0 181.62 24 2 1",
    );
    // Every matrix command ends at pitch (9 tokens): no <minVolume>
    // argument at all, so the cues stay pure positional tests.
    for (const command of commands) {
      const tokens = command.split(" ");
      expect(tokens).toHaveLength(9);
      expect(tokens[8]).toBe("1");
      expect(command.endsWith(` ${PRIME_MIN_VOLUME}`)).toBe(false);
    }
  });

  test("priming plays the exact cue sound at the eye before capture", () => {
    const commands = buildPrimeCommands(DEFAULT_VERIFY_POSE, "VerifyBot");
    expect(commands).toHaveLength(PRIME_CUE_COUNT);
    expect(commands.every((command) => command === commands[0])).toBe(true);
    // Same sound/pos/volume/pitch as the center matrix cue, plus the
    // prime-only trailing positive min_volume (exactly 0.01): the
    // early pre-teleport prime must still be delivered to a listener
    // far outside the 32-block range, or the decode cache stays cold.
    expect(commands[0]).toBe(
      "playsound minecraft:block.note_block.bell master VerifyBot 0 181.62 0 2 1 0.01",
    );
    expect(buildPrimeStopCommand("VerifyBot")).toBe("stopsound VerifyBot master");
    // Prime spacing/tail waits must outlast the ~0.44s bell decay so a
    // priming tail cannot bleed into the analyzed capture.
    expect(PRIME_SPACING_MS).toBeGreaterThan(440);
    expect(PRIME_TAIL_WAIT_MS).toBeGreaterThan(440);
    expect(PRIME_SETTLE_MS).toBeGreaterThan(0);
  });

  test("prime commands carry positive min_volume for delivery while matrix commands carry none", () => {
    // Exact documented constant: small, positive, and within the
    // vanilla 0..1 minVolume range the shared builder accepts.
    expect(PRIME_MIN_VOLUME).toBe(0.01);
    expect(PRIME_MIN_VOLUME).toBeGreaterThan(0);
    expect(PRIME_MIN_VOLUME).toBeLessThanOrEqual(1);

    const primeCommands = buildPrimeCommands(DEFAULT_VERIFY_POSE, "VerifyBot");
    const centerCommand = buildCueCommands(expectedCues())[0] as string;
    for (const command of primeCommands) {
      // Identical to the center matrix cue except for the one trailing
      // prime-only <minVolume> argument: no amplification, no other
      // alteration of the matrix sound/volume/pitch/position.
      expect(command).toBe(`${centerCommand} 0.01`);
      const tokens = command.split(" ");
      expect(tokens).toHaveLength(10);
      expect(Number(tokens[9])).toBe(PRIME_MIN_VOLUME);
      expect(Number(tokens[9])).toBeGreaterThan(0);
      // Volume/pitch tokens unchanged from the matrix cue.
      expect(tokens[7]).toBe("2");
      expect(tokens[8]).toBe("1");
    }

    // Matrix cues remain pure positional tests: no minVolume anywhere.
    for (const command of buildCueCommands(expectedCues())) {
      const tokens = command.split(" ");
      expect(tokens).toHaveLength(9);
      expect(tokens).not.toContain("0.01");
      expect(command.endsWith(" 2 1")).toBe(true);
    }
  });

  test("post-priming slack is long: first-prime-to-capture wall clock exceeds a several-second cold decode", () => {
    // Cold decode under load can exceed 2s before a prime attaches, and
    // `stopsound` fired mid-decode does not prove the attach is
    // cancelled — so the harness relies on time: prime spacing + tail
    // + the pose-wait minimum + the fixed slack before capture.
    expect(PRIME_SLACK_MS).toBeGreaterThanOrEqual(8000);
    expect(PRIME_SETTLE_MS).toBe(PRIME_SLACK_MS);
    const firstPrimeToCaptureMinMs =
      PRIME_SPACING_MS + PRIME_TAIL_WAIT_MS + POSE_READY_MIN_WAIT_MS + PRIME_SLACK_MS;
    expect(firstPrimeToCaptureMinMs).toBeGreaterThanOrEqual(10_000);
    expect(POSE_READY_MIN_WAIT_MS).toBe(2000);
  });

  test("pose tolerances are explicit and tight (not the shared 5/8-block defaults)", () => {
    expect(POSE_TOLERANCE_HORIZONTAL_BLOCKS).toBe(0.1);
    expect(POSE_TOLERANCE_HORIZONTAL_BLOCKS).toBeLessThan(5);
    // Vertical = eye height (1.62) + the same 0.1 margin, covering a
    // status position reported at the eye instead of the feet, and
    // far tighter than the 8-block default.
    expect(POSE_TOLERANCE_VERTICAL_BLOCKS).toBeCloseTo(1.72, 10);
    expect(POSE_TOLERANCE_VERTICAL_BLOCKS).toBeLessThan(8);
    expect(ROTATION_TOLERANCE_DEG).toBeGreaterThan(0);
    expect(ROTATION_TOLERANCE_DEG).toBeLessThanOrEqual(5);
    // Early-onset guard: generous jitter margin, still well inside the
    // 500ms pre-center window, and the default tolerance wires it in.
    expect(EARLY_CUE_TOLERANCE_MS).toBe(250);
    expect(EARLY_CUE_TOLERANCE_MS).toBeLessThan(500);
    expect(PARITY_TOLERANCES.earlyOnsetMs).toBe(EARLY_CUE_TOLERANCE_MS);
  });
});

describe("parseObservedPose / assertObservedPoseMatches", () => {
  test("parses player.position + rotation array from a native status reply", () => {
    const observed = parseObservedPose(
      { player: { name: "CameraBot", position: [0, 180, 0], rotation: [90, -10] }, chunks: 42 },
      "CameraBot",
    );
    expect(observed.position).toEqual([0, 180, 0]);
    expect(observed.yaw).toBe(90);
    expect(observed.pitch).toBe(-10);
  });

  test("name-filters players[], unwraps envelopes and JSON strings, tolerates shape variants", () => {
    const reply = {
      reply: {
        players: [
          { name: "Other", position: [9, 9, 9], rotation: [45, 5] },
          { name: "VerifyBot", position: { x: 1, y: 181.62, z: 2 }, rotation: { yaw: "0", pitch: 0 } },
        ],
      },
    };
    const observed = parseObservedPose(JSON.stringify(reply), "VerifyBot");
    expect(observed.position).toEqual([1, 181.62, 2]);
    expect(observed.yaw).toBe(0);
    expect(observed.pitch).toBe(0);
    // Direct yaw/pitch fields, no rotation array.
    const direct = parseObservedPose(
      { player: { name: "CameraBot", pos: [3, 4, 5], yaw: 180, pitch: 20 } },
      "CameraBot",
    );
    expect(direct.position).toEqual([3, 4, 5]);
    expect(direct.yaw).toBe(180);
    expect(direct.pitch).toBe(20);
  });

  test("missing rotation/position stays null (never invented)", () => {
    expect(parseObservedPose({ player: "CameraBot", chunks: 3 }, "CameraBot")).toEqual({
      position: null,
      yaw: null,
      pitch: null,
    });
    expect(parseObservedPose("garbage", "CameraBot")).toEqual({ position: null, yaw: null, pitch: null });
    const named = parseObservedPose({ player: { position: [1, 2, 3] } }, "CameraBot");
    expect(named.position).toEqual([1, 2, 3]);
    expect(named.yaw).toBeNull();
  });

  test("assert accepts the exact pose, an eye-height report, and missing rotation", () => {
    const pose = DEFAULT_VERIFY_POSE;
    expect(() =>
      assertObservedPoseMatches({ position: [0, 180, 0], yaw: 0, pitch: 0 }, pose, "CameraBot"),
    ).not.toThrow();
    // Status reported at the eye (feet + 1.62) is within the vertical tolerance.
    expect(() =>
      assertObservedPoseMatches({ position: [0, 181.62, 0], yaw: 360, pitch: 0 }, pose, "CameraBot"),
    ).not.toThrow();
    expect(() =>
      assertObservedPoseMatches({ position: [0, 180, 0], yaw: null, pitch: null }, pose, "CameraBot"),
    ).not.toThrow();
  });

  test("assert rejects a stale position the old 5-block default would have passed", () => {
    const pose = DEFAULT_VERIFY_POSE;
    // 3 blocks off horizontally (stale spawn-side position): within the
    // old defaults, far outside this harness's explicit 0.1 gate.
    expect(() =>
      assertObservedPoseMatches({ position: [3, 180, 0], yaw: 0, pitch: 0 }, pose, "CameraBot"),
    ).toThrow(/horizontally/);
    expect(() =>
      assertObservedPoseMatches({ position: [0, 100, 0], yaw: 0, pitch: 0 }, pose, "CameraBot"),
    ).toThrow(/vertically/);
    expect(() => assertObservedPoseMatches({ position: null, yaw: 0, pitch: 0 }, pose, "CameraBot")).toThrow(
      /no position/,
    );
  });

  test("assert rejects a mismatched reported rotation, wrap-aware for yaw", () => {
    const pose = DEFAULT_VERIFY_POSE;
    expect(() =>
      assertObservedPoseMatches({ position: [0, 180, 0], yaw: 90, pitch: 0 }, pose, "CameraBot"),
    ).toThrow(/yaw/);
    expect(() =>
      assertObservedPoseMatches({ position: [0, 180, 0], yaw: 0, pitch: 30 }, pose, "CameraBot"),
    ).toThrow(/pitch/);
    expect(yawDifferenceDeg(-180, 180)).toBe(0);
    expect(yawDifferenceDeg(10, 350)).toBe(20);
    expect(yawDifferenceDeg(0, 360)).toBe(0);
  });
});

describe("analyzeStereoPcm", () => {
  test("detects all six cues with onsets, levels, and stereo balances", () => {
    const measurements = analyzeStereoPcm(synthPcm(baseCues()));
    expect(measurements).toHaveLength(6);
    expect(measurements.map((m) => m.onsetMs)).toEqual([500, 2000, 3500, 5000, 6500, 8000]);
    const center = measurements[0] as (typeof measurements)[number];
    expect(center.peak).toBeCloseTo(0.5, 2);
    expect(center.rms).toBeCloseTo(0.5 / Math.SQRT2, 2);
    expect(center.stereoBalance).toBeCloseTo(0, 1);
    expect(center.durationMs).toBeGreaterThanOrEqual(400);
    // East (+8x, left side for a south-facing listener): balance negative.
    expect((measurements[1] as (typeof measurements)[number]).stereoBalance).toBeLessThan(-0.5);
    // West (−8x): opposite sign.
    expect((measurements[2] as (typeof measurements)[number]).stereoBalance).toBeGreaterThan(0.5);
    // Far is quieter than center.
    expect((measurements[5] as (typeof measurements)[number]).rms).toBeLessThan(
      (measurements[0] as (typeof measurements)[number]).rms,
    );
  });

  test("sparse noise clicks and stronger background hum do not create cues", () => {
    const clicks = [
      { atMs: 1200, amp: 0.4 },
      { atMs: 2700, amp: 0.35 },
      { atMs: 5800, amp: 0.3 },
    ];
    const measurements = analyzeStereoPcm(synthPcm(baseCues(), { noiseAmp: 0.01, clicks }));
    expect(measurements).toHaveLength(6);
    expect(measurements.map((m) => m.onsetMs)).toEqual([500, 2000, 3500, 5000, 6500, 8000]);
  });

  test("low-level sustained noise (observed failure shape) is not detected as cues", () => {
    // Regression: real captures had pre-bell noise bursts at window RMS
    // ~0.003 (peak ~0.013) long enough to form groups. With a quiet
    // background the old −60dB floor (0.001) accepted them; the −45dB
    // floor (0.0056) must reject a ±0.006 uniform burst (RMS ≈0.0035).
    expect(CUE_MIN_RMS_THRESHOLD).toBeCloseTo(0.0056, 4);
    expect(20 * Math.log10(CUE_MIN_RMS_THRESHOLD)).toBeCloseTo(-45, 0);
    const measurements = analyzeStereoPcm(
      synthPcm(baseCues(), {
        noiseAmp: 0.0005,
        bursts: [
          { atMs: 100, amp: 0.006, durationMs: 350 },
          { atMs: 1250, amp: 0.006, durationMs: 300 },
        ],
      }),
    );
    expect(measurements).toHaveLength(6);
    expect(measurements.map((m) => m.onsetMs)).toEqual([500, 2000, 3500, 5000, 6500, 8000]);
  });

  test("a quiet but valid cue (peak ~0.03) is still detected above the floor", () => {
    const measurements = analyzeStereoPcm(
      synthPcm([
        { atMs: 500, left: 0.03, right: 0.03 },
        { atMs: 2000, left: 0.5, right: 0.5 },
      ]),
    );
    expect(measurements.map((m) => m.onsetMs)).toEqual([500, 2000]);
  });

  test("a decaying cue tail does not bridge into the next cue", () => {
    const measurements = analyzeStereoPcm(
      synthPcm([
        { atMs: 500, left: 0.6, right: 0.6, durationMs: 2400, decayMs: 250 },
        { atMs: 2000, left: 0.5, right: 0.5, durationMs: 400 },
      ]),
    );
    expect(measurements.map((m) => m.onsetMs)).toEqual([500, 2000]);
  });

  test("pure silence yields no cues", () => {
    expect(analyzeStereoPcm(synthPcm([], { noiseAmp: 0 }))).toEqual([]);
  });
});

describe("measurePreCueAudio (pre-matrix guard)", () => {
  test("a clean capture has no significant pre-cue audio", () => {
    const measurement = measurePreCueAudio(synthPcm(baseCues()), 500);
    expect(measurement.windowEndMs).toBe(500 - EARLY_CUE_TOLERANCE_MS);
    expect(measurement.rms).toBeLessThanOrEqual(CUE_MIN_RMS_THRESHOLD);
    expect(preCueIsSignificant(measurement)).toBe(false);
  });

  test("a delayed prime leaking into the pre-cue window is significant", () => {
    // Prime-shaped burst (hard-left) attaching at 60ms, well before the
    // center cue at 500ms: the window RMS must reject the capture.
    const pcm = synthPcm([{ atMs: 60, left: 0.5, right: 0.05, durationMs: 300 }, ...baseCues()]);
    const measurement = measurePreCueAudio(pcm, 500);
    expect(measurement.peak).toBeGreaterThan(0.4);
    expect(measurement.rms).toBeGreaterThan(CUE_MIN_RMS_THRESHOLD);
    expect(preCueIsSignificant(measurement)).toBe(true);
  });

  test("window end respects firstCueAtMs and earlyToleranceMs; empty input is silent", () => {
    expect(measurePreCueAudio(synthPcm(baseCues()), 500, { earlyToleranceMs: 100 }).windowEndMs).toBe(400);
    expect(measurePreCueAudio(new Uint8Array(0), 500)).toEqual({
      windowEndMs: 250,
      peak: 0,
      peakDbfs: null,
      rms: 0,
      rmsDbfs: null,
    });
    expect(() => measurePreCueAudio(synthPcm(baseCues()), -1)).toThrow(/pre-cue/);
  });
});

describe("compareCueParity", () => {
  test("passes for a second live session with small timing/level jitter", () => {
    const camera = analyzeStereoPcm(synthPcm(baseCues()));
    const variant = baseCues(30, 1.1);
    // Slight balance drift on the west cue (still well within tolerance).
    (variant[2] as SynthCue).right = 0.66;
    (variant[2] as SynthCue).left = 0.27;
    const verification = analyzeStereoPcm(synthPcm(variant));
    const comparison = compareCueParity(camera, verification, expectedCues());
    expect(comparison.cueCount).toEqual({ expected: 6, camera: 6, verification: 6 });
    expect(comparison.failures).toEqual([]);
    expect(comparison.warnings).toEqual([]);
    expect(comparison.passed).toBe(true);
  });

  test("fails when a cue is missing (count mismatch)", () => {
    const camera = analyzeStereoPcm(synthPcm(baseCues()));
    const verification = analyzeStereoPcm(synthPcm(baseCues().slice(0, 5)));
    const comparison = compareCueParity(camera, verification, expectedCues());
    expect(comparison.passed).toBe(false);
    expect(comparison.failures.join("\n")).toMatch(/cue count/);
  });

  test("fails when an onset interval drifts beyond tolerance", () => {
    const camera = analyzeStereoPcm(synthPcm(baseCues()));
    const drifted = baseCues();
    (drifted[2] as SynthCue).atMs += 400;
    const verification = analyzeStereoPcm(synthPcm(drifted));
    const comparison = compareCueParity(camera, verification, expectedCues());
    expect(comparison.passed).toBe(false);
    expect(comparison.failures.join("\n")).toMatch(/onset-interval-match/);
  });

  test("fails on stereo reversal between passes", () => {
    const camera = analyzeStereoPcm(synthPcm(baseCues()));
    const reversed = baseCues();
    // Swap the side-cue balances: east now pans right, west pans left.
    const east = reversed[1] as SynthCue;
    const west = reversed[2] as SynthCue;
    [east.left, east.right, west.left, west.right] = [west.left, west.right, east.left, east.right];
    const verification = analyzeStereoPcm(synthPcm(reversed));
    const comparison = compareCueParity(camera, verification, expectedCues());
    expect(comparison.passed).toBe(false);
    expect(comparison.failures.join("\n")).toMatch(/stereo-sign-match/);
  });

  test("both passes agreeing a centered cue is off-center is a warning, not a failure", () => {
    // The harness proves equivalence of two real clients, not idealized
    // vanilla pan correctness: identical off-center balances pass with
    // a centered-stereo warning (camera-vs-verification checks stay hard).
    const cues = baseCues();
    (cues[0] as SynthCue).left = 0.8;
    (cues[0] as SynthCue).right = 0.2;
    const pcm = synthPcm(cues);
    const comparison = compareCueParity(analyzeStereoPcm(pcm), analyzeStereoPcm(pcm), expectedCues());
    expect(comparison.passed).toBe(true);
    expect(comparison.failures).toEqual([]);
    expect(comparison.warnings.join("\n")).toMatch(/centered-stereo/);
    const check = (comparison.cues[0] as (typeof comparison.cues)[number]).checks.find(
      (entry) => entry.name === "centered-stereo",
    );
    expect(check?.passed).toBe(false);
    expect(check?.severity).toBe("warning");
  });

  test("fails when a centered cue is panned to one side in only one pass", () => {
    const camera = analyzeStereoPcm(synthPcm(baseCues()));
    const panned = baseCues();
    (panned[0] as SynthCue).left = 0.8;
    (panned[0] as SynthCue).right = 0.2;
    const verification = analyzeStereoPcm(synthPcm(panned));
    const comparison = compareCueParity(camera, verification, expectedCues());
    expect(comparison.passed).toBe(false);
    expect(comparison.failures.join("\n")).toMatch(/centered-stereo/);
    const check = (comparison.cues[0] as (typeof comparison.cues)[number]).checks.find(
      (entry) => entry.name === "centered-stereo",
    );
    expect(check?.severity).toBe("error");
  });

  test("fails when a level differs by more than the dB tolerance", () => {
    const camera = analyzeStereoPcm(synthPcm(baseCues()));
    const quieter = baseCues();
    (quieter[0] as SynthCue).left = 0.25;
    (quieter[0] as SynthCue).right = 0.25;
    const verification = analyzeStereoPcm(synthPcm(quieter));
    const comparison = compareCueParity(camera, verification, expectedCues());
    expect(comparison.passed).toBe(false);
    expect(comparison.failures.join("\n")).toMatch(/peak-match/);
  });

  test("fails when the far cue is not quieter than the center cue", () => {
    const cues = baseCues();
    (cues[5] as SynthCue).left = 0.5;
    (cues[5] as SynthCue).right = 0.5;
    const pcm = synthPcm(cues);
    const comparison = compareCueParity(analyzeStereoPcm(pcm), analyzeStereoPcm(pcm), expectedCues());
    expect(comparison.passed).toBe(false);
    expect(comparison.failures.join("\n")).toMatch(/far-quieter-than-center/);
  });

  test("silence fails the expected cue count", () => {
    const camera = analyzeStereoPcm(synthPcm(baseCues()));
    const verification = analyzeStereoPcm(synthPcm([], { noiseAmp: 0 }));
    const comparison = compareCueParity(camera, verification, expectedCues());
    expect(comparison.passed).toBe(false);
    expect(comparison.cueCount.verification).toBe(0);
  });

  test("a materially early first group fails onset-not-early even when both passes agree", () => {
    // Delayed-prime shape: the group mapped to `center` begins at
    // 200ms (300ms before schedule, beyond the 250ms tolerance) in
    // *both* passes identically, so intervals/levels/balances all
    // agree — the early onset itself must still hard-fail.
    const cues = baseCues();
    (cues[0] as SynthCue).atMs = 200;
    const pcm = synthPcm(cues);
    const comparison = compareCueParity(analyzeStereoPcm(pcm), analyzeStereoPcm(pcm), expectedCues());
    expect(comparison.passed).toBe(false);
    expect(comparison.failures.join("\n")).toMatch(/onset-not-early/);
    const check = (comparison.cues[0] as (typeof comparison.cues)[number]).checks.find(
      (entry) => entry.name === "onset-not-early",
    );
    expect(check?.passed).toBe(false);
    expect(check?.severity).toBe("error");
  });

  test("a separate early prime group before the matrix fails count and onset-not-early", () => {
    // Extra hard-left burst at 100ms ahead of the intact matrix: the
    // count check fires, and the group mapped to `center` (the prime
    // itself) is materially early — it must not count as the center cue.
    const cues = [{ atMs: 100, left: 0.8, right: 0.05, durationMs: 200 }, ...baseCues()];
    const pcm = synthPcm(cues);
    const comparison = compareCueParity(analyzeStereoPcm(pcm), analyzeStereoPcm(pcm), expectedCues());
    expect(comparison.passed).toBe(false);
    expect(comparison.cueCount.camera).toBe(7);
    expect(comparison.failures.join("\n")).toMatch(/cue count/);
    expect(comparison.failures.join("\n")).toMatch(/onset-not-early/);
  });

  test("an onset within the early tolerance still passes", () => {
    // Center at 400ms: 100ms before schedule, inside the 250ms
    // early tolerance (capture-start/buffering jitter) in both passes.
    const cues = baseCues();
    (cues[0] as SynthCue).atMs = 400;
    const pcm = synthPcm(cues);
    const comparison = compareCueParity(analyzeStereoPcm(pcm), analyzeStereoPcm(pcm), expectedCues());
    expect(comparison.passed).toBe(true);
    expect(comparison.failures).toEqual([]);
    const check = (comparison.cues[0] as (typeof comparison.cues)[number]).checks.find(
      (entry) => entry.name === "onset-not-early",
    );
    expect(check?.passed).toBe(true);
  });
});

describe("buildParityReport evidence shape", () => {
  function passOutcome(role: ParityPassOutcome["role"], player: string): ParityPassOutcome {
    const pcm = synthPcm(baseCues());
    return {
      role,
      player,
      rawPath: `/tmp/audio-parity/${role}.raw`,
      bytes: pcm.byteLength,
      captureStartedAtMs: 1_000,
      captureStoppedAtMs: 12_000,
      source: "monitor",
      primeCommands: buildPrimeCommands(DEFAULT_VERIFY_POSE, player),
      cueCommands: buildCueCommands(expectedCues()),
      measurements: analyzeStereoPcm(pcm),
      observedPose: { position: [0, 180, 0], yaw: 0, pitch: 0 },
      preCue: measurePreCueAudio(pcm, 500),
    };
  }

  test("report carries observed pose, pre-cue, pose tolerances, priming, and early-onset tolerance", () => {
    const passes = [passOutcome("camera", "CameraBot"), passOutcome("verification", "VerifyBot")];
    const comparison = compareCueParity(passes[0]!.measurements, passes[1]!.measurements, expectedCues());
    const report = buildParityReport({
      pose: DEFAULT_VERIFY_POSE,
      expectedCues: expectedCues(),
      passes,
      comparison,
      failures: [...comparison.failures],
      generatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(report["passed"]).toBe(true);
    const poseTolerances = report["pose_tolerances"] as Record<string, unknown>;
    expect(poseTolerances["horizontal_blocks"]).toBe(POSE_TOLERANCE_HORIZONTAL_BLOCKS);
    expect(poseTolerances["vertical_blocks"]).toBeCloseTo(1.72, 10);
    expect(poseTolerances["rotation_degrees"]).toBe(ROTATION_TOLERANCE_DEG);
    const priming = report["priming"] as Record<string, unknown>;
    expect(priming["count"]).toBe(PRIME_CUE_COUNT);
    expect(priming["slack_ms"]).toBe(PRIME_SLACK_MS);
    expect(priming["min_volume"]).toBe(PRIME_MIN_VOLUME);
    expect(priming["min_volume"]).toBe(0.01);
    const tolerances = report["tolerances"] as Record<string, unknown>;
    expect(tolerances["early_onset_ms"]).toBe(EARLY_CUE_TOLERANCE_MS);
    const reportPasses = report["passes"] as Array<Record<string, unknown>>;
    expect(reportPasses).toHaveLength(2);
    for (const pass of reportPasses) {
      const observed = pass["observed_pose"] as Record<string, unknown>;
      expect(observed["position"]).toEqual({ x: 0, y: 180, z: 0 });
      expect(observed["yaw"]).toBe(0);
      expect(observed["pitch"]).toBe(0);
      const preCue = pass["pre_cue"] as Record<string, unknown>;
      expect(preCue["window_end_ms"]).toBe(250);
      expect(preCue["threshold_rms"]).toBe(CUE_MIN_RMS_THRESHOLD);
      expect(preCue["significant"]).toBe(false);
    }
    const summary = compactParitySummary(report, "/tmp/audio-parity/audio-parity-report.json");
    const summaryPasses = summary["passes"] as Array<Record<string, unknown>>;
    expect(summaryPasses[0]?.["observed_pose"]).toEqual({ position: { x: 0, y: 180, z: 0 }, yaw: 0, pitch: 0 });
    expect(((summaryPasses[0]?.["pre_cue"] as Record<string, unknown>)?.["window_end_ms"])).toBe(250);
  });

  test("passes without observed pose / pre-cue evidence report nulls", () => {
    const bare = passOutcome("camera", "CameraBot");
    delete bare.observedPose;
    delete bare.preCue;
    const report = buildParityReport({
      pose: DEFAULT_VERIFY_POSE,
      expectedCues: expectedCues(),
      passes: [bare],
      comparison: null,
      failures: ["setup failed"],
    });
    const reportPass = (report["passes"] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    expect(reportPass["observed_pose"]).toBeNull();
    expect(reportPass["pre_cue"]).toBeNull();
    expect(report["passed"]).toBe(false);
  });
});
