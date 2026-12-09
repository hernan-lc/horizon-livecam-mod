#!/usr/bin/env bun
/**
 * Sequential real-player audio-parity verification harness (Bun/TypeScript).
 *
 * Production claim under test: cinematic `--audio` captures the *recording*
 * player's live game audio exactly as a real player at the recording
 * body/eye receives it (positional attenuation/panning following the
 * recording player's eye, at recording timing). This harness checks that
 * claim against a second, independent real player client: it runs the
 * same deterministic fixed-cue matrix through two sequential native-client
 * passes on the same server — the camera role (`CameraBot`) and a
 * verification role (`VerifyBot`) — at the exact same body pose, captures
 * each pass's live PulseAudio monitor as raw stereo s16le PCM
 * (`camera.raw` / `verification.raw`), and compares the two captures'
 * cue onsets, levels, and stereo balance within documented tolerances.
 *
 * The passes are sequential on purpose: both clients would otherwise play
 * into the same shared PulseAudio monitor and their audio would mix into
 * one unseparable capture. The cue matrix uses one fixed single-file
 * sound (`minecraft:block.note_block.bell`) so the comparison is
 * controlled and reproducible, free of random music/mob variant and
 * sound-seed variation.
 *
 * Two harness-design details keep the live capture deterministic:
 *
 * - **Cold-decode priming, early with long slack.** Horizon's audio
 *   engine decodes static sounds asynchronously before attaching them,
 *   so the *first* play of a sound in a fresh client can start late
 *   under CPU load (distorting the first onset intervals) even though
 *   every later play is prompt; a cold decode under load can take
 *   multiple seconds, and a prime whose attach is delayed past the
 *   capture start would leak into the capture and overlap/mask the
 *   real center cue (panned from wherever the listener then is). Each
 *   pass therefore primes the exact cue sound *as early as possible*
 *   — immediately after the initial join/world-ready wait, before
 *   gamemode/teleport and before the pose wait — at the controlled eye
 *   coordinates, carrying the small positive {@link PRIME_MIN_VOLUME}
 *   `min_volume` (`<minVolume>`, exactly 0.01) that matrix cues do not.
 *   That prime-only floor is what makes early priming actually reach
 *   the client: Horizon/vanilla `playsound` suppresses a positional
 *   sound for a target outside the volume-derived range (32 blocks at
 *   volume {@link CUE_VOLUME}) when no positive `min_volume` is given,
 *   and a fresh player joining at the world surface can be far outside
 *   that range from the controlled sky eye pose before teleport — so
 *   a no-`minVolume` prime may never be delivered and the async decode
 *   cache would not be warmed at all (a persistent player rejoining
 *   near the pose can mask this). Priming is not positionally
 *   meaningful: vanilla `minVolume` semantics may reposition/attenuate
 *   a prime heard from the stale pre-teleport listener, and that heard
 *   level/pan is irrelevant — the prime exists only to force
 *   delivery/decode-cache warming before teleport, outside the capture.
 *   Teleport/setup and the tight pose wait follow, master sounds are
 *   stopped, and then a fixed long slack (see
 *   {@link PRIME_SLACK_MS}) elapses before the capture starts, so even
 *   a several-second delayed attach lands — and its ~0.44s decay dies
 *   — well before capture, without relying on `stopsound` alone (the
 *   stop-before-attach lifecycle is not proven: a sound still being
 *   decoded when `stopsound` fires may attach afterwards). The
 *   capture then starts immediately before the cue matrix and must
 *   contain exactly the six matrix cues — no teleport/setup audio and
 *   no priming. The sound cache is per client, so priming runs in
 *   each pass.
 * - **Pre-matrix guard.** Priming late is the failure the slack above
 *   prevents, but a delayed prime (or any other early sound) must
 *   never silently count as a matrix cue: the first
 *   {@link EARLY_CUE_TOLERANCE_MS} window before the center cue is
 *   measured for significant audio (see {@link measurePreCueAudio}),
 *   and any detected cue group beginning materially before its
 *   scheduled time is a hard failure (the `onset-not-early` check in
 *   {@link compareCueParity}), not a center measurement.
 * - **Tight, recorded pose.** The pose wait uses explicit small
 *   tolerances ({@link POSE_TOLERANCE_HORIZONTAL_BLOCKS} horizontal —
 *   the pan-critical dimension — instead of the shared helper's loose
 *   5-block default), and the observed position/yaw/pitch parsed from
 *   the native `status` reply is recorded per pass in the report
 *   (`observed_pose`) and gated when reported. Camera and
 *   verification passes can otherwise look equal while both are
 *   contaminated from the same stale position; the recorded observed
 *   pose is the evidence that both listeners were actually at the
 *   teleported pose when the cues fired.
 * - **Volume, not `min_volume`.** Every *matrix* cue uses volume 2 and
 *   no `min_volume` (the prime-only {@link PRIME_MIN_VOLUME} delivery
 *   floor above is the sole exception; it is never a measured cue). In
 *   Horizon/vanilla semantics a `playsound` volume above 1 does not
 *   amplify; it extends the positional attenuation range (roughly
 *   `16 × volume` blocks, i.e. 32 blocks here) over which the level
 *   falls off. The old volume-1 matrix put the mid cue (+16z) exactly on
 *   the zero-attenuation boundary and kept the far cue audible only via
 *   a `min_volume` floor, so neither tested pure positional attenuation.
 *   With volume 2 and no `min_volume`, the vanilla-style gains are
 *   ≈1 at center, 0.75 at ±8x, 0.625 at +12y, 0.5 at +16z, and 0.25 at
 *   +24z — all inside the range and predictable. Matrix cues therefore
 *   remain pure positional tests with no `min_volume` floor.
 *
 * What a PASS proves (also stated verbatim in the report): sequential
 * controlled fixed-cue comparison of two real player clients at the same
 * body/eye pose; validates positional attenuation/panning/timing
 * *equivalence between the two real clients* within the stated
 * tolerances — not idealized vanilla physical correctness, and not every
 * random ambient/music variant. Absolute centeredness of center/above/
 * ahead cues is therefore reported as a warning (not a hard failure)
 * when both passes agree on an off-center balance; the
 * camera-vs-verification equality checks themselves stay hard. A
 * shared off-center center balance should still be read alongside
 * each pass's recorded `observed_pose` and `pre_cue` evidence: a
 * delayed-prime leak would show up as pre-cue/early-group audio.
 *
 * Example (dev/test environments only):
 *
 *     LIVECAM_TOKEN=... bun run tools/verify_audio_parity.ts \
 *         --server HOST:PORT --server-api SERVER_DIR/.horizon/api.json \
 *         --horizon-client /path/to/horizon-client \
 *         --horizon-resources /path/to/horizon-client/26.3 \
 *         --out-dir /tmp/audio-parity
 *
 * Default controlled pose: x=0 y=180 z=0 yaw=0 pitch=0 — a high empty-sky
 * body (feet) pose for seed 1234. Sound positions are derived from the
 * eye position: eye = (x, bodyY + 1.62, z). Tokens are never printed.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  isMainModule,
  optFloat,
  optString,
  parseArgv,
  requiredString,
  UsageError,
} from "./args.ts";
import {
  buildNativeClientCommand,
  buildPlaysoundCommand,
  buildStopsoundCommand,
  DEFAULT_AUDIO_CHANNELS,
  DEFAULT_AUDIO_SAMPLE_RATE,
  DEFAULT_EXPORT_HEIGHT,
  DEFAULT_EXPORT_WIDTH,
  DEFAULT_RENDER_DISTANCE,
  extractPlayerPosition,
  hasWhitespaceOrControl,
  NativeClientProcess,
  PLAYER_EYE_HEIGHT,
  resolveAudioSource,
  resolvePulseServer,
  spawnCommandRunner,
  startPulseAudioCapture,
  UnixSocketControlClient,
  validateAudioSource,
  type AudioCaptureHandle,
  waitForNativeControlSocket,
  waitForNativeWorldReady,
  WEATHER_CLEAR_COMMAND,
  type AudioCaptureFactory,
  type CommandRunnerFn,
} from "./cinematic_video.ts";
import {
  loadServerApiConfig,
  serverAdminCommand,
  type ServerApiConfig,
} from "./cinematic_probe.ts";
import {
  canonicalPath,
  HarnessError,
  InterruptError,
  isPlainObject,
  modRequest,
  type ModRequestFn,
  rememberSecret,
  reprValue,
  scrub,
  sleep,
  tryJson,
} from "./validate_browser_recording.ts";

// ---------------------------------------------------------------------------
// Constants / usage
// ---------------------------------------------------------------------------

export const VERIFY_AUDIO_PARITY_USAGE = `usage: bun run tools/verify_audio_parity.ts --server HOST:PORT --server-api PATH --horizon-client PATH --horizon-resources DIR --out-dir DIR [--mod-base URL] [--mod-token TOKEN | LIVECAM_TOKEN] [--camera-name CameraBot] [--verification-name VerifyBot] [--x X --y Y --z Z --yaw YAW --pitch PITCH] [--ffmpeg-path PATH] [--audio-source SOURCE]`;

export const CAMERA_RAW_FILENAME = "camera.raw";
export const VERIFICATION_RAW_FILENAME = "verification.raw";
export const PARITY_REPORT_FILENAME = "audio-parity-report.json";

/** Fixed single-file sound event used for every cue (no random variants). */
export const CUE_SOUND_EVENT = "minecraft:block.note_block.bell";
export const CUE_SOUND_SOURCE = "master" as const;
/**
 * `playsound` volume for every cue (priming included; primes add only
 * {@link PRIME_MIN_VOLUME}, never extra volume). Volume > 1 extends
 * the attenuation range (`16 × volume` blocks) instead of amplifying —
 * see the module docs for why volume 2 replaces the old volume-1 +
 * `min_volume` matrix.
 */
export const CUE_VOLUME = 2;
export const CUE_PITCH = 1;
/**
 * Positive `min_volume` (`<minVolume>`) carried *only* by priming
 * commands: exactly 0.01. Matrix cues carry no `min_volume` at all, so
 * they remain pure positional-attenuation tests (see module docs);
 * the prime's 0.01 floor exists only to force server-to-client
 * delivery of the prime when the pre-teleport listener is outside the
 * 32-block (`16 × volume`) range — without a positive `minVolume`
 * Horizon/vanilla suppresses the positional prime for such a target
 * and the per-client decode cache is never warmed. The prime keeps
 * the matrix sound/volume/pitch exactly (no amplification); its
 * positionally meaningless heard level/pan (vanilla `minVolume` may
 * reposition/attenuate it) is never measured.
 */
export const PRIME_MIN_VOLUME = 0.01;
/**
 * Cold-decode priming (see module docs): the exact cue sound is played
 * this many times, immediately after the initial join/world-ready wait
 * and *before* gamemode/teleport and the pose wait, so the client's
 * async sample decode is warm for the measured matrix and the priming
 * wall-clock (below) is maximal. The bell's decay is ~0.44s; the waits
 * below cover decay plus decode slack. All values are per pass (the
 * sound cache is per client).
 */
export const PRIME_CUE_COUNT = 2;
/** Wait between prime plays (ms) — longer than one bell decay. */
export const PRIME_SPACING_MS = 650;
/** Wait after the last prime play before teleport/setup (ms). */
export const PRIME_TAIL_WAIT_MS = 900;
/**
 * Fixed long post-priming slack (ms) after the stopsound stops and
 * before the capture starts. A cold decode under load can take
 * several seconds (observed >2s) before the sound attaches, and
 * `stopsound` fired while a sound is still decoding does not prove
 * the delayed attach is cancelled — so time, not `stopsound`, is the
 * guarantee: from the first prime to the capture start the pass
 * spends at least the prime spacing + tail above, the teleport and
 * pose-wait minimum ({@link POSE_READY_MIN_WAIT_MS}, plus admin/mod
 * round-trips), and this slack — ≳11s in total — and a prime that
 * attaches anywhere in that window decays (~0.44s) long before the
 * capture. The harness already takes minutes (two joins + matrixes);
 * correctness of the first cue is worth seconds.
 */
export const PRIME_SLACK_MS = 8_000;
/**
 * Backward-compatible alias: the settle after the master stop is now
 * the long post-priming slack above, not a brief pause.
 */
export const PRIME_SETTLE_MS = PRIME_SLACK_MS;
/** Tail captured after the last cue so its decay is recorded whole. */
export const CUE_TAIL_MS = 2000;
/** Join wait before a pass may start capturing (mirrors production recording). */
export const DEFAULT_JOIN_TIMEOUT_MS = 240_000;
/** Bounded wait for the teleported pose to report ready before cues fire. */
export const POSE_READY_TIMEOUT_MS = 60_000;
/** Minimum elapsed time inside the pose wait (stale-ready guard). */
export const POSE_READY_MIN_WAIT_MS = 2000;
/**
 * Explicit pose-readiness tolerances for this harness, passed to
 * `waitForNativeWorldReady` instead of its loose defaults
 * (5 blocks horizontal / 8 vertical): an exact teleport of a
 * stationary spectator should report the teleported position
 * essentially exactly, and the horizontal gate is what proves the
 * listener was at the eye (not a stale position) when cues panned.
 * The vertical tolerance adds the eye height to the same 0.1 block
 * margin because Horizon's `status` position may report the eye
 * (feet + {@link PLAYER_EYE_HEIGHT}) rather than the feet/body
 * origin the teleport targets; 1.72 blocks therefore proves the
 * reported height is within 0.1 of one of those two references while
 * still excluding a stale spawn height or a fallen body by a wide
 * margin. The observed Y is recorded verbatim in the report, so the
 * convention in use is visible on every run.
 */
export const POSE_TOLERANCE_HORIZONTAL_BLOCKS = 0.1;
export const POSE_TOLERANCE_VERTICAL_BLOCKS = PLAYER_EYE_HEIGHT + POSE_TOLERANCE_HORIZONTAL_BLOCKS;
/** Observed yaw/pitch (when `status` reports rotation) must match the teleported rotation within this many degrees. */
export const ROTATION_TOLERANCE_DEG = 1;

/**
 * Exact proven-statement recorded in every report (pass or fail): the
 * scope of what a PASS establishes — and what it deliberately does not.
 */
export const PROVEN_STATEMENT =
  "Proven: sequential controlled fixed-cue comparison of two real player " +
  "clients at the same body/eye pose; validates positional " +
  "attenuation/panning/timing equivalence within the stated tolerances, " +
  "not every random ambient/music variant.";

// ---------------------------------------------------------------------------
// Parity tolerances (documented; see compareCueParity)
// ---------------------------------------------------------------------------

/**
 * How far before its scheduled time (ms) a detected cue-group onset
 * may be before it is "materially early" and rejected: the capture
 * starts immediately before the matrix and scheduled times are
 * relative to the matrix start, so a legitimate onset in capture
 * coordinates is at or after its scheduled offset (plus capture-start
 * lead, admin latency, and buffering); an onset this far *before*
 * schedule is not a matrix cue — it is a delayed prime or other
 * contamination (see `onset-not-early` in {@link compareCueParity}
 * and the pre-cue measurement in {@link measurePreCueAudio}). 250ms
 * is generous scheduling/buffering jitter margin while still
 * catching a prime that attaches well ahead of the center cue.
 */
export const EARLY_CUE_TOLERANCE_MS = 250;

export interface ParityTolerances {
  /** Max |camera interval − verification interval| between cue onsets (ms). */
  onsetIntervalMs: number;
  /** Max ms a detected onset may precede its scheduled capture-relative time (see {@link EARLY_CUE_TOLERANCE_MS}). */
  earlyOnsetMs: number;
  /** Max peak-level difference between passes (dB). */
  peakDb: number;
  /** Max RMS-level difference between passes (dB). */
  rmsDb: number;
  /** Max |camera balance − verification balance| (balance is in −1..1). */
  stereoBalance: number;
  /** Centered/above/ahead cues must stay within ±this balance in both passes. */
  centeredBalanceMax: number;
  /** Side (±x) cues must reach at least this |balance| in both passes. */
  minSideBalance: number;
  /** Far cue RMS must be ≤ this ratio of the center cue RMS (per pass). */
  farCenterRmsRatioMax: number;
}

export const PARITY_TOLERANCES: ParityTolerances = {
  // ~100ms class: absorbs server-tick quantization (50ms at 20tps) plus
  // admin-HTTP and CPAL/Pulse buffering jitter between two live sessions.
  onsetIntervalMs: 150,
  earlyOnsetMs: EARLY_CUE_TOLERANCE_MS,
  peakDb: 3,
  rmsDb: 3,
  stereoBalance: 0.4,
  centeredBalanceMax: 0.35,
  minSideBalance: 0.15,
  farCenterRmsRatioMax: 0.8,
};

// ---------------------------------------------------------------------------
// Pose / arguments
// ---------------------------------------------------------------------------

export interface VerifyPose {
  /** Body (feet) x. */
  x: number;
  /** Body (feet) y. */
  y: number;
  /** Body (feet) z. */
  z: number;
  yaw: number;
  pitch: number;
}

/** Default controlled pose: high empty-sky body pose suitable for seed 1234. */
export const DEFAULT_VERIFY_POSE: VerifyPose = { x: 0, y: 180, z: 0, yaw: 0, pitch: 0 };
export const DEFAULT_CAMERA_NAME = "CameraBot";
export const DEFAULT_VERIFICATION_NAME = "VerifyBot";
export const DEFAULT_MOD_BASE = "http://127.0.0.1:8765";

/** Eye position for a body/feet pose: sound positions derive from bodyY + 1.62. */
export function expectedEyePosition(
  pose: Pick<VerifyPose, "x" | "y" | "z">,
): [number, number, number] {
  for (const [label, value] of [
    ["x", pose.x],
    ["y", pose.y],
    ["z", pose.z],
  ] as Array<[string, number]>) {
    if (!Number.isFinite(value)) {
      throw new UsageError(`pose ${label} must be a finite number, got ${reprValue(value)}`);
    }
  }
  return [pose.x, pose.y + PLAYER_EYE_HEIGHT, pose.z];
}

export interface VerifyAudioParityArgs {
  server: string;
  serverApi: string;
  horizonClient: string;
  horizonResources: string;
  outDir: string;
  modBase: string;
  modToken: string;
  cameraName: string;
  verificationName: string;
  pose: VerifyPose;
  ffmpegPath: string;
  audioSource?: string;
}

const VERIFY_OPTIONS = new Set([
  "server",
  "server-api",
  "horizon-client",
  "horizon-resources",
  "out-dir",
  "mod-base",
  "mod-token",
  "camera-name",
  "verification-name",
  "x",
  "y",
  "z",
  "yaw",
  "pitch",
  "ffmpeg-path",
  "audio-source",
]);

function validatePlayerName(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "" || hasWhitespaceOrControl(value)) {
    throw new UsageError(`${label} must be a nonempty player name without whitespace or control characters, got ${reprValue(value)}`);
  }
  return value;
}

function poseFloat(
  parsed: ReturnType<typeof parseArgv>,
  name: string,
  defaultValue: number,
): number {
  const value = optFloat(parsed, name, { defaultValue }) as number;
  if (!Number.isFinite(value)) {
    throw new UsageError(`argument --${name}: value must be finite, got ${reprValue(value)}`);
  }
  return value;
}

/**
 * Strictly parse the verifier CLI. Numeric pose arguments go through the
 * shared strict float parser (`optFloat`) plus finiteness checks (so
 * `1e999` is rejected), pitch is limited to the vanilla −90..90 range,
 * player names must be whitespace-free and distinct, and the mod token
 * must come from `--mod-token` or `LIVECAM_TOKEN` (never printed).
 */
export function parseVerifyAudioParityArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): VerifyAudioParityArgs {
  const parsed = parseArgv(argv);
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unrecognized arguments: ${parsed.positionals.join(" ")}`);
  }
  for (const name of parsed.options.keys()) {
    if (!VERIFY_OPTIONS.has(name)) throw new UsageError(`unrecognized arguments: --${name}`);
  }
  const server = requiredString(parsed, "server");
  if (!server.includes(":")) {
    throw new UsageError(`--server must be HOST:PORT, got ${reprValue(server)}`);
  }
  const modBase = optString(parsed, "mod-base") ?? DEFAULT_MOD_BASE;
  let modBaseUrl: URL;
  try {
    modBaseUrl = new URL(modBase);
  } catch {
    throw new UsageError(`--mod-base must be a valid URL, got ${reprValue(modBase)}`);
  }
  if (modBaseUrl.protocol !== "http:" && modBaseUrl.protocol !== "https:") {
    throw new UsageError(`--mod-base must be an http(s) URL, got ${reprValue(modBase)}`);
  }
  const modToken = optString(parsed, "mod-token") ?? env["LIVECAM_TOKEN"] ?? "";
  if (modToken.trim() === "") {
    throw new UsageError("no mod token: pass --mod-token or set LIVECAM_TOKEN");
  }
  const cameraName = validatePlayerName(
    optString(parsed, "camera-name") ?? DEFAULT_CAMERA_NAME,
    "--camera-name",
  );
  const verificationName = validatePlayerName(
    optString(parsed, "verification-name") ?? DEFAULT_VERIFICATION_NAME,
    "--verification-name",
  );
  if (cameraName === verificationName) {
    throw new UsageError(
      `--camera-name and --verification-name must differ (both got ${reprValue(cameraName)}); ` +
        `the two sequential passes need distinct player identities`,
    );
  }
  const pose: VerifyPose = {
    x: poseFloat(parsed, "x", DEFAULT_VERIFY_POSE.x),
    y: poseFloat(parsed, "y", DEFAULT_VERIFY_POSE.y),
    z: poseFloat(parsed, "z", DEFAULT_VERIFY_POSE.z),
    yaw: poseFloat(parsed, "yaw", DEFAULT_VERIFY_POSE.yaw),
    pitch: poseFloat(parsed, "pitch", DEFAULT_VERIFY_POSE.pitch),
  };
  if (pose.pitch < -90 || pose.pitch > 90) {
    throw new UsageError(`argument --pitch: value must be in -90..90, got ${pose.pitch}`);
  }
  const ffmpegPath = (optString(parsed, "ffmpeg-path") ?? "ffmpeg").trim();
  if (ffmpegPath === "") throw new UsageError(`argument --ffmpeg-path: value must be nonempty`);
  const audioSourceRaw = optString(parsed, "audio-source");
  return {
    server,
    serverApi: requiredString(parsed, "server-api"),
    horizonClient: requiredString(parsed, "horizon-client"),
    horizonResources: requiredString(parsed, "horizon-resources"),
    outDir: requiredString(parsed, "out-dir"),
    modBase: modBase.replace(/\/$/, ""),
    modToken,
    cameraName,
    verificationName,
    pose,
    ffmpegPath,
    audioSource: audioSourceRaw === undefined ? undefined : validateAudioSource(audioSourceRaw),
  };
}

// ---------------------------------------------------------------------------
// Cue matrix
// ---------------------------------------------------------------------------

export type CueStereoExpectation = "centered" | "side";

export interface CueSpec {
  label: string;
  /** Scheduled offset (ms) from the pass's cue-matrix start. */
  atMs: number;
  /** World offset from the eye position [dx, dy, dz]. */
  offset: [number, number, number];
  /** Absolute world sound position (eye + offset). */
  pos: [number, number, number];
  sound: string;
  source: typeof CUE_SOUND_SOURCE;
  target: string;
  volume: number;
  pitch: number;
  stereo: CueStereoExpectation;
}

/** Minimal cue shape `compareCueParity` needs (labels, timing, stereo expectation). */
export interface ExpectedCueLike {
  label: string;
  atMs: number;
  stereo: CueStereoExpectation;
}

interface CueDefinition {
  label: string;
  atMs: number;
  offset: [number, number, number];
  stereo: CueStereoExpectation;
}

/**
 * Deterministic cue matrix: 500/2000/3500/5000/6500/8000 ms at
 * center eye, +8x, −8x, +12y, +16z, +24z relative to the eye.
 * Center/above/ahead cues are physically centered for a horizontal
 * listener; the ±x cues are the side (panning) probes. All cues use
 * volume {@link CUE_VOLUME} with no `min_volume`, so the 24-block far
 * cue still sits inside the extended (32-block) attenuation range at
 * roughly a quarter of the center level instead of being floored by
 * `min_volume` — matrix cues stay pure positional tests, unlike the
 * prime commands' delivery-only {@link PRIME_MIN_VOLUME} floor. The
 * 1.5s spacing is ample for the ~0.44s bell decay
 * once priming has removed cold-decode latency from the first plays.
 */
const CUE_DEFINITIONS: readonly CueDefinition[] = [
  { label: "center", atMs: 500, offset: [0, 0, 0], stereo: "centered" },
  { label: "east", atMs: 2000, offset: [8, 0, 0], stereo: "side" },
  { label: "west", atMs: 3500, offset: [-8, 0, 0], stereo: "side" },
  { label: "above", atMs: 5000, offset: [0, 12, 0], stereo: "centered" },
  { label: "mid", atMs: 6500, offset: [0, 0, 16], stereo: "centered" },
  { label: "far", atMs: 8000, offset: [0, 0, 24], stereo: "centered" },
];

export function buildCueMatrix(pose: VerifyPose, targetPlayer: string): CueSpec[] {
  const target = validatePlayerName(targetPlayer, "cue target player");
  for (const [label, value] of [
    ["yaw", pose.yaw],
    ["pitch", pose.pitch],
  ] as Array<[string, number]>) {
    if (!Number.isFinite(value)) {
      throw new UsageError(`pose ${label} must be a finite number, got ${reprValue(value)}`);
    }
  }
  const eye = expectedEyePosition(pose);
  return CUE_DEFINITIONS.map((definition) => ({
    label: definition.label,
    atMs: definition.atMs,
    offset: [...definition.offset] as [number, number, number],
    pos: [
      eye[0] + definition.offset[0],
      eye[1] + definition.offset[1],
      eye[2] + definition.offset[2],
    ] as [number, number, number],
    sound: CUE_SOUND_EVENT,
    source: CUE_SOUND_SOURCE,
    target,
    volume: CUE_VOLUME,
    pitch: CUE_PITCH,
    stereo: definition.stereo,
  }));
}

/**
 * `playsound` command per cue via the shared production builder.
 * Matrix commands deliberately carry no `min_volume` argument (pure
 * positional tests); only priming commands carry
 * {@link PRIME_MIN_VOLUME} (see {@link buildPrimeCommands}).
 */
export function buildCueCommands(cues: readonly CueSpec[]): string[] {
  return cues.map((cue) =>
    buildPlaysoundCommand({
      sound: cue.sound,
      source: cue.source,
      target: cue.target,
      pos: [...cue.pos],
      volume: cue.volume,
      pitch: cue.pitch,
    }),
  );
}

/**
 * Cold-decode priming commands: {@link PRIME_CUE_COUNT} plays of the
 * exact cue sound at the controlled eye coordinates (same
 * sound/volume/pitch as the center cue, plus the prime-only positive
 * `min_volume` {@link PRIME_MIN_VOLUME} = 0.01), fired immediately
 * after the initial join/world-ready wait — before gamemode/teleport
 * and the pose wait — so the client's async decode is warm for the
 * measured matrix. The positive `minVolume` is load-bearing for
 * delivery: before teleport the listener can be far outside the
 * 32-block volume-derived range from the sky eye pose (a fresh player
 * joins at the world surface), and Horizon/vanilla suppresses a
 * positional sound for an out-of-range target when no positive
 * `min_volume` is given, so a no-`minVolume` prime might never reach
 * the client and warming would silently not happen. Priming is not
 * positionally meaningful — vanilla `minVolume` semantics may
 * reposition/attenuate a prime heard from the stale pre-teleport
 * listener — and its heard level/pan is irrelevant: it exists only
 * to force delivery/decode-cache warming before teleport, outside
 * the analyzed capture. Matrix cues (`buildCueCommands`) deliberately
 * carry no `min_volume` and are not altered by this constant.
 * `runPass` then teleports to the pose, waits out the bell decay and
 * the long {@link PRIME_SLACK_MS} post-priming slack, and stops
 * master sounds between the last prime and the capture start.
 */
export function buildPrimeCommands(pose: VerifyPose, targetPlayer: string): string[] {
  const eye = expectedEyePosition(pose);
  const command = buildPlaysoundCommand({
    sound: CUE_SOUND_EVENT,
    source: CUE_SOUND_SOURCE,
    target: validatePlayerName(targetPlayer, "prime target player"),
    pos: [...eye],
    volume: CUE_VOLUME,
    pitch: CUE_PITCH,
    min_volume: PRIME_MIN_VOLUME,
  });
  return Array.from({ length: PRIME_CUE_COUNT }, () => command);
}

/** `stopsound <target> master` that cuts any priming tail before capture. */
export function buildPrimeStopCommand(targetPlayer: string): string {
  return `stopsound ${validatePlayerName(targetPlayer, "prime-stop target player")} ${CUE_SOUND_SOURCE}`;
}

// ---------------------------------------------------------------------------
// Observed pose from native `status` replies (pure/testable)
// ---------------------------------------------------------------------------

/**
 * Listener pose actually reported by the client for one pass: the
 * position (as reported — feet or eye, see
 * {@link POSE_TOLERANCE_VERTICAL_BLOCKS}) and the yaw/pitch rotation
 * when the status reply carries one. Recorded per pass in the report
 * as pose evidence; `null` fields mean the reply carried no usable
 * value (never guessed).
 */
export interface ObservedPose {
  position: [number, number, number] | null;
  yaw: number | null;
  pitch: number | null;
}

function finiteNumberOrNull(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Unwrap `reply`/`result`/`output`/`value`/`response` envelopes and JSON strings. */
function unwrapParityStatusReply(reply: unknown): unknown {
  let parsed: unknown = typeof reply === "string" ? tryJson(reply, null) : reply;
  for (let guard = 0; guard < 5; guard += 1) {
    if (!isPlainObject(parsed)) break;
    const record = parsed as Record<string, unknown>;
    const key = ["reply", "result", "output", "value", "response"].find((candidate) => candidate in record);
    if (!key) break;
    const inner = record[key];
    if (isPlainObject(inner) || Array.isArray(inner)) parsed = inner;
    else if (typeof inner === "string") parsed = tryJson(inner, null);
    else break;
    if (parsed === null) break;
  }
  return parsed;
}

function rotationPairFromValue(value: unknown): { yaw: number | null; pitch: number | null } | null {
  if (Array.isArray(value) && value.length >= 2) {
    const yaw = finiteNumberOrNull(value[0]);
    const pitch = finiteNumberOrNull(value[1]);
    return yaw === null && pitch === null ? null : { yaw, pitch };
  }
  if (isPlainObject(value)) {
    const yaw = finiteNumberOrNull(value["yaw"] ?? value["x"]);
    const pitch = finiteNumberOrNull(value["pitch"] ?? value["y"]);
    return yaw === null && pitch === null ? null : { yaw, pitch };
  }
  return null;
}

function rotationFromCandidate(candidate: Record<string, unknown>): { yaw: number | null; pitch: number | null } | null {
  for (const key of ["rotation", "orientation", "angles"]) {
    const pair = rotationPairFromValue(candidate[key]);
    if (pair) return pair;
  }
  const yaw = finiteNumberOrNull(candidate["yaw"]);
  const pitch = finiteNumberOrNull(candidate["pitch"]);
  return yaw === null && pitch === null ? null : { yaw, pitch };
}

/**
 * Parse the observed pose for `playerName` from a native `status`
 * reply (the value `waitForNativeWorldReady` returns, or a fresh
 * `client.command("status", ...)` reply). Position goes through the
 * production {@link extractPlayerPosition} (name-filtered
 * `player`/`players[]` shapes); rotation is parsed defensively from
 * `rotation`/`orientation`/`angles` (`[yaw, pitch]` arrays or
 * `{yaw, pitch}`/`{x, y}` objects) or direct `yaw`/`pitch` fields,
 * envelope-unwrapping string/object replies. Name-matching
 * candidates win; an unnamed candidate (the single local player in a
 * native status reply) is used when no name matches. Missing or
 * non-numeric values stay `null` — rotation is recorded evidence,
 * never invented (unlike the browser harness's `[0, 0]` default).
 */
export function parseObservedPose(reply: unknown, playerName?: string): ObservedPose {
  const position =
    extractPlayerPosition(reply, playerName) ?? extractPlayerPosition(reply);
  const parsed = unwrapParityStatusReply(reply);
  let yaw: number | null = null;
  let pitch: number | null = null;
  if (isPlainObject(parsed)) {
    const root = parsed as Record<string, unknown>;
    const candidates: Record<string, unknown>[] = [];
    const player = root["player"];
    if (Array.isArray(player)) {
      for (const entry of player) if (isPlainObject(entry)) candidates.push(entry);
    } else if (isPlainObject(player)) {
      candidates.push(player);
    }
    if (Array.isArray(root["players"])) {
      for (const entry of root["players"]) if (isPlainObject(entry)) candidates.push(entry);
    }
    candidates.push(root);
    const nameMatches = (candidate: Record<string, unknown>): boolean => {
      const name = candidate["name"];
      return playerName === undefined || name === null || name === undefined || String(name) === playerName;
    };
    for (const pool of [candidates.filter(nameMatches), candidates]) {
      for (const candidate of pool) {
        const rotation = rotationFromCandidate(candidate);
        if (rotation) {
          yaw = rotation.yaw;
          pitch = rotation.pitch;
          break;
        }
      }
      if (yaw !== null || pitch !== null) break;
    }
  }
  return { position, yaw, pitch };
}

/** Smallest absolute yaw difference in degrees, wrap-aware (360° ≡ 0°). */
export function yawDifferenceDeg(a: number, b: number): number {
  const diff = (((a - b) % 360) + 540) % 360 - 180;
  return Math.abs(diff);
}

/**
 * Gate an observed pose against the teleported pose: a position must
 * be present and within {@link POSE_TOLERANCE_HORIZONTAL_BLOCKS} /
 * {@link POSE_TOLERANCE_VERTICAL_BLOCKS} of the expected body pose,
 * and yaw/pitch — when the status reply reported them — must match
 * within {@link ROTATION_TOLERANCE_DEG} (yaw wrap-aware). Throws
 * {@link HarnessError} with the observed vs expected values on any
 * mismatch, so a pass can never silently run its cues from a stale
 * position/rotation. Missing rotation is not a failure here (it is
 * recorded as `null` in the report); missing position is, because
 * the pose wait could not have passed without one.
 */
export function assertObservedPoseMatches(
  observed: ObservedPose,
  expected: VerifyPose,
  playerName: string,
): void {
  if (observed.position === null) {
    throw new HarnessError(
      `observed pose for ${reprValue(playerName)} has no position in the native status reply ` +
        `(expected body pose x=${expected.x} y=${expected.y} z=${expected.z} yaw=${expected.yaw} pitch=${expected.pitch}); ` +
        `cannot prove the teleported pose`,
    );
  }
  const [x, y, z] = observed.position;
  const horizontal = Math.hypot(x - expected.x, z - expected.z);
  if (horizontal > POSE_TOLERANCE_HORIZONTAL_BLOCKS) {
    throw new HarnessError(
      `observed pose for ${reprValue(playerName)} is ${horizontal.toFixed(3)} blocks horizontally from the teleported pose ` +
        `(observed x=${x} y=${y} z=${z}, expected x=${expected.x} y=${expected.y} z=${expected.z}, ` +
        `tolerance ${POSE_TOLERANCE_HORIZONTAL_BLOCKS} blocks); refusing to fire cues from a stale position`,
    );
  }
  const vertical = Math.abs(y - expected.y);
  if (vertical > POSE_TOLERANCE_VERTICAL_BLOCKS) {
    throw new HarnessError(
      `observed pose for ${reprValue(playerName)} is ${vertical.toFixed(3)} blocks vertically from the teleported pose ` +
        `(observed x=${x} y=${y} z=${z}, expected x=${expected.x} y=${expected.y} z=${expected.z}, ` +
        `tolerance ${POSE_TOLERANCE_VERTICAL_BLOCKS} blocks — eye-height (1.62) plus 0.1, see POSE_TOLERANCE_VERTICAL_BLOCKS); ` +
        `refusing to fire cues from a stale position`,
    );
  }
  if (observed.yaw !== null && yawDifferenceDeg(observed.yaw, expected.yaw) > ROTATION_TOLERANCE_DEG) {
    throw new HarnessError(
      `observed yaw for ${reprValue(playerName)} is ${observed.yaw}deg, expected ${expected.yaw}deg ` +
        `(tolerance ${ROTATION_TOLERANCE_DEG}deg, wrap-aware); refusing to fire cues with a mismatched listener rotation`,
    );
  }
  if (observed.pitch !== null && Math.abs(observed.pitch - expected.pitch) > ROTATION_TOLERANCE_DEG) {
    throw new HarnessError(
      `observed pitch for ${reprValue(playerName)} is ${observed.pitch}deg, expected ${expected.pitch}deg ` +
        `(tolerance ${ROTATION_TOLERANCE_DEG}deg); refusing to fire cues with a mismatched listener rotation`,
    );
  }
}

// ---------------------------------------------------------------------------
// PCM analysis (pure/testable; stereo s16le)
// ---------------------------------------------------------------------------

export interface PcmAnalysisOptions {
  sampleRate?: number;
  channels?: number;
  /** Detection window/hop (ms). Default 10. */
  windowMs?: number;
  /** Bounded measurement window from each onset (ms). Default 200. */
  onsetWindowMs?: number;
  /** Inactivity gap (ms) bridged inside one cue group. Default 150. */
  bridgeGapMs?: number;
  /** Minimum group span (ms); shorter activity is treated as sparse noise. Default 30. */
  minGroupMs?: number;
  /**
   * Absolute RMS floor for the detection threshold (0..1).
   * Default {@link CUE_MIN_RMS_THRESHOLD} (−45 dBFS RMS).
   */
  minRmsThreshold?: number;
}

export interface CueMeasurement {
  /** Onset of the group (first above-threshold window start), ms into the capture. */
  onsetMs: number;
  /** Group span (first to last above-threshold window), ms. */
  durationMs: number;
  /** Peak amplitude in the onset window, normalized 0..1. */
  peak: number;
  peakDbfs: number | null;
  /** RMS over the onset window (both channels). */
  rms: number;
  rmsDbfs: number | null;
  leftRms: number;
  rightRms: number;
  leftEnergy: number;
  rightEnergy: number;
  /** `(right − left) / (right + left)` energies over the onset window, −1..1. */
  stereoBalance: number;
}

const DEFAULT_WINDOW_MS = 10;
const DEFAULT_ONSET_WINDOW_MS = 200;
const DEFAULT_BRIDGE_GAP_MS = 150;
/**
 * Relative threshold floor: a cue group ends once its decay drops below
 * this fraction of the strongest window's RMS (~−36dB), so a long bell
 * tail cannot bridge across the 1.5s gap into the next cue.
 */
const RELATIVE_PEAK_RMS_FLOOR = 0.015;
const DEFAULT_MIN_GROUP_MS = 30;
/**
 * Absolute RMS floor for the adaptive detection threshold: −45 dBFS RMS
 * (`10^(−45/20) ≈ 0.0056`). This controlled matrix is intentionally
 * audible, and real low-level Pulse/client noise was observed around
 * RMS ~0.003 (peak ~0.013) — sustained enough to be misdetected as long
 * cues under the old −60dB floor. The floor therefore sits above that
 * noise (~5dB margin) while remaining well below the quietest valid
 * cue: observed attenuated bells peak around 0.03–0.1, and even the far
 * cue at volume 2 (≈0.25× center gain) has onset-window RMS several
 * times this floor. Adaptive (median/MAD) and relative terms still
 * apply on top of this floor.
 */
export const CUE_MIN_RMS_THRESHOLD = 0.0056;

function amplitudeToDbfs(amplitude: number): number | null {
  return amplitude > 0 ? 20 * Math.log10(amplitude) : null;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : (((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2);
}

/**
 * Detect cue onset groups in raw stereo s16le PCM and measure each cue
 * over a bounded onset window.
 *
 * Detection is noise-aware, not silence-assuming: per-~10ms-window RMS
 * values feed an adaptive threshold from the median window RMS plus a
 * robust (MAD) spread, floored at −45 dBFS RMS
 * ({@link CUE_MIN_RMS_THRESHOLD}, above the observed low-level
 * Pulse/client noise floor) and at ~−36dB below the strongest window
 * (so a decaying bell tail ends its group instead of bridging into the
 * next cue). Nearby above-threshold activity is
 * grouped, bridging inactivity gaps up to ~150ms (well below the 1.5s
 * cue spacing, so cues never merge), and groups shorter than ~30ms are
 * discarded as sparse noise clicks. Measurements (peak, RMS,
 * per-channel energy/balance) use a fixed 200ms window from each onset
 * so the two passes stay comparable even when threshold-crossing tails
 * differ slightly. No bit-identity is assumed between two live
 * client/CPAL/Pulse sessions.
 */
export function analyzeStereoPcm(
  data: Uint8Array,
  options: PcmAnalysisOptions = {},
): CueMeasurement[] {
  const sampleRate = options.sampleRate ?? DEFAULT_AUDIO_SAMPLE_RATE;
  const channels = options.channels ?? DEFAULT_AUDIO_CHANNELS;
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const onsetWindowMs = options.onsetWindowMs ?? DEFAULT_ONSET_WINDOW_MS;
  const bridgeGapMs = options.bridgeGapMs ?? DEFAULT_BRIDGE_GAP_MS;
  const minGroupMs = options.minGroupMs ?? DEFAULT_MIN_GROUP_MS;
  const minRmsThreshold = options.minRmsThreshold ?? CUE_MIN_RMS_THRESHOLD;
  if (!(minRmsThreshold >= 0) || minRmsThreshold > 1) {
    throw new UsageError(`audio parity minRmsThreshold must be in 0..1, got ${reprValue(minRmsThreshold)}`);
  }
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new UsageError(`audio sample rate must be a positive integer, got ${reprValue(sampleRate)}`);
  }
  if (channels !== 2) {
    throw new UsageError(`audio parity analysis expects stereo PCM (2 channels), got ${reprValue(channels)}`);
  }
  if (!(windowMs > 0) || !(onsetWindowMs > 0) || bridgeGapMs < 0 || minGroupMs < 0) {
    throw new UsageError(`invalid PCM analysis windows (windowMs=${reprValue(windowMs)}, onsetWindowMs=${reprValue(onsetWindowMs)}, bridgeGapMs=${reprValue(bridgeGapMs)}, minGroupMs=${reprValue(minGroupMs)})`);
  }
  const bytesPerFrame = 2 * channels;
  const totalFrames = Math.floor(data.byteLength / bytesPerFrame);
  if (totalFrames === 0) return [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const framesPerWindow = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const windowCount = Math.ceil(totalFrames / framesPerWindow);
  const windowRms: number[] = new Array<number>(windowCount).fill(0);
  for (let w = 0; w < windowCount; w += 1) {
    const startFrame = w * framesPerWindow;
    const endFrame = Math.min(totalFrames, startFrame + framesPerWindow);
    let sumSquares = 0;
    let samples = 0;
    for (let frame = startFrame; frame < endFrame; frame += 1) {
      for (let ch = 0; ch < channels; ch += 1) {
        const amplitude = view.getInt16((frame * channels + ch) * 2, true) / 32768;
        sumSquares += amplitude * amplitude;
        samples += 1;
      }
    }
    windowRms[w] = samples > 0 ? Math.sqrt(sumSquares / samples) : 0;
  }
  const noiseRms = median(windowRms);
  const madRms = median(windowRms.map((value) => Math.abs(value - noiseRms)));
  const maxWindowRms = windowRms.reduce((max, value) => Math.max(max, value), 0);
  const thresholdRms = Math.max(
    noiseRms * 4,
    noiseRms + 8 * 1.4826 * madRms,
    minRmsThreshold,
    maxWindowRms * RELATIVE_PEAK_RMS_FLOOR,
  );
  const bridgeWindows = Math.round(bridgeGapMs / windowMs);
  interface Group {
    firstWindow: number;
    lastWindow: number;
  }
  const groups: Group[] = [];
  let current: Group | null = null;
  for (let w = 0; w < windowCount; w += 1) {
    if ((windowRms[w] as number) < thresholdRms) continue;
    if (current === null) {
      current = { firstWindow: w, lastWindow: w };
    } else if (w - current.lastWindow - 1 <= bridgeWindows) {
      current.lastWindow = w;
    } else {
      groups.push(current);
      current = { firstWindow: w, lastWindow: w };
    }
  }
  if (current !== null) groups.push(current);
  const onsetFrames = Math.max(1, Math.round((sampleRate * onsetWindowMs) / 1000));
  const measurements: CueMeasurement[] = [];
  for (const group of groups) {
    const spanMs = (group.lastWindow - group.firstWindow + 1) * windowMs;
    if (spanMs < minGroupMs) continue;
    const startFrame = group.firstWindow * framesPerWindow;
    const endFrame = Math.min(totalFrames, startFrame + onsetFrames);
    let peak = 0;
    let leftEnergy = 0;
    let rightEnergy = 0;
    for (let frame = startFrame; frame < endFrame; frame += 1) {
      const left = view.getInt16(frame * bytesPerFrame, true) / 32768;
      const right = view.getInt16(frame * bytesPerFrame + 2, true) / 32768;
      leftEnergy += left * left;
      rightEnergy += right * right;
      peak = Math.max(peak, Math.abs(left), Math.abs(right));
    }
    const frames = Math.max(1, endFrame - startFrame);
    const leftRms = Math.sqrt(leftEnergy / frames);
    const rightRms = Math.sqrt(rightEnergy / frames);
    const rms = Math.sqrt((leftEnergy + rightEnergy) / (2 * frames));
    const balanceDenominator = rightEnergy + leftEnergy;
    measurements.push({
      onsetMs: Math.round((startFrame / sampleRate) * 1000),
      durationMs: Math.round(
        ((Math.min(totalFrames, (group.lastWindow + 1) * framesPerWindow) - startFrame) / sampleRate) * 1000,
      ),
      peak,
      peakDbfs: amplitudeToDbfs(peak),
      rms,
      rmsDbfs: amplitudeToDbfs(rms),
      leftRms,
      rightRms,
      leftEnergy,
      rightEnergy,
      stereoBalance: balanceDenominator > 0 ? (rightEnergy - leftEnergy) / balanceDenominator : 0,
    });
  }
  return measurements;
}

export interface PreCueMeasurement {
  /** End of the measured pre-cue window (ms into the capture). */
  windowEndMs: number;
  /** Peak amplitude in the window, normalized 0..1. */
  peak: number;
  peakDbfs: number | null;
  /** RMS over the whole window (both channels). */
  rms: number;
  rmsDbfs: number | null;
}

export interface PreCueMeasurementOptions {
  sampleRate?: number;
  channels?: number;
  /**
   * How far before the first cue the window ends (ms): the window is
   * `[0, firstCueAtMs − earlyToleranceMs)`. Default
   * {@link EARLY_CUE_TOLERANCE_MS}, matching the `onset-not-early`
   * tolerance in {@link compareCueParity}.
   */
  earlyToleranceMs?: number;
}

/**
 * Measure the pre-matrix window of a capture: the audio in
 * `[0, firstCueAtMs − earlyTolerance)` ms, i.e. the ~250ms of capture
 * before the earliest a legitimate center-cue onset could appear
 * (the capture starts immediately before the matrix, whose first cue
 * is scheduled at `firstCueAtMs`). Any significant level here is by
 * construction not a matrix cue — a delayed priming attach, a music
 * bed that was not stopped, or other contamination — and the caller
 * rejects the pass when the window RMS exceeds
 * {@link CUE_MIN_RMS_THRESHOLD} (the −45 dBFS detection floor shared
 * with {@link analyzeStereoPcm}, above the observed ~0.003 RMS
 * Pulse/client noise). This is a backstop to the early-priming +
 * long-slack design (see module docs), not a replacement: a prime
 * attaching *inside* the early-tolerance margin or overlapping the
 * center cue itself cannot be separated by timing alone, which is
 * exactly why the slack before capture is measured in seconds.
 */
export function measurePreCueAudio(
  data: Uint8Array,
  firstCueAtMs: number,
  options: PreCueMeasurementOptions = {},
): PreCueMeasurement {
  const sampleRate = options.sampleRate ?? DEFAULT_AUDIO_SAMPLE_RATE;
  const channels = options.channels ?? DEFAULT_AUDIO_CHANNELS;
  const earlyToleranceMs = options.earlyToleranceMs ?? EARLY_CUE_TOLERANCE_MS;
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new UsageError(`audio sample rate must be a positive integer, got ${reprValue(sampleRate)}`);
  }
  if (channels !== 2) {
    throw new UsageError(`audio parity analysis expects stereo PCM (2 channels), got ${reprValue(channels)}`);
  }
  if (!Number.isFinite(firstCueAtMs) || firstCueAtMs < 0 || !(earlyToleranceMs >= 0)) {
    throw new UsageError(
      `invalid pre-cue window (firstCueAtMs=${reprValue(firstCueAtMs)}, earlyToleranceMs=${reprValue(earlyToleranceMs)})`,
    );
  }
  const windowEndMs = Math.max(0, Math.round(firstCueAtMs - earlyToleranceMs));
  const bytesPerFrame = 2 * channels;
  const totalFrames = Math.floor(data.byteLength / bytesPerFrame);
  const windowFrames = Math.min(totalFrames, Math.round((sampleRate * windowEndMs) / 1000));
  if (windowFrames <= 0) {
    return { windowEndMs, peak: 0, peakDbfs: null, rms: 0, rmsDbfs: null };
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let peak = 0;
  let sumSquares = 0;
  let samples = 0;
  for (let frame = 0; frame < windowFrames; frame += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      const amplitude = view.getInt16((frame * channels + ch) * 2, true) / 32768;
      sumSquares += amplitude * amplitude;
      samples += 1;
      peak = Math.max(peak, Math.abs(amplitude));
    }
  }
  const rms = samples > 0 ? Math.sqrt(sumSquares / samples) : 0;
  return { windowEndMs, peak, peakDbfs: amplitudeToDbfs(peak), rms, rmsDbfs: amplitudeToDbfs(rms) };
}

/** Whether a pre-cue window holds significant audio (see {@link measurePreCueAudio}). */
export function preCueIsSignificant(measurement: PreCueMeasurement): boolean {
  return measurement.rms > CUE_MIN_RMS_THRESHOLD;
}

// ---------------------------------------------------------------------------
// Parity comparison (pure/testable)
// ---------------------------------------------------------------------------

export interface ParityCheck {
  name: string;
  passed: boolean;
  /**
   * `"warning"` checks are reported (and listed in
   * {@link CueParityComparison.warnings}) but do not fail the run; every
   * other check is a hard `"error"`. Only absolute centeredness uses
   * warning severity (when both passes agree) — camera-vs-verification
   * equality checks are always hard errors.
   */
  severity: "error" | "warning";
  detail: string;
}

export interface CueComparison {
  label: string;
  expectedAtMs: number;
  expectedIntervalFromPrevMs: number | null;
  cameraIntervalFromPrevMs: number | null;
  verificationIntervalFromPrevMs: number | null;
  camera: CueMeasurement | null;
  verification: CueMeasurement | null;
  checks: ParityCheck[];
}

export interface CueParityComparison {
  passed: boolean;
  failures: string[];
  /** Non-fatal shortfalls (currently: both passes agreeing a "centered" cue is off-center). */
  warnings: string[];
  cueCount: { expected: number; camera: number; verification: number };
  cues: CueComparison[];
}

function dbDifference(a: number, b: number): number | null {
  if (!(a > 0) || !(b > 0)) return null;
  return Math.abs(20 * Math.log10(a / b));
}

/**
 * Compare camera vs verification cue measurements against the expected
 * cue matrix. Checks, per cue: onset-spacing intervals between the
 * passes within tolerance, peak/RMS levels within the dB tolerances,
 * stereo-balance closeness and sign agreement, centered-vs-side stereo
 * expectations, opposite signs for the two side cues, and (per pass)
 * the far cue quieter than the center cue. Cue counts must match the
 * expected matrix exactly. Absolute onsets are not compared between
 * passes (the two captures start at different wall-clock offsets);
 * intervals are. One absolute guard does apply: a detected onset
 * materially before its scheduled capture-relative time
 * (`onset-not-early`, {@link ParityTolerances.earlyOnsetMs}) is a
 * hard failure — the capture starts immediately before the matrix,
 * so legitimate onsets are never early by that much, and an early
 * group is a delayed prime/contamination that must not silently
 * count as the cue (see {@link measurePreCueAudio}).
 *
 * The verifier's subject is the *equivalence of two real clients*, not
 * idealized vanilla physical correctness: if both passes agree that a
 * geometrically centered cue lands off-center in the same direction
 * (e.g. the engine's pan law differs from the ideal), that absolute
 * centeredness shortfall is downgraded to a reported warning. The
 * camera-vs-verification equality checks (intervals, levels, balance
 * closeness/signs, opposite side signs, far-quieter) stay hard
 * failures, as does a centeredness shortfall the passes disagree on.
 */
export function compareCueParity(
  camera: readonly CueMeasurement[],
  verification: readonly CueMeasurement[],
  expected: readonly ExpectedCueLike[],
  tolerances: ParityTolerances = PARITY_TOLERANCES,
): CueParityComparison {
  const failures: string[] = [];
  const cueCount = { expected: expected.length, camera: camera.length, verification: verification.length };
  if (camera.length !== expected.length) {
    failures.push(`camera cue count ${camera.length} != expected ${expected.length}`);
  }
  if (verification.length !== expected.length) {
    failures.push(`verification cue count ${verification.length} != expected ${expected.length}`);
  }
  if (camera.length !== verification.length) {
    failures.push(`cue count mismatch: camera detected ${camera.length}, verification detected ${verification.length}`);
  }
  const comparableCount = Math.min(camera.length, verification.length, expected.length);
  const cues: CueComparison[] = [];
  const warnings: string[] = [];
  const addCheck = (
    comparison: CueComparison,
    name: string,
    passed: boolean,
    detail: string,
    severity: ParityCheck["severity"] = "error",
  ): void => {
    comparison.checks.push({ name, passed, severity, detail });
    if (!passed) {
      const message = `${comparison.label}: ${name} — ${detail}`;
      if (severity === "warning") warnings.push(message);
      else failures.push(message);
    }
  };
  for (let i = 0; i < comparableCount; i += 1) {
    const spec = expected[i] as ExpectedCueLike;
    const cam = camera[i] as CueMeasurement;
    const ver = verification[i] as CueMeasurement;
    const comparison: CueComparison = {
      label: spec.label,
      expectedAtMs: spec.atMs,
      expectedIntervalFromPrevMs: i > 0 ? spec.atMs - (expected[i - 1] as ExpectedCueLike).atMs : null,
      cameraIntervalFromPrevMs: i > 0 ? cam.onsetMs - (camera[i - 1] as CueMeasurement).onsetMs : null,
      verificationIntervalFromPrevMs:
        i > 0 ? ver.onsetMs - (verification[i - 1] as CueMeasurement).onsetMs : null,
      camera: cam,
      verification: ver,
      checks: [],
    };
    cues.push(comparison);
    if (i > 0) {
      const camInterval = comparison.cameraIntervalFromPrevMs as number;
      const verInterval = comparison.verificationIntervalFromPrevMs as number;
      const intervalDiff = Math.abs(camInterval - verInterval);
      addCheck(
        comparison,
        "onset-interval-match",
        intervalDiff <= tolerances.onsetIntervalMs,
        `camera interval ${camInterval}ms vs verification interval ${verInterval}ms ` +
          `(diff ${intervalDiff}ms, tolerance ${tolerances.onsetIntervalMs}ms, expected spacing ${comparison.expectedIntervalFromPrevMs}ms)`,
      );
    }
    // Pre-matrix/early-group guard: capture-relative scheduled times
    // are lower bounds for legitimate onsets (the capture starts
    // before the matrix, and admin/playback latency only adds), so an
    // onset materially before schedule in both passes is a delayed
    // prime or other contamination that merged into this cue — not
    // the cue itself. Hard failure even when both passes agree.
    const earliestOnsetMs = spec.atMs - tolerances.earlyOnsetMs;
    addCheck(
      comparison,
      "onset-not-early",
      cam.onsetMs >= earliestOnsetMs && ver.onsetMs >= earliestOnsetMs,
      `onset must not be materially before the scheduled time: expected at ${spec.atMs}ms, ` +
        `earliest acceptable ${earliestOnsetMs}ms (early tolerance ${tolerances.earlyOnsetMs}ms); ` +
        `camera onset=${cam.onsetMs}ms, verification onset=${ver.onsetMs}ms ` +
        `(an early group here is a delayed prime/contamination, not this cue)`,
    );
    const peakDiff = dbDifference(cam.peak, ver.peak);
    addCheck(
      comparison,
      "peak-match",
      peakDiff !== null && peakDiff <= tolerances.peakDb,
      peakDiff === null
        ? `peak camera=${cam.peak}, verification=${ver.peak} (non-positive peak cannot be compared)`
        : `peak camera=${cam.peak.toFixed(4)} (${cam.peakDbfs?.toFixed(2)} dBFS) vs verification=${ver.peak.toFixed(4)} (${ver.peakDbfs?.toFixed(2)} dBFS), diff ${peakDiff.toFixed(2)}dB (tolerance ${tolerances.peakDb}dB)`,
    );
    const rmsDiff = dbDifference(cam.rms, ver.rms);
    addCheck(
      comparison,
      "rms-match",
      rmsDiff !== null && rmsDiff <= tolerances.rmsDb,
      rmsDiff === null
        ? `rms camera=${cam.rms}, verification=${ver.rms} (non-positive rms cannot be compared)`
        : `rms camera=${cam.rms.toFixed(4)} (${cam.rmsDbfs?.toFixed(2)} dBFS) vs verification=${ver.rms.toFixed(4)} (${ver.rmsDbfs?.toFixed(2)} dBFS), diff ${rmsDiff.toFixed(2)}dB (tolerance ${tolerances.rmsDb}dB)`,
    );
    const balanceDiff = Math.abs(cam.stereoBalance - ver.stereoBalance);
    addCheck(
      comparison,
      "stereo-balance-match",
      balanceDiff <= tolerances.stereoBalance,
      `stereo balance camera=${cam.stereoBalance.toFixed(3)} vs verification=${ver.stereoBalance.toFixed(3)}, diff ${balanceDiff.toFixed(3)} (tolerance ${tolerances.stereoBalance})`,
    );
    if (Math.max(Math.abs(cam.stereoBalance), Math.abs(ver.stereoBalance)) >= tolerances.minSideBalance) {
      addCheck(
        comparison,
        "stereo-sign-match",
        cam.stereoBalance * ver.stereoBalance > 0,
        `stereo balance signs disagree: camera=${cam.stereoBalance.toFixed(3)}, verification=${ver.stereoBalance.toFixed(3)}`,
      );
    }
    if (spec.stereo === "centered") {
      const camCentered = Math.abs(cam.stereoBalance) <= tolerances.centeredBalanceMax;
      const verCentered = Math.abs(ver.stereoBalance) <= tolerances.centeredBalanceMax;
      // Both real clients agreeing on the same off-center balance is an
      // engine-pan-law observation (warning), not a parity break: the
      // equality checks above (balance closeness/signs) already passed.
      // Only a centeredness shortfall hard-fails when the passes
      // disagree on it.
      const passesAgreeOffCenter =
        !camCentered &&
        !verCentered &&
        balanceDiff <= tolerances.stereoBalance &&
        cam.stereoBalance * ver.stereoBalance > 0;
      addCheck(
        comparison,
        "centered-stereo",
        camCentered && verCentered,
        `expected near-centered balance (|balance| <= ${tolerances.centeredBalanceMax}): camera=${cam.stereoBalance.toFixed(3)}, verification=${ver.stereoBalance.toFixed(3)}` +
          (passesAgreeOffCenter && !(camCentered && verCentered)
            ? "; both passes agree off-center (warning only — parity checks above remain hard)"
            : ""),
        passesAgreeOffCenter && !(camCentered && verCentered) ? "warning" : "error",
      );
    } else {
      addCheck(
        comparison,
        "side-stereo-magnitude",
        Math.abs(cam.stereoBalance) >= tolerances.minSideBalance &&
          Math.abs(ver.stereoBalance) >= tolerances.minSideBalance,
        `expected side balance (|balance| >= ${tolerances.minSideBalance}) in both passes: camera=${cam.stereoBalance.toFixed(3)}, verification=${ver.stereoBalance.toFixed(3)}`,
      );
    }
  }
  // Far quieter than center (per pass, labels anchor the two cues).
  const centerIndex = expected.findIndex((cue) => cue.label === "center");
  const farIndex = expected.findIndex((cue) => cue.label === "far");
  if (centerIndex >= 0 && farIndex >= 0 && farIndex < comparableCount && centerIndex < comparableCount) {
    const farComparison = cues[farIndex] as CueComparison;
    const centerCam = camera[centerIndex] as CueMeasurement;
    const centerVer = verification[centerIndex] as CueMeasurement;
    const farCam = camera[farIndex] as CueMeasurement;
    const farVer = verification[farIndex] as CueMeasurement;
    const maxFarCam = centerCam.rms * tolerances.farCenterRmsRatioMax;
    const maxFarVer = centerVer.rms * tolerances.farCenterRmsRatioMax;
    addCheck(
      farComparison,
      "far-quieter-than-center",
      farCam.rms <= maxFarCam && farVer.rms <= maxFarVer,
      `far rms must be <= ${tolerances.farCenterRmsRatioMax}x center rms per pass: ` +
        `camera far=${farCam.rms.toFixed(4)} vs center=${centerCam.rms.toFixed(4)}; ` +
        `verification far=${farVer.rms.toFixed(4)} vs center=${centerVer.rms.toFixed(4)}`,
    );
  }
  // The two side (±x) cues must pan to opposite ears within each pass.
  const sideIndices = expected
    .map((cue, index) => (cue.stereo === "side" ? index : -1))
    .filter((index) => index >= 0 && index < comparableCount);
  if (sideIndices.length === 2) {
    const [firstIdx, secondIdx] = sideIndices as [number, number];
    const comparison = cues[secondIdx] as CueComparison;
    const first = expected[firstIdx] as ExpectedCueLike;
    const second = expected[secondIdx] as ExpectedCueLike;
    const camFirst = camera[firstIdx] as CueMeasurement;
    const camSecond = camera[secondIdx] as CueMeasurement;
    const verFirst = verification[firstIdx] as CueMeasurement;
    const verSecond = verification[secondIdx] as CueMeasurement;
    addCheck(
      comparison,
      "side-cues-opposite-signs",
      camFirst.stereoBalance * camSecond.stereoBalance < 0 &&
        verFirst.stereoBalance * verSecond.stereoBalance < 0,
      `side cues ${first.label}/${second.label} must have opposite balance signs per pass: ` +
        `camera ${camFirst.stereoBalance.toFixed(3)}/${camSecond.stereoBalance.toFixed(3)}, ` +
        `verification ${verFirst.stereoBalance.toFixed(3)}/${verSecond.stereoBalance.toFixed(3)}`,
    );
  }
  return { passed: failures.length === 0, failures, warnings, cueCount, cues };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export interface ParityPassOutcome {
  role: "camera" | "verification";
  player: string;
  rawPath: string;
  bytes: number;
  captureStartedAtMs: number | null;
  captureStoppedAtMs: number | null;
  source: string;
  /** Cold-decode priming plays fired before the capture started (not in the capture). */
  primeCommands: string[];
  cueCommands: string[];
  measurements: CueMeasurement[];
  /** Listener pose parsed from the native `status` reply for this pass (see {@link ObservedPose}). */
  observedPose?: ObservedPose | null;
  /** Pre-matrix window measurement for this pass (see {@link measurePreCueAudio}). */
  preCue?: PreCueMeasurement | null;
}

function observedPoseReport(observed: ObservedPose | null | undefined): Record<string, unknown> | null {
  if (!observed) return null;
  return {
    position: observed.position ? { x: observed.position[0], y: observed.position[1], z: observed.position[2] } : null,
    yaw: observed.yaw,
    pitch: observed.pitch,
  };
}

function preCueReport(preCue: PreCueMeasurement | null | undefined): Record<string, unknown> | null {
  if (!preCue) return null;
  return {
    window_end_ms: preCue.windowEndMs,
    peak: preCue.peak,
    peak_dbfs: preCue.peakDbfs,
    rms: preCue.rms,
    rms_dbfs: preCue.rmsDbfs,
    threshold_rms: CUE_MIN_RMS_THRESHOLD,
    significant: preCueIsSignificant(preCue),
  };
}

function measurementReport(measurement: CueMeasurement): Record<string, unknown> {
  return {
    onset_ms: measurement.onsetMs,
    duration_ms: measurement.durationMs,
    peak: measurement.peak,
    peak_dbfs: measurement.peakDbfs,
    rms: measurement.rms,
    rms_dbfs: measurement.rmsDbfs,
    left_rms: measurement.leftRms,
    right_rms: measurement.rightRms,
    stereo_balance: measurement.stereoBalance,
  };
}

export interface ParityReportInput {
  pose: VerifyPose;
  expectedCues: readonly CueSpec[];
  passes: readonly ParityPassOutcome[];
  comparison: CueParityComparison | null;
  failures: readonly string[];
  tolerances?: ParityTolerances;
  generatedAt?: string;
}

export function buildParityReport(input: ParityReportInput): Record<string, unknown> {
  const tolerances = input.tolerances ?? PARITY_TOLERANCES;
  const comparison = input.comparison;
  const failures = [...input.failures];
  const passed = comparison !== null && comparison.passed && failures.length === 0;
  const eye = expectedEyePosition(input.pose);
  const cameraPass = input.passes.find((pass) => pass.role === "camera") ?? null;
  const verificationPass = input.passes.find((pass) => pass.role === "verification") ?? null;
  return {
    version: 1,
    generated_at: input.generatedAt ?? new Date().toISOString(),
    overall: passed ? "PASS" : "FAIL",
    passed: passed && failures.length === 0,
    statement: PROVEN_STATEMENT,
    proven_statement: PROVEN_STATEMENT,
    pose: {
      body: { x: input.pose.x, y: input.pose.y, z: input.pose.z, yaw: input.pose.yaw, pitch: input.pose.pitch },
      eye: { x: eye[0], y: eye[1], z: eye[2] },
    },
    pose_tolerances: {
      horizontal_blocks: POSE_TOLERANCE_HORIZONTAL_BLOCKS,
      vertical_blocks: POSE_TOLERANCE_VERTICAL_BLOCKS,
      rotation_degrees: ROTATION_TOLERANCE_DEG,
    },
    priming: {
      count: PRIME_CUE_COUNT,
      spacing_ms: PRIME_SPACING_MS,
      tail_wait_ms: PRIME_TAIL_WAIT_MS,
      slack_ms: PRIME_SLACK_MS,
      min_volume: PRIME_MIN_VOLUME,
    },
    sound: CUE_SOUND_EVENT,
    sound_source: CUE_SOUND_SOURCE,
    sound_volume: CUE_VOLUME,
    min_rms_threshold: CUE_MIN_RMS_THRESHOLD,
    sample_rate: DEFAULT_AUDIO_SAMPLE_RATE,
    channels: DEFAULT_AUDIO_CHANNELS,
    tolerances: {
      onset_interval_ms: tolerances.onsetIntervalMs,
      early_onset_ms: tolerances.earlyOnsetMs,
      peak_db: tolerances.peakDb,
      rms_db: tolerances.rmsDb,
      stereo_balance: tolerances.stereoBalance,
      centered_balance_max: tolerances.centeredBalanceMax,
      min_side_balance: tolerances.minSideBalance,
      far_center_rms_ratio_max: tolerances.farCenterRmsRatioMax,
    },
    cue_count: comparison
      ? comparison.cueCount
      : {
          expected: input.expectedCues.length,
          camera: cameraPass ? cameraPass.measurements.length : 0,
          verification: verificationPass ? verificationPass.measurements.length : 0,
        },
    failures,
    warnings: comparison ? [...comparison.warnings] : [],
    cues: input.expectedCues.map((cue, index) => {
      const compared = comparison ? comparison.cues[index] : undefined;
      return {
        label: cue.label,
        expected_at_ms: cue.atMs,
        offset: [...cue.offset],
        pos: [...cue.pos],
        volume: cue.volume,
        stereo: cue.stereo,
        camera: compared?.camera ? measurementReport(compared.camera) : null,
        verification: compared?.verification ? measurementReport(compared.verification) : null,
        interval_from_prev_ms: {
          expected: compared?.expectedIntervalFromPrevMs ?? null,
          camera: compared?.cameraIntervalFromPrevMs ?? null,
          verification: compared?.verificationIntervalFromPrevMs ?? null,
        },
        checks: compared ? compared.checks : [],
      };
    }),
    passes: input.passes.map((pass) => ({
      role: pass.role,
      player: pass.player,
      raw_path: pass.rawPath,
      file: path.basename(pass.rawPath),
      bytes: pass.bytes,
      capture_started_at_ms: pass.captureStartedAtMs,
      capture_stopped_at_ms: pass.captureStoppedAtMs,
      source: pass.source,
      prime_commands: pass.primeCommands,
      cue_commands: pass.cueCommands,
      observed_pose: observedPoseReport(pass.observedPose),
      pre_cue: preCueReport(pass.preCue),
      measurements: pass.measurements.map(measurementReport),
    })),
  };
}

/** One-line stdout summary: pass/fail plus the key per-pass metrics. */
export function compactParitySummary(
  report: Record<string, unknown>,
  reportPath: string,
): Record<string, unknown> {
  const passes = (Array.isArray(report["passes"]) ? (report["passes"] as Array<Record<string, unknown>>) : []).map(
    (pass) => ({
      role: pass["role"],
      player: pass["player"],
      bytes: pass["bytes"],
      observed_pose: pass["observed_pose"] ?? null,
      pre_cue: pass["pre_cue"] ?? null,
      cues: (
        Array.isArray(pass["measurements"]) ? (pass["measurements"] as Array<Record<string, unknown>>) : []
      ).map((measurement) => ({
        onset_ms: measurement["onset_ms"],
        peak: measurement["peak"],
        rms: measurement["rms"],
        stereo_balance: measurement["stereo_balance"],
      })),
    }),
  );
  return {
    overall: report["overall"],
    passed: report["passed"],
    failures: report["failures"],
    warnings: Array.isArray(report["warnings"]) ? report["warnings"] : [],
    cue_count: report["cue_count"],
    report_path: reportPath,
    passes,
  };
}

// ---------------------------------------------------------------------------
// Live harness (two sequential native-client passes)
// ---------------------------------------------------------------------------

export interface VerifyAudioParityDeps {
  adminCommandFn?: typeof serverAdminCommand;
  modRequestFn?: ModRequestFn;
  audioCaptureFactory?: AudioCaptureFactory;
  commandRunner?: CommandRunnerFn;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  joinTimeoutMs?: number;
}

export interface VerifyAudioParityResult {
  report: Record<string, unknown>;
  reportPath: string;
  exitCode: number;
}

async function adminChecked(
  apiCfg: ServerApiConfig,
  line: string,
  deps: VerifyAudioParityDeps,
): Promise<void> {
  const adminFn = deps.adminCommandFn ?? serverAdminCommand;
  const result = await adminFn(apiCfg, line);
  if (!result.success) {
    throw new HarnessError(
      `server admin command ${reprValue(line)} failed (HTTP ${result.http_status}): ${scrub(result.output_text || result.error || "").slice(0, 400)}`,
    );
  }
}

async function applyDeterministicConditions(
  apiCfg: ServerApiConfig,
  deps: VerifyAudioParityDeps,
): Promise<void> {
  await adminChecked(apiCfg, WEATHER_CLEAR_COMMAND, deps);
  await adminChecked(apiCfg, "time set day", deps);
}

async function teleportChecked(
  args: VerifyAudioParityArgs,
  player: string,
  deps: VerifyAudioParityDeps,
): Promise<void> {
  const modFn = deps.modRequestFn ?? modRequest;
  const body = {
    player,
    x: args.pose.x,
    y: args.pose.y,
    z: args.pose.z,
    yaw: args.pose.yaw,
    pitch: args.pose.pitch,
  };
  const [code, payload] = await modFn(args.modBase, args.modToken, "POST", "/v1/camera/teleport", body, 20);
  if (code !== 200) {
    const detail = typeof payload === "string" ? payload : JSON.stringify(payload) ?? String(payload);
    throw new HarnessError(
      `livecam teleport for ${reprValue(player)} returned HTTP ${code}: ${scrub(detail).slice(0, 400)}`,
    );
  }
}

interface PassContext {
  args: VerifyAudioParityArgs;
  apiCfg: ServerApiConfig;
  audioSource: string;
  pulseServer?: string;
  outDir: string;
  deps: VerifyAudioParityDeps;
}

async function runPass(
  role: ParityPassOutcome["role"],
  player: string,
  rawPath: string,
  ctx: PassContext,
): Promise<ParityPassOutcome> {
  const { args, apiCfg, deps } = ctx;
  const nowFn = deps.nowFn ?? Date.now;
  const signal = deps.signal;
  const sleepFn = deps.sleepFn ?? ((ms: number) => sleep(ms, signal));
  // Deterministic world conditions before this pass (long clear weather,
  // fixed daytime), so ambient weather/time cannot differ between passes.
  await applyDeterministicConditions(apiCfg, deps);

  const scratchRoot = await mkdtemp(path.join(ctx.outDir, `.parity-scratch-${role}-`));
  const gameDir = path.join(scratchRoot, "game");
  const homeDir = path.join(scratchRoot, "home");
  await mkdir(gameDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  let socketPath = path.join(scratchRoot, "control.sock");
  let shortRoot: string | null = null;
  if (socketPath.length > 100) {
    shortRoot = await mkdtemp(path.join(tmpdir(), `parity-${role}-`));
    socketPath = path.join(shortRoot, "c.sock");
  }

  const launch = buildNativeClientCommand({
    binary: canonicalPath(args.horizonClient),
    gameDir,
    homeDir,
    resourcesDir: canonicalPath(args.horizonResources),
    socketPath,
    server: args.server,
    name: player,
    renderDistance: DEFAULT_RENDER_DISTANCE,
    width: DEFAULT_EXPORT_WIDTH,
    height: DEFAULT_EXPORT_HEIGHT,
    // Both roles are real players with game audio enabled: each pass
    // captures exactly the positional audio that player receives.
    audio: true,
    pulseServer: ctx.pulseServer,
  });
  let proc: NativeClientProcess | null = null;

  let client: UnixSocketControlClient | null = null;
  let capture: AudioCaptureHandle | null = null;
  let captureStopped = false;
  let cleanedUp = false;
  const primeCommands: string[] = [];
  const cueCommands: string[] = [];
  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    // Never leave the Pulse recorder running (it would mix into the next pass).
    if (capture !== null && !captureStopped) {
      try {
        if (typeof capture.terminate === "function") {
          captureStopped = true;
          await capture.terminate();
        } else {
          captureStopped = true;
          await capture.stop();
        }
      } catch {
        // best-effort cleanup; the original error (if any) is what matters
      }
    }
    if (client !== null) client.close();
    if (proc !== null) await proc.terminate().catch(() => undefined);
    await rm(scratchRoot, { recursive: true, force: true }).catch(() => undefined);
    if (shortRoot !== null) await rm(shortRoot, { recursive: true, force: true }).catch(() => undefined);
  };

  try {
    proc = new NativeClientProcess(launch.cmd, launch.cwd, launch.env);
    console.error(`[${role}] started ${proc.label} (pid ${proc.pid}) as ${player}`);
    await waitForNativeControlSocket(socketPath, proc, { sleepFn, signal });
    client = new UnixSocketControlClient(socketPath);
    await waitForNativeWorldReady(client, {
      timeoutMs: deps.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS,
      sleepFn,
      signal,
      minConsecutiveReady: 2,
      minWaitMs: 4000,
    });

    // Cold-decode priming FIRST (see module docs): Horizon's audio
    // engine decodes static sounds asynchronously, so the first play
    // of the bell in this fresh client can start late under CPU load
    // and skew the first onset intervals — and a still-decoding prime
    // can attach *after* the capture starts and mask the center cue.
    // Prime as early as possible, right after the initial
    // join/world-ready wait and before gamemode/teleport/the pose
    // wait, at the controlled eye coordinates. The prime commands
    // carry PRIME_MIN_VOLUME (0.01) precisely because the stale
    // pre-teleport listener may be far outside the 32-block range
    // from the sky eye pose: without a positive `minVolume`
    // Horizon/vanilla would suppress the positional prime and the
    // decode cache would not be warmed. How such a prime is heard
    // (repositioned/attenuated by `minVolume` semantics from the
    // stale pose) is not positionally meaningful and does not
    // matter — it exists only to force delivery/cache warming.
    // Every setup step after this (teleport, pose wait, stops, long
    // slack) adds wall-clock distance between the first prime and
    // the capture. The cache is per client, so this runs in every
    // pass; priming audio is audible but deliberately outside the
    // analyzed capture.
    for (const [index, command] of buildPrimeCommands(args.pose, player).entries()) {
      await adminChecked(apiCfg, command, deps);
      primeCommands.push(command);
      console.error(`[${role}] priming cue ${index + 1}/${PRIME_CUE_COUNT} executed (early, pre-capture)`);
      if (index + 1 < PRIME_CUE_COUNT) await sleepFn(PRIME_SPACING_MS);
    }
    await sleepFn(PRIME_TAIL_WAIT_MS);

    // Hold the sky pose *before* capturing: spectator bodies do not fall
    // out of the empty-sky controlled pose between the teleport and the
    // last cue, and keeping teleport/setup audio out of the capture
    // means the analyzed PCM contains exactly the cue matrix. The
    // pose wait uses this harness's explicit tight tolerances (not
    // the shared helper's loose 5/8-block defaults), and the status
    // reply it returns is parsed into the observed pose recorded in
    // the report — the evidence both passes listened from the
    // teleported pose, guarding against stale-position contamination
    // that equal camera/verification balances cannot distinguish.
    await adminChecked(apiCfg, `gamemode spectator ${player}`, deps);
    await teleportChecked(args, player, deps);
    const poseReply = await waitForNativeWorldReady(client, {
      timeoutMs: POSE_READY_TIMEOUT_MS,
      sleepFn,
      signal,
      playerName: player,
      expectedPosition: [args.pose.x, args.pose.y, args.pose.z],
      positionToleranceHorizontal: POSE_TOLERANCE_HORIZONTAL_BLOCKS,
      positionToleranceVertical: POSE_TOLERANCE_VERTICAL_BLOCKS,
      minConsecutiveReady: 2,
      minWaitMs: POSE_READY_MIN_WAIT_MS,
    });
    let observedPose = parseObservedPose(poseReply, player);
    assertObservedPoseMatches(observedPose, args.pose, player);
    console.error(
      `[${role}] observed pose position=${JSON.stringify(observedPose.position)} yaw=${observedPose.yaw} pitch=${observedPose.pitch}`,
    );

    // Silence any long-lived music bed and stop master sounds (any
    // priming tail) so the fixed bell cues are the only intentional
    // sound events in the capture. The stop is belt-and-braces only:
    // the long slack below, not `stopsound`, is what keeps a delayed
    // prime attach out of the capture (stop-before-attach is unproven).
    await adminChecked(apiCfg, buildStopsoundCommand(player), deps);
    await adminChecked(apiCfg, buildPrimeStopCommand(player), deps);

    // Fixed long post-priming slack before the capture (see
    // PRIME_SLACK_MS): from the first prime to here the pass has
    // already spent the prime spacing/tail, the teleport round-trips,
    // and the pose-wait minimum; this wait brings the total to ≳11s
    // so a several-second cold decode attaching late still lands
    // (and decays) before the capture starts.
    await sleepFn(PRIME_SLACK_MS);

    // Refresh the observed pose immediately before the capture (the
    // pose-wait reply is ~seconds old after the slack): a fresh
    // `status` proves the listener did not drift during the slack.
    // A failed/unparseable refresh falls back to the pose-wait pose;
    // a refresh that *does* parse is gated exactly like the pose wait.
    let freshReply: unknown;
    let haveFreshReply = false;
    try {
      freshReply = await client.command("status", 15);
      haveFreshReply = true;
    } catch (error) {
      if (error instanceof InterruptError) throw error;
      console.error(`[${role}] fresh status before capture failed (${scrub(error)}); keeping pose-wait observed pose`);
    }
    if (haveFreshReply) {
      const freshPose = parseObservedPose(freshReply, player);
      if (freshPose.position !== null) {
        assertObservedPoseMatches(freshPose, args.pose, player);
        observedPose = freshPose;
      } else if (freshPose.yaw !== null || freshPose.pitch !== null) {
        const merged: ObservedPose = {
          position: observedPose.position,
          yaw: freshPose.yaw ?? observedPose.yaw,
          pitch: freshPose.pitch ?? observedPose.pitch,
        };
        assertObservedPoseMatches(merged, args.pose, player);
        observedPose = merged;
      }
      console.error(
        `[${role}] observed pose before capture position=${JSON.stringify(observedPose.position)} yaw=${observedPose.yaw} pitch=${observedPose.pitch}`,
      );
    }

    // Capture starts only now, immediately before the matrix, and only
    // this one client exists during the pass, so the shared Pulse
    // monitor is unmixed and holds exactly the six matrix cues.
    const factory = deps.audioCaptureFactory ?? startPulseAudioCapture;
    try {
      capture = await factory({
        ffmpegPath: args.ffmpegPath,
        source: ctx.audioSource,
        rawPath,
        sampleRate: DEFAULT_AUDIO_SAMPLE_RATE,
        channels: DEFAULT_AUDIO_CHANNELS,
        pulseServer: ctx.pulseServer,
        nowFn,
      });
    } catch (error) {
      throw new HarnessError(
        `[${role}] live audio capture failed to start for source ${reprValue(ctx.audioSource)} at ${reprValue(rawPath)}: ${scrub(error)}`,
      );
    }
    console.error(
      `[${role}] capture started source=${ctx.audioSource} path=${rawPath} started_at_ms=${capture.startedAtMs}`,
    );

    // Identical deterministic cue matrix for every pass. Each cue fires at
    // its scheduled offset from the matrix start, absorbing admin latency
    // into the following sleep (real elapsed time, like production cues).
    const matrix = buildCueMatrix(args.pose, player);
    const commands = buildCueCommands(matrix);
    const matrixStartMs = nowFn();
    for (let i = 0; i < matrix.length; i += 1) {
      const cue = matrix[i] as CueSpec;
      const command = commands[i] as string;
      const remainingMs = matrixStartMs + cue.atMs - nowFn();
      if (remainingMs > 0) await sleepFn(remainingMs);
      await adminChecked(apiCfg, command, deps);
      cueCommands.push(command);
      console.error(`[${role}] cue ${cue.label} at_ms=${cue.atMs} executed`);
    }
    await sleepFn(CUE_TAIL_MS);

    const stopped = await capture.stop();
    captureStopped = true;
    if (!(stopped.bytes > 0) || !Number.isFinite(stopped.startedAtMs)) {
      throw new HarnessError(
        `[${role}] live audio capture ended without usable audio at ${reprValue(stopped.rawPath ?? rawPath)} (bytes=${scrub(stopped.bytes)})`,
      );
    }
    const outcomeBase = {
      role,
      player,
      rawPath: stopped.rawPath || rawPath,
      bytes: stopped.bytes,
      captureStartedAtMs: stopped.startedAtMs,
      captureStoppedAtMs: stopped.stoppedAtMs,
      source: ctx.audioSource,
      primeCommands,
      cueCommands,
      observedPose,
    };
    await cleanup();
    let pcm: Buffer;
    try {
      pcm = await readFile(outcomeBase.rawPath);
    } catch (error) {
      throw new HarnessError(`[${role}] could not read back raw capture ${reprValue(outcomeBase.rawPath)}: ${scrub(error)}`);
    }
    const measurements = analyzeStereoPcm(pcm, {
      sampleRate: DEFAULT_AUDIO_SAMPLE_RATE,
      channels: DEFAULT_AUDIO_CHANNELS,
    });
    // Pre-matrix guard measurement (see measurePreCueAudio): the
    // window before the earliest legitimate center onset must be
    // quiet; significant audio there rejects the pass in
    // runVerifyAudioParity even if the cue comparison would pass.
    const preCue = measurePreCueAudio(pcm, (matrix[0] as CueSpec).atMs, {
      sampleRate: DEFAULT_AUDIO_SAMPLE_RATE,
      channels: DEFAULT_AUDIO_CHANNELS,
    });
    console.error(
      `[${role}] capture stopped bytes=${stopped.bytes} detected_cues=${measurements.length} ` +
        `pre_cue_rms=${preCue.rms.toFixed(6)} pre_cue_window_end_ms=${preCue.windowEndMs}`,
    );
    return { ...outcomeBase, preCue, measurements };
  } catch (error) {
    await cleanup();
    if (error instanceof InterruptError || error instanceof HarnessError) throw error;
    throw new HarnessError(`[${role}] pass failed: ${scrub(error)}`);
  }
}

/**
 * Run both sequential passes, analyze and compare, persist
 * `camera.raw` / `verification.raw` (written by the captures) and
 * `audio-parity-report.json`, and return the report plus exit code
 * (0 = parity PASS, 1 = parity FAIL or setup failure). A failed pass
 * still produces a FAIL report with whatever evidence was captured.
 */
export async function runVerifyAudioParity(
  args: VerifyAudioParityArgs,
  deps: VerifyAudioParityDeps = {},
): Promise<VerifyAudioParityResult> {
  const outDir = canonicalPath(args.outDir);
  await mkdir(outDir, { recursive: true });
  const reportPath = path.join(outDir, PARITY_REPORT_FILENAME);
  const failures: string[] = [];
  const passes: ParityPassOutcome[] = [];
  let comparison: CueParityComparison | null = null;
  const expectedCues = buildCueMatrix(args.pose, args.cameraName);
  try {
    rememberSecret(args.modToken);
    if (!args.server.includes(":")) {
      throw new HarnessError(`--server must be HOST:PORT, got ${reprValue(args.server)}`);
    }
    for (const [label, raw, candidate] of [
      ["horizon-client", args.horizonClient, canonicalPath(args.horizonClient)],
      ["horizon-resources", args.horizonResources, canonicalPath(args.horizonResources)],
    ] as Array<[string, string, string]>) {
      if (!raw || !existsSync(candidate)) {
        throw new HarnessError(`required path does not exist: ${label} (${candidate})`);
      }
    }
    const apiCfg = await loadServerApiConfig(args.serverApi);
    const runner = deps.commandRunner ?? spawnCommandRunner;
    const audioSource =
      args.audioSource ?? (await resolveAudioSource({ runner }));
    const pulseServer = resolvePulseServer({ env: process.env });
    const ctx: PassContext = { args, apiCfg, audioSource, pulseServer, outDir, deps };
    const cameraPass = await runPass("camera", args.cameraName, path.join(outDir, CAMERA_RAW_FILENAME), ctx);
    passes.push(cameraPass);
    const verificationPass = await runPass(
      "verification",
      args.verificationName,
      path.join(outDir, VERIFICATION_RAW_FILENAME),
      ctx,
    );
    passes.push(verificationPass);
    comparison = compareCueParity(
      (passes[0] as ParityPassOutcome).measurements,
      (passes[1] as ParityPassOutcome).measurements,
      expectedCues,
    );
    failures.push(...comparison.failures);
    // Pre-matrix guard: significant audio before the earliest
    // legitimate center onset is contamination (a delayed prime
    // attach is the expected shape), even when both passes agree on
    // the cues — the capture is rejected, not silently measured.
    for (const pass of passes) {
      if (pass.preCue && preCueIsSignificant(pass.preCue)) {
        failures.push(
          `[${pass.role}] pre-cue-guard: significant audio in the first ${pass.preCue.windowEndMs}ms ` +
            `before the center cue (rms=${pass.preCue.rms.toFixed(6)}, peak=${pass.preCue.peak.toFixed(4)}, ` +
            `threshold ${CUE_MIN_RMS_THRESHOLD} RMS); possible delayed priming/contamination — capture rejected`,
        );
      }
    }
  } catch (error) {
    if (error instanceof InterruptError) throw error;
    failures.push(scrub(error));
  }
  const report = buildParityReport({ pose: args.pose, expectedCues, passes, comparison, failures });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8");
  const passed = report["passed"] === true;
  return { report, reportPath, exitCode: passed ? 0 : 1 };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let args: VerifyAudioParityArgs;
  try {
    const parsed = parseArgv(argv);
    if (parsed.help) {
      console.log(VERIFY_AUDIO_PARITY_USAGE);
      return 0;
    }
    args = parseVerifyAudioParityArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${scrub(error)}\n${VERIFY_AUDIO_PARITY_USAGE}`);
      return 2;
    }
    throw error;
  }
  rememberSecret(args.modToken);
  const controller = new AbortController();
  const onInterrupt = () => controller.abort();
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onInterrupt);
  try {
    const result = await runVerifyAudioParity(args, { signal: controller.signal });
    console.log(JSON.stringify(compactParitySummary(result.report, result.reportPath)));
    return result.exitCode;
  } catch (error) {
    if (error instanceof InterruptError) {
      console.error("error: interrupted");
      return 1;
    }
    if (error instanceof HarnessError) {
      console.error(`error: ${scrub(error)}`);
      return 1;
    }
    console.error(`error: ${(error as Error).name}: ${scrub(error)}`);
    return 1;
  } finally {
    process.removeListener("SIGINT", onInterrupt);
    process.removeListener("SIGTERM", onInterrupt);
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main();
}
