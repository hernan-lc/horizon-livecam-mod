#!/usr/bin/env bun
/**
 * Multi-biome cinematic video production harness (Bun/TypeScript).
 *
 * Two phases, no Python anywhere:
 *
 *  A. Recording, selectable with `--recorder native|browser`
 *     (default `native`, the reliable production recorder):
 *     start ONE `studio record start multibiome` before the first
 *     scene transition, then for each seed-1234 scene: clear weather
 *     for a very long duration, set the shot's world time
 *     (`time set <time_set>` ticks 0..24000, or the historical
 *     `time set day` when `time_set` is omitted), place the spectator body
 *     near the scene (teleport + view-center + ticking chunk-area
 *     via the livecam mod), wait for terrain readiness, summon the
 *     scene's tagged entities, verify expected entity kinds are
 *     visible via `mobs 100000`, start a dense server-driven camera
 *     path (`POST /v1/camera/path`, ~250ms sampling of the shot orbit,
 *     tick-rate-compensated duration — see below), sleep the
 *     camera-path pre-roll (`CAMERA_PATH_PREROLL_MS`, 200ms) so the
 *     path-activation/teleport packets are already recorded in the
 *     `.mcpr`, then capture the recording elapsed-ms as the segment
 *     start. The total path duration is unchanged: the first
 *     pre-roll milliseconds are deliberately discarded (so the initial
 *     teleport from the pre-path vantage is not visible as a jump at
 *     the segment start), and the hold after the start capture is
 *     `shot_ms - preroll_ms` (village at an accelerated tick rate,
 *     reset to 20 afterwards), so the end capture still aligns with
 *     the original path end and the exported segment is the shot
 *     duration minus the pre-roll. Scheduled `sound_events` cues fire
 *     (server admin `playsound ...`) only after that start capture,
 *     chunked into the hold with real-elapsed absorption of admin
 *     execution time, so their transient packets are
 *     inside the exported segment; a sound started earlier would not
 *     necessarily exist when seeking in replay. Music cues also get
 *     an automatic `stopsound <target> music` 250ms before the hold
 *     end, inside the segment, because long-lived music is not reset
 *     by forward replay seeks and would otherwise leak into later
 *     scenes. Capture the elapsed-ms as the
 *     segment end, then stop the path (`POST /v1/camera/stop`, best
 *     effort, also on error cleanup). The server teleports the
 *     spectator body every tick along the path, so the real camera
 *     motion is baked into the `.mcpr`; replay no longer depends on
 *     fragile client view-only camera behavior (a one-shot teleport
 *     falls to terrain in replay). Roll/fov are not supported by the
 *     server mod API (`[x,y,z,yaw,pitch]` points only) and remain
 *     export-only in the legacy pose mode: an orbit's optional
 *     `fov_start`/`fov_end` optical zoom interpolates the export
 *     pose FOV per frame but never enters the server body path, so
 *     it does not affect the recording body/audio-listener position.
 *     Exact per-scene timing
 *     plus the baked `camera_path` metadata is written to
 *     `recording-manifest.json` either way.
 *     - Native: the caller-supplied `horizon-client` joins the
 *       server directly (`--server`/`--name`/`--render-distance`,
 *       `--width`/`--height`); readiness is native `status`; the
 *       `.mcpr` path returned on stop (relative to the game dir) is
 *       resolved, copied into `--out-dir`, and validated. No web
 *       root/resources/relay/browser/OPFS is involved.
 *     - Browser (web validation mode): reuse the helpers in
 *       `validate_browser_recording.ts` / `cinematic_probe.ts` to
 *       join Horizon Web as the camera player; the `.mcpr` is
 *       extracted from OPFS (through the fixed, actually-invoked
 *       `page.evaluate` reader) and validated. Browser recording can
 *       time out on CPU/SwiftShader during biome jumps (terrain
 *       meshing stalls); native recording is the reliable path.
 *       The browser viewport (`--browser-width`/`--browser-height`,
 *       default 320x180) is decoupled from the export size.
 *
 *  B. Export (native Rust client + ffmpeg CLI): launch the
 *     caller-supplied `horizon-client` binary offscreen with isolated
 *     scratch game/home/XDG dirs and a Unix control socket, open the
 *     `.mcpr` with `studio replay open`, then per scene segment:
 *     pause, seek to the warmup-shifted capture start (recorded
 *     start minus the warmup head, clamped at 0 — see the warmup
 *     paragraph below), set replay speed, wait for the replay
 *     position to settle and for scene-aware native `status` world
 *     readiness (player near the manifest segment's baked
 *     camera-path start pose, falling back to the scene vantage
 *     for old recordings without one; skipped as a position gate
 *     for warmup-shifted seeks), start a hold-mode
 *     export, and export. Production exports deliberately pass
 *     `--no-settle` to `export start` and instead capture a warmup
 *     head that is discarded before proof/copy/encode — a harness
 *     workaround, not a claim that upstream behaviour is correct.
 *     Horizon's native settle is not compatible with segmented
 *     replay export here: while export terrain is not ready,
 *     `export_draw` calls `settle_export_replay()`, which advances
 *     the replay without consuming a capture, and `export start`
 *     also pre-rolls standalone replays (seeking 1000ms before the
 *     position and replaying ticks to force remeshing). Native
 *     settle can therefore consume/advance the replay clock while
 *     waiting for terrain and destroy the segment — a real run
 *     sought to 36485ms, queued one frame step, and ended at the
 *     249060ms recording end with zero frames written. The harness
 *     instead exports `frames + warmupFrames` frames per scene
 *     (`--export-warmup-ms`, default 2000ms: 24 warmup frames at
 *     12fps), freezing the first real shot pose during the warmup
 *     head in pose mode (replay mode sends no camera commands but
 *     captures the same extra frames), validates the collected
 *     count against the total exported, discards exactly the first
 *     warmup frames, then editorially trims the shot's optional
 *     `trim_start_ms` head (`ceil(trim_start_ms * fps / 1000)` further
 *     production frames — see {@link validateTrimStartMs}), and only
 *     then analyzes/copies/sequences/encodes the kept production
 *     frames. The warmup head uses
 *     recording time *before* the shot, not the shot tail: each
 *     segment seeks the replay to `max(0, segment.start_ms -
 *     warmup_ms)` (the capture/warmup seek), so when the discarded
 *     warmup frames finish, playback reaches the original segment
 *     start and the kept frames land on the unchanged pose/frame
 *     timing instead of overrunning the end of a finite `.mcpr` on
 *     the final segment. Because that shifted position is before
 *     the baked body/path start, warmup-shifted seeks skip the
 *     shot-start expected-position readiness gate (player/chunk
 *     readiness still applies); unshifted seeks (warmup 0, or a
 *     segment starting at 0) keep the strict gate. Segment results
 *     keep the production start in `seek_ms`/`segment_start_ms`
 *     and report the shifted seek separately in
 *     `capture_seek_ms`/`warmup_seek_ms` plus `warmup_shift_ms`.
 *     Export readiness verifies the horizontal
 *     (x/z) position only by default: while the replay is paused for
 *     readiness the local replay body still simulates and can fall
 *     (e.g. expected y=95 but status y=68 with exactly correct x/z),
 *     even though the chunk columns for the scene have streamed in,
 *     so vertical mismatch must not fail readiness (see
 *     `EXPORT_REPLAY_VERTICAL_TOLERANCE`). Export readiness also
 *     ignores `terrain_loading` / `pending_uploads`: a paused replay
 *     can report terrain busy forever even with the scene's chunks
 *     present; terrain meshing after the export starts is handled
 *     by the discarded warmup head instead of the native settle
 *     gate (live recording readiness stays strict). The export phase logs
 *     concise `[export]` progress stages to stderr (replay
 *     open/seek, readiness, export start/held/idle, per-scene frame
 *     counts) so a long run shows which command or wait is in
 *     progress instead of going silent. The production export
 *     mode is the explicit `--export-camera pose`: it poses the
 *     client camera deterministically per frame from the shot
 *     orbit, so rendering does not depend on the simulated replay
 *     body (and needs no keepalive). The CLI default stays
 *     `--export-camera replay` for compatibility with existing
 *     invocations; that mode replays the camera motion baked into
 *     the recording (the baked server path exists mainly to move
 *     the body for chunk/entity tracking): no `camera pose`/
 *     `camera path*` commands are sent, so a single bulk
 *     `export step N` after `export start` cannot race a camera
 *     command, and the export simply waits for final idle. Baked
 *     replay mode remains fragile precisely because paused replay
 *     physics can let that body fall — ignoring vertical mismatch
 *     in readiness does not fix frames rendered from a fallen
 *     baked camera — whereas pose mode (also the mode for old
 *     recordings lacking baked motion) instead poses
 *     deterministically per frame: while the export is held (no
 *     step queued/running) pose the camera from the shot orbit at
 *     that frame's timestamp (`camera pose ...`), send
 *     `export step 1`, and wait until the export is held again
 *     before posing the next frame. After the final step the native
 *     export drains directly to idle/complete and never becomes
 *     held again, so that drained state is accepted as completion
 *     (no further pose is sent) instead of waiting for held until
 *     the export timeout. Neither
 *     mode sends `camera path play` (the native export gate rejects
 *     camera commands while a step is queued/running). Segments are
 *     clean cuts (no cross-world
 *     interpolation). Frames are renumbered into one sequence and
 *     encoded to a single MP4 with ffmpeg (`libx264`, `yuv420p`,
 *     configurable CRF). First/middle/last proof frames are analyzed
 *     for near-black/flat failures (a suspicious first kept frame —
 *     the opening frame — fails the segment even if middle/last are
 *     healthy) and for byte-identical (static) frames; proof frames
 *     plus a detailed `summary.json` are saved in `--out-dir`.
 *
 * Example (native recording, the default):
 *
 *     LIVECAM_TOKEN=... bun run tools/cinematic_video.ts \
 *       --recorder native \
 *       --server HOST:PORT --server-api SERVER_DIR/.horizon/api.json \
 *       --horizon-client /path/to/horizon-client \
 *       --horizon-resources /path/to/horizon-client/26.3 \
 *       --scene-config tools/cinematic_scenes_seed1234.json \
 *       --shot-config tools/cinematic_shots_seed1234.json \
 *       --out-dir /tmp/cinematic-video --render-distance 6 \
 *       --width 640 --height 360
 *
 * Flags: `--skip-record` reuses an existing `.mcpr` + manifest
 * (`--mcpr` / `--manifest`, defaulting to the files this harness
 * writes in `--out-dir`); `--record-only` stops after the manifest.
 * Secrets are never printed (all log/error text is scrubbed).
 * `--horizon-args "extra flags"` appends launch flags to the native
 * client when its CLI differs from the built-in defaults.
 *
 * Opt-in live recording audio (`--audio`, native recorder):
 * the *recording* client is launched with game audio enabled
 * (`HORIZON_AUDIO=1`, no `HORIZON_NO_AUDIO`, resolvable
 * `PULSE_SERVER`) and one whole-record capture runs — started just
 * before `studio record start`, stopped after `studio record stop`
 * — i.e. exactly the audio a real player at the recording body/eye
 * receives, at recording timing. The capture backend is selected
 * with `--audio-capture auto|control|pulse` (default `auto`):
 * `control` uses the client control API's `audio record` commands
 * (`hello` must advertise the `audio` feature; this needs a
 * compatible/custom Horizon client build with a live output stream)
 * and writes a float WAV to `<out-dir>/recording-audio.wav`;
 * `pulse` forces the legacy ffmpeg PulseAudio raw s16le sidecar
 * `<out-dir>/recording-audio.raw`; `auto` prefers control and falls
 * back to Pulse. The manifest's `recording_audio.clock_sync` maps
 * recording `elapsed_ms` (authoritative `studio_record_status`)
 * onto capture time, with `capture_started_at_ms` taken from the
 * control capture's `started_unix_ms` (control mode) or ffmpeg's
 * parsed Pulse input wallclock stream-start (`Duration: ...,
 * start: <epoch seconds>`, pulse mode), not any process spawn time
 * (kept separately as `process_spawned_at_ms` diagnostics); a
 * missing or malformed origin fails the capture instead of falling
 * back to spawn. Either way this stays control-plane
 * synchronization, not sample-accurate sync. Export launches silently and only trims
 * the sidecar at each segment's kept-frame recording interval (accounting for
 * `trim_start_ms`, never the export warmup), pads an exact-duration
 * tail only if the capture ends short, concatenates, and muxes AAC;
 * nothing is tempo-adjusted. A capture that cannot start, produces
 * no bytes, or cannot be clock-synced fails clearly; `--skip-record`
 * requires the matching sidecar/metadata. Sound assets must be
 * prepared (`horizon-prepare sounds`) before recording or the track
 * may be valid but silent/quiet (reported via peak/warnings).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, optBool, optFloat, optInt, optString, parseArgv, requiredString, UsageError } from "./args.ts";
import {
  analyzeScreenshot,
  buildSummonCommands,
  buildTagKillCommand,
  classifyScreenshotMetrics,
  ENTITY_MATCH_RADIUS,
  evaluateEntityVisibility,
  loadSceneConfig,
  loadServerApiConfig,
  LOW_VARIANCE_STDDEV,
  NEAR_BLACK_MEAN,
  resolveSceneConfigPath,
  SCENE_LOADED_TIMEOUT,
  SCENE_SETTLE_SECONDS,
  serverAdminCommand,
  waitBrowserReady,
  yawPitchTowards,
  type Scene,
  type SceneConfig,
  type ServerApiConfig,
} from "./cinematic_probe.ts";
import {
  answerIsError,
  canonicalPath,
  connectControlClient,
  ControlClient,
  type ControlClientLike,
  deepGet,
  extractRecordingPath,
  HarnessError,
  InterruptError,
  isPlainObject,
  launchChromium,
  modRequest,
  normalizeOpfsRecordingPath,
  readOpfsFile,
  rememberSecret,
  reprValue,
  resolveChromePath,
  scrub,
  sleep,
  startRelay,
  startServe,
  tryJson,
  validateMcpr,
  waitForHttp,
  waitForTcp,
  type ManagedProcess,
  type StaticWebServer,
} from "./validate_browser_recording.ts";
import type { Browser, Page } from "playwright";

// ---------------------------------------------------------------------------
// Constants / shot fixture types
// ---------------------------------------------------------------------------

export const RECORDING_NAME = "multibiome";
export const MCPR_FILENAME = "multibiome.mcpr";
export const MANIFEST_FILENAME = "recording-manifest.json";
export const VIDEO_FILENAME = "cinematic.mp4";
export const DEFAULT_TICK_RATE = 20;
export const WEATHER_CLEAR_COMMAND = "weather clear 1000000";
export const NATIVE_START_TIMEOUT_MS = 60_000;
export const REPLAY_SETTLE_TIMEOUT_MS = 60_000;
export const EXPORT_IDLE_TIMEOUT_MS = 600_000;
/** Large replay seeks/opens can process many packets; allow generous time. */
export const REPLAY_SEEK_TIMEOUT_SECONDS = 120;
export const REPLAY_OPEN_TIMEOUT_SECONDS = 120;
/** Defensive wait for an active replay driver after `studio replay open`. */
export const REPLAY_ACTIVE_TIMEOUT_MS = 60_000;
/**
 * Idle window after which a newline-less native-control reply is
 * treated as complete (see {@link UnixSocketControlClient}): long
 * enough for chunked writes of one reply, far below any command
 * timeout.
 */
export const NATIVE_REPLY_NO_NEWLINE_IDLE_FLUSH_MS = 100;
/** Heartbeat for long export waits: re-log an unchanged state at most this often. */
export const EXPORT_PROGRESS_HEARTBEAT_MS = 30_000;

/**
 * Concise export progress sink. Production wires
 * {@link defaultExportProgressLog} (stderr); unit tests inject a
 * capturing sink. Log lines are scrubbed and never carry secrets.
 */
export type ProgressLogFn = (message: string) => void;
export type ExportProgressLogFn = ProgressLogFn;

export const defaultExportProgressLog: ProgressLogFn = (message: string): void => {
  console.error(scrub(message));
};
export const defaultProgressLog = defaultExportProgressLog;

/** Emit one `[export]` progress line; logging must never fail the export. */
export function logExportProgress(message: string, logFn?: ProgressLogFn): void {
  if (!logFn) return;
  try {
    logFn(scrub(message));
  } catch {
    // best-effort diagnostics only
  }
}

/** One-line, scrubbed, truncated rendering of a native reply for logs. */
export function summarizeNativeReply(reply: unknown, maxLength = 300): string {
  if (reply === null || reply === undefined) return "null";
  let text: string;
  if (typeof reply === "string") text = reply;
  else {
    try {
      text = JSON.stringify(reply) ?? String(reply);
    } catch {
      text = String(reply);
    }
  }
  const collapsed = scrub(text).replace(/\s+/g, " ").trim();
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength)}…` : collapsed;
}

interface ProgressTracker {
  signature: string | null;
  lastLogAt: number;
}

function newProgressTracker(startedAt: number): ProgressTracker {
  return { signature: null, lastLogAt: startedAt };
}

/**
 * True when a wait should log: the observed state signature changed,
 * or the heartbeat interval elapsed since the last line (so a wait
 * stuck on one unchanged state still reports periodically).
 */
function progressShouldLog(
  tracker: ProgressTracker,
  signature: string,
  now: number,
  heartbeatMs: number = EXPORT_PROGRESS_HEARTBEAT_MS,
): boolean {
  if (tracker.signature !== signature || now - tracker.lastLogAt >= heartbeatMs) {
    tracker.signature = signature;
    tracker.lastLogAt = now;
    return true;
  }
  return false;
}
export const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

/** Recording driver: `native` (default, reliable) or `browser` (web validation). */
export type RecorderMode = "native" | "browser";
export const RECORDER_MODES: readonly RecorderMode[] = ["native", "browser"];
export const DEFAULT_RECORDER: RecorderMode = "native";
export const DEFAULT_RENDER_DISTANCE = 6;
export const DEFAULT_BROWSER_WIDTH = 320;
export const DEFAULT_BROWSER_HEIGHT = 180;
export const DEFAULT_EXPORT_WIDTH = 640;
export const DEFAULT_EXPORT_HEIGHT = 360;

export function parseRecorderMode(value: string | undefined): RecorderMode {
  const normalized = (value ?? DEFAULT_RECORDER).trim().toLowerCase();
  if (normalized === "native" || normalized === "browser") return normalized;
  throw new UsageError(`--recorder must be 'native' or 'browser', got ${reprValue(normalized)}`);
}

export function recorderModeOf(args: { recorder?: RecorderMode | string }): RecorderMode {
  return parseRecorderMode(typeof args.recorder === "string" ? args.recorder : undefined);
}

/**
 * Export camera source: `replay` (default) replays the server-driven
 * camera motion baked into the `.mcpr` at record time and sends no
 * camera commands during export; `pose` is the deterministic
 * per-frame `camera pose` mode for old recordings without baked
 * motion and the production export mode (its rendering uses client
 * camera poses, not the simulated replay body). The default stays
 * `replay` for compatibility with existing invocations/tests rather
 * than silently changing the rendering source for everyone;
 * production exports should pass `--export-camera pose` explicitly.
 * Baked `replay` mode is fragile because paused replay physics can
 * let the body fall (see {@link EXPORT_REPLAY_VERTICAL_TOLERANCE}).
 */
export type ExportCameraMode = "replay" | "pose";
export const EXPORT_CAMERA_MODES: readonly ExportCameraMode[] = ["replay", "pose"];
export const DEFAULT_EXPORT_CAMERA: ExportCameraMode = "replay";

export function parseExportCameraMode(value: string | undefined): ExportCameraMode {
  const normalized = (value ?? DEFAULT_EXPORT_CAMERA).trim().toLowerCase();
  if (normalized === "replay" || normalized === "pose") return normalized;
  throw new UsageError(`--export-camera must be 'replay' or 'pose', got ${reprValue(normalized)}`);
}

export function exportCameraModeOf(args: { exportCamera?: ExportCameraMode | string }): ExportCameraMode {
  return parseExportCameraMode(typeof args.exportCamera === "string" ? args.exportCamera : undefined);
}

/**
 * Export warmup head (`--export-warmup-ms`, default 2000ms): frames
 * captured and then discarded at the head of every scene export so
 * terrain can finish meshing after the export starts. This replaces
 * Horizon's native settle gate (production exports pass
 * `--no-settle`): native settle advances the segmented replay
 * without consuming a capture while terrain is not ready (and
 * `export start` pre-rolls standalone replays), so it can run the
 * replay clock to the end of the recording and produce zero frames
 * for a segment. The warmup head is a harness workaround — with
 * `--no-settle` the first captured frames can show terrain pop-in,
 * so the harness freezes the first real shot pose (pose mode) for
 * the warmup frames, captures `frames + warmupFrames`, validates
 * that total, discards exactly the warmup frames, and only then
 * analyzes/copies/sequences/encodes the kept production frames.
 *
 * The head uses recording time *before* the shot (see
 * {@link exportWarmupCaptureSeekMs}): the replay seeks to the
 * segment start minus the warmup, so the discarded warmup frames
 * play out the pre-shot recording time and the kept frames land on
 * the original segment timing instead of consuming the shot tail
 * (which otherwise overruns the end of a finite `.mcpr` on the
 * final segment). Warmup handles settle/pre-roll only (terrain
 * meshing after the export starts); it cannot fix the village dark
 * opening. Evidence (control experiment): a radically higher
 * village camera produced the exact same first kept-frame brightness
 * (mean 7.695), and frames before the bright transition are
 * pixel-identical across different camera poses until the
 * transition — the opening darkness is therefore NOT the
 * deterministic pose being inside terrain, and tuning the start
 * pose (e.g. the 5deg start) does not fix it. The bright transition
 * happens at a fixed replay-time offset (≈1.58s into the production
 * segment) after the recorded server camera path starts, tied to
 * replay lighting/streaming/body-tracking movement reaching the
 * target area. Warmup shifted *before* the production segment
 * cannot fix it because that replay-time/body movement has not
 * happened yet (even a 4000ms shifted warmup leaves the first
 * production frame dark). The production remedy is editorial
 * trimming instead: per-shot `trim_start_ms` discards the unusable
 * opening production frames after the warmup head (see
 * {@link validateTrimStartMs}); village trims 1700ms, just after the
 * observed ≈1583ms transition at 12fps. Proof-frame validation
 * still fails a segment whose first kept (post-trim) frame is
 * suspicious so any remaining dark opening cannot pass silently.
 * The 2000ms default (24 frames at 12fps) remains the settle head.
 * `--export-warmup-ms 0` disables the head (and the seek shift).
 * The cap catches accidental oversized values.
 */
export const DEFAULT_EXPORT_WARMUP_MS = 2000;
export const MAX_EXPORT_WARMUP_MS = 10000;
/** Alias for {@link MAX_EXPORT_WARMUP_MS}. */
export const EXPORT_WARMUP_MS_CAP = MAX_EXPORT_WARMUP_MS;

export function validateExportWarmupMs(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > MAX_EXPORT_WARMUP_MS) {
    throw new UsageError(
      `--export-warmup-ms must be a nonnegative finite integer <= ${MAX_EXPORT_WARMUP_MS}, got ${reprValue(value)}`,
    );
  }
  return value;
}

export function parseExportWarmupMs(value: string | number | undefined): number {
  if (value === undefined) return DEFAULT_EXPORT_WARMUP_MS;
  const numeric = typeof value === "string" ? (value.trim() === "" ? Number.NaN : Number(value.trim())) : value;
  return validateExportWarmupMs(numeric);
}

export function exportWarmupMsOf(args: {
  exportWarmupMs?: number | string;
  warmupMs?: number | string;
}): number {
  return parseExportWarmupMs(args.exportWarmupMs ?? args.warmupMs);
}

export function validateExportWarmupFrames(value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new UsageError(`--export-warmup-ms warmup frames must be a nonnegative integer, got ${reprValue(value)}`);
  }
  return value;
}

/**
 * Warmup duration converted to a frame count at the export fps
 * (rounded like {@link segmentFrameCountForDurationMs}, at least 0):
 * the 2000ms default is 24 frames at 12fps and 16 at 8fps.
 */
export function exportWarmupFrameCount(warmupMs: number, fps: number): number {
  const ms = validateExportWarmupMs(warmupMs);
  if (ms === 0) return 0;
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new UsageError(`--fps must be a positive finite number to convert --export-warmup-ms to frames, got ${reprValue(fps)}`);
  }
  return Math.max(0, Math.round((ms / 1000) * fps));
}

export const warmupFrameCountForMs = exportWarmupFrameCount;
export const exportWarmupFramesForMs = exportWarmupFrameCount;

/**
 * Resolve the warmup frame count for a segment: an explicit
 * `warmupFrames`/`exportWarmupFrames` wins, otherwise
 * `warmupMs`/`exportWarmupMs` (default {@link DEFAULT_EXPORT_WARMUP_MS})
 * converted at the segment fps.
 */
export function resolveExportWarmupFrames(input: {
  warmupMs?: number | string;
  exportWarmupMs?: number | string;
  warmupFrames?: number;
  exportWarmupFrames?: number;
  fps: number;
}): number {
  const explicit = input.warmupFrames ?? input.exportWarmupFrames;
  if (explicit !== undefined) return validateExportWarmupFrames(explicit);
  const ms = parseExportWarmupMs(input.exportWarmupMs ?? input.warmupMs);
  return exportWarmupFrameCount(ms, input.fps);
}

/**
 * Drop exactly the first `warmupFrames` entries of an ordered frame
 * list. Fails clearly when the collected frames do not exceed the
 * warmup head (keeping at least one production frame is required).
 */
export function discardWarmupFrames<T>(frames: readonly T[], warmupFrames: number): T[] {
  const warmup = validateExportWarmupFrames(warmupFrames);
  if (frames.length <= warmup) {
    throw new HarnessError(
      `collected ${frames.length} frames, which does not exceed ${warmup} warmup frames: ` +
        `no kept production frames remain after discarding the warmup head`,
    );
  }
  return frames.slice(warmup);
}

export const discardExportWarmupFrames = discardWarmupFrames;

/**
 * Editorial start trim (`trim_start_ms`, per-shot, default 0):
 * production frames discarded from the head of a segment *after*
 * the warmup head above. This is the production remedy for the
 * village dark opening, which is invariant under radically
 * different camera poses (pixel-identical frames before the bright
 * transition, identical first-frame brightness for a radically
 * higher camera) and tied to a fixed replay-time offset
 * (≈1.58s into the production segment) when replay
 * lighting/streaming/body-tracking movement reaches the target
 * area — a shifted warmup before the production segment cannot
 * fix it because that movement has not happened yet. Trimming
 * needs no extra tail recording time; it simply discards the
 * unusable opening. Proof/copy/sequence/encode and first-frame
 * validation all operate on the post-trim frames.
 */
export function validateTrimStartMs(value: number, shotDurationMs?: number): number {
  const trim = Number(value);
  if (!Number.isFinite(trim) || trim < 0) {
    throw new UsageError(`trim_start_ms must be a nonnegative finite number, got ${reprValue(value)}`);
  }
  if (shotDurationMs !== undefined) {
    const duration = Number(shotDurationMs);
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new UsageError(`trim_start_ms shot duration must be a positive finite number, got ${reprValue(shotDurationMs)}`);
    }
    if (trim >= duration) {
      throw new UsageError(
        `trim_start_ms (${trim}) must be less than the shot duration (${duration}ms)`,
      );
    }
  }
  return trim;
}

/** Alias for {@link validateTrimStartMs}. */
export const validateTrimStart = validateTrimStartMs;

/**
 * Trim duration converted to a discarded production-frame count at
 * the export fps: `ceil(trim_start_ms * fps / 1000)` (0 when the
 * trim is 0), so any positive sub-frame trim still discards the
 * frame it overlaps. E.g. 1700ms → 21 frames at 12fps.
 */
export function trimStartFrameCount(trimStartMs: number, fps: number): number {
  const ms = validateTrimStartMs(trimStartMs);
  if (ms === 0) return 0;
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new UsageError(`--fps must be a positive finite number to convert trim_start_ms to frames, got ${reprValue(fps)}`);
  }
  return Math.ceil((ms / 1000) * Number(fps));
}

export const trimStartFramesForMs = trimStartFrameCount;
export const trimFramesForMs = trimStartFrameCount;

/**
 * Resolve the effective `trim_start_ms` for an export segment: an
 * explicit `trimStartMs`/`trim_start_ms` wins, otherwise the shot's
 * configured `trim_start_ms`, otherwise 0. Only the nonnegative
 * finite shape is enforced here (the shot-duration bound is a
 * shot-config validation — see {@link validateShotConfig}); a trim
 * that would consume every production frame fails the segment at
 * collection time (see {@link discardTrimStartFrames}).
 */
export function resolveTrimStartMs(input: {
  trimStartMs?: number;
  trim_start_ms?: number;
  shot?: Pick<Shot, "trim_start_ms"> | null;
}): number {
  const raw = input.trimStartMs ?? input.trim_start_ms ?? input.shot?.trim_start_ms ?? 0;
  return validateTrimStartMs(Number(raw));
}

export const trimStartMsOf = resolveTrimStartMs;

/**
 * Drop the first `trimStart` entries of an ordered frame list. With
 * `fps` the second argument is a `trim_start_ms` duration converted
 * via {@link trimStartFrameCount}; without it, it is an explicit
 * frame count. Fails clearly when the trim would consume every
 * production frame (at least one kept frame is required) — there is
 * no silent cap to a single (dark) frame.
 */
export function discardTrimStartFrames<T>(frames: readonly T[], trimStart: number, fps?: number): T[] {
  if (fps === undefined && (!Number.isInteger(trimStart) || trimStart < 0)) {
    throw new UsageError(`trim_start_frames must be a nonnegative integer, got ${reprValue(trimStart)}`);
  }
  const trimFrames = fps === undefined ? trimStart : trimStartFrameCount(trimStart, fps);
  if (frames.length <= trimFrames) {
    throw new HarnessError(
      `trim_start_ms would consume all ${frames.length} production frames: ` +
        `trimming ${trimFrames} start frames${fps === undefined ? "" : ` (trim_start_ms=${trimStart})`} ` +
        `leaves no kept production frames`,
    );
  }
  return frames.slice(trimFrames);
}

export const discardExportTrimStartFrames = discardTrimStartFrames;
export const applyTrimStart = discardTrimStartFrames;

/**
 * Capture (warmup-shifted) seek position for a segment: the replay
 * seeks to `max(0, productionSeekMs - warmupMs)` instead of the
 * production segment start, so the discarded warmup head consumes
 * recording time *before* the shot rather than the shot tail. Pose
 * and frame timing are unchanged: the expanded warmup head freezes
 * pose 0 for the warmup frames (replay mode just captures the
 * extra pre-shot frames), so when those warmup frames finish the
 * real pose 0 lands at the original segment start. Without the
 * shift, the final segment's warmup eats its tail and overruns the
 * end of a finite `.mcpr` by about one frame.
 *
 * `warmupMs` is the effective warmup head reported for the segment
 * (back-converted from an explicit frame count when only frames
 * were supplied). The production seek itself is never rewritten:
 * callers keep it as the segment's `seek_ms` and report this
 * capture seek separately (see {@link ExportSegmentResult}).
 */
export function exportWarmupCaptureSeekMs(productionSeekMs: number, warmupMs: number): number {
  const ms = validateExportWarmupMs(warmupMs);
  const start = Math.round(Number(productionSeekMs));
  if (!Number.isFinite(start)) return start;
  return Math.max(0, start - ms);
}

export const warmupShiftedSeekMs = exportWarmupCaptureSeekMs;
export const resolveExportCaptureSeekMs = exportWarmupCaptureSeekMs;
export const exportCaptureSeekMs = exportWarmupCaptureSeekMs;

/**
 * How far the capture seek is shifted before the production seek
 * (`production - capture`, after clamping at 0). Zero when warmup
 * is disabled or the segment starts at 0 — exactly the cases that
 * keep the strict shot-start readiness gate.
 */
export function exportWarmupShiftMs(productionSeekMs: number, warmupMs: number): number {
  const capture = exportWarmupCaptureSeekMs(productionSeekMs, warmupMs);
  const start = Math.round(Number(productionSeekMs));
  if (!Number.isFinite(start) || !Number.isFinite(capture)) return 0;
  return Math.max(0, start - capture);
}

export const warmupSeekShiftMs = exportWarmupShiftMs;
export const resolveExportWarmupShiftMs = exportWarmupShiftMs;

/**
 * Production vs. capture seek for one export segment. `seekMs` on
 * an {@link ExportSegmentInput} (and `seek_ms` on its result) stays
 * the production segment start; `captureSeekMs` is the shifted
 * position actually sent to `studio replay seek`.
 */
export function resolveExportWarmupSeek(
  productionSeekMs: number,
  warmupMs: number,
): { productionSeekMs: number; captureSeekMs: number; warmupSeekMs: number; warmupShiftMs: number; warmupShifted: boolean } {
  const production = Math.round(Number(productionSeekMs));
  const capture = exportWarmupCaptureSeekMs(production, warmupMs);
  const shift = exportWarmupShiftMs(production, warmupMs);
  return {
    productionSeekMs: production,
    captureSeekMs: capture,
    warmupSeekMs: capture,
    warmupShiftMs: shift,
    warmupShifted: shift > 0,
  };
}

export const computeExportWarmupSeek = resolveExportWarmupSeek;

/** Nominal server tick rate the mod uses to convert `duration_ms` to ticks. */
export const NOMINAL_TICK_RATE = 20;
/** Dense baked-path sampling interval (ms) over the shot wall-clock duration. */
export const CAMERA_PATH_SAMPLE_INTERVAL_MS = 250;
/**
 * Camera-path pre-roll (ms): after a successful
 * `POST /v1/camera/path`, the recorder sleeps this long *before*
 * capturing the segment start, so the path-activation/teleport
 * packets are already present in the `.mcpr` at `start_ms` (capturing
 * the start at the POST instant raced the first teleport: replay at
 * exactly `start_ms` still reported the pre-path vantage, so replay
 * readiness waited forever for the manifest `start_pose`). 200ms is
 * four nominal 20 TPS ticks (more at higher tick rates) — long enough
 * for the activation plus first teleports to be recorded, short
 * enough to discard only a small head of each 5–7s shot. The total
 * path duration sent to the server is unchanged; the pre-roll head
 * is deliberately discarded so the initial teleport is not visible
 * as a jump, the post-start hold is `shot_ms - preroll_ms`, and the
 * exported segment is therefore the shot duration minus the
 * pre-roll. Manifest `camera_path.start_pose` is the expected pose
 * at this pre-roll time, not the path's first (t=0) point.
 */
export const CAMERA_PATH_PREROLL_MS = 200;
export const CAMERA_PATH_MIN_POINTS = 2;
/** Server mod limit (`MAX_PATH_POINTS`): paths hold at most this many points. */
export const CAMERA_PATH_MAX_POINTS = 1024;
/**
 * Player eye height above the entity origin (feet/body position), in
 * blocks (vanilla 1.62). Harness orbit poses are camera/eye positions,
 * but the server camera-path API teleports the player *entity origin*
 * (feet): a body teleported to an eye position renders/listens from
 * `eye + 1.62`. Dense server-path generation therefore converts eye
 * positions to body/feet positions (`y - PLAYER_EYE_HEIGHT`) so the
 * recording player's eye — and thus the `Game` audio listener, which
 * follows the render camera — lands exactly on the intended orbit.
 * Export camera poses stay at eye positions (see
 * {@link eyePositionToPlayerBodyPosition}); sound-cue positions are
 * world positions and are never converted.
 */
export const PLAYER_EYE_HEIGHT = 1.62;
export const PLAYER_EYE_HEIGHT_BLOCKS = PLAYER_EYE_HEIGHT;

/** Convert an eye/camera Y to the player body (feet) Y for server paths. */
export function eyeYToPlayerBodyY(eyeY: number): number {
  const y = Number(eyeY);
  if (!Number.isFinite(y)) throw new UsageError(`player eye Y must be finite, got ${reprValue(eyeY)}`);
  return roundTo(y - PLAYER_EYE_HEIGHT, 2);
}

/** Eye/camera `[x, y, z]` → player body/feet `[x, y, z]` for server paths only. */
export function eyePositionToPlayerBodyPosition(position: readonly number[]): [number, number, number] {
  if (!Array.isArray(position) || position.length < 3 || !position.slice(0, 3).every((value) => Number.isFinite(Number(value)))) {
    throw new UsageError(`player eye position must be [x, y, z] numbers, got ${reprValue(position)}`);
  }
  return [roundTo(Number(position[0]), 2), eyeYToPlayerBodyY(Number(position[1])), roundTo(Number(position[2]), 2)];
}

export const cameraEyeToPlayerBodyPosition = eyePositionToPlayerBodyPosition;

/** Eye/camera server point `[x, y, z, yaw, pitch]` → body/feet point (yaw/pitch unchanged). */
export function cameraEyeToPlayerBodyPoint(
  point: readonly [number, number, number, number, number],
): ServerCameraPathPoint {
  const [x, y, z] = eyePositionToPlayerBodyPosition(point);
  return [x, y, z, Number(point[3]), Number(point[4])];
}

export const eyePointToPlayerBodyPoint = cameraEyeToPlayerBodyPoint;

export function validateRenderDistance(value: number): number {
  if (!Number.isInteger(value) || value < 2 || value > 32) {
    throw new UsageError(`--render-distance must be an integer in 2..32, got ${value}`);
  }
  return value;
}

/**
 * Export dimension (`--width`/`--height`): must be a positive even
 * integer. Odd sizes (e.g. 853x480) encode fine through recording
 * and native export but fail only at the final libx264/yuv420p
 * encode (4:2:0 chroma subsampling needs even dimensions), so they
 * are rejected up front as a usage error instead.
 */
export function validateExportDimension(label: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0 || value % 2 !== 0) {
    throw new UsageError(
      `${label} must be a positive even integer (libx264/yuv420p requires even dimensions), got ${reprValue(value)}`,
    );
  }
  return value;
}

export const validateEvenExportDimension = validateExportDimension;

/** Validate a resolved export width/height pair (see {@link validateExportDimension}). */
export function validateExportDimensions(width: number, height: number): { width: number; height: number } {
  validateExportDimension("--width", width);
  validateExportDimension("--height", height);
  return { width, height };
}

export interface OrbitShotParams {
  radius_start: number;
  radius_end: number;
  height_start: number;
  height_end: number;
  angle_start_deg: number;
  angle_end_deg: number;
  keyframes: number;
  /**
   * Constant field of view in degrees (10..170): held at the same
   * value at every progress `t`. Mutually exclusive with
   * `fov_start`/`fov_end` (see {@link resolveOrbitFovRange} and
   * {@link validateShotConfig}); omit all three to fall back to
   * `defaults.fov` (then 55).
   */
  fov?: number;
  /**
   * Optical zoom start/end field of view in degrees (each 10..170
   * when present): the per-frame pose FOV is linearly interpolated
   * from start to end over the shot (`fov_start` > `fov_end` zooms
   * in, the reverse zooms out). Defaults: `fov_start` falls back to
   * `fov`, then `defaults.fov`, then 55; `fov_end` falls back to
   * `fov`, then the resolved `fov_start` (so a lone `fov_start` is a
   * constant zoomed framing and a lone `fov_end` zooms from the
   * default/`fov` framing). Export-pose only: FOV never enters the
   * server body path, so it cannot affect the audio/listener
   * position. Must not be combined with `fov`.
   */
  fov_start?: number;
  fov_end?: number;
  roll?: number;
}

export interface Shot {
  scene_id: string;
  label?: string;
  record_seconds: number;
  tick_rate: number;
  center_offset?: number[];
  replay_speed?: number;
  /**
   * Per-shot world time in ticks (optional, integer 0..24000):
   * recorded with `time set <time_set>` instead of the default
   * `time set day`. Omit to preserve the historical `time set day`
   * behaviour exactly.
   */
  time_set?: number;
  /**
   * Scheduled per-shot `playsound` cues (optional). Each cue is
   * executed through the server admin API only *after* the segment
   * start capture, while the shot hold sleep proceeds, so the
   * transient sound packets are inside the exported segment. See
   * {@link SoundEvent} and {@link validateSoundEvent}.
   */
  sound_events?: SoundEvent[];
  /**
   * Editorial head trim in ms (default 0): production frames
   * discarded after the warmup head, before proof/copy/encode.
   * Must be a nonnegative finite number below the shot duration.
   * Village sets 1700 (just after the observed ≈1583ms dark-opening
   * transition); see {@link validateTrimStartMs}.
   */
  trim_start_ms?: number;
  orbit: OrbitShotParams;
}

/** Vanilla day length: `time_set` ticks run 0..24000 (inclusive). */
export const MIN_TIME_SET_TICKS = 0;
export const MAX_TIME_SET_TICKS = 24000;
export const TIME_SET_MIN_TICKS = MIN_TIME_SET_TICKS;
export const TIME_SET_MAX_TICKS = MAX_TIME_SET_TICKS;

/**
 * Validate a per-shot `time_set` value: an integer tick count in
 * 0..24000. Throws clearly (`time_set ...`) on any other shape.
 */
export function validateTimeSet(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_TIME_SET_TICKS || value > MAX_TIME_SET_TICKS) {
    throw new UsageError(
      `time_set must be an integer in ${MIN_TIME_SET_TICKS}..${MAX_TIME_SET_TICKS} (ticks), got ${reprValue(value)}`,
    );
  }
  return value;
}

export const validateTimeSetTicks = validateTimeSet;
export const validateShotTimeSet = validateTimeSet;

/**
 * Server command that sets a shot's world time: `time set <ticks>`
 * when the shot carries a valid `time_set`, otherwise the historical
 * `time set day` exactly (backwards compatibility for fixtures that
 * omit `time_set`).
 */
export function buildTimeSetCommand(shot?: Pick<Shot, "time_set"> | number | null): string {
  if (typeof shot === "number") return `time set ${validateTimeSet(shot)}`;
  if (shot && shot.time_set !== undefined) return `time set ${validateTimeSet(shot.time_set)}`;
  return "time set day";
}

export const timeSetCommandForShot = buildTimeSetCommand;
export const shotTimeSetCommand = buildTimeSetCommand;
export const buildShotTimeSetCommand = buildTimeSetCommand;
export const resolveTimeSetCommand = buildTimeSetCommand;
export const timeSetCommand = buildTimeSetCommand;

/**
 * Resolve just the tick value for a shot: the validated `time_set`,
 * or `undefined` when the shot omits it (meaning `time set day`).
 */
export function resolveTimeSetTicks(shot?: Pick<Shot, "time_set"> | number | null): number | undefined {
  if (typeof shot === "number") return validateTimeSet(shot);
  if (shot && shot.time_set !== undefined) return validateTimeSet(shot.time_set);
  return undefined;
}

/** Vanilla sound categories accepted for `playsound <source>`. */
export const SOUND_EVENT_SOURCES = [
  "master",
  "music",
  "record",
  "weather",
  "block",
  "hostile",
  "neutral",
  "player",
  "ambient",
  "voice",
] as const;
export type SoundEventSource = (typeof SOUND_EVENT_SOURCES)[number];
export const SOUND_SOURCES = SOUND_EVENT_SOURCES;
export const VANILLA_SOUND_SOURCES = SOUND_EVENT_SOURCES;
/** Default `playsound` category when a cue omits `source` (vanilla default). */
export const DEFAULT_SOUND_EVENT_SOURCE: SoundEventSource = "master";
export const DEFAULT_SOUND_SOURCE = DEFAULT_SOUND_EVENT_SOURCE;
/** Reasonable bounds for cue volume/pitch: strictly positive, at most 10. */
export const MAX_SOUND_EVENT_VOLUME = 10;
export const MAX_SOUND_EVENT_PITCH = 10;
export const SOUND_EVENT_VOLUME_MAX = MAX_SOUND_EVENT_VOLUME;
export const SOUND_EVENT_PITCH_MAX = MAX_SOUND_EVENT_PITCH;
/** Vanilla bounds for cue `minVolume`: finite, 0..1 inclusive. */
export const MIN_SOUND_EVENT_MIN_VOLUME = 0;
export const MAX_SOUND_EVENT_MIN_VOLUME = 1;
export const SOUND_EVENT_MIN_VOLUME_MAX = MAX_SOUND_EVENT_MIN_VOLUME;

/**
 * One scheduled per-shot sound cue (`sound_events[]` entry).
 *
 * - `at_ms`: nonnegative offset in ms from the segment-start capture
 *   (`startCap`) — i.e. the cue's position in the exported segment.
 *   Defaults to 0. Must not exceed the shot duration
 *   (`record_seconds * 1000`); cues in the final pre-roll tail
 *   (between the hold end and the shot duration) fire at the end of
 *   the hold, still before the segment-end capture.
 * - `sound`: resource location, e.g.
 *   `minecraft:music.overworld.meadow` (lowercase namespace/path;
 *   no whitespace or control characters).
 * - `source`: vanilla sound category (see
 *   {@link SOUND_EVENT_SOURCES}); defaults to `master`.
 * - `target`: playsound target selector/player; defaults to the
 *   recording player (`args.name`). No whitespace/control allowed.
 * - `pos`: optional `[x, y, z]` source position. When `pos` is
 *   omitted but `volume`/`pitch`/`min_volume` are supplied, the
 *   scene center is used as the position (documented default).
 * - `volume`/`pitch`: optional finite positive values (<= 10).
 * - `min_volume`: optional vanilla `minVolume`, finite in 0..1.
 *   This is the standard vanilla way to keep a cue audible beyond
 *   the 16-block base range (at `volume` <= 1, targets farther
 *   than 16 blocks hear nothing without it) without resorting to
 *   a huge `volume`: out-of-range listeners hear the cue at this
 *   controlled quieter level near them. The orbiting camera body
 *   is typically ~23-50 blocks from the scene center, so
 *   production cues set `volume` 1 plus a `min_volume`.
 *   When any of `pos`/`volume`/`pitch`/`min_volume` is supplied
 *   the command carries the full trailing group
 *   `<x> <y> <z> <volume> <pitch>` plus `<minVolume>` when
 *   `min_volume` is supplied, with a missing volume/pitch
 *   defaulting to vanilla's `1`.
 */
export interface SoundEvent {
  at_ms?: number;
  sound: string;
  source?: SoundEventSource | string;
  target?: string;
  pos?: number[];
  volume?: number;
  pitch?: number;
  min_volume?: number;
}

export type ShotSoundEvent = SoundEvent;
export type SoundCue = SoundEvent;
export type ShotSoundCue = SoundEvent;

/** A validated sound cue with defaults applied (`at_ms` 0, `source` master). */
export interface NormalizedSoundEvent {
  at_ms: number;
  sound: string;
  source: SoundEventSource;
  target?: string;
  pos?: number[];
  volume?: number;
  pitch?: number;
  min_volume?: number;
}

export type NormalizedSoundCue = NormalizedSoundEvent;

export interface ValidateSoundEventOptions {
  sceneId?: string;
  index?: number;
  /** Shot duration bound: `at_ms` must not exceed it. */
  shotDurationMs?: number;
  durationMs?: number;
  shot_duration_ms?: number;
  defaultTarget?: string;
}

const SOUND_EVENT_ALLOWED_KEYS = new Set(["at_ms", "sound", "source", "target", "pos", "volume", "pitch", "min_volume"]);
const SOUND_RESOURCE_LOCATION_RE = /^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/;

/** True when a string carries whitespace or C0/C1-style control characters. */
export function hasWhitespaceOrControl(value: unknown): boolean {
  return typeof value === "string" && /[\s\u0000-\u001F\u007F-\u009F]/.test(value);
}

/** Validate a playsound resource location (charset: lowercase, no whitespace/control). */
export function validateSoundEventSound(value: unknown, label = "sound_events sound"): string {
  if (typeof value !== "string" || value === "" || hasWhitespaceOrControl(value) || !SOUND_RESOURCE_LOCATION_RE.test(value)) {
    throw new UsageError(
      `${label} must be a resource location like 'minecraft:music.overworld.meadow' ` +
        `(lowercase letters/digits/_/./- and optional namespace, no whitespace or control characters), got ${reprValue(value)}`,
    );
  }
  return value;
}

export const validateSoundResourceLocation = validateSoundEventSound;
export const validateSoundSound = validateSoundEventSound;

/** Validate a playsound target (nonempty, no whitespace/control). */
export function validateSoundEventTarget(value: unknown, label = "sound_events target"): string {
  if (typeof value !== "string" || value === "" || hasWhitespaceOrControl(value)) {
    throw new UsageError(`${label} must be a nonempty target without whitespace or control characters, got ${reprValue(value)}`);
  }
  return value;
}

export const validateSoundTarget = validateSoundEventTarget;
export const validatePlaysoundTarget = validateSoundEventTarget;

function soundEventLabel(options: ValidateSoundEventOptions): string {
  const where = options.index === undefined ? "sound_events" : `sound_events[${options.index}]`;
  return options.sceneId ? `shot ${reprValue(options.sceneId)}: ${where}` : where;
}

/**
 * Validate one `sound_events[]` entry strictly and return it with
 * defaults applied (`at_ms` 0, `source` `master`). Unknown fields
 * are rejected, as are malformed sound/source/target/pos/volume/
 * pitch/min_volume values and cues after the shot duration.
 */
export function validateSoundEvent(value: unknown, options: ValidateSoundEventOptions = {}): NormalizedSoundEvent {
  const label = soundEventLabel(options);
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be an object, got ${reprValue(value)}`);
  }
  const unknownKeys = Object.keys(value).filter((key) => !SOUND_EVENT_ALLOWED_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new Error(
      `${label} has unknown field(s) ${unknownKeys.map((key) => reprValue(key)).join(", ")}: ` +
        `allowed fields are at_ms, sound, source, target, pos, volume, pitch, min_volume`,
    );
  }
  let sound: string;
  try {
    sound = validateSoundEventSound(value["sound"], `${label} 'sound'`);
  } catch (error) {
    throw new Error(scrub(error));
  }
  let atMs = 0;
  if (value["at_ms"] !== undefined) {
    const rawAt = value["at_ms"];
    if (!isFiniteNumber(rawAt) || Number(rawAt) < 0) {
      throw new Error(`${label} 'at_ms' must be a nonnegative finite number, got ${reprValue(rawAt)}`);
    }
    atMs = Number(rawAt);
  }
  const shotDurationMs = options.shotDurationMs ?? options.durationMs ?? options.shot_duration_ms;
  if (shotDurationMs !== undefined) {
    if (!isFiniteNumber(shotDurationMs) || Number(shotDurationMs) <= 0) {
      throw new Error(`${label} shot duration must be a positive finite number, got ${reprValue(shotDurationMs)}`);
    }
    if (atMs > Number(shotDurationMs)) {
      throw new Error(
        `${label} 'at_ms' (${atMs}) must not exceed the shot duration (${Number(shotDurationMs)}ms): ` +
          `cues after the shot duration would never be heard inside the exported segment`,
      );
    }
  }
  let source: SoundEventSource = DEFAULT_SOUND_EVENT_SOURCE;
  if (value["source"] !== undefined) {
    const rawSource = value["source"];
    if (typeof rawSource !== "string" || !(SOUND_EVENT_SOURCES as readonly string[]).includes(rawSource)) {
      throw new Error(
        `${label} 'source' must be one of ${SOUND_EVENT_SOURCES.join(", ")}, got ${reprValue(rawSource)}`,
      );
    }
    source = rawSource as SoundEventSource;
  }
  let target: string | undefined;
  const rawTarget = value["target"] ?? options.defaultTarget;
  if (rawTarget !== undefined) {
    try {
      target = validateSoundEventTarget(rawTarget, `${label} 'target'`);
    } catch (error) {
      throw new Error(scrub(error));
    }
  }
  let pos: number[] | undefined;
  if (value["pos"] !== undefined) {
    const rawPos = value["pos"];
    if (!Array.isArray(rawPos) || rawPos.length !== 3 || !rawPos.every(isFiniteNumber)) {
      throw new Error(`${label} 'pos' must be [x, y, z] finite numbers, got ${reprValue(rawPos)}`);
    }
    pos = rawPos.map((entry) => Number(entry));
  }
  let volume: number | undefined;
  if (value["volume"] !== undefined) {
    const rawVolume = value["volume"];
    if (!isFiniteNumber(rawVolume) || Number(rawVolume) <= 0 || Number(rawVolume) > MAX_SOUND_EVENT_VOLUME) {
      throw new Error(
        `${label} 'volume' must be a finite positive number <= ${MAX_SOUND_EVENT_VOLUME}, got ${reprValue(rawVolume)}`,
      );
    }
    volume = Number(rawVolume);
  }
  let pitch: number | undefined;
  if (value["pitch"] !== undefined) {
    const rawPitch = value["pitch"];
    if (!isFiniteNumber(rawPitch) || Number(rawPitch) <= 0 || Number(rawPitch) > MAX_SOUND_EVENT_PITCH) {
      throw new Error(
        `${label} 'pitch' must be a finite positive number <= ${MAX_SOUND_EVENT_PITCH}, got ${reprValue(rawPitch)}`,
      );
    }
    pitch = Number(rawPitch);
  }
  let minVolume: number | undefined;
  if (value["min_volume"] !== undefined) {
    const rawMinVolume = value["min_volume"];
    if (
      !isFiniteNumber(rawMinVolume) ||
      Number(rawMinVolume) < MIN_SOUND_EVENT_MIN_VOLUME ||
      Number(rawMinVolume) > MAX_SOUND_EVENT_MIN_VOLUME
    ) {
      throw new Error(
        `${label} 'min_volume' must be a finite number in ${MIN_SOUND_EVENT_MIN_VOLUME}..${MAX_SOUND_EVENT_MIN_VOLUME}, ` +
          `got ${reprValue(rawMinVolume)}`,
      );
    }
    minVolume = Number(rawMinVolume);
  }
  return {
    at_ms: atMs,
    sound,
    source,
    ...(target !== undefined ? { target } : {}),
    ...(pos !== undefined ? { pos } : {}),
    ...(volume !== undefined ? { volume } : {}),
    ...(pitch !== undefined ? { pitch } : {}),
    ...(minVolume !== undefined ? { min_volume: minVolume } : {}),
  };
}

export const validateSoundCue = validateSoundEvent;
export const normalizeSoundEvent = validateSoundEvent;

/**
 * Validate a shot's whole `sound_events` array (absent => `[]`).
 * The second argument may be a shot duration in ms or an options
 * object (see {@link validateSoundEvent}).
 */
export function validateSoundEvents(
  value: unknown,
  optionsOrShotDurationMs: ValidateSoundEventOptions | number = {},
): NormalizedSoundEvent[] {
  if (value === undefined) return [];
  const options: ValidateSoundEventOptions =
    typeof optionsOrShotDurationMs === "number"
      ? { shotDurationMs: optionsOrShotDurationMs }
      : optionsOrShotDurationMs;
  if (!Array.isArray(value)) {
    const label = options.sceneId ? `shot ${reprValue(options.sceneId)}: 'sound_events'` : "'sound_events'";
    throw new Error(`${label} must be an array of sound cue objects, got ${reprValue(value)}`);
  }
  return value.map((entry, index) => validateSoundEvent(entry, { ...options, index }));
}

export const validateSoundCues = validateSoundEvents;
export const normalizeSoundEvents = validateSoundEvents;

export interface SoundEventCommandOptions {
  /** Target used when the cue omits `target` (the recording `args.name`). */
  defaultTarget?: string;
  target?: string;
  /** Scene center used as pos when volume/pitch/min_volume are given without pos. */
  center?: readonly number[];
  sceneCenter?: readonly number[];
  defaultCenter?: readonly number[];
  scene_center?: readonly number[];
}

/**
 * Build the vanilla `playsound` command for one cue:
 * `playsound <sound> <source> <target>` plus, when any of
 * pos/volume/pitch/min_volume is supplied, the full trailing group
 * `<x> <y> <z> <volume> <pitch>` and, when `min_volume` is
 * supplied, the final `<minVolume>` argument (pos defaults to the
 * scene center, missing volume/pitch default to vanilla's `1`).
 * `min_volume` is the standard vanilla way to keep a cue audible
 * beyond the 16-block base range without making `volume` huge.
 * Accepts either an options object or `(center, defaultTarget)`
 * positionally.
 */
export function buildPlaysoundCommand(
  event: SoundEvent | NormalizedSoundEvent,
  options?: SoundEventCommandOptions,
): string;
export function buildPlaysoundCommand(
  event: SoundEvent | NormalizedSoundEvent,
  center?: readonly number[],
  defaultTarget?: string,
): string;
export function buildPlaysoundCommand(
  event: SoundEvent | NormalizedSoundEvent,
  optionsOrCenter?: SoundEventCommandOptions | readonly number[],
  defaultTargetArg?: string,
): string {
  const options: SoundEventCommandOptions = Array.isArray(optionsOrCenter)
    ? { center: optionsOrCenter as readonly number[], defaultTarget: defaultTargetArg }
    : ((optionsOrCenter ?? {}) as SoundEventCommandOptions);
  const normalized = validateSoundEvent(event, {
    defaultTarget: options.defaultTarget ?? options.target ?? defaultTargetArg,
  });
  const target = normalized.target;
  if (target === undefined) {
    throw new UsageError(
      `playsound target is required for sound ${reprValue(normalized.sound)}: ` +
        `set the cue 'target' or pass the recording player as the default target (args.name)`,
    );
  }
  let command = `playsound ${normalized.sound} ${normalized.source} ${target}`;
  if (
    normalized.pos !== undefined ||
    normalized.volume !== undefined ||
    normalized.pitch !== undefined ||
    normalized.min_volume !== undefined
  ) {
    const center = options.center ?? options.sceneCenter ?? options.defaultCenter ?? options.scene_center;
    const pos = normalized.pos ?? (center ? [...center] : undefined);
    if (pos === undefined || pos.length !== 3 || !pos.every(isFiniteNumber)) {
      throw new UsageError(
        `playsound pos/volume/pitch/min_volume for sound ${reprValue(normalized.sound)} requires a cue 'pos' [x, y, z] ` +
          `or a scene center to use as the default pos, got ${reprValue(pos)}`,
      );
    }
    const volume = normalized.volume ?? 1;
    const pitch = normalized.pitch ?? 1;
    command += ` ${fmtNum(pos[0])} ${fmtNum(pos[1])} ${fmtNum(pos[2])} ${fmtNum(volume)} ${fmtNum(pitch)}`;
    if (normalized.min_volume !== undefined) {
      command += ` ${fmtNum(normalized.min_volume)}`;
    }
  }
  return command;
}

export const buildSoundEventCommand = buildPlaysoundCommand;
export const buildSoundCueCommand = buildPlaysoundCommand;
export const playsoundCommand = buildPlaysoundCommand;
export const soundEventCommand = buildPlaysoundCommand;
export const playsoundCommandForEvent = buildPlaysoundCommand;

/** How far before the hold end the automatic music `stopsound` fires (ms). */
export const MUSIC_STOP_LEAD_MS = 250;
export const END_OF_HOLD_MUSIC_STOP_LEAD_MS = MUSIC_STOP_LEAD_MS;

/**
 * Build the vanilla `stopsound <target> music` command that ends a
 * scene's long-lived music inside its recorded segment (see
 * {@link runSoundEventsDuringHold}).
 */
export function buildStopsoundCommand(target: string): string {
  return `stopsound ${validateSoundEventTarget(target, "stopsound target")} music`;
}

export const stopsoundCommand = buildStopsoundCommand;

/** Recorded outcome of one executed sound cue (in `sceneLog["sound_events"]`). */
export interface SoundCueLogEntry {
  at_ms: number;
  /** Hold-relative time the cue was scheduled for (ms into the hold). */
  scheduled_at_ms: number;
  /** Hold-relative elapsed time when the cue executed (ms). */
  elapsed_ms: number;
  executed_at_ms: number;
  sound: string;
  source: SoundEventSource;
  target: string;
  command: string;
  status: "ok" | "failed";
  error: string | null;
  pos?: number[];
  volume?: number;
  pitch?: number;
  min_volume?: number;
}

export type SoundEventExecutionLog = SoundCueLogEntry;
export type ExecutedSoundCue = SoundCueLogEntry;

export interface RunSoundEventsInput {
  events: readonly SoundEvent[];
  holdMs: number;
  hold_ms?: number;
  /** Executes one built `playsound ...` command (server admin API). */
  execute?: (command: string, event: NormalizedSoundEvent) => Promise<unknown> | unknown;
  executeCommand?: (command: string, event: NormalizedSoundEvent) => Promise<unknown> | unknown;
  adminChecked?: (command: string) => Promise<unknown> | unknown;
  runCommand?: (command: string, event: NormalizedSoundEvent) => Promise<unknown> | unknown;
  commandFn?: (command: string, event: NormalizedSoundEvent) => Promise<unknown> | unknown;
  sleepFn?: (ms: number) => Promise<void> | void;
  nowFn?: () => number;
  defaultTarget?: string;
  target?: string;
  center?: readonly number[];
  sceneCenter?: readonly number[];
  sceneId?: string;
  label?: string;
  shotDurationMs?: number;
  /** Existing array to append log entries to (also returned). */
  log?: SoundCueLogEntry[];
  logs?: SoundCueLogEntry[];
}

type SoundCueExecutor = (command: string, event: NormalizedSoundEvent) => Promise<unknown> | unknown;

/**
 * Fire a shot's sound cues *during* the hold that follows the
 * segment-start capture: cues are sorted by `at_ms` (stable) and
 * each is fired after sleeping only until its scheduled hold-relative
 * time in *real* elapsed time (measured with `nowFn` from when this
 * runner starts). Admin command execution time is therefore absorbed
 * by shortening later sleeps — a slow cue may fire a following cue
 * late, but execution latency is not added on top of the whole hold
 * when there is slack — and the remainder of the hold is slept last
 * for only the real time still left to `holdMs`. Each boundary
 * sleeps at most once (no loop waiting for `nowFn` to advance), so a
 * fake `sleepFn` that does not advance `nowFn` cannot hang the
 * runner. Every cue packet lands inside the exported segment (never
 * before `startCap`, where a transient sound would not exist when
 * seeking in replay). A cue in the final pre-roll tail (`at_ms`
 * between the hold end and the shot duration) fires at the hold end.
 * A failed cue is logged and then fails the scene by throwing —
 * production audio is required, so failures are never silently
 * ignored. Log entries record the actual elapsed time at execution.
 *
 * Music cues (`source` `music`) additionally get one automatic
 * end-of-hold `stopsound <target> music` (target: the music cue's
 * target, else the runner default) fired {@link MUSIC_STOP_LEAD_MS}
 * before the logical hold end (at 0 when `holdMs` is no longer than
 * the lead), slept to with the same real-elapsed absorption, then
 * only the real time left to `holdMs` is slept. Vanilla/Horizon
 * music is a long-lived client sound and segmented replay export
 * seeks forward through one continuous session without resetting
 * client audio on ordinary forward seeks, so without a `stopsound`
 * packet inside the segment the music would continue underneath
 * later scenes. Finite one-shot accents need no stop and get none.
 * The stop is logged as a cue entry (command + actual elapsed) and
 * a failed stop fails the scene exactly like a failed `playsound`.
 */
export async function runSoundEventsDuringHold(input: RunSoundEventsInput): Promise<SoundCueLogEntry[]> {
  const nowFn = input.nowFn ?? Date.now;
  const startedAtMs = nowFn();
  const actualElapsedMs = (): number => Math.max(0, Math.round(nowFn() - startedAtMs));
  const holdMs = Math.round(Number(input.holdMs ?? input.hold_ms));
  if (!Number.isFinite(holdMs) || holdMs < 0) {
    throw new UsageError(`sound cue hold duration must be a nonnegative number, got ${reprValue(input.holdMs ?? input.hold_ms)}`);
  }
  const execute: SoundCueExecutor | undefined =
    input.execute ?? input.executeCommand ?? input.adminChecked ?? input.runCommand ?? input.commandFn;
  if (!execute) {
    throw new UsageError("sound cue execution requires an execute/adminChecked command function");
  }
  const sleepFn: (ms: number) => Promise<void> | void =
    input.sleepFn ?? ((ms: number) => sleep(ms));
  const center = input.center ?? input.sceneCenter;
  const defaultTarget = input.defaultTarget ?? input.target;
  const sceneId = input.sceneId ?? input.label;
  const normalized = (input.events ?? []).map((entry, index) =>
    validateSoundEvent(entry, { sceneId, index, shotDurationMs: input.shotDurationMs, defaultTarget }),
  );
  const ordered = normalized
    .map((event, index) => ({ event, index }))
    .sort((a, b) => a.event.at_ms - b.event.at_ms || a.index - b.index)
    .map(({ event }) => event);
  const logs: SoundCueLogEntry[] = input.log ?? input.logs ?? [];
  for (const event of ordered) {
    const target = normalizedTargetForSoundEventCommand(event, defaultTarget);
    const command = buildPlaysoundCommand(event, { defaultTarget, center });
    const scheduledAtMs = Math.min(Math.max(0, Math.round(event.at_ms)), holdMs);
    const remainingBeforeCueMs = scheduledAtMs - actualElapsedMs();
    if (remainingBeforeCueMs > 0) {
      await sleepFn(remainingBeforeCueMs);
    }
    const elapsedMs = actualElapsedMs();
    const entry: SoundCueLogEntry = {
      at_ms: event.at_ms,
      scheduled_at_ms: scheduledAtMs,
      elapsed_ms: elapsedMs,
      executed_at_ms: elapsedMs,
      sound: event.sound,
      source: event.source,
      target: target as string,
      command,
      status: "ok",
      error: null,
      ...(event.pos !== undefined
        ? { pos: [...event.pos] }
        : center && (event.volume !== undefined || event.pitch !== undefined || event.min_volume !== undefined)
          ? { pos: [...center] }
          : {}),
      ...(event.volume !== undefined ? { volume: event.volume } : {}),
      ...(event.pitch !== undefined ? { pitch: event.pitch } : {}),
      ...(event.min_volume !== undefined ? { min_volume: event.min_volume } : {}),
    };
    try {
      await execute(command, event);
    } catch (error) {
      entry.status = "failed";
      entry.error = scrub(error);
      logs.push(entry);
      throw new HarnessError(
        `sound cue failed${sceneId ? ` for scene ${reprValue(sceneId)}` : ""} at_ms=${event.at_ms} ` +
          `command ${reprValue(command)}: ${scrub(error)}`,
      );
    }
    logs.push(entry);
  }
  // Automatic end-of-scene music stop: one `stopsound` 250ms before
  // the logical hold end (at 0 for holds no longer than the lead),
  // executed through the same checked function as the playsounds
  // and slept to in real elapsed time, so admin latency on earlier
  // cues is absorbed instead of shifting the stop past the end.
  // Running it after every playsound also keeps it after a music
  // cue scheduled in the pre-roll tail. Accents are finite one-shots
  // and fixtures without a music cue are unaffected.
  const musicEvent = ordered.find((event) => event.source === "music");
  if (musicEvent !== undefined) {
    const stopTarget = normalizedTargetForSoundEventCommand(musicEvent, defaultTarget);
    // The playsound loop above already required a target for this
    // cue (buildPlaysoundCommand throws without one), so the stop
    // target is defined here and passes the same validation.
    const stopCommand = buildStopsoundCommand(stopTarget as string);
    const stopAtMs = holdMs <= MUSIC_STOP_LEAD_MS ? 0 : holdMs - MUSIC_STOP_LEAD_MS;
    const remainingBeforeStopMs = stopAtMs - actualElapsedMs();
    if (remainingBeforeStopMs > 0) {
      await sleepFn(remainingBeforeStopMs);
    }
    const stopElapsedMs = actualElapsedMs();
    const stopEntry: SoundCueLogEntry = {
      at_ms: stopAtMs,
      scheduled_at_ms: stopAtMs,
      elapsed_ms: stopElapsedMs,
      executed_at_ms: stopElapsedMs,
      sound: musicEvent.sound,
      source: "music",
      target: stopTarget as string,
      command: stopCommand,
      status: "ok",
      error: null,
    };
    try {
      await execute(stopCommand, musicEvent);
    } catch (error) {
      stopEntry.status = "failed";
      stopEntry.error = scrub(error);
      logs.push(stopEntry);
      throw new HarnessError(
        `sound cue failed${sceneId ? ` for scene ${reprValue(sceneId)}` : ""} at_ms=${stopAtMs} ` +
          `command ${reprValue(stopCommand)}: ${scrub(error)}`,
      );
    }
    logs.push(stopEntry);
  }
  const remainingHoldMs = holdMs - actualElapsedMs();
  if (remainingHoldMs > 0) {
    await sleepFn(remainingHoldMs);
  }
  return logs;
}

function normalizedTargetForSoundEventCommand(event: NormalizedSoundEvent, defaultTarget?: string): string | undefined {
  return event.target ?? defaultTarget;
}

export const executeSoundEventsDuringHold = runSoundEventsDuringHold;
export const scheduleSoundEventsDuringHold = runSoundEventsDuringHold;
export const runSoundCuesDuringHold = runSoundEventsDuringHold;
export const executeSoundCuesDuringHold = runSoundEventsDuringHold;
export const scheduleSoundCuesDuringHold = runSoundEventsDuringHold;


export interface ShotConfigDefaults {
  width?: number;
  height?: number;
  fps?: number;
  fov?: number;
  roll?: number;
  replay_speed?: number;
  crf?: number;
  [key: string]: unknown;
}

export interface ShotConfig {
  version?: unknown;
  description?: string;
  defaults?: ShotConfigDefaults;
  shots: Shot[];
}

export interface ShotKeyframe {
  time_ms: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  fov: number;
}

/** One server-path point `[x, y, z, yaw, pitch]` (no roll/fov: not in the mod API). */
export type ServerCameraPathPoint = [number, number, number, number, number];

/**
 * Baked server camera-path metadata recorded per manifest segment.
 * `server_duration_ms` is the tick-rate-compensated duration sent to
 * `POST /v1/camera/path` (unchanged by the pre-roll: the server still
 * runs the full wall duration). `preroll_ms` is the head of the shot
 * deliberately discarded before the segment start is captured (see
 * `CAMERA_PATH_PREROLL_MS`), and `start_pose` is the expected pose at
 * that pre-roll time — *not* the path's first (t=0) point — which is
 * what scene-aware replay readiness expects in the default replay
 * export mode.
 */
export interface CameraPathMetadata {
  wall_duration_ms: number;
  server_duration_ms: number;
  tick_rate: number;
  sample_interval_ms: number;
  point_count: number;
  preroll_ms: number;
  start_pose: ServerCameraPathPoint;
  /**
   * Player eye height (blocks) subtracted from orbit eye Y to produce
   * these body/feet server points ({@link PLAYER_EYE_HEIGHT}). Absent
   * on legacy manifests whose points were written at eye Y.
   */
  player_eye_height?: number;
}

export interface RecordingSegment {
  scene_id: string;
  label: string;
  center: number[];
  start_ms: number;
  end_ms: number;
  duration_ms: number;
  record_seconds: number;
  tick_rate: number;
  frames_expected: number;
  start_elapsed_source: string;
  end_elapsed_source: string;
  staging_all_succeeded: boolean;
  entity_evidence?: SceneEntityEvidence;
  /** Baked server camera path for this segment (absent on old recordings). */
  camera_path?: CameraPathMetadata;
}

export interface RecordingManifest {
  version: number;
  recording_name: string;
  mcpr_path: string;
  generated_at: string;
  segments: RecordingSegment[];
  /**
   * Whole-record live-audio sidecar metadata + clock sync, present
   * only when the recording was made with `--audio` (absent on
   * video-only/legacy recordings, which cannot supply live audio to
   * a later `--skip-record` export).
   */
  recording_audio?: RecordingAudioMetadata;
}

type AnyRecord = Record<string, any>;

// ---------------------------------------------------------------------------
// Pure helpers (covered by cinematic_video.test.ts; no I/O)
// ---------------------------------------------------------------------------

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

export function fmtNum(value: unknown): string {
  const number = Number(value);
  if (Number.isInteger(number)) return String(Math.trunc(number));
  return number.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

function lerp(start: number, end: number, t: number): number {
  return start + (end - start) * t;
}

export function shotDurationMs(shot: Shot): number {
  return Math.round(Number(shot.record_seconds) * 1000);
}

/**
 * Frame count for an actual segment duration (at least 1). Segment
 * durations can be shorter than the full shot — e.g. after the 200 ms
 * camera-path pre-roll is discarded (7000 ms shot -> 6800 ms segment,
 * 82 frames at 12 fps, not 84) — so manifest `frames_expected` and
 * export must use the segment's own duration, not the full shot.
 */
export function segmentFrameCountForDurationMs(durationMs: number, fps: number): number {
  return Math.max(1, Math.round((Number(durationMs) / 1000) * Number(fps)));
}

/**
 * Full-shot frame count (`record_seconds * fps`). Only correct where
 * full-shot semantics are genuinely needed; exported/manifest segment
 * frame counts must use {@link segmentFrameCountForDurationMs} with the
 * actual segment duration (`endMs - startMs` / `segment.duration_ms`).
 */
export function segmentFrameCount(shot: Shot, fps: number): number {
  return Math.max(1, Math.round(Number(shot.record_seconds) * fps));
}

/** A single camera pose (a keyframe without its timestamp). */
export interface CameraPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  fov: number;
}

/** Shot target: scene center plus the optional per-shot center offset. */
export function orbitTarget(shot: Shot, center: readonly number[]): [number, number, number] {
  const offset = Array.isArray(shot.center_offset) && shot.center_offset.length >= 3 ? shot.center_offset : [0, 0, 0];
  return [
    Number(center[0]) + Number(offset[0] ?? 0),
    Number(center[1]) + Number(offset[1] ?? 0),
    Number(center[2]) + Number(offset[2] ?? 0),
  ];
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** Field-of-view bounds in degrees shared by `fov`, `fov_start`, and `fov_end`. */
export const ORBIT_FOV_MIN_DEG = 10;
export const ORBIT_FOV_MAX_DEG = 170;
export const MIN_ORBIT_FOV_DEG = ORBIT_FOV_MIN_DEG;
export const MAX_ORBIT_FOV_DEG = ORBIT_FOV_MAX_DEG;
/** Fallback orbit FOV when neither the shot nor the defaults set one. */
export const DEFAULT_ORBIT_FOV_DEG = 55;

/**
 * Validate one orbit FOV field (`fov`/`fov_start`/`fov_end`):
 * a finite number within 10..170 degrees. Returns the value.
 */
export function validateOrbitFov(value: unknown, field = "fov"): number {
  if (!isFiniteNumber(value) || Number(value) < ORBIT_FOV_MIN_DEG || Number(value) > ORBIT_FOV_MAX_DEG) {
    throw new UsageError(
      `orbit '${field}' must be a finite number within ${ORBIT_FOV_MIN_DEG}..${ORBIT_FOV_MAX_DEG} degrees, got ${reprValue(value)}`,
    );
  }
  return Number(value);
}

export const validateOrbitFovDegrees = validateOrbitFov;

/**
 * Resolve an orbit's constant-or-zooming FOV range:
 *
 * - `fov_start` = `orbit.fov_start` ?? `orbit.fov` ?? `defaults.fov` ?? 55
 * - `fov_end`   = `orbit.fov_end` ?? `orbit.fov` ?? resolved `fov_start`
 *
 * So a constant `fov` (or no FOV at all) yields `start === end`
 * (backwards compatible), a lone `fov_start` holds that framing for
 * the whole shot, and a lone `fov_end` zooms from the default/`fov`
 * framing to `fov_end`. Combining `fov` with either start/end field
 * is ambiguous and rejected by {@link validateShotConfig} (config
 * validation is the enforcement point; this resolver stays a pure
 * fallback chain so generated poses remain deterministic for any
 * already-validated shot). The interpolated FOV is export-pose
 * only: it never enters the server body path (roll/fov are not in
 * the mod API), so it cannot affect the audio listener position.
 */
export function resolveOrbitFovRange(
  orbit: Pick<OrbitShotParams, "fov" | "fov_start" | "fov_end">,
  defaults: ShotConfigDefaults = {},
): { fov_start: number; fov_end: number } {
  const fovStart = Number(orbit.fov_start ?? orbit.fov ?? defaults.fov ?? DEFAULT_ORBIT_FOV_DEG);
  const fovEnd = Number(orbit.fov_end ?? orbit.fov ?? fovStart);
  return { fov_start: fovStart, fov_end: fovEnd };
}

export const orbitFovRange = resolveOrbitFovRange;
export const resolveOrbitFov = resolveOrbitFovRange;

/** Interpolated orbit FOV (degrees) at normalized shot progress `t` in [0, 1]. */
export function orbitFovAt(
  orbit: Pick<OrbitShotParams, "fov" | "fov_start" | "fov_end">,
  t: number,
  defaults: ShotConfigDefaults = {},
): number {
  const { fov_start, fov_end } = resolveOrbitFovRange(orbit, defaults);
  return lerp(fov_start, fov_end, clamp01(t));
}

/**
 * Pure orbit pose at normalized shot progress `t` in [0, 1] (clamped):
 * angle/radius/height lerp continuously from the shot's orbit start to
 * its end, position is target + polar offset, and yaw/pitch always aim
 * at the target. FOV likewise lerps from the resolved `fov_start` to
 * `fov_end` (see {@link resolveOrbitFovRange}): a constant `fov` stays
 * constant, while `fov_start`/`fov_end` give an optical zoom over the
 * shot. The zoom is export-pose only — it never enters the server
 * body path, so it does not affect the audio listener position. This
 * single helper backs both the legacy keyframe generation and the
 * deterministic per-frame export poses, so the two can never drift
 * apart.
 */
export function computeOrbitPose(
  shot: Shot,
  center: readonly number[],
  t: number,
  defaults: ShotConfigDefaults = {},
): CameraPose {
  const target = orbitTarget(shot, center);
  const orbit = shot.orbit;
  const progress = clamp01(t);
  const angleDeg = lerp(Number(orbit.angle_start_deg), Number(orbit.angle_end_deg), progress);
  const radius = lerp(Number(orbit.radius_start), Number(orbit.radius_end), progress);
  const height = lerp(Number(orbit.height_start), Number(orbit.height_end), progress);
  const angleRad = (angleDeg * Math.PI) / 180;
  const pos: [number, number, number] = [
    roundTo(target[0] + Math.cos(angleRad) * radius, 2),
    roundTo(target[1] + height, 2),
    roundTo(target[2] + Math.sin(angleRad) * radius, 2),
  ];
  const [rawYaw, pitch] = yawPitchTowards(pos, target);
  const yaw = rawYaw === -180 ? 180 : rawYaw;
  return {
    x: pos[0],
    y: pos[1],
    z: pos[2],
    yaw,
    pitch,
    roll: Number(orbit.roll ?? defaults.roll ?? 0),
    fov: orbitFovAt(orbit, progress, defaults),
  };
}

/** Alias for {@link computeOrbitPose} (normalized-progress orbit pose). */
export const orbitPoseAt = computeOrbitPose;
export const shotPoseAt = computeOrbitPose;

/** Pure orbit pose at an absolute shot timestamp (clamped to the shot). */
export function orbitPoseAtTimeMs(
  shot: Shot,
  center: readonly number[],
  timeMs: number,
  defaults: ShotConfigDefaults = {},
): ShotKeyframe {
  const durationMs = shotDurationMs(shot);
  const clamped = durationMs > 0 ? Math.min(Math.max(Number(timeMs) || 0, 0), durationMs) : 0;
  const t = durationMs > 0 ? clamped / durationMs : 0;
  return { ...computeOrbitPose(shot, center, t, defaults), time_ms: Math.round(clamped) };
}

export const shotPoseAtTimeMs = orbitPoseAtTimeMs;
export const poseAtTimeMs = orbitPoseAtTimeMs;

/**
 * Deterministic per-output-frame poses: frame `i` is posed from the
 * orbit at timestamp `i * 1000 / fps` ms into the shot (not wall-clock
 * time and not camera-path playback), so exporting the same segment
 * twice yields identical camera motion.
 */
export function generateShotFramePoses(
  shot: Shot,
  center: readonly number[],
  frameCount: number,
  fps: number,
  defaults: ShotConfigDefaults = {},
): ShotKeyframe[] {
  const count = Math.max(1, Math.trunc(Number(frameCount)) || 1);
  const poses: ShotKeyframe[] = [];
  for (let i = 0; i < count; i += 1) {
    const timeMs = Number(fps) > 0 ? Math.round((i * 1000) / Number(fps)) : 0;
    poses.push(orbitPoseAtTimeMs(shot, center, timeMs, defaults));
  }
  return poses;
}

export const generateFramePoses = generateShotFramePoses;
export const shotFramePoses = generateShotFramePoses;

/** Interpolate a keyframe series to per-frame poses by timestamp (fallback). */
export function interpolateShotKeyframes(
  keyframes: ShotKeyframe[],
  frameCount: number,
  fps: number,
  durationMs?: number,
): ShotKeyframe[] {
  const count = Math.max(1, Math.trunc(Number(frameCount)) || 1);
  if (keyframes.length === 0) return [];
  if (keyframes.length === count) return keyframes.map((keyframe) => ({ ...keyframe }));
  const duration = durationMs ?? (keyframes[keyframes.length - 1] as ShotKeyframe).time_ms;
  const wrapYaw = (value: number): number => {
    let wrapped = value;
    while (wrapped > 180) wrapped -= 360;
    while (wrapped <= -180) wrapped += 360;
    return wrapped === -180 ? 180 : wrapped;
  };
  const poses: ShotKeyframe[] = [];
  for (let i = 0; i < count; i += 1) {
    const timeMs = Number(fps) > 0 ? Math.round((i * 1000) / Number(fps)) : 0;
    poses.push({ ...interpolateKeyframesAt(keyframes, timeMs, duration, wrapYaw), time_ms: timeMs });
  }
  return poses;
}

function interpolateKeyframesAt(
  keyframes: ShotKeyframe[],
  timeMs: number,
  durationMs: number,
  wrapYaw: (value: number) => number,
): CameraPose {
  const first = keyframes[0] as ShotKeyframe;
  const last = keyframes[keyframes.length - 1] as ShotKeyframe;
  const clampTime = durationMs > 0 ? Math.min(Math.max(timeMs, 0), durationMs) : timeMs;
  if (clampTime <= first.time_ms) return { ...first };
  if (clampTime >= last.time_ms) return { ...last };
  let index = 0;
  while (index < keyframes.length - 2 && (keyframes[index + 1] as ShotKeyframe).time_ms <= clampTime) index += 1;
  const from = keyframes[index] as ShotKeyframe;
  const to = keyframes[index + 1] as ShotKeyframe;
  const span = to.time_ms - from.time_ms;
  const t = span > 0 ? (clampTime - from.time_ms) / span : 0;
  let endYaw = to.yaw;
  while (endYaw - from.yaw > 180) endYaw -= 360;
  while (endYaw - from.yaw < -180) endYaw += 360;
  return {
    x: roundTo(lerp(from.x, to.x, t), 2),
    y: roundTo(lerp(from.y, to.y, t), 2),
    z: roundTo(lerp(from.z, to.z, t), 2),
    yaw: roundTo(wrapYaw(lerp(from.yaw, endYaw, t)), 1),
    pitch: roundTo(lerp(from.pitch, to.pitch, t), 1),
    roll: lerp(from.roll, to.roll, t),
    fov: lerp(from.fov, to.fov, t),
  };
}

/** Generate evenly timed orbit keyframes aimed at the shot target. */
export function generateShotKeyframes(shot: Shot, center: number[], defaults: ShotConfigDefaults = {}): ShotKeyframe[] {
  const orbit = shot.orbit;
  const count = Math.max(2, Math.trunc(Number(orbit.keyframes)));
  const durationMs = shotDurationMs(shot);
  const keyframes: ShotKeyframe[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = count === 1 ? 0 : i / (count - 1);
    keyframes.push({ ...computeOrbitPose(shot, center, t, defaults), time_ms: Math.round(t * durationMs) });
  }
  return keyframes;
}

/** `camera pose X Y Z YAW PITCH --roll ROLL --fov FOV` for one frame. */
export function buildCameraPoseCommand(pose: CameraPose | ShotKeyframe): string {
  return (
    `camera pose ${fmtNum(pose.x)} ${fmtNum(pose.y)} ${fmtNum(pose.z)} ` +
    `${fmtNum(pose.yaw)} ${fmtNum(pose.pitch)} --roll ${fmtNum(pose.roll)} --fov ${fmtNum(pose.fov)}`
  );
}

export const cameraPoseCommand = buildCameraPoseCommand;
export const buildCameraPoseLine = buildCameraPoseCommand;

export function buildCameraPathAddCommand(keyframe: ShotKeyframe): string {
  return (
    `camera path add ${fmtNum(keyframe.time_ms)} ${fmtNum(keyframe.x)} ${fmtNum(keyframe.y)} ${fmtNum(keyframe.z)} ` +
    `${fmtNum(keyframe.yaw)} ${fmtNum(keyframe.pitch)} --roll ${fmtNum(keyframe.roll)} --fov ${fmtNum(keyframe.fov)}`
  );
}

/**
 * Tick-rate-compensated server duration for a baked camera path.
 *
 * The mod converts `duration_ms` to ticks at its nominal 20 TPS
 * (`duration_ms / 50`, rounded up) and the path advances once per
 * server tick. At an actual tick rate `R` a sent duration `D` therefore
 * lasts `D * 20 / R` ms of wall clock, so to last the intended
 * wall-clock shot duration `W` we must send `W * R / 20` (e.g. a 7000ms
 * village shot at tick rate 80 sends 28000ms).
 */
export function serverCameraPathDurationMs(wallDurationMs: number, tickRate: number): number {
  const wall = Number(wallDurationMs);
  const rate = Number(tickRate);
  if (!Number.isFinite(wall) || wall <= 0) {
    throw new UsageError(`camera path wall duration must be a positive number, got ${wallDurationMs}`);
  }
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new UsageError(`camera path tick rate must be a positive number, got ${tickRate}`);
  }
  return Math.round((wall * rate) / NOMINAL_TICK_RATE);
}

export const cameraPathServerDurationMs = serverCameraPathDurationMs;
export const serverDurationMsForCameraPath = serverCameraPathDurationMs;

/**
 * Validate a camera-path pre-roll against a shot's wall duration and
 * return it rounded to whole ms. The pre-roll head is discarded
 * before the segment start is captured, so it must leave a positive
 * segment: `preroll_ms` must be a non-negative number strictly less
 * than the wall duration. A shot too short for the pre-roll fails
 * here (clearly) instead of producing a zero/negative-length segment
 * or a static tail after an already-finished path.
 */
export function validateCameraPathPrerollMs(
  wallDurationMs: number,
  prerollMs: number = CAMERA_PATH_PREROLL_MS,
): number {
  const wall = Number(wallDurationMs);
  const preroll = Number(prerollMs);
  if (!Number.isFinite(wall) || wall <= 0) {
    throw new UsageError(`camera path wall duration must be a positive number, got ${wallDurationMs}`);
  }
  if (!Number.isFinite(preroll) || preroll < 0) {
    throw new UsageError(`camera path preroll_ms must be a non-negative number, got ${prerollMs}`);
  }
  if (preroll >= wall) {
    throw new UsageError(
      `camera path preroll_ms (${Math.round(preroll)}) must be less than the shot wall duration ` +
        `(${Math.round(wall)}ms): increase record_seconds so the segment after the pre-roll is positive`,
    );
  }
  return Math.round(preroll);
}

export const cameraPathPrerollMs = validateCameraPathPrerollMs;

/**
 * Hold duration after the (post-pre-roll) segment-start capture:
 * `wallDurationMs - prerollMs`. Sleeping only this much keeps the
 * end capture aligned with the original path end (the total sent
 * path duration is unchanged); sleeping the full shot duration
 * after a delayed start would leave a static tail once the path had
 * already finished.
 */
export function cameraPathHoldMsAfterPreroll(
  wallDurationMs: number,
  prerollMs: number = CAMERA_PATH_PREROLL_MS,
): number {
  return Math.round(Number(wallDurationMs)) - validateCameraPathPrerollMs(wallDurationMs, prerollMs);
}

export function shotHoldMsAfterPreroll(shot: Shot, prerollMs: number = CAMERA_PATH_PREROLL_MS): number {
  return cameraPathHoldMsAfterPreroll(shotDurationMs(shot), prerollMs);
}

export const holdMsAfterPreroll = cameraPathHoldMsAfterPreroll;

/**
 * Expected body pose at the pre-roll time, as a server point
 * `[x, y, z, yaw, pitch]`. This samples the same pure orbit the dense
 * server path is generated from (`orbitPoseAtTimeMs(shot, center,
 * prerollMs)`) and converts the eye/camera position to the player
 * body/feet position (subtract {@link PLAYER_EYE_HEIGHT} from Y; see
 * {@link cameraEyeToPlayerBodyPoint}), so it is the position the body
 * has been teleported to by the time the segment start is captured —
 * not the path's first (t=0) point. Fails clearly if the shot is too
 * short for the pre-roll (see {@link validateCameraPathPrerollMs}).
 * Export camera poses stay at eye positions; only this server-path
 * expectation is converted.
 */
export function cameraPathPrerollStartPose(
  shot: Shot,
  center: readonly number[],
  defaults: ShotConfigDefaults = {},
  prerollMs: number = CAMERA_PATH_PREROLL_MS,
): ServerCameraPathPoint {
  const preroll = validateCameraPathPrerollMs(shotDurationMs(shot), prerollMs);
  const pose = orbitPoseAtTimeMs(shot, center, preroll, defaults);
  return cameraEyeToPlayerBodyPoint([pose.x, pose.y, pose.z, pose.yaw, pose.pitch]);
}

/**
 * Pose at `timeMs` by piecewise-linear interpolation between dense
 * server points (equal time per segment over the wall duration,
 * shortest-angle yaw) — the motion the server actually teleports
 * along. Used only as the fallback when metadata is built without a
 * scene center (the normal recording path passes the center and
 * samples the orbit directly; see {@link cameraPathPrerollStartPose}).
 */
export function interpolateServerCameraPathPointAtMs(
  points: readonly ServerCameraPathPoint[],
  wallDurationMs: number,
  timeMs: number,
): ServerCameraPathPoint {
  if (!Array.isArray(points) || points.length < CAMERA_PATH_MIN_POINTS) {
    throw new Error(
      `camera path must contain at least ${CAMERA_PATH_MIN_POINTS} points to interpolate, got ${Array.isArray(points) ? points.length : "non-array"}`,
    );
  }
  const wall = Number(wallDurationMs);
  const at = Number.isFinite(Number(timeMs)) ? Math.min(Math.max(Number(timeMs), 0), wall) : 0;
  const segmentMs = wall / (points.length - 1);
  const index = Math.min(points.length - 2, Math.max(0, Math.floor(at / segmentMs)));
  const local = segmentMs > 0 ? Math.min(1, Math.max(0, (at - index * segmentMs) / segmentMs)) : 0;
  const from = points[index] as ServerCameraPathPoint;
  const to = points[index + 1] as ServerCameraPathPoint;
  let endYaw = Number(to[3]);
  while (endYaw - Number(from[3]) > 180) endYaw -= 360;
  while (endYaw - Number(from[3]) < -180) endYaw += 360;
  let yaw = roundTo(lerp(Number(from[3]), endYaw, local), 1);
  while (yaw > 180) yaw = roundTo(yaw - 360, 1);
  while (yaw <= -180) yaw = roundTo(yaw + 360, 1);
  if (yaw === -180) yaw = 180;
  return [
    roundTo(lerp(Number(from[0]), Number(to[0]), local), 2),
    roundTo(lerp(Number(from[1]), Number(to[1]), local), 2),
    roundTo(lerp(Number(from[2]), Number(to[2]), local), 2),
    yaw,
    roundTo(lerp(Number(from[4]), Number(to[4]), local), 1),
  ];
}

export const serverCameraPathPointAtMs = interpolateServerCameraPathPointAtMs;

/**
 * Dense server camera path for a shot: the pure orbit pose sampled
 * every `sampleIntervalMs` (default 250ms) of wall-clock shot time,
 * plus the exact final endpoint, clamped to 2..1024 points (the mod's
 * limit; very long shots are resampled evenly to 1024 points). Each
 * point is `[x, y, z, yaw, pitch]` — roll/fov are dropped because the
 * server mod API does not support them (they remain export-only in
 * the legacy `pose` export mode; a `fov_start`/`fov_end` optical zoom
 * therefore never changes the server body path or the audio
 * listener position). Orbit poses are eye/camera
 * positions; server points are player body/feet positions (eye Y
 * minus {@link PLAYER_EYE_HEIGHT}, see
 * {@link cameraEyeToPlayerBodyPoint}) because the server teleports
 * the entity origin, so the rendered eye and the audio listener land
 * on the intended orbit. Export poses are not converted.
 */
export function generateServerCameraPath(
  shot: Shot,
  center: readonly number[],
  defaults: ShotConfigDefaults = {},
  sampleIntervalMs: number = CAMERA_PATH_SAMPLE_INTERVAL_MS,
): ServerCameraPathPoint[] {
  const durationMs = shotDurationMs(shot);
  const interval = Number(sampleIntervalMs);
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new UsageError(`camera path shot duration must be positive, got ${durationMs}ms`);
  }
  if (!Number.isFinite(interval) || interval <= 0) {
    throw new UsageError(`camera path sample interval must be a positive number, got ${sampleIntervalMs}`);
  }
  const times: number[] = [];
  for (let t = 0; t < durationMs; t += interval) {
    const rounded = Math.round(t);
    if (times.length === 0 || rounded > (times[times.length - 1] as number)) times.push(rounded);
  }
  if (times.length === 0 || times[times.length - 1] !== durationMs) times.push(durationMs);
  let effective = times;
  if (times.length > CAMERA_PATH_MAX_POINTS) {
    effective = Array.from({ length: CAMERA_PATH_MAX_POINTS }, (_, index) =>
      Math.round((durationMs * index) / (CAMERA_PATH_MAX_POINTS - 1)),
    ).filter((t, index, arr) => index === 0 || t > (arr[index - 1] as number));
    if (effective[effective.length - 1] !== durationMs) effective.push(durationMs);
  }
  return effective.map((timeMs): ServerCameraPathPoint => {
    const pose = orbitPoseAtTimeMs(shot, center, timeMs, defaults);
    return cameraEyeToPlayerBodyPoint([pose.x, pose.y, pose.z, pose.yaw, pose.pitch]);
  });
}

export const generateServerCameraPathPoints = generateServerCameraPath;
export const generateCameraPathPoints = generateServerCameraPath;

/**
 * Manifest `camera_path` metadata for a generated baked path.
 * `start_pose` is the expected pose at `prerollMs` (the segment-start
 * time after the pre-roll head is discarded), not the first (t=0)
 * path point: when `center` is given it is sampled directly from the
 * shot orbit at the pre-roll time (the same orbit the dense points
 * are generated from); without a center it is interpolated between
 * the dense points. Either way a shot too short for the pre-roll
 * fails validation here.
 */
export function buildCameraPathMetadata(
  shot: Shot,
  points: readonly ServerCameraPathPoint[],
  sampleIntervalMs: number = CAMERA_PATH_SAMPLE_INTERVAL_MS,
  center?: readonly number[],
  defaults: ShotConfigDefaults = {},
  prerollMs: number = CAMERA_PATH_PREROLL_MS,
): CameraPathMetadata {
  if (!Array.isArray(points) || points.length < CAMERA_PATH_MIN_POINTS || points.length > CAMERA_PATH_MAX_POINTS) {
    throw new Error(
      `camera path must contain ${CAMERA_PATH_MIN_POINTS}..${CAMERA_PATH_MAX_POINTS} points, got ${Array.isArray(points) ? points.length : "non-array"}`,
    );
  }
  const interval = Number(sampleIntervalMs);
  if (!Number.isFinite(interval) || interval <= 0) {
    throw new UsageError(`camera path sample interval must be a positive number, got ${sampleIntervalMs}`);
  }
  for (const [index, point] of points.entries()) {
    if (!Array.isArray(point) || point.length !== 5 || !point.every((value) => Number.isFinite(Number(value)))) {
      throw new Error(`camera path point ${index} must be [x, y, z, yaw, pitch] numbers`);
    }
    const pitch = Number(point[4]);
    if (pitch < -90 || pitch > 90) throw new Error(`camera path point ${index} pitch must be within -90..90`);
  }
  const wallDurationMs = shotDurationMs(shot);
  const preroll = validateCameraPathPrerollMs(wallDurationMs, prerollMs);
  const tickRate = Math.trunc(Number(shot.tick_rate));
  // When the 1024-point cap widens the spacing, record the effective
  // interval actually used; otherwise the requested sampling interval.
  const capped = Math.ceil(wallDurationMs / interval) > CAMERA_PATH_MAX_POINTS - 1;
  const sampleInterval = capped ? Math.round(wallDurationMs / (points.length - 1)) : Math.round(interval);
  let startPose: ServerCameraPathPoint;
  if (center !== undefined) {
    if (!Array.isArray(center) || center.length < 3 || !center.slice(0, 3).every((value) => Number.isFinite(Number(value)))) {
      throw new UsageError(`camera path center must be [x, y, z] numbers, got ${reprValue(center)}`);
    }
    startPose = cameraPathPrerollStartPose(shot, center, defaults, preroll);
  } else {
    startPose = interpolateServerCameraPathPointAtMs(points, wallDurationMs, preroll);
  }
  return {
    wall_duration_ms: wallDurationMs,
    server_duration_ms: serverCameraPathDurationMs(wallDurationMs, tickRate),
    tick_rate: tickRate,
    sample_interval_ms: sampleInterval,
    point_count: points.length,
    preroll_ms: preroll,
    start_pose: startPose,
    player_eye_height: PLAYER_EYE_HEIGHT,
  };
}

/** Dense baked path plus its manifest metadata for one shot. */
export function buildServerCameraPath(
  shot: Shot,
  center: readonly number[],
  defaults: ShotConfigDefaults = {},
  sampleIntervalMs: number = CAMERA_PATH_SAMPLE_INTERVAL_MS,
  prerollMs: number = CAMERA_PATH_PREROLL_MS,
): { points: ServerCameraPathPoint[]; metadata: CameraPathMetadata } {
  const points = generateServerCameraPath(shot, center, defaults, sampleIntervalMs);
  return { points, metadata: buildCameraPathMetadata(shot, points, sampleIntervalMs, center, defaults, prerollMs) };
}

/** `POST /v1/camera/path` request body + metadata for one shot. */
export function buildCameraPathRequest(
  player: string,
  shot: Shot,
  center: readonly number[],
  defaults: ShotConfigDefaults = {},
  sampleIntervalMs: number = CAMERA_PATH_SAMPLE_INTERVAL_MS,
  prerollMs: number = CAMERA_PATH_PREROLL_MS,
): {
  body: { player: string; duration_ms: number; points: ServerCameraPathPoint[] };
  points: ServerCameraPathPoint[];
  metadata: CameraPathMetadata;
} {
  const { points, metadata } = buildServerCameraPath(shot, center, defaults, sampleIntervalMs, prerollMs);
  return { body: { player, duration_ms: metadata.server_duration_ms, points }, points, metadata };
}

export function sanitizeExportName(sceneId: string): string {
  const cleaned = sceneId.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "scene";
}

/**
 * Deterministic per-segment artifact name: the manifest segment
 * index prefixed to the sanitized scene id (`000-a_b`). Distinct
 * scene ids can collapse to the same {@link sanitizeExportName}
 * (`a/b` and `a_b` both become `a_b`), and the same scene id can
 * repeat, so the segment index is what makes copied-frame
 * directories, proof prefixes, and native export names unique per
 * segment rather than overwriting each other. The result only
 * contains `[A-Za-z0-9_-]`, so it stays a valid single-token native
 * `export start <name>` argument as well as a safe path component.
 */
export function segmentArtifactName(sceneId: string, segmentIndex: number): string {
  if (!Number.isInteger(segmentIndex) || segmentIndex < 0) {
    throw new UsageError(`segment index must be a nonnegative integer, got ${reprValue(segmentIndex)}`);
  }
  return `${String(segmentIndex).padStart(3, "0")}-${sanitizeExportName(sceneId)}`;
}

/** Alias for {@link segmentArtifactName} (same name is used for the native export). */
export const segmentExportName = segmentArtifactName;

/**
 * Native export name for a segment: without a segment index this is
 * the legacy sanitized scene id; with one it is the unique
 * segment-indexed {@link segmentArtifactName}.
 */
export function resolveSegmentExportName(sceneId: string, segmentIndex?: number): string {
  return segmentIndex === undefined ? sanitizeExportName(sceneId) : segmentArtifactName(sceneId, segmentIndex);
}

export const exportNameForSegment = resolveSegmentExportName;

/** Harness-owned per-run output directories inside `--out-dir`. */
export const EXPORT_FRAMES_DIRNAME = "frames";
export const EXPORT_PROOF_DIRNAME = "proof";
export const EXPORT_SEQUENCE_DIRNAME = "frames-sequence";
export const EXPORT_AUDIO_DIRNAME = "audio";

/** The harness-owned export directory names cleaned before each export. */
export const EXPORT_OUTPUT_DIRNAMES = [
  EXPORT_FRAMES_DIRNAME,
  EXPORT_PROOF_DIRNAME,
  EXPORT_SEQUENCE_DIRNAME,
  EXPORT_AUDIO_DIRNAME,
] as const;

/**
 * Reject one export input path located inside (or equal to) a
 * harness-owned export directory: {@link cleanExportOutputDirs}
 * recursively deletes `frames/`/`proof/`/`frames-sequence/` before
 * writing, so an `--mcpr`/`--manifest` input placed there would be
 * destroyed (whether freshly recorded or reused via `--skip-record`).
 */
export function assertExportInputPathOutsideOutputDirs(
  label: string,
  candidatePath: string,
  outDir: string,
): void {
  const candidate = canonicalPath(candidatePath);
  const resolvedOutDir = canonicalPath(outDir);
  for (const dirname of EXPORT_OUTPUT_DIRNAMES) {
    const exportDir = path.join(resolvedOutDir, dirname);
    if (candidate === exportDir || candidate.startsWith(exportDir + path.sep)) {
      throw new HarnessError(
        `${label} path must not be inside the harness-owned export directory ${exportDir}: ${candidate}; ` +
          `export cleanup deletes ${exportDir} before writing, so move the ${label} input outside it`,
      );
    }
  }
}

/** Validate both export inputs against the harness-owned output directories. */
export function assertExportInputsOutsideOutputDirs(input: {
  outDir: string;
  mcprPath: string;
  manifestPath: string;
}): void {
  assertExportInputPathOutsideOutputDirs("--mcpr", input.mcprPath, input.outDir);
  assertExportInputPathOutsideOutputDirs("--manifest", input.manifestPath, input.outDir);
}

/** Recreate a harness-owned output directory from scratch. */
async function resetDirectory(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
}

/**
 * Clean the harness-owned `frames`/`proof`/`frames-sequence`
 * directories under `outDir` before a new export writes into them.
 * Reusing an `--out-dir` after a run with more frames would
 * otherwise leave stale high-numbered sequence files that
 * ffmpeg's `frame-%06d` input pattern appends after the current
 * run's frames (and stale per-scene/proof artifacts). Only these
 * harness-owned subdirectories are removed; unrelated files in
 * `outDir` (recording, manifest, summary, ...) are untouched.
 */
export async function cleanExportOutputDirs(outDir: string): Promise<{
  framesDir: string;
  proofDir: string;
  sequenceDir: string;
  audioDir: string;
}> {
  const framesDir = path.join(outDir, EXPORT_FRAMES_DIRNAME);
  const proofDir = path.join(outDir, EXPORT_PROOF_DIRNAME);
  const sequenceDir = path.join(outDir, EXPORT_SEQUENCE_DIRNAME);
  const audioDir = path.join(outDir, EXPORT_AUDIO_DIRNAME);
  await resetDirectory(framesDir);
  await resetDirectory(proofDir);
  await resetDirectory(sequenceDir);
  await resetDirectory(audioDir);
  return { framesDir, proofDir, sequenceDir, audioDir };
}

export const resetExportOutputDirs = cleanExportOutputDirs;
export const prepareExportOutputDirs = cleanExportOutputDirs;

export interface CopiedSegmentFrames {
  sceneId: string;
  segmentIndex: number;
  /** Segment-indexed artifact/export name (see {@link segmentArtifactName}). */
  artifactName: string;
  /** Per-segment copied-frames directory (`<framesRoot>/<artifactName>`). */
  dir: string;
  /** Copied kept-frame destination paths, in order. */
  frames: string[];
  /** Copied proof-frame destination paths (first/middle/last kept frames). */
  proofFiles: string[];
}

/**
 * Copy one segment's kept frames into
 * `<framesRoot>/<segment-artifact>/frame-NNNN<ext>` and its
 * first/middle/last kept frames into `<proofRoot>` under the same
 * segment-indexed prefix. Because the artifact name carries the
 * manifest segment index, colliding sanitized scene ids (`a/b`
 * vs `a_b`) and repeated scene ids can never overwrite each
 * other's copied or proof frames.
 */
export async function copySegmentFrames(input: {
  framesRoot: string;
  proofRoot: string;
  sceneId: string;
  segmentIndex: number;
  frameFiles: readonly string[];
}): Promise<CopiedSegmentFrames> {
  const artifactName = segmentArtifactName(input.sceneId, input.segmentIndex);
  const dir = path.join(input.framesRoot, artifactName);
  const copied: string[] = [];
  const proofFiles: string[] = [];
  if (input.frameFiles.length > 0) {
    await mkdir(dir, { recursive: true });
    const ext = path.extname(input.frameFiles[0] as string).toLowerCase() || ".png";
    let index = 0;
    for (const file of input.frameFiles) {
      index += 1;
      const dest = path.join(dir, `frame-${String(index).padStart(4, "0")}${ext}`);
      await copyFile(file, dest);
      copied.push(dest);
    }
    const first = input.frameFiles[0] as string;
    const middle = input.frameFiles[Math.floor((input.frameFiles.length - 1) / 2)] as string;
    const last = input.frameFiles[input.frameFiles.length - 1] as string;
    for (const [label, file] of [
      ["first", first],
      ["middle", middle],
      ["last", last],
    ] as Array<[string, string]>) {
      const dest = path.join(input.proofRoot, `${artifactName}-${label}${path.extname(file).toLowerCase()}`);
      await copyFile(file, dest);
      proofFiles.push(dest);
    }
  }
  return {
    sceneId: input.sceneId,
    segmentIndex: input.segmentIndex,
    artifactName,
    dir,
    frames: copied,
    proofFiles,
  };
}

export const copyExportSegmentFrames = copySegmentFrames;

export function validateShotConfig(data: unknown, sceneConfig?: SceneConfig): ShotConfig {
  if (!isPlainObject(data) || !Array.isArray(data["shots"]) || (data["shots"] as unknown[]).length === 0) {
    throw new Error("shot config must be an object with a non-empty 'shots' list");
  }
  const sceneIds = new Set<string>();
  if (sceneConfig) for (const scene of sceneConfig.scenes) sceneIds.add(scene.id);
  const seen = new Set<string>();
  for (const rawShot of data["shots"] as unknown[]) {
    if (!isPlainObject(rawShot)) throw new Error("each shot must be an object");
    const shot = rawShot as unknown as Shot;
    const sceneId = shot["scene_id"];
    if (!sceneId || typeof sceneId !== "string") throw new Error("each shot needs a string 'scene_id'");
    if (seen.has(sceneId)) throw new Error(`duplicate shot for scene ${reprValue(sceneId)}`);
    seen.add(sceneId);
    if (sceneIds.size > 0 && !sceneIds.has(sceneId)) {
      throw new Error(`shot ${reprValue(sceneId)} does not match any scene in the scene config`);
    }
    if (!isFiniteNumber(shot["record_seconds"]) || Number(shot["record_seconds"]) <= 0 || Number(shot["record_seconds"]) > 600) {
      throw new Error(`shot ${reprValue(sceneId)}: 'record_seconds' must be a number in (0, 600]`);
    }
    if (Math.round(Number(shot["record_seconds"]) * 1000) <= CAMERA_PATH_PREROLL_MS) {
      throw new Error(
        `shot ${reprValue(sceneId)}: 'record_seconds' (${shot["record_seconds"]}s = ${Math.round(Number(shot["record_seconds"]) * 1000)}ms) ` +
          `must exceed the camera-path pre-roll (${CAMERA_PATH_PREROLL_MS}ms); the first pre-roll milliseconds are discarded ` +
          `before the segment start, so a shot this short would leave no positive segment`,
      );
    }
    const trimStartMs = shot["trim_start_ms"];
    if (trimStartMs !== undefined) {
      const shotDurationMs = Math.round(Number(shot["record_seconds"]) * 1000);
      if (!isFiniteNumber(trimStartMs) || Number(trimStartMs) < 0 || Number(trimStartMs) >= shotDurationMs) {
        throw new Error(
          `shot ${reprValue(sceneId)}: 'trim_start_ms' must be a nonnegative finite number less than ` +
            `the shot duration (${shotDurationMs}ms), got ${reprValue(trimStartMs)}`,
        );
      }
    }
    const timeSet = shot["time_set"];
    if (timeSet !== undefined) {
      if (!isFiniteNumber(timeSet) || !Number.isInteger(Number(timeSet)) || Number(timeSet) < MIN_TIME_SET_TICKS || Number(timeSet) > MAX_TIME_SET_TICKS) {
        throw new Error(
          `shot ${reprValue(sceneId)}: 'time_set' must be an integer in ${MIN_TIME_SET_TICKS}..${MAX_TIME_SET_TICKS} ` +
            `(ticks), got ${reprValue(timeSet)}`,
        );
      }
    }
    const soundEvents = shot["sound_events"];
    if (soundEvents !== undefined) {
      const shotDurationMs = Math.round(Number(shot["record_seconds"]) * 1000);
      // Strict per-cue validation (unknown fields, sound/source/
      // target/pos/volume/pitch/min_volume shapes, and cues after
      // the shot duration are all rejected with the shot named).
      validateSoundEvents(soundEvents, { sceneId, shotDurationMs });
    }
    if (!isFiniteNumber(shot["tick_rate"]) || !Number.isInteger(Number(shot["tick_rate"])) || Number(shot["tick_rate"]) < 1 || Number(shot["tick_rate"]) > 10000) {
      throw new Error(`shot ${reprValue(sceneId)}: 'tick_rate' must be an integer in 1..10000`);
    }
    const offset = shot["center_offset"];
    if (offset !== undefined && !(Array.isArray(offset) && offset.length === 3 && offset.every(isFiniteNumber))) {
      throw new Error(`shot ${reprValue(sceneId)}: 'center_offset' must be [dx, dy, dz] numbers`);
    }
    const orbit = shot["orbit"];
    if (!isPlainObject(orbit)) throw new Error(`shot ${reprValue(sceneId)}: 'orbit' must be an object`);
    for (const key of ["radius_start", "radius_end", "height_start", "height_end", "angle_start_deg", "angle_end_deg"]) {
      if (!isFiniteNumber(orbit[key])) throw new Error(`shot ${reprValue(sceneId)}: orbit '${key}' must be a number`);
    }
    for (const key of ["radius_start", "radius_end"]) {
      const value = Number(orbit[key]);
      if (value < 1 || value > 500) throw new Error(`shot ${reprValue(sceneId)}: orbit '${key}' must be within 1..500 blocks`);
    }
    const keyframes = Number(orbit["keyframes"]);
    if (!Number.isInteger(keyframes) || keyframes < 2 || keyframes > 24) {
      throw new Error(`shot ${reprValue(sceneId)}: orbit 'keyframes' must be an integer in 2..24`);
    }
    const fov = orbit["fov"];
    const fovStart = orbit["fov_start"];
    const fovEnd = orbit["fov_end"];
    // Constant `fov` and a `fov_start`/`fov_end` zoom range are
    // mutually exclusive: combining them would make the fallback
    // chain ambiguous (which value wins at each end?). Use either
    // the constant `fov` or the start/end pair (either end may be
    // omitted; see resolveOrbitFovRange for the exact defaults).
    if (fov !== undefined && (fovStart !== undefined || fovEnd !== undefined)) {
      throw new Error(
        `shot ${reprValue(sceneId)}: orbit 'fov' must not be combined with 'fov_start'/'fov_end'; ` +
          `use either the constant 'fov' or the zoom range 'fov_start'/'fov_end'`,
      );
    }
    for (const [field, value] of [
      ["fov", fov],
      ["fov_start", fovStart],
      ["fov_end", fovEnd],
    ] as const) {
      if (value !== undefined && (!isFiniteNumber(value) || Number(value) < ORBIT_FOV_MIN_DEG || Number(value) > ORBIT_FOV_MAX_DEG)) {
        throw new Error(
          `shot ${reprValue(sceneId)}: orbit '${field}' must be a finite number within ${ORBIT_FOV_MIN_DEG}..${ORBIT_FOV_MAX_DEG} (degrees), got ${reprValue(value)}`,
        );
      }
    }
    const roll = orbit["roll"];
    if (roll !== undefined && !isFiniteNumber(roll)) {
      throw new Error(`shot ${reprValue(sceneId)}: orbit 'roll' must be a number`);
    }
    const replaySpeed = shot["replay_speed"];
    if (replaySpeed !== undefined && (!isFiniteNumber(replaySpeed) || Number(replaySpeed) <= 0)) {
      throw new Error(`shot ${reprValue(sceneId)}: 'replay_speed' must be a positive number`);
    }
  }
  if (sceneConfig) {
    for (const scene of sceneConfig.scenes) {
      if (!seen.has(scene.id)) throw new Error(`scene ${reprValue(scene.id)} has no shot in the shot config`);
    }
  }
  return data as unknown as ShotConfig;
}

export function shotsBySceneId(config: ShotConfig): Map<string, Shot> {
  const map = new Map<string, Shot>();
  for (const shot of config.shots) map.set(shot.scene_id, shot);
  return map;
}

export async function loadShotConfig(pathIn: string, sceneConfig?: SceneConfig): Promise<ShotConfig> {
  let text: string;
  try {
    text = await readFile(pathIn, "utf-8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      throw new HarnessError(`shot config does not exist: ${pathIn}`);
    }
    throw new HarnessError(`could not load shot config ${pathIn}: ${scrub(error)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text) as unknown;
  } catch (error) {
    throw new HarnessError(`could not load shot config ${pathIn}: ${scrub(error)}`);
  }
  try {
    return validateShotConfig(data, sceneConfig);
  } catch (error) {
    throw new HarnessError(`invalid shot config ${pathIn}: ${scrub(error)}`);
  }
}

export function resolveSiblingConfigPath(pathIn: string): string {
  /** Exact path wins, then the tools/ sibling, then repo-relative. */
  if (existsSync(pathIn)) return pathIn;
  const toolsDir = path.dirname(fileURLToPath(import.meta.url));
  const sibling = path.join(toolsDir, path.basename(pathIn));
  if (existsSync(sibling)) return sibling;
  const repoRelative = path.join(toolsDir, "..", pathIn);
  if (existsSync(repoRelative)) return repoRelative;
  return pathIn;
}

export function buildRecordingSegment(input: {
  scene: Scene;
  shot: Shot;
  fps: number;
  startMs: number;
  endMs: number;
  startSource: string;
  endSource: string;
  stagingAllSucceeded: boolean;
  entityEvidence?: SceneEntityEvidence;
  cameraPath?: CameraPathMetadata;
}): RecordingSegment {
  const start = Math.round(input.startMs);
  const end = Math.round(input.endMs);
  const durationMs = Math.max(0, end - start);
  return {
    scene_id: input.scene.id,
    label: input.scene.label ?? input.scene.id,
    center: [...input.scene.center],
    start_ms: start,
    end_ms: end,
    duration_ms: durationMs,
    record_seconds: Number(input.shot.record_seconds),
    tick_rate: Math.trunc(Number(input.shot.tick_rate)),
    // Actual segment span, which is shot duration minus any pre-roll
    // discarded head — not the full shot duration.
    frames_expected: segmentFrameCountForDurationMs(durationMs, input.fps),
    start_elapsed_source: input.startSource,
    end_elapsed_source: input.endSource,
    staging_all_succeeded: Boolean(input.stagingAllSucceeded),
    ...(input.entityEvidence ? { entity_evidence: input.entityEvidence } : {}),
    ...(input.cameraPath ? { camera_path: input.cameraPath } : {}),
  };
}

/**
 * Validate one segment's baked `camera_path` metadata (absent on old
 * recordings, which stay valid). Present metadata must be internally
 * consistent — in particular `server_duration_ms` must be the
 * tick-rate-compensated wall duration sent to the mod, and
 * `preroll_ms` (required whenever `camera_path` metadata is present,
 * since baked-path recording always writes it now) must be a
 * non-negative integer strictly less than `wall_duration_ms`, with
 * `start_pose` understood as the expected pose at that pre-roll time.
 * A segment whose whole `camera_path` is absent is a legacy
 * (pose-only) recording and stays valid; a baked-path segment
 * without `preroll_ms` predates the pre-roll race fix — its segment
 * start may predate the first path teleport in the `.mcpr` — so it
 * is rejected here instead of hanging replay readiness.
 */
export function validateCameraPathMetadata(value: unknown, sceneId = "segment"): CameraPathMetadata {
  const prefix = `manifest segment ${reprValue(sceneId)}: 'camera_path'`;
  if (!isPlainObject(value)) throw new Error(`${prefix} must be an object`);
  const meta = value as unknown as CameraPathMetadata;
  if (!isFiniteNumber(meta.wall_duration_ms) || Number(meta.wall_duration_ms) <= 0) {
    throw new Error(`${prefix} 'wall_duration_ms' must be a positive number`);
  }
  if (!isFiniteNumber(meta.tick_rate) || !Number.isInteger(Number(meta.tick_rate)) || Number(meta.tick_rate) < 1 || Number(meta.tick_rate) > 10000) {
    throw new Error(`${prefix} 'tick_rate' must be an integer in 1..10000`);
  }
  if (!isFiniteNumber(meta.server_duration_ms) || Number(meta.server_duration_ms) <= 0) {
    throw new Error(`${prefix} 'server_duration_ms' must be a positive number`);
  }
  const expectedServerMs = serverCameraPathDurationMs(Number(meta.wall_duration_ms), Number(meta.tick_rate));
  if (Math.trunc(Number(meta.server_duration_ms)) !== expectedServerMs) {
    throw new Error(
      `${prefix} 'server_duration_ms' must equal wall_duration_ms * tick_rate / ${NOMINAL_TICK_RATE} (${expectedServerMs}), got ${meta.server_duration_ms}`,
    );
  }
  if (!isFiniteNumber(meta.preroll_ms) || !Number.isInteger(Number(meta.preroll_ms)) || Number(meta.preroll_ms) < 0) {
    throw new Error(`${prefix} 'preroll_ms' must be a non-negative integer (ms), got ${reprValue(meta.preroll_ms)}`);
  }
  if (Number(meta.preroll_ms) >= Number(meta.wall_duration_ms)) {
    throw new Error(
      `${prefix} 'preroll_ms' must be less than 'wall_duration_ms' (${Number(meta.wall_duration_ms)}), got ${meta.preroll_ms}`,
    );
  }
  if (!isFiniteNumber(meta.sample_interval_ms) || Number(meta.sample_interval_ms) <= 0) {
    throw new Error(`${prefix} 'sample_interval_ms' must be a positive number`);
  }
  if (
    !isFiniteNumber(meta.point_count) ||
    !Number.isInteger(Number(meta.point_count)) ||
    Number(meta.point_count) < CAMERA_PATH_MIN_POINTS ||
    Number(meta.point_count) > CAMERA_PATH_MAX_POINTS
  ) {
    throw new Error(`${prefix} 'point_count' must be an integer in ${CAMERA_PATH_MIN_POINTS}..${CAMERA_PATH_MAX_POINTS}`);
  }
  const pose = meta.start_pose as unknown;
  if (!Array.isArray(pose) || pose.length !== 5 || !pose.every(isFiniteNumber)) {
    throw new Error(`${prefix} 'start_pose' must be [x, y, z, yaw, pitch] numbers`);
  }
  const pitch = Number((pose as unknown[])[4]);
  if (pitch < -90 || pitch > 90) throw new Error(`${prefix} 'start_pose' pitch must be within -90..90`);
  if (meta.player_eye_height !== undefined) {
    if (!isFiniteNumber(meta.player_eye_height) || Math.abs(Number(meta.player_eye_height) - PLAYER_EYE_HEIGHT) > 1e-9) {
      throw new Error(
        `${prefix} 'player_eye_height' must equal ${PLAYER_EYE_HEIGHT} (server points are body/feet positions), got ${reprValue(meta.player_eye_height)}`,
      );
    }
  }
  return meta;
}

export function validateRecordingManifest(data: unknown): RecordingManifest {
  if (!isPlainObject(data) || !Array.isArray(data["segments"]) || (data["segments"] as unknown[]).length === 0) {
    throw new Error("recording manifest must be an object with a non-empty 'segments' list");
  }
  const manifest = data as unknown as RecordingManifest;
  const seen = new Set<string>();
  let previousEnd = -1;
  for (const raw of manifest.segments as unknown[]) {
    if (!isPlainObject(raw)) throw new Error("each manifest segment must be an object");
    const seg = raw as unknown as RecordingSegment;
    if (!seg.scene_id || typeof seg.scene_id !== "string") throw new Error("each manifest segment needs a string 'scene_id'");
    if (seen.has(seg.scene_id)) throw new Error(`duplicate manifest segment for scene ${reprValue(seg.scene_id)}`);
    seen.add(seg.scene_id);
    if (!isFiniteNumber(seg.start_ms) || !isFiniteNumber(seg.end_ms) || Number(seg.end_ms) <= Number(seg.start_ms)) {
      throw new Error(`manifest segment ${reprValue(seg.scene_id)}: 'end_ms' must be greater than 'start_ms'`);
    }
    if (Number(seg.start_ms) < previousEnd) {
      throw new Error(`manifest segment ${reprValue(seg.scene_id)} overlaps the previous segment`);
    }
    if (seg.camera_path !== undefined) validateCameraPathMetadata(seg.camera_path, seg.scene_id);
    previousEnd = Number(seg.end_ms);
  }
  if (manifest.recording_audio !== undefined) {
    manifest.recording_audio = validateRecordingAudioMetadata(manifest.recording_audio);
  }
  return manifest;
}

/** Elapsed-ms from a `studio record status` answer, if it reports one. */
export function extractRecordingElapsedMs(answer: unknown): number | null {
  const value = deepGet(answer, "elapsed_ms", "elapsedMs", "duration_ms", "durationMs", "recorded_ms", "elapsed");
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.round(value);
  if (typeof value === "string" && /^[+-]?(\d+\.?\d*|\.\d+)$/.test(value.trim())) {
    const parsed = Number(value);
    return parsed >= 0 ? Math.round(parsed) : null;
  }
  if (typeof answer === "string") {
    const match = answer.match(/elapsed[^0-9]*(\d+)/i) ?? answer.match(/duration[^0-9]*(\d+)/i);
    if (match) return Number.parseInt(match[1] as string, 10);
  }
  return null;
}

/** Numeric-aware frame ordering (frame2 before frame10). */
export function compareFramePaths(a: string, b: string): number {
  const chunks = (value: string): Array<string | number> => {
    const parts = value.split(/(\d+)/).filter((part) => part !== "");
    return parts.map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part));
  };
  const ca = chunks(a);
  const cb = chunks(b);
  const length = Math.min(ca.length, cb.length);
  for (let i = 0; i < length; i += 1) {
    const va = ca[i] as string | number;
    const vb = cb[i] as string | number;
    if (typeof va === "number" && typeof vb === "number") {
      if (va !== vb) return va - vb;
    } else {
      const cmp = String(va).localeCompare(String(vb));
      if (cmp !== 0) return cmp;
    }
  }
  return ca.length - cb.length;
}

export function sortFrameFiles(files: string[]): string[] {
  return [...files].sort(compareFramePaths);
}

/** Files present after but not in the before snapshot, in frame order. */
export function newImageFiles(before: Set<string>, after: string[]): string[] {
  return sortFrameFiles(after.filter((file) => !before.has(file)));
}

export interface FrameSequenceEntry {
  from: string;
  to: string;
  scene_id: string;
  segment_index: number;
  global_index: number;
}

/** Plan the single renumbered sequence across per-scene frame lists. */
export function planFrameSequence(
  segments: Array<{ scene_id: string; frames: string[] }>,
  extension: string,
): FrameSequenceEntry[] {
  const ext = extension.startsWith(".") ? extension.toLowerCase() : `.${extension.toLowerCase()}`;
  const entries: FrameSequenceEntry[] = [];
  let global = 0;
  segments.forEach((segment, segmentIndex) => {
    for (const file of segment.frames) {
      global += 1;
      entries.push({
        from: file,
        to: `frame-${String(global).padStart(6, "0")}${ext}`,
        scene_id: segment.scene_id,
        segment_index: segmentIndex,
        global_index: global,
      });
    }
  });
  return entries;
}

/**
 * (Re)write the single ffmpeg input sequence in `sequenceDir` from
 * `segments`. The directory is reset first, so a re-export into a
 * reused `--out-dir` with fewer frames can never leave stale
 * high-numbered files behind for ffmpeg's `frame-%06d` pattern to
 * append after the current run's frames: the directory afterwards
 * contains exactly the planned `frame-%06d` files (and nothing else).
 */
export async function writeFrameSequence(
  sequenceDir: string,
  segments: Array<{ scene_id: string; frames: string[] }>,
  extension: string,
): Promise<FrameSequenceEntry[]> {
  await resetDirectory(sequenceDir);
  const plan = planFrameSequence(segments, extension);
  for (const entry of plan) {
    await copyFile(entry.from, path.join(sequenceDir, entry.to));
  }
  return plan;
}

export const writeFramesSequence = writeFrameSequence;

// ---------------------------------------------------------------------------
// Opt-in live recording audio (`--audio`): whole-record PulseAudio sidecar,
// manifest clock sync, recording-timeline trims, AAC mux
// ---------------------------------------------------------------------------
//
// Correctness contract: with `--audio` the *native recording client* is
// launched with game audio enabled and the whole live recording is
// captured — exactly the audio a real player at the recording
// body/eye receives, at recording wall-clock timing. Two backends
// produce the same whole-record sidecar role: the Horizon control
// API (`audio record start/stop`, float WAV `recording-audio.wav`,
// requires a compatible/custom client build whose `hello` reply
// advertises the `audio` feature and whose output stream is live)
// and the legacy ffmpeg PulseAudio monitor capture (raw s16le
// `recording-audio.raw`). Export never captures audio and never
// tempo-warps it: it only trims the whole-record sidecar at the
// recording-timeline interval each segment's kept video frames
// represent, pads an exact-duration tail only when the capture ends
// slightly short, concatenates, and muxes AAC. The old frame-stepped
// export capture + `atempo` path is removed (it coupled positional
// audio to CPU render-step wall time, not recording time).

/** Audio capture is strictly opt-in: default runs never spawn audio ffmpeg. */
export const DEFAULT_AUDIO_ENABLED = false;
/** Default AAC bitrate for the muxed MP4 audio track. */
export const DEFAULT_AUDIO_BITRATE = "160k";
/** Raw PulseAudio PCM capture format (s16le has no header to corrupt on kill). */
export const DEFAULT_AUDIO_SAMPLE_RATE = 44100;
export const DEFAULT_AUDIO_CHANNELS = 2;
export const AUDIO_SAMPLE_RATE = DEFAULT_AUDIO_SAMPLE_RATE;
export const AUDIO_CHANNELS = DEFAULT_AUDIO_CHANNELS;
/** Fallback PulseAudio monitor source when `pactl get-default-source` is unavailable. */
export const DEFAULT_AUDIO_SOURCE_FALLBACK = "devin_output.monitor";
export const FALLBACK_AUDIO_SOURCE = DEFAULT_AUDIO_SOURCE_FALLBACK;
/** Whole-record live-audio sidecar filename in `--out-dir` (never in the cleaned `audio/` export dir). */
export const RECORDING_AUDIO_FILENAME = "recording-audio.raw";
export const RECORDING_AUDIO_SIDECAR_FILENAME = RECORDING_AUDIO_FILENAME;
/** Whole-record control-API sidecar filename (float WAV) in `--out-dir`. */
export const RECORDING_AUDIO_CONTROL_FILENAME = "recording-audio.wav";
export const RECORDING_CONTROL_AUDIO_FILENAME = RECORDING_AUDIO_CONTROL_FILENAME;
/**
 * Header size of the upstream control WAV when no chunk-walked
 * header size is available (the upstream writer emits the canonical
 * 44-byte header). Export peak/shortfall analysis chunk-walks the
 * real file instead of assuming this; only pure trim math without a
 * known `data_bytes` falls back to it.
 */
export const UPSTREAM_WAV_HEADER_BYTES = 44;
/**
 * Honest capture-mode label for metadata/summaries: audio recorded
 * live from the recording player/client exactly as received. There is
 * no export-stepped capture and no tempo adjustment in this mode.
 */
export const LIVE_RECORDING_AUDIO_CAPTURE_MODE = "live_recording_player_audio";
export const AUDIO_CAPTURE_MODE_LIVE_RECORDING = LIVE_RECORDING_AUDIO_CAPTURE_MODE;
/**
 * Capture-mode label for control-API captures (the upstream client's
 * `audio record` float WAV). Distinct from the legacy Pulse mode so
 * manifests/summaries can tell the sidecar formats apart; byte-count
 * math differs (4 bytes per float sample, WAV header excluded).
 */
export const CONTROL_RECORDING_AUDIO_CAPTURE_MODE = "horizon_control_audio_api";
export const HORIZON_CONTROL_AUDIO_CAPTURE_MODE = CONTROL_RECORDING_AUDIO_CAPTURE_MODE;
export const AUDIO_CAPTURE_MODE_CONTROL = CONTROL_RECORDING_AUDIO_CAPTURE_MODE;
/** Audio capture backend selector (`--audio-capture`). */
export type AudioCaptureBackend = "auto" | "control" | "pulse";
export type AudioCaptureBackendMode = AudioCaptureBackend;
/** Resolved backend after `auto` selection against `hello` features. */
export type ResolvedAudioCaptureBackend = Exclude<AudioCaptureBackend, "auto">;
export const DEFAULT_AUDIO_CAPTURE_BACKEND: AudioCaptureBackend = "auto";
export const AUDIO_CAPTURE_BACKENDS: readonly AudioCaptureBackend[] = ["auto", "control", "pulse"];

/** Validate/normalize `--audio-capture`: `auto|control|pulse`. */
export function validateAudioCaptureBackend(value: string | undefined | null): AudioCaptureBackend {
  if (value === undefined || value === null || String(value).trim() === "") return DEFAULT_AUDIO_CAPTURE_BACKEND;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "auto" || normalized === "control" || normalized === "pulse") return normalized;
  throw new UsageError(`--audio-capture must be one of auto, control, pulse, got ${reprValue(value)}`);
}

export const parseAudioCaptureBackend = validateAudioCaptureBackend;
export const normalizeAudioCaptureBackend = validateAudioCaptureBackend;

/** The requested backend from any caller args shape (default `auto`). */
export function audioCaptureBackendOf(args: {
  audioCapture?: string;
  audioCaptureBackend?: string;
  audio_capture?: string;
  audio_capture_backend?: string;
}): AudioCaptureBackend {
  return validateAudioCaptureBackend(
    args.audioCaptureBackend ?? args.audioCapture ?? args.audio_capture_backend ?? args.audio_capture,
  );
}

export const audioCaptureOf = audioCaptureBackendOf;

/** True for the control-API capture mode (float WAV sidecar). */
export function isControlAudioCaptureMode(captureMode: string | null | undefined): boolean {
  return captureMode === CONTROL_RECORDING_AUDIO_CAPTURE_MODE;
}

/** True for the legacy Pulse capture mode (raw s16le sidecar). */
export function isPulseAudioCaptureMode(captureMode: string | null | undefined): boolean {
  return captureMode === LIVE_RECORDING_AUDIO_CAPTURE_MODE;
}

/** Backend that produced a persisted capture mode (`pulse` for legacy/unknown). */
export function audioBackendForCaptureMode(captureMode: string | null | undefined): ResolvedAudioCaptureBackend {
  return isControlAudioCaptureMode(captureMode) ? "control" : "pulse";
}

/** Sidecar filename for a resolved backend. */
export function recordingAudioFilenameForBackend(backend: ResolvedAudioCaptureBackend | AudioCaptureBackend): string {
  return backend === "control" ? RECORDING_AUDIO_CONTROL_FILENAME : RECORDING_AUDIO_FILENAME;
}

/**
 * Bytes per sample for a capture mode: legacy Pulse raw is s16le
 * (2 bytes/sample); control WAV is 32-bit float (4 bytes/sample).
 * WAV header bytes are never audio and are excluded by callers via
 * `data_bytes`/chunk parsing, not by this factor.
 */
export function audioBytesPerSampleForCaptureMode(captureMode: string | null | undefined): number {
  return isControlAudioCaptureMode(captureMode) ? 4 : 2;
}

export const bytesPerSampleForCaptureMode = audioBytesPerSampleForCaptureMode;
/**
 * Clock-sync method: recording-zero estimated by intersecting the
 * per-sample zero intervals implied by bracketed
 * `studio record status` replies (plus the record-start bracket and
 * capture-start lower bound when present). This is control-plane
 * synchronization — expect residual uncertainty in tens of ms under
 * CPU load, not sample-accurate hardware timestamps (see
 * {@link RecordingAudioClockSync}).
 */
export const RECORDING_CLOCK_SYNC_METHOD = "studio_record_status_interval_intersection";
export const AUDIO_CLOCK_SYNC_METHOD = RECORDING_CLOCK_SYNC_METHOD;
/**
 * Legacy clock-sync method (median of roundtrip midpoints). Persisted
 * metadata carrying it stays loadable so `--skip-record`/export can
 * recompute the improved interval estimate from the stored raw
 * samples instead of trusting the older stored offset (see
 * {@link recomputeRecordingAudioClockSync}).
 */
export const LEGACY_RECORDING_CLOCK_SYNC_METHOD = "studio_record_status_midpoint_median";
/** Default sample count for clock-sync polling (intersection tightens with more samples; still negligible delay). */
export const DEFAULT_RECORDING_CLOCK_SYNC_SAMPLE_COUNT = 5;
/** Default tolerance (ms) rescuing a near-miss empty interval intersection (integer-ms/elapsed-clock rounding). */
export const DEFAULT_RECORDING_CLOCK_SYNC_TOLERANCE_MS = 2;
/** Authoritative elapsed-time source for segment/clock-sync math. */
export const RECORDING_ELAPSED_SOURCE = "studio_record_status";
/** Validate/normalize a PulseAudio source name (no whitespace). */
export function validateAudioSource(value: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new UsageError(`--audio-source must be a nonempty PulseAudio source name, got ${reprValue(value)}`);
  }
  const source = value.trim();
  if (/\s/.test(source)) {
    throw new UsageError(`--audio-source must be a PulseAudio source name without whitespace, got ${reprValue(value)}`);
  }
  return source;
}

/**
 * Validate/normalize an AAC bitrate: `160k`, `160kbps`, `160`, or a number
 * (kbps) all normalize to `<kbps>k`. Sane range is 8..512 kbps.
 */
export function validateAudioBitrate(value: string | number): string {
  let kbps: number;
  if (typeof value === "number") {
    kbps = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    const match = /^(\d+)(?:kbps|k)?$/i.exec(value.trim());
    if (!match) {
      throw new UsageError(`--audio-bitrate must be an integer kbps value such as 160k, got ${reprValue(value)}`);
    }
    kbps = Number(match[1]);
  } else {
    throw new UsageError(`--audio-bitrate must be an integer kbps value such as 160k, got ${reprValue(value)}`);
  }
  if (!Number.isInteger(kbps) || kbps < 8 || kbps > 512) {
    throw new UsageError(`--audio-bitrate must be an integer in 8..512 kbps, got ${reprValue(value)}`);
  }
  return `${kbps}k`;
}

export const normalizeAudioBitrate = validateAudioBitrate;
export const parseAudioBitrate = validateAudioBitrate;

export function audioEnabledOf(args: {
  audio?: boolean;
  audioEnabled?: boolean;
  enableAudio?: boolean;
}): boolean {
  return (args.audioEnabled ?? args.audio ?? args.enableAudio ?? DEFAULT_AUDIO_ENABLED) === true;
}

export function audioBitrateOf(args: { audioBitrate?: string | number }): string {
  return validateAudioBitrate(args.audioBitrate ?? DEFAULT_AUDIO_BITRATE);
}

export function audioSourceOf(args: { audioSource?: string }): string | undefined {
  return args.audioSource === undefined ? undefined : validateAudioSource(args.audioSource);
}

/**
 * Early validation for the opt-in audio options. Live recording audio
 * is captured from the *native* recording client, so a fresh browser
 * recording is rejected clearly; `--skip-record` (which reuses a
 * native recording's sidecar) and `--record-only` (which only records)
 * are both fine, and the export camera mode is irrelevant because
 * export only trims the sidecar on the recording timeline — it never
 * captures game audio. `exportCamera`/`recordOnly` are accepted for
 * call-site compatibility and intentionally not restricted.
 */
export function validateAudioExportOptions(input: {
  audio?: boolean;
  audioEnabled?: boolean;
  enableAudio?: boolean;
  audioSource?: string;
  audioBitrate?: string | number;
  audioCapture?: string;
  audioCaptureBackend?: string;
  audio_capture?: string;
  audio_capture_backend?: string;
  exportCamera?: ExportCameraMode | string;
  recordOnly?: boolean;
  recorder?: RecorderMode | string;
  skipRecord?: boolean;
}): {
  enabled: boolean;
  source?: string;
  bitrate: string;
  captureBackend: AudioCaptureBackend;
  audioCapture: AudioCaptureBackend;
  audioCaptureBackend: AudioCaptureBackend;
  backend: AudioCaptureBackend;
} {
  const enabled = audioEnabledOf(input);
  const captureRaw = input.audioCaptureBackend ?? input.audioCapture ?? input.audio_capture_backend ?? input.audio_capture;
  if (!enabled) {
    if (input.audioSource !== undefined && String(input.audioSource).trim() !== "") {
      throw new UsageError("--audio-source requires --audio");
    }
    if (captureRaw !== undefined && String(captureRaw).trim() !== "") {
      // Invalid values still fail with the backend message first.
      validateAudioCaptureBackend(captureRaw);
      throw new UsageError("--audio-capture requires --audio");
    }
    return {
      enabled: false,
      source: undefined,
      bitrate: DEFAULT_AUDIO_BITRATE,
      captureBackend: DEFAULT_AUDIO_CAPTURE_BACKEND,
      audioCapture: DEFAULT_AUDIO_CAPTURE_BACKEND,
      audioCaptureBackend: DEFAULT_AUDIO_CAPTURE_BACKEND,
      backend: DEFAULT_AUDIO_CAPTURE_BACKEND,
    };
  }
  const captureBackend = validateAudioCaptureBackend(captureRaw);
  if (!input.skipRecord && input.recorder !== undefined) {
    const recorder = parseRecorderMode(typeof input.recorder === "string" ? input.recorder : undefined);
    if (recorder !== "native") {
      throw new UsageError(
        "--audio requires --recorder native: live player audio is captured from the native recording client " +
          "(browser recording is unsupported); re-run with --recorder native --audio",
      );
    }
  }
  return {
    enabled: true,
    source: input.audioSource === undefined ? undefined : validateAudioSource(input.audioSource),
    bitrate: validateAudioBitrate(input.audioBitrate ?? DEFAULT_AUDIO_BITRATE),
    captureBackend,
    audioCapture: captureBackend,
    audioCaptureBackend: captureBackend,
    backend: captureBackend,
  };
}

export const validateAudioOptions = validateAudioExportOptions;

export interface PulseServerResolveOptions {
  pulseServer?: string;
  env?: Record<string, string | undefined>;
  baseEnv?: Record<string, string | undefined>;
  homeDir?: string;
  configDir?: string;
  pulseConfigDir?: string;
  xdgConfigHome?: string;
  xdgRuntimeDir?: string;
  readdirFn?: (dir: string) => string[];
  readlinkFn?: (linkPath: string) => string;
  existsFn?: (candidate: string) => boolean;
}

/**
 * Resolve the PulseAudio server socket. An explicit `PULSE_SERVER` wins.
 * Otherwise look for `<config>/pulse/*-runtime` symlinks (the runtime
 * socket dir, e.g. `~/.config/pulse/<hash>-runtime -> /tmp/pulse-XXXX`,
 * whose socket is `<target>/native`), preferring the first (sorted,
 * deterministic) candidate whose `native` socket exists, then fall back
 * to `$XDG_RUNTIME_DIR/pulse/native`. The caller's *original* env/HOME
 * must be used here: the native-client launch overrides
 * `XDG_CONFIG_HOME` with an isolated scratch dir, which must not hide
 * the real PulseAudio config.
 */
export function resolvePulseServer(
  options: PulseServerResolveOptions = {},
): string | undefined {
  const env = options.env ?? options.baseEnv ?? process.env;
  const explicit = (options.pulseServer ?? env["PULSE_SERVER"] ?? "").trim();
  if (explicit !== "") return explicit;
  const existsFn = options.existsFn ?? ((candidate: string) => existsSync(candidate));
  const readdirFn =
    options.readdirFn ??
    ((dir: string): string[] =>
      (readdirSync(dir) as Array<string | { name: string }>).map((entry) =>
        typeof entry === "string" ? entry : entry.name,
      ));
  const readlinkFn = options.readlinkFn ?? ((linkPath: string) => readlinkSync(linkPath, "utf-8"));
  const homeDir = options.homeDir ?? env["HOME"];
  const configHome =
    options.xdgConfigHome ?? env["XDG_CONFIG_HOME"] ?? (homeDir ? path.join(homeDir, ".config") : undefined);
  const pulseDir =
    options.pulseConfigDir ?? options.configDir ?? (configHome ? path.join(configHome, "pulse") : undefined);
  if (pulseDir) {
    let entries: string[] = [];
    try {
      entries = [...readdirFn(pulseDir)].sort();
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.endsWith("-runtime")) continue;
      let target: string;
      try {
        target = readlinkFn(path.join(pulseDir, entry)).trim();
      } catch {
        continue;
      }
      if (target === "") continue;
      if (!path.isAbsolute(target)) target = path.resolve(pulseDir, target);
      const nativePath = path.basename(target) === "native" ? target : path.join(target, "native");
      if (existsFn(nativePath)) return nativePath;
    }
  }
  const runtimeDir = options.xdgRuntimeDir ?? env["XDG_RUNTIME_DIR"];
  if (runtimeDir) {
    const candidate = path.join(runtimeDir, "pulse", "native");
    if (existsFn(candidate)) return candidate;
  }
  return undefined;
}

export const resolvePulseServerFromEnv = resolvePulseServer;
export const findPulseServer = resolvePulseServer;

/** Parse `pactl get-default-source` output, falling back when unusable. */
export function audioSourceFromPactlOutput(
  output: string | null | undefined,
  fallback: string = DEFAULT_AUDIO_SOURCE_FALLBACK,
): string {
  const fallbackSource = validateAudioSource(fallback);
  if (output === undefined || output === null) return fallbackSource;
  const firstLine = output.split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine === "" || /\s/.test(firstLine)) return fallbackSource;
  return firstLine;
}

/**
 * Resolve the audio source: an explicit source wins, otherwise
 * `pactl get-default-source`, otherwise {@link DEFAULT_AUDIO_SOURCE_FALLBACK}.
 * A missing/failed `pactl` is not fatal here — starting the capture with
 * the fallback source is (and fails clearly) when the source is wrong.
 */
export async function resolveAudioSource(
  input:
    | string
    | {
        source?: string;
        explicitSource?: string;
        audioSource?: string;
        runner?: CommandRunnerFn;
        commandRunner?: CommandRunnerFn;
        fallback?: string;
      } = {},
): Promise<string> {
  const fallback = typeof input === "object" && input !== null ? (input.fallback ?? DEFAULT_AUDIO_SOURCE_FALLBACK) : DEFAULT_AUDIO_SOURCE_FALLBACK;
  if (typeof input === "string") return validateAudioSource(input);
  const explicit = input.audioSource ?? input.source ?? input.explicitSource;
  if (explicit !== undefined && explicit.trim() !== "") return validateAudioSource(explicit);
  const runner = input.runner ?? input.commandRunner;
  if (runner) {
    try {
      const result = await runner(["pactl", "get-default-source"], { timeoutMs: 5000 });
      if (result.code === 0) return audioSourceFromPactlOutput(result.stdout, fallback);
    } catch {
      // fall through to the documented fallback source
    }
  }
  return validateAudioSource(fallback);
}

export const detectAudioSource = resolveAudioSource;

/** Compact filter number formatting (6 decimal places, trailing zeros trimmed). */
export function formatFilterNumber(value: number): string {
  if (!Number.isFinite(value)) throw new UsageError(`audio filter value must be finite, got ${reprValue(value)}`);
  const text = value.toFixed(6).replace(/0+$/, "").replace(/\.$/, "").replace(/^-0$/, "0");
  return text === "" ? "0" : text;
}

/**
 * One raw clock-sync measurement: a `studio record status` reply's
 * authoritative `elapsed_ms` bracketed by local wall-clock reads
 * immediately before sending and after receiving the reply.
 * `wall_before_ms`/`wall_after_ms` are epoch ms (`Date.now`-style).
 */
export interface RecordingClockSyncSampleInput {
  elapsed_ms: number;
  wall_before_ms: number;
  wall_after_ms: number;
}

/** A clock-sync sample enriched with its midpoint zero estimate. */
export interface RecordingClockSyncSample extends RecordingClockSyncSampleInput {
  wall_midpoint_ms: number;
  roundtrip_ms: number;
  /** Per-sample recording-zero estimate: midpoint − elapsed (kept for audit; not the final estimate). */
  estimated_zero_wall_ms: number;
  /** Per-sample recording-zero interval low: `wall_before_ms − elapsed_ms`. */
  zero_interval_low_ms: number;
  /** Per-sample recording-zero interval high: `wall_after_ms − elapsed_ms`. */
  zero_interval_high_ms: number;
}

/**
 * Wall-clock bracket around the actual `studio record start` command
 * in the native recorder. Recording-zero (elapsed 0) occurs while that
 * command is being processed, so this is an elapsed=0 interval
 * constraint `[wall_before_ms, wall_after_ms]` on recording-zero.
 */
export interface RecordingStartBracket {
  wall_before_ms: number;
  wall_after_ms: number;
}

/** Input shape for {@link RecordingStartBracket} (snake_case or camelCase fields). */
export interface RecordingStartBracketInput {
  wall_before_ms?: number;
  wall_after_ms?: number;
  wallBeforeMs?: number;
  wallAfterMs?: number;
}

/**
 * Manifest `recording_audio.clock_sync`: everything needed to map a
 * recording-timeline instant (`elapsed_ms`, authoritative from
 * `studio_record_status`) to a position in the whole-record capture.
 *
 * Semantics (exact): for recording elapsed `E` ms, the matching
 * wall-clock instant is approximately `recording_zero_wall_ms + E`,
 * so its capture-relative time is
 * `(recording_zero_wall_ms + E − capture_started_at_ms) / 1000` s =
 * `(capture_offset_ms + E) / 1000` s, where
 * `capture_offset_ms = recording_zero_wall_ms − capture_started_at_ms`.
 * `capture_started_at_ms` is the origin of the PCM timeline in
 * the sidecar: for the legacy Pulse backend, the Pulse input
 * stream's wallclock initial PTS as reported by ffmpeg's input
 * header (`Duration: ..., start: <epoch seconds>`, parsed to epoch
 * ms — see {@link parseFfmpegPulseStreamStartMs}); for the control
 * backend, the capture's `started_unix_ms` returned by
 * `audio record start`. It is *not* any process spawn time
 * (retained separately as diagnostic `process_spawned_at_ms` where
 * present): ffmpeg initializes the Pulse input a little after
 * spawn, so spawn-time alignment would be systematically late by
 * that startup latency. Using `started_unix_ms` removes that
 * ffmpeg startup latency from the origin, but control-plane
 * command/index synchronization is still not sample-accurate: the
 * residual alignment error (command timing plus the clock-sync
 * estimate below) is small but not sample-accurate.
 * `recording_zero_wall_ms` is estimated by interval intersection:
 * each sample implies recording-zero lies in
 * `[wall_before_ms − elapsed_ms, wall_after_ms − elapsed_ms]` (the
 * reply's elapsed value is generated somewhere inside its roundtrip),
 * the `studio record start` bracket (when recorded) is an elapsed=0
 * interval `[wall_before_ms, wall_after_ms]`, and when a live capture
 * exists `capture_started_at_ms` is a lower bound (record start is
 * only issued after the capture stream start is known, so recording
 * necessarily started at or after it). The estimate is the midpoint
 * of the intersection of those intervals and
 * `offset_uncertainty_ms` its half-width, when consistent (a
 * near-miss empty intersection within tolerance is rescued; otherwise
 * a median-of-midpoints fallback clamped to the bracket/lower bound
 * is used and `interval_consistent` is false). This is
 * control-plane synchronization with residual uncertainty in tens of
 * ms under CPU load, not sample-accurate hardware timestamps — do
 * not claim sample-accurate (or sub-ms/few-ms) sync.
 */
export interface RecordingAudioClockSync {
  capture_mode: string;
  method: string;
  authoritative_elapsed_source: string;
  capture_started_at_ms: number;
  capture_stopped_at_ms: number;
  recording_zero_wall_ms: number;
  capture_offset_ms: number;
  offset_uncertainty_ms: number;
  samples: RecordingClockSyncSample[];
  /**
   * Wall-clock bracket around `studio record start` (elapsed=0
   * interval constraint), or null/absent on recordings made before
   * bracket capture. Present on new recordings.
   */
  record_start_bracket?: RecordingStartBracket | null;
  /**
   * Final recording-zero interval used for the estimate
   * (intersection when consistent; estimate ± uncertainty envelope
   * on the inconsistent fallback). Absent on legacy metadata.
   */
  zero_interval_low_ms?: number;
  zero_interval_high_ms?: number;
  /** Whether the interval intersection was consistent (see above). Absent on legacy metadata. */
  interval_consistent?: boolean;
}

/**
 * Manifest `recording_audio` metadata: the whole-record live-audio
 * sidecar captured during native recording. `raw_path` is the
 * absolute record-time location; `file` is its basename for
 * relocation (see {@link resolveRecordingAudioSidecarPath}).
 * `bytes` is always the actual sidecar file byte count (including
 * the WAV header for control captures) so exact-size relocation
 * validation keeps working; control captures additionally record
 * `data_bytes` (audio data only, header excluded) and the upstream
 * capture counters when known. All new fields are optional so
 * legacy Pulse manifests remain valid.
 */
export interface RecordingAudioMetadata {
  capture_mode: string;
  source: string;
  sample_rate: number;
  channels: number;
  file: string;
  raw_path: string;
  /** Actual sidecar file size in bytes (WAV header included for control captures). */
  bytes: number;
  /** Audio-data bytes excluding any WAV header (control captures). */
  data_bytes?: number;
  /** Alias-compatible `bytes_written` from the control capture, when known. */
  bytes_written?: number;
  frames_written?: number;
  frames_pushed?: number;
  started_stream_frame?: number | null;
  ended_stream_frame?: number | null;
  started_tick?: number | null;
  duration_seconds?: number;
  /** Resolved backend that produced this sidecar (`control` or `pulse`). */
  audio_backend?: string;
  /** Upstream live output device when known (control captures). */
  output_device?: string;
  /** Upstream output sample format when known (control captures). */
  sample_format?: string;
  /**
   * Capture timeline origin used by clock sync: epoch ms of the
   * Pulse input stream-start (legacy) or the control capture's
   * `started_unix_ms` (control), never a process spawn time.
   */
  capture_started_at_ms: number;
  capture_stopped_at_ms: number;
  /**
   * Diagnostic only (present on recordings made after the
   * stream-start correction): epoch ms when the ffmpeg capture
   * process was spawned, before Pulse input initialization. Never
   * used for alignment; absent on older recordings and control
   * captures.
   */
  process_spawned_at_ms?: number;
  clock_sync: RecordingAudioClockSync;
}

function normalizeClockSyncSample(
  raw: RecordingClockSyncSampleInput | Record<string, unknown>,
  index: number,
): RecordingClockSyncSample {
  const record = raw as Record<string, unknown>;
  const elapsed = Number(record["elapsed_ms"] ?? record["elapsedMs"]);
  const before = Number(record["wall_before_ms"] ?? record["wallBeforeMs"] ?? record["beforeMs"]);
  const after = Number(record["wall_after_ms"] ?? record["wallAfterMs"] ?? record["afterMs"]);
  if (!Number.isFinite(elapsed) || elapsed < 0) {
    throw new HarnessError(`recording clock-sync sample ${index}: elapsed_ms must be a nonnegative finite number, got ${reprValue(record["elapsed_ms"] ?? record["elapsedMs"])}`);
  }
  if (!Number.isFinite(before) || !Number.isFinite(after) || after < before) {
    throw new HarnessError(`recording clock-sync sample ${index}: wall-clock bracket must be finite with after >= before, got before=${reprValue(record["wall_before_ms"])} after=${reprValue(record["wall_after_ms"])}`);
  }
  const midpoint = (before + after) / 2;
  const elapsedMs = Math.round(elapsed);
  return {
    elapsed_ms: elapsedMs,
    wall_before_ms: before,
    wall_after_ms: after,
    wall_midpoint_ms: midpoint,
    roundtrip_ms: after - before,
    estimated_zero_wall_ms: midpoint - elapsed,
    zero_interval_low_ms: before - elapsedMs,
    zero_interval_high_ms: after - elapsedMs,
  };
}

function normalizeRecordStartBracket(
  raw: RecordingStartBracketInput | RecordingStartBracket | null | undefined,
  label = "recording clock-sync record-start bracket",
): RecordingStartBracket | null {
  if (raw === undefined || raw === null) return null;
  const record = raw as unknown as Record<string, unknown>;
  const before = Number(record["wall_before_ms"] ?? record["wallBeforeMs"] ?? record["beforeMs"]);
  const after = Number(record["wall_after_ms"] ?? record["wallAfterMs"] ?? record["afterMs"]);
  if (!Number.isFinite(before) || !Number.isFinite(after) || after < before) {
    throw new HarnessError(`${label} must be a finite wall-clock bracket with after >= before, got before=${reprValue(record["wall_before_ms"] ?? record["wallBeforeMs"])} after=${reprValue(record["wall_after_ms"] ?? record["wallAfterMs"])}`);
  }
  return { wall_before_ms: before, wall_after_ms: after };
}

/** Options for {@link estimateRecordingZeroWallMs}. */
export interface EstimateRecordingZeroOptions {
  /**
   * Lower bound on recording-zero wall time (epoch ms). When a live
   * capture exists this is `capture_started_at_ms`: `studio record
   * start` is only issued after the capture stream start is known,
   * so recording necessarily started at or after it. The final
   * estimate is never below a valid lower bound.
   */
  lowerBoundWallMs?: number;
  /** Alias for {@link EstimateRecordingZeroOptions.lowerBoundWallMs}. */
  captureStartedAtMs?: number;
  capture_started_at_ms?: number;
  /** Alias for {@link EstimateRecordingZeroOptions.lowerBoundWallMs}. */
  lower_bound_wall_ms?: number;
  /** Elapsed=0 interval constraint from bracketing `studio record start`. */
  recordStartBracket?: RecordingStartBracketInput | RecordingStartBracket | null;
  record_start_bracket?: RecordingStartBracketInput | RecordingStartBracket | null;
  /**
   * Tolerance (ms) for integer-ms rounding/control noise: a
   * near-miss empty intersection (gap ≤ 2×tolerance) is rescued at
   * the gap midpoint with uncertainty at least the tolerance instead
   * of falling back. Defaults to
   * {@link DEFAULT_RECORDING_CLOCK_SYNC_TOLERANCE_MS}.
   */
  toleranceMs?: number;
  tolerance_ms?: number;
}

/** Result of {@link estimateRecordingZeroWallMs}. */
export interface RecordingZeroEstimate {
  recording_zero_wall_ms: number;
  offset_uncertainty_ms: number;
  samples: RecordingClockSyncSample[];
  /** Low end of the final recording-zero interval (see {@link RecordingAudioClockSync}). */
  zero_interval_low_ms: number;
  /** High end of the final recording-zero interval. */
  zero_interval_high_ms: number;
  /** Whether the interval intersection was consistent (incl. tolerance rescue). */
  interval_consistent: boolean;
  /** Normalized record-start bracket used as a constraint, or null when absent. */
  record_start_bracket: RecordingStartBracket | null;
}

/**
 * Estimate recording-zero wall time by intersecting per-sample zero
 * intervals `[wall_before_ms − elapsed_ms, wall_after_ms − elapsed_ms]`
 * (median-of-midpoints alone can land outside every interval and even
 * before a known capture start under load). The record-start bracket
 * and capture-start lower bound, when provided, are additional
 * constraints. The estimate is the intersection midpoint and the
 * uncertainty its half-width when consistent; a near-miss empty
 * intersection within tolerance is rescued at the gap midpoint.
 * Otherwise the legacy median-of-midpoints fallback is clamped into
 * the bracket (when present) and never below the lower bound, with
 * uncertainty covering the inconsistency gap — inconsistent input
 * never silently yields a physically impossible (pre-capture) zero
 * when a valid lower bound is provided.
 */
export function estimateRecordingZeroWallMs(
  samples: readonly RecordingClockSyncSampleInput[],
  opts: EstimateRecordingZeroOptions = {},
): RecordingZeroEstimate {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new HarnessError(
      "recording clock sync needs at least one studio record status sample with elapsed_ms; " +
        "live recording audio cannot be aligned without the authoritative recording clock",
    );
  }
  const toleranceRaw = Number(opts.toleranceMs ?? opts.tolerance_ms ?? DEFAULT_RECORDING_CLOCK_SYNC_TOLERANCE_MS);
  if (!Number.isFinite(toleranceRaw) || toleranceRaw < 0) {
    throw new HarnessError(`recording clock-sync tolerance must be a nonnegative finite number of ms, got ${reprValue(opts.toleranceMs ?? opts.tolerance_ms)}`);
  }
  const toleranceMs = toleranceRaw;
  const lowerRaw = opts.lowerBoundWallMs ?? opts.captureStartedAtMs ?? opts.capture_started_at_ms ?? opts.lower_bound_wall_ms;
  const lowerBoundWallMs = lowerRaw === undefined || lowerRaw === null ? null : Number(lowerRaw);
  if (lowerBoundWallMs !== null && !Number.isFinite(lowerBoundWallMs)) {
    throw new HarnessError(`recording clock-sync lower bound must be a finite epoch ms number, got ${reprValue(lowerRaw)}`);
  }
  const bracket = normalizeRecordStartBracket(opts.recordStartBracket ?? opts.record_start_bracket ?? null);
  const enriched = samples.map((sample, index) => normalizeClockSyncSample(sample, index));
  let lo = Math.max(...enriched.map((sample) => sample.zero_interval_low_ms));
  let hi = Math.min(...enriched.map((sample) => sample.zero_interval_high_ms));
  if (bracket) {
    lo = Math.max(lo, bracket.wall_before_ms);
    hi = Math.min(hi, bracket.wall_after_ms);
  }
  if (lowerBoundWallMs !== null) lo = Math.max(lo, lowerBoundWallMs);
  if (lo <= hi) {
    return {
      recording_zero_wall_ms: Math.round((lo + hi) / 2),
      offset_uncertainty_ms: Math.round((hi - lo) / 2),
      samples: enriched,
      zero_interval_low_ms: lo,
      zero_interval_high_ms: hi,
      interval_consistent: true,
      record_start_bracket: bracket,
    };
  }
  const gap = lo - hi;
  if (gap <= 2 * toleranceMs) {
    const midpoint = (lo + hi) / 2;
    // Clamp the rescued midpoint into the physical constraints too
    // (the gap may be exactly the lower-bound/bracket edge).
    let estimate = midpoint;
    if (bracket) estimate = Math.min(Math.max(estimate, bracket.wall_before_ms), bracket.wall_after_ms);
    if (lowerBoundWallMs !== null) estimate = Math.max(estimate, lowerBoundWallMs);
    const uncertainty = gap / 2 + toleranceMs + Math.abs(estimate - midpoint);
    return {
      recording_zero_wall_ms: Math.round(estimate),
      offset_uncertainty_ms: Math.round(uncertainty),
      samples: enriched,
      zero_interval_low_ms: estimate - uncertainty,
      zero_interval_high_ms: estimate + uncertainty,
      interval_consistent: true,
      record_start_bracket: bracket,
    };
  }
  // Inconsistent beyond tolerance: legacy median fallback, clamped to
  // the physical constraints so it can never be pre-capture when a
  // lower bound is known.
  const zeros = enriched.map((sample) => sample.estimated_zero_wall_ms).sort((a, b) => a - b);
  const mid = Math.floor(zeros.length / 2);
  let estimate = zeros.length % 2 === 1 ? (zeros[mid] as number) : ((zeros[mid - 1] as number) + (zeros[mid] as number)) / 2;
  if (bracket) estimate = Math.min(Math.max(estimate, bracket.wall_before_ms), bracket.wall_after_ms);
  if (lowerBoundWallMs !== null) estimate = Math.max(estimate, lowerBoundWallMs);
  const worstHalfRoundtrip = Math.max(...enriched.map((sample) => sample.roundtrip_ms / 2));
  const uncertainty = Math.max(worstHalfRoundtrip, gap / 2);
  return {
    recording_zero_wall_ms: Math.round(estimate),
    offset_uncertainty_ms: Math.round(uncertainty),
    samples: enriched,
    zero_interval_low_ms: estimate - uncertainty,
    zero_interval_high_ms: estimate + uncertainty,
    interval_consistent: false,
    record_start_bracket: bracket,
  };
}

export const estimateRecordingZero = estimateRecordingZeroWallMs;

/** Build persisted clock-sync metadata from capture wall times + status samples. */
export function buildRecordingAudioClockSync(input: {
  captureStartedAtMs: number;
  captureStoppedAtMs: number;
  samples: readonly RecordingClockSyncSampleInput[];
  captureMode?: string;
  /** Elapsed=0 bracket around `studio record start` (stored in metadata when present). */
  recordStartBracket?: RecordingStartBracketInput | RecordingStartBracket | null;
  record_start_bracket?: RecordingStartBracketInput | RecordingStartBracket | null;
}): RecordingAudioClockSync {
  const started = Number(input.captureStartedAtMs);
  const stopped = Number(input.captureStoppedAtMs);
  if (!Number.isFinite(started) || !Number.isFinite(stopped) || stopped < started) {
    throw new HarnessError(`recording audio capture wall-clock window must be finite with stop >= start, got start=${reprValue(input.captureStartedAtMs)} stop=${reprValue(input.captureStoppedAtMs)}`);
  }
  // The capture start (parsed Pulse stream-start, or the control
  // capture's `started_unix_ms`) is a hard lower bound: record
  // start is only issued after the capture origin is known, so
  // recording-zero cannot precede it.
  const estimate = estimateRecordingZeroWallMs(input.samples, {
    lowerBoundWallMs: Math.round(started),
    recordStartBracket: input.recordStartBracket ?? input.record_start_bracket ?? null,
  });
  return {
    capture_mode: input.captureMode ?? LIVE_RECORDING_AUDIO_CAPTURE_MODE,
    method: RECORDING_CLOCK_SYNC_METHOD,
    authoritative_elapsed_source: RECORDING_ELAPSED_SOURCE,
    capture_started_at_ms: Math.round(started),
    capture_stopped_at_ms: Math.round(stopped),
    recording_zero_wall_ms: estimate.recording_zero_wall_ms,
    capture_offset_ms: estimate.recording_zero_wall_ms - Math.round(started),
    offset_uncertainty_ms: estimate.offset_uncertainty_ms,
    samples: estimate.samples,
    record_start_bracket: estimate.record_start_bracket,
    zero_interval_low_ms: estimate.zero_interval_low_ms,
    zero_interval_high_ms: estimate.zero_interval_high_ms,
    interval_consistent: estimate.interval_consistent,
  };
}

export const buildClockSync = buildRecordingAudioClockSync;

/**
 * Recompute a stored clock sync with the interval-intersection
 * estimator from its raw samples (+ record-start bracket and
 * capture-start lower bound when present), upgrading legacy
 * median-of-midpoints metadata instead of trusting its stored
 * `capture_offset_ms`. Idempotent for already-current metadata.
 * Metadata without usable samples/capture times is returned
 * unchanged (there is nothing raw to recompute from).
 */
export function recomputeRecordingAudioClockSync(sync: RecordingAudioClockSync): RecordingAudioClockSync {
  const raw = sync as unknown as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return sync;
  const samplesRaw = raw["samples"];
  const started = Number(raw["capture_started_at_ms"]);
  const stopped = Number(raw["capture_stopped_at_ms"]);
  if (!Array.isArray(samplesRaw) || samplesRaw.length === 0) return sync;
  if (!Number.isFinite(started) || !Number.isFinite(stopped) || stopped < started) return sync;
  try {
    return buildRecordingAudioClockSync({
      captureStartedAtMs: started,
      captureStoppedAtMs: stopped,
      samples: samplesRaw as RecordingClockSyncSampleInput[],
      captureMode: typeof raw["capture_mode"] === "string" ? raw["capture_mode"] : undefined,
      recordStartBracket: (raw["record_start_bracket"] ?? null) as RecordingStartBracket | null,
    });
  } catch {
    return sync;
  }
}

export const refreshRecordingAudioClockSync = recomputeRecordingAudioClockSync;
export const recomputeClockSync = recomputeRecordingAudioClockSync;

/** Recompute whole recording-audio metadata's clock sync (see {@link recomputeRecordingAudioClockSync}). */
export function recomputeRecordingAudioMetadata(meta: RecordingAudioMetadata): RecordingAudioMetadata {
  if (!meta || !(meta as unknown as Record<string, unknown>)["clock_sync"]) return meta;
  return { ...meta, clock_sync: recomputeRecordingAudioClockSync(meta.clock_sync) };
}

export const refreshRecordingAudioMetadata = recomputeRecordingAudioMetadata;

/**
 * Sample `studio record status` `count` times (default
 * {@link DEFAULT_RECORDING_CLOCK_SYNC_SAMPLE_COUNT}), bracketing each
 * reply with wall-clock reads so {@link estimateRecordingZeroWallMs}
 * can intersect the per-sample zero intervals. Replies without a
 * usable `elapsed_ms` (and non-interrupt errors) are skipped; the
 * caller decides whether zero samples is fatal (for `--audio` it
 * is). `InterruptError` always propagates.
 */
export async function sampleRecordingClockSync(
  control: ControlClientLike,
  opts: { count?: number; nowFn?: () => number; signal?: AbortSignal } = {},
): Promise<RecordingClockSyncSampleInput[]> {
  const count = Math.max(1, Math.trunc(opts.count ?? DEFAULT_RECORDING_CLOCK_SYNC_SAMPLE_COUNT) || 1);
  const nowFn = opts.nowFn ?? Date.now;
  const samples: RecordingClockSyncSampleInput[] = [];
  for (let attempt = 0; attempt < count; attempt += 1) {
    const before = nowFn();
    try {
      const answer = await control.control("studio record status", 15, opts.signal);
      const after = nowFn();
      const elapsed = extractRecordingElapsedMs(answer);
      if (elapsed !== null) samples.push({ elapsed_ms: elapsed, wall_before_ms: before, wall_after_ms: after });
    } catch (error) {
      if (error instanceof InterruptError) throw error;
      // A failed poll only loses one sample; remaining polls may succeed.
    }
  }
  return samples;
}

export const sampleClockSync = sampleRecordingClockSync;

/** Validate persisted clock-sync metadata (shape + internal consistency). */
export function validateRecordingAudioClockSync(value: unknown, label = "recording_audio.clock_sync"): RecordingAudioClockSync {
  if (!isPlainObject(value)) throw new Error(`${label} must be an object`);
  const sync = value as unknown as RecordingAudioClockSync;
  if (sync.capture_mode !== LIVE_RECORDING_AUDIO_CAPTURE_MODE && sync.capture_mode !== CONTROL_RECORDING_AUDIO_CAPTURE_MODE) {
    throw new Error(
      `${label} 'capture_mode' must be ${reprValue(LIVE_RECORDING_AUDIO_CAPTURE_MODE)} (live recording player audio) ` +
        `or ${reprValue(CONTROL_RECORDING_AUDIO_CAPTURE_MODE)} (Horizon control audio API), got ${reprValue(sync.capture_mode)}`,
    );
  }
  // Legacy median-of-midpoints metadata stays loadable: export
  // recomputes it from the raw samples (see
  // recomputeRecordingAudioClockSync) rather than trusting its
  // stored offset, so old sidecars benefit from the improved
  // estimator without a re-record.
  if (sync.method !== RECORDING_CLOCK_SYNC_METHOD && sync.method !== LEGACY_RECORDING_CLOCK_SYNC_METHOD) {
    throw new Error(
      `${label} 'method' must be ${reprValue(RECORDING_CLOCK_SYNC_METHOD)} (or legacy ${reprValue(LEGACY_RECORDING_CLOCK_SYNC_METHOD)} for recompute on export), got ${reprValue(sync.method)}`,
    );
  }
  if (sync.authoritative_elapsed_source !== RECORDING_ELAPSED_SOURCE) {
    throw new Error(
      `${label} 'authoritative_elapsed_source' must be ${reprValue(RECORDING_ELAPSED_SOURCE)}, got ${reprValue(sync.authoritative_elapsed_source)}`,
    );
  }
  for (const key of ["capture_started_at_ms", "capture_stopped_at_ms", "recording_zero_wall_ms", "capture_offset_ms", "offset_uncertainty_ms"] as const) {
    if (!isFiniteNumber(sync[key])) throw new Error(`${label} '${key}' must be a finite number, got ${reprValue(sync[key])}`);
  }
  if (Number(sync.capture_stopped_at_ms) < Number(sync.capture_started_at_ms)) {
    throw new Error(`${label} 'capture_stopped_at_ms' must be >= 'capture_started_at_ms'`);
  }
  const expectedOffset = Number(sync.recording_zero_wall_ms) - Number(sync.capture_started_at_ms);
  if (Math.abs(Number(sync.capture_offset_ms) - expectedOffset) > 1) {
    throw new Error(
      `${label} 'capture_offset_ms' must equal recording_zero_wall_ms - capture_started_at_ms (${expectedOffset}), got ${sync.capture_offset_ms}`,
    );
  }
  if (!Array.isArray(sync.samples) || sync.samples.length === 0) {
    throw new Error(`${label} 'samples' must be a non-empty list`);
  }
  sync.samples = sync.samples.map((sample, index) => normalizeClockSyncSample(sample as RecordingClockSyncSampleInput, index));
  if (sync.record_start_bracket !== undefined && sync.record_start_bracket !== null) {
    try {
      sync.record_start_bracket = normalizeRecordStartBracket(sync.record_start_bracket, `${label} 'record_start_bracket'`);
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
  }
  for (const key of ["zero_interval_low_ms", "zero_interval_high_ms"] as const) {
    if (sync[key] !== undefined && !isFiniteNumber(sync[key])) {
      throw new Error(`${label} '${key}' must be a finite number when present, got ${reprValue(sync[key])}`);
    }
  }
  if (
    sync.zero_interval_low_ms !== undefined &&
    sync.zero_interval_high_ms !== undefined &&
    Number(sync.zero_interval_low_ms) > Number(sync.zero_interval_high_ms)
  ) {
    throw new Error(
      `${label} 'zero_interval_low_ms' must be <= 'zero_interval_high_ms', got ${sync.zero_interval_low_ms} > ${sync.zero_interval_high_ms}`,
    );
  }
  if (sync.interval_consistent !== undefined && typeof sync.interval_consistent !== "boolean") {
    throw new Error(`${label} 'interval_consistent' must be a boolean when present, got ${reprValue(sync.interval_consistent)}`);
  }
  return sync;
}

/** Validate persisted whole-record audio metadata. */
export function validateRecordingAudioMetadata(value: unknown, label = "recording_audio"): RecordingAudioMetadata {
  if (!isPlainObject(value)) throw new Error(`${label} must be an object`);
  const meta = value as unknown as RecordingAudioMetadata;
  if (meta.capture_mode !== LIVE_RECORDING_AUDIO_CAPTURE_MODE && meta.capture_mode !== CONTROL_RECORDING_AUDIO_CAPTURE_MODE) {
    throw new Error(
      `${label} 'capture_mode' must be ${reprValue(LIVE_RECORDING_AUDIO_CAPTURE_MODE)} (live recording player audio) ` +
        `or ${reprValue(CONTROL_RECORDING_AUDIO_CAPTURE_MODE)} (Horizon control audio API), got ${reprValue(meta.capture_mode)}`,
    );
  }
  meta.source = validateAudioSource(meta.source);
  const format = validateAudioFormat(Number(meta.sample_rate), Number(meta.channels));
  meta.sample_rate = format.sampleRate;
  meta.channels = format.channels;
  if (!isFiniteNumber(meta.bytes) || Number(meta.bytes) <= 0) {
    throw new Error(`${label} 'bytes' must be a positive number, got ${reprValue(meta.bytes)}`);
  }
  // Optional control-capture fields: validated when present, absent
  // on legacy Pulse manifests (and tolerated there either way).
  const nonnegativeInt = (field: string, fieldValue: unknown): void => {
    if (fieldValue !== undefined && (!isFiniteNumber(fieldValue) || !Number.isInteger(Number(fieldValue)) || Number(fieldValue) < 0)) {
      throw new Error(`${label} '${field}' must be a nonnegative integer when present, got ${reprValue(fieldValue)}`);
    }
  };
  const nullableNonnegativeInt = (field: string, fieldValue: unknown): void => {
    if (fieldValue !== undefined && fieldValue !== null) nonnegativeInt(field, fieldValue);
  };
  nonnegativeInt("data_bytes", meta.data_bytes);
  nonnegativeInt("bytes_written", meta.bytes_written);
  nonnegativeInt("frames_written", meta.frames_written);
  nonnegativeInt("frames_pushed", meta.frames_pushed);
  nullableNonnegativeInt("started_stream_frame", meta.started_stream_frame);
  nullableNonnegativeInt("ended_stream_frame", meta.ended_stream_frame);
  nullableNonnegativeInt("started_tick", meta.started_tick);
  if (meta.data_bytes !== undefined && Number(meta.data_bytes) > Number(meta.bytes)) {
    throw new Error(`${label} 'data_bytes' must be <= 'bytes' (audio data excludes the WAV header), got ${meta.data_bytes} > ${meta.bytes}`);
  }
  if (
    typeof meta.started_stream_frame === "number" &&
    typeof meta.ended_stream_frame === "number" &&
    Number(meta.ended_stream_frame) < Number(meta.started_stream_frame)
  ) {
    throw new Error(`${label} 'ended_stream_frame' must be >= 'started_stream_frame' when both are present`);
  }
  // Control-API counter invariants (only for control manifests;
  // legacy pulse manifests carry none of these fields). Each check
  // applies only when every field it relates is present.
  if (isControlAudioCaptureMode(meta.capture_mode)) {
    if (
      meta.started_stream_frame !== undefined &&
      meta.started_stream_frame !== null &&
      meta.ended_stream_frame !== undefined &&
      meta.ended_stream_frame !== null &&
      meta.frames_written !== undefined
    ) {
      const span = Number(meta.ended_stream_frame) - Number(meta.started_stream_frame);
      if (span !== Number(meta.frames_written)) {
        throw new Error(
          `${label} 'ended_stream_frame' - 'started_stream_frame' (${span}) must equal 'frames_written' (${meta.frames_written}) for control audio API captures`,
        );
      }
    }
    if (meta.data_bytes !== undefined && meta.frames_written !== undefined) {
      const expectedDataBytes = Number(meta.frames_written) * Number(meta.channels) * 4;
      if (Number(meta.data_bytes) !== expectedDataBytes) {
        throw new Error(
          `${label} 'data_bytes' (${meta.data_bytes}) must equal 'frames_written' * channels * 4 (${expectedDataBytes}) for control audio API captures`,
        );
      }
    }
    if (meta.bytes_written !== undefined && meta.data_bytes !== undefined && Number(meta.bytes_written) !== Number(meta.data_bytes)) {
      throw new Error(
        `${label} 'bytes_written' (${meta.bytes_written}) must equal 'data_bytes' (${meta.data_bytes}) for control audio API captures`,
      );
    }
  }
  if (meta.duration_seconds !== undefined && (!isFiniteNumber(meta.duration_seconds) || Number(meta.duration_seconds) < 0)) {
    throw new Error(`${label} 'duration_seconds' must be a nonnegative finite number when present, got ${reprValue(meta.duration_seconds)}`);
  }
  if (meta.audio_backend !== undefined && meta.audio_backend !== "control" && meta.audio_backend !== "pulse") {
    throw new Error(`${label} 'audio_backend' must be 'control' or 'pulse' when present, got ${reprValue(meta.audio_backend)}`);
  }
  if (
    meta.audio_backend !== undefined &&
    meta.audio_backend !== audioBackendForCaptureMode(meta.capture_mode)
  ) {
    throw new Error(
      `${label} 'audio_backend' ${reprValue(meta.audio_backend)} is inconsistent with capture_mode ${reprValue(meta.capture_mode)}`,
    );
  }
  for (const field of ["output_device", "sample_format"] as const) {
    const fieldValue = meta[field];
    if (fieldValue !== undefined && (typeof fieldValue !== "string" || fieldValue.trim() === "")) {
      throw new Error(`${label} '${field}' must be a nonempty string when present, got ${reprValue(fieldValue)}`);
    }
  }
  if (!isFiniteNumber(meta.capture_started_at_ms) || !isFiniteNumber(meta.capture_stopped_at_ms)) {
    throw new Error(`${label} capture start/stop wall times must be finite numbers`);
  }
  if (meta.process_spawned_at_ms !== undefined && !isFiniteNumber(meta.process_spawned_at_ms)) {
    throw new Error(`${label} 'process_spawned_at_ms' must be a finite number when present, got ${reprValue(meta.process_spawned_at_ms)}`);
  }
  meta.clock_sync = validateRecordingAudioClockSync(meta.clock_sync, `${label}.clock_sync`);
  if (meta.clock_sync.capture_mode !== meta.capture_mode) {
    throw new Error(
      `${label}.clock_sync 'capture_mode' must match the metadata capture_mode ${reprValue(meta.capture_mode)}, got ${reprValue(meta.clock_sync.capture_mode)}`,
    );
  }
  const fallbackFile = isControlAudioCaptureMode(meta.capture_mode) ? RECORDING_AUDIO_CONTROL_FILENAME : RECORDING_AUDIO_FILENAME;
  const file = typeof meta.file === "string" && meta.file.trim() !== "" ? path.basename(meta.file) : fallbackFile;
  meta.file = file;
  if (typeof meta.raw_path !== "string" || meta.raw_path.trim() === "") meta.raw_path = file;
  return meta;
}

export const validateRecordingAudio = validateRecordingAudioMetadata;

/** The manifest's live recording-audio metadata, if present and valid-shaped. */
export function recordingAudioMetadataOf(manifest: RecordingManifest | null | undefined): RecordingAudioMetadata | null {
  return manifest?.recording_audio ?? null;
}

/** Candidate sidecar locations, best first (see {@link resolveRecordingAudioSidecarPath}). */
export function recordingAudioSidecarCandidates(input: {
  outDir?: string;
  manifestPath?: string;
  mcprPath?: string;
  manifest?: RecordingManifest | null;
  recordingAudio?: RecordingAudioMetadata | null;
}): string[] {
  const meta = input.recordingAudio ?? recordingAudioMetadataOf(input.manifest);
  const fallbackBase = isControlAudioCaptureMode(meta?.capture_mode) ? RECORDING_AUDIO_CONTROL_FILENAME : RECORDING_AUDIO_FILENAME;
  const base = path.basename(meta?.file && meta.file.trim() !== "" ? meta.file : fallbackBase) || fallbackBase;
  const candidates: string[] = [];
  const push = (candidate: string | undefined): void => {
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
  };
  if (input.manifestPath) push(path.join(path.dirname(path.resolve(input.manifestPath)), base));
  if (input.outDir) push(path.join(path.resolve(input.outDir), base));
  if (meta?.raw_path && path.isAbsolute(meta.raw_path)) push(path.resolve(meta.raw_path));
  if (input.mcprPath) push(path.join(path.dirname(path.resolve(input.mcprPath)), base));
  return candidates;
}

/**
 * Locate the whole-record sidecar for a manifest: alongside the
 * manifest first (relocated recordings stay together), then in
 * `--out-dir`, then at the record-time absolute path, then alongside
 * the `.mcpr`. Returns null when no candidate exists.
 */
export function resolveRecordingAudioSidecarPath(input: {
  outDir?: string;
  manifestPath?: string;
  mcprPath?: string;
  manifest?: RecordingManifest | null;
  recordingAudio?: RecordingAudioMetadata | null;
}): string | null {
  for (const candidate of recordingAudioSidecarCandidates(input)) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Require a matching live-audio sidecar for export: manifest metadata
 * must be present and the sidecar file must exist with exactly the
 * recorded byte count. Every failure names the remedy — re-record
 * with `--audio` — because export cannot recover live player audio
 * from a `.mcpr` alone (the removed export-stepped capture coupled
 * audio to render-step wall time and is not a fallback). Returned
 * metadata has its clock sync recomputed from the stored raw
 * samples/bracket (see {@link recomputeRecordingAudioClockSync}), so
 * `--skip-record`/export of a sidecar recorded with the older
 * midpoint estimator benefits from the interval estimate instead of
 * trusting the stored `capture_offset_ms`.
 */
export async function assertRecordingAudioSidecarForExport(input: {
  outDir?: string;
  manifestPath?: string;
  mcprPath?: string;
  manifest: RecordingManifest;
}): Promise<{ metadata: RecordingAudioMetadata; sidecarPath: string; bytes: number }> {
  const meta = recordingAudioMetadataOf(input.manifest);
  const manifestWhere = input.manifestPath ? ` at ${input.manifestPath}` : "";
  if (!meta) {
    throw new HarnessError(
      `--audio was requested but the recording manifest${manifestWhere} has no live recording-audio metadata ` +
        `('recording_audio'): this recording was made without --audio (or before live recording audio existed). ` +
        `Re-record with --audio --recorder native to capture ${RECORDING_AUDIO_FILENAME} (pulse) or ${RECORDING_AUDIO_CONTROL_FILENAME} (control), then export`,
    );
  }
  const validated = recomputeRecordingAudioMetadata(validateRecordingAudioMetadata(structuredClone(meta)));
  const sidecarPath = resolveRecordingAudioSidecarPath({ ...input, recordingAudio: validated });
  if (!sidecarPath) {
    const searched = recordingAudioSidecarCandidates({ ...input, recordingAudio: validated }).join(", ");
    throw new HarnessError(
      `--audio was requested but the live recording-audio sidecar ${validated.file} was not found (searched: ${searched}). ` +
        `Re-record with --audio --recorder native, or place the matching ${validated.file} next to the manifest / in --out-dir`,
    );
  }
  let actualBytes = 0;
  try {
    actualBytes = (await stat(sidecarPath)).size;
  } catch {
    actualBytes = 0;
  }
  if (actualBytes <= 0 || actualBytes !== Number(validated.bytes)) {
    throw new HarnessError(
      `live recording-audio sidecar at ${sidecarPath} does not match the manifest metadata ` +
        `(expected ${validated.bytes} bytes, found ${actualBytes}): re-record with --audio --recorder native ` +
        `to capture a matching ${validated.file}`,
    );
  }
  return { metadata: validated, sidecarPath, bytes: actualBytes };
}

export const assertLiveRecordingAudioSidecar = assertRecordingAudioSidecarForExport;

/**
 * Recording-timeline trim for one exported segment: the interval of
 * the whole-record live capture that the segment's kept video frames
 * represent. No tempo field exists — the trim length is exactly the
 * kept-frame duration by construction.
 */
export interface LiveRecordingAudioTrim {
  capture_mode: string;
  /** Manifest segment start (recording elapsed ms). */
  segmentStartMs: number;
  segment_start_ms: number;
  /** Editorial trim frames discarded before the kept frames. */
  trimStartFrames: number;
  trim_start_frames: number;
  /** Recording elapsed ms of the first kept frame. */
  keptStartRecordingMs: number;
  kept_start_recording_ms: number;
  recordingStartMs: number;
  recording_start_ms: number;
  /** Recording elapsed ms just past the last kept frame. */
  recordingEndMs: number;
  recording_end_ms: number;
  /** Capture-relative trim window (seconds into the sidecar). */
  trimStartSec: number;
  trim_start_sec: number;
  trimEndSec: number;
  trim_end_sec: number;
  /** Exact kept-video duration: `framesFound / fps`. */
  targetDurationSec: number;
  target_duration_sec: number;
  videoDurationSec: number;
  video_duration_sec: number;
  capturedDurationSec: number;
  captured_duration_sec: number;
  /** Capture-relative time of recording elapsed 0 (s). */
  captureOffsetMs: number;
  capture_offset_ms: number;
  /** Whole-capture duration (s) when the byte count is known, else null. */
  availableDurationSec: number | null;
  available_duration_sec: number | null;
  /** Seconds past the capture end that must be silence-padded (0 when covered). */
  shortfallSec: number;
  shortfall_sec: number;
  paddedSec: number;
  padded_sec: number;
  framesFound: number;
  frames_found: number;
  fps: number;
  sampleRate: number;
  channels: number;
  /** Bytes per sample in the sidecar (2 for s16le pulse, 4 for float WAV control). */
  bytesPerSample: number;
  bytes_per_sample: number;
  /** Audio-data bytes used for availability math (WAV header excluded), when known. */
  dataBytes: number | null;
  data_bytes: number | null;
}

export interface LiveRecordingAudioTrimInput {
  /** Manifest segment start (recording elapsed ms). */
  segmentStartMs?: number;
  startMs?: number;
  segment_start_ms?: number;
  /** Editorial head trim in ms; converted to frames when `trimStartFrames` is absent. */
  trimStartMs?: number;
  trim_start_ms?: number;
  /** Editorial head trim as a frame count (wins over `trimStartMs`). */
  trimStartFrames?: number;
  trim_start_frames?: number;
  /** Kept frames in the exported segment (exact target duration source). */
  framesFound?: number;
  frames_found?: number;
  keptFrames?: number;
  fps: number;
  /** Persisted clock sync (from `recording_audio.clock_sync`). */
  clockSync?: RecordingAudioClockSync | null;
  /** Whole `recording_audio` metadata; supplies clock sync + format. */
  recordingAudio?: RecordingAudioMetadata | null;
  /** Direct offset override: capture-relative ms of recording elapsed 0. */
  captureOffsetMs?: number;
  capture_offset_ms?: number;
  captureStartedAtMs?: number;
  recordingZeroWallMs?: number;
  /**
   * Whole-sidecar *file* byte count, for availability/shortfall
   * accounting. For control WAVs this includes the header: pass
   * `dataBytes` (or metadata carrying it) for header-excluded math;
   * otherwise the upstream 44-byte header is subtracted.
   */
  captureBytes?: number | null;
  bytes?: number | null;
  /** Audio-data bytes excluding any WAV header; wins over `captureBytes`. */
  dataBytes?: number | null;
  data_bytes?: number | null;
  /** Capture mode override (`horizon_control_audio_api` selects float-WAV math). */
  captureMode?: string;
  capture_mode?: string;
  /** Explicit bytes-per-sample override (2 = s16le, 4 = float32). */
  bytesPerSample?: number;
  bytes_per_sample?: number;
  sampleRate?: number;
  channels?: number;
}

/**
 * Compute one segment's trim of the whole-record live capture.
 *
 * The kept frames represent recording elapsed
 * `[segmentStartMs + trimStartFrames*1000/fps, + framesFound*1000/fps)`:
 * the export warmup head is export-only and never shifts production
 * audio, while `trim_start_ms` (via its frame count,
 * `ceil(trim_start_ms*fps/1000)`) does — exactly the frames discarded
 * before proof/copy/encode. Mapping through the clock sync
 * (`capture_offset_ms`) gives the capture-relative window. The target
 * duration is exactly `framesFound / fps`; when the sidecar ends
 * before the window the shortfall is reported here and silence-padded
 * (with a warning) by the processing filter instead of tempo-warping.
 * A window starting before the capture is a hard failure.
 */
export function computeLiveRecordingAudioTrim(input: LiveRecordingAudioTrimInput): LiveRecordingAudioTrim {
  const fps = Number(input.fps);
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new HarnessError(`live recording audio trim fps must be a positive finite number, got ${reprValue(input.fps)}`);
  }
  const segmentStartMsRaw = input.segmentStartMs ?? input.startMs ?? input.segment_start_ms;
  if (segmentStartMsRaw === undefined || !Number.isFinite(Number(segmentStartMsRaw))) {
    throw new HarnessError(`live recording audio trim segment start must be a finite number, got ${reprValue(segmentStartMsRaw)}`);
  }
  const segmentStartMs = Number(segmentStartMsRaw);
  const framesRaw = input.framesFound ?? input.frames_found ?? input.keptFrames;
  if (framesRaw === undefined || !Number.isInteger(Number(framesRaw)) || Number(framesRaw) < 1) {
    throw new HarnessError(`live recording audio trim framesFound must be a positive integer, got ${reprValue(framesRaw)}`);
  }
  const framesFound = Number(framesRaw);
  let trimStartFrames = input.trimStartFrames ?? input.trim_start_frames;
  if (trimStartFrames === undefined) {
    const trimMs = input.trimStartMs ?? input.trim_start_ms ?? 0;
    trimStartFrames = trimStartFrameCount(Number(trimMs), fps);
  }
  if (!Number.isInteger(Number(trimStartFrames)) || Number(trimStartFrames) < 0) {
    throw new HarnessError(`live recording audio trim trimStartFrames must be a nonnegative integer, got ${reprValue(trimStartFrames)}`);
  }
  trimStartFrames = Number(trimStartFrames);
  const meta = input.recordingAudio ?? null;
  const sync = input.clockSync ?? meta?.clock_sync ?? null;
  let captureOffsetMs: number;
  if (input.captureOffsetMs !== undefined || input.capture_offset_ms !== undefined) {
    captureOffsetMs = Number(input.captureOffsetMs ?? input.capture_offset_ms);
  } else if (sync) {
    // Recompute from raw samples so a legacy midpoint-era sync (or
    // one passed directly, bypassing export validation) is trimmed
    // with the interval estimate, not a stale stored offset.
    captureOffsetMs = Number(recomputeRecordingAudioClockSync(sync).capture_offset_ms);
  } else if (input.captureStartedAtMs !== undefined && input.recordingZeroWallMs !== undefined) {
    captureOffsetMs = Number(input.recordingZeroWallMs) - Number(input.captureStartedAtMs);
  } else {
    throw new HarnessError(
      "live recording audio trim needs clock-sync metadata (recording_audio.clock_sync) mapping recording elapsed ms to capture time",
    );
  }
  if (!Number.isFinite(captureOffsetMs)) {
    throw new HarnessError(`live recording audio trim capture offset must be finite, got ${reprValue(captureOffsetMs)}`);
  }
  const sampleRate = input.sampleRate ?? meta?.sample_rate ?? DEFAULT_AUDIO_SAMPLE_RATE;
  const channels = input.channels ?? meta?.channels ?? DEFAULT_AUDIO_CHANNELS;
  validateAudioFormat(sampleRate, channels);
  const keptStartRecordingMs = segmentStartMs + (trimStartFrames * 1000) / fps;
  const targetDurationSec = framesFound / fps;
  const recordingEndMs = keptStartRecordingMs + targetDurationSec * 1000;
  let trimStartSec = (captureOffsetMs + keptStartRecordingMs) / 1000;
  if (trimStartSec < -1e-9) {
    throw new HarnessError(
      `live recording audio trim for segment starting at recording ${segmentStartMs}ms begins at capture time ${trimStartSec}s, ` +
        `before the whole-record capture started (capture offset ${captureOffsetMs}ms): the sidecar does not cover this segment`,
    );
  }
  trimStartSec = Math.max(0, trimStartSec);
  const trimEndSec = trimStartSec + targetDurationSec;
  const captureMode = input.captureMode ?? input.capture_mode ?? sync?.capture_mode ?? meta?.capture_mode ?? LIVE_RECORDING_AUDIO_CAPTURE_MODE;
  const bytesPerSampleRaw = input.bytesPerSample ?? input.bytes_per_sample ?? audioBytesPerSampleForCaptureMode(captureMode);
  if (bytesPerSampleRaw !== 2 && bytesPerSampleRaw !== 4) {
    throw new HarnessError(`live recording audio trim bytes per sample must be 2 (s16le) or 4 (float32), got ${reprValue(bytesPerSampleRaw)}`);
  }
  const bytesPerSample = bytesPerSampleRaw;
  // Availability math always uses audio-data bytes. An explicit
  // `dataBytes` (or metadata `data_bytes`) wins; a whole-file byte
  // count for a control WAV has its 44-byte upstream header excluded
  // (callers that chunk-walked the real header pass `dataBytes`).
  const explicitDataBytes = input.dataBytes ?? input.data_bytes ?? meta?.data_bytes ?? null;
  const captureBytes = input.captureBytes ?? input.bytes ?? meta?.bytes ?? null;
  let dataBytes: number | null = null;
  if (explicitDataBytes !== null && explicitDataBytes !== undefined) {
    if (!Number.isFinite(Number(explicitDataBytes)) || Number(explicitDataBytes) < 0) {
      throw new HarnessError(`live recording audio trim capture data byte count must be nonnegative, got ${reprValue(explicitDataBytes)}`);
    }
    dataBytes = Number(explicitDataBytes);
  } else if (captureBytes !== null && captureBytes !== undefined) {
    if (!Number.isFinite(Number(captureBytes)) || Number(captureBytes) < 0) {
      throw new HarnessError(`live recording audio trim capture byte count must be nonnegative, got ${reprValue(captureBytes)}`);
    }
    dataBytes = isControlAudioCaptureMode(captureMode) ? Math.max(0, Number(captureBytes) - UPSTREAM_WAV_HEADER_BYTES) : Number(captureBytes);
  }
  let availableDurationSec: number | null = null;
  let shortfallSec = 0;
  if (dataBytes !== null) {
    const frameBytes = bytesPerSample * channels;
    // Frame positions = data bytes / bytes-per-position; duration = positions / sampleRate.
    availableDurationSec = Math.floor(dataBytes / frameBytes) / sampleRate;
    shortfallSec = Math.max(0, trimEndSec - availableDurationSec);
    if (shortfallSec < 1e-9) shortfallSec = 0;
  }
  return {
    capture_mode: captureMode,
    segmentStartMs,
    segment_start_ms: segmentStartMs,
    trimStartFrames,
    trim_start_frames: trimStartFrames,
    keptStartRecordingMs,
    kept_start_recording_ms: keptStartRecordingMs,
    recordingStartMs: keptStartRecordingMs,
    recording_start_ms: keptStartRecordingMs,
    recordingEndMs,
    recording_end_ms: recordingEndMs,
    trimStartSec,
    trim_start_sec: trimStartSec,
    trimEndSec,
    trim_end_sec: trimEndSec,
    targetDurationSec,
    target_duration_sec: targetDurationSec,
    videoDurationSec: targetDurationSec,
    video_duration_sec: targetDurationSec,
    capturedDurationSec: targetDurationSec,
    captured_duration_sec: targetDurationSec,
    captureOffsetMs,
    capture_offset_ms: captureOffsetMs,
    availableDurationSec,
    available_duration_sec: availableDurationSec,
    shortfallSec,
    shortfall_sec: shortfallSec,
    paddedSec: shortfallSec,
    padded_sec: shortfallSec,
    framesFound,
    frames_found: framesFound,
    fps,
    sampleRate,
    channels,
    bytesPerSample,
    bytes_per_sample: bytesPerSample,
    dataBytes,
    data_bytes: dataBytes,
  };
}

export const computeLiveAudioTrim = computeLiveRecordingAudioTrim;
export const buildLiveRecordingAudioTrim = computeLiveRecordingAudioTrim;
export const liveRecordingAudioTrimForSegment = computeLiveRecordingAudioTrim;

function validateAudioFormat(sampleRate: number, channels: number): { sampleRate: number; channels: number } {
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
    throw new UsageError(`audio sample rate must be an integer in 8000..192000, got ${reprValue(sampleRate)}`);
  }
  if (!Number.isInteger(channels) || channels < 1 || channels > 8) {
    throw new UsageError(`audio channels must be an integer in 1..8, got ${reprValue(channels)}`);
  }
  return { sampleRate, channels };
}

/**
 * ffmpeg PulseAudio raw-PCM capture argv (spawned without a shell).
 *
 * The Pulse *input* options `-wallclock 1 -fragment_size 4096
 * -frame_size 1024` deliberately come before `-i`: with wallclock
 * timestamps ffmpeg reports the Pulse input stream's initial PTS as
 * an epoch time in its input header (`Duration: ..., start:
 * <epoch seconds>`), and the small fragment/frame sizes keep the
 * captured PCM timeline following wall time closely (the Horizon
 * client keeps a continuous cpal playback stream once launched, so
 * the monitor emits continuous PCM, including silence). That parsed
 * stream-start — not the ffmpeg process spawn time, which precedes
 * Pulse input initialization by a variable startup latency — is the
 * capture timeline origin used for alignment (see
 * {@link parseFfmpegPulseStreamStartMs} and {@link PulseAudioCapture}).
 */
export function buildAudioCaptureArgs(input: {
  ffmpegPath: string;
  source: string;
  rawPath: string;
  sampleRate?: number;
  channels?: number;
}): string[] {
  if (!input.ffmpegPath?.trim()) throw new UsageError("--ffmpeg-path must be a nonempty path for audio capture");
  const source = validateAudioSource(input.source);
  if (!input.rawPath?.trim()) throw new UsageError("audio raw capture path must be nonempty");
  const { sampleRate, channels } = validateAudioFormat(
    input.sampleRate ?? DEFAULT_AUDIO_SAMPLE_RATE,
    input.channels ?? DEFAULT_AUDIO_CHANNELS,
  );
  return [
    input.ffmpegPath,
    "-y",
    "-f",
    "pulse",
    "-wallclock",
    "1",
    "-fragment_size",
    "4096",
    "-frame_size",
    "1024",
    "-i",
    source,
    "-f",
    "s16le",
    "-ac",
    String(channels),
    "-ar",
    String(sampleRate),
    input.rawPath,
  ];
}

export const buildPulseAudioCaptureArgs = buildAudioCaptureArgs;
export const ffmpegPulseCaptureArgs = buildAudioCaptureArgs;

type FfmpegStreamStartEvidence =
  | { kind: "ok"; startedAtMs: number; epochSeconds: number }
  | { kind: "malformed"; token: string }
  | { kind: "missing" };

function ffmpegStreamStartEvidence(text: string, opts: { requireTerminator?: boolean } = {}): FfmpegStreamStartEvidence {
  if (typeof text !== "string" || text === "") return { kind: "missing" };
  const terminator = opts.requireTerminator ? "(?=[\\s,])" : "(?=[\\s,]|$)";
  const duration = new RegExp(`Duration:[^\\r\\n]*?\\bstart:\\s*([^\\s,]+)${terminator}`).exec(text);
  if (duration) {
    const token = duration[1] as string;
    const epochSeconds = Number(token);
    if (Number.isFinite(epochSeconds) && epochSeconds > 0) {
      return { kind: "ok", startedAtMs: Math.round(epochSeconds * 1000), epochSeconds };
    }
    return { kind: "malformed", token };
  }
  const generic = new RegExp(`\\bstart:\\s*([0-9]+(?:\\.[0-9]*)?)${terminator}`).exec(text);
  if (generic) {
    const epochSeconds = Number(generic[1]);
    if (Number.isFinite(epochSeconds) && epochSeconds > 0) {
      return { kind: "ok", startedAtMs: Math.round(epochSeconds * 1000), epochSeconds };
    }
  }
  return { kind: "missing" };
}

/**
 * Parse the epoch-ms capture origin from ffmpeg's Pulse input header.
 *
 * With `-wallclock 1` (see {@link buildAudioCaptureArgs}) ffmpeg
 * prints the input stream's initial PTS as an epoch time, e.g.
 * `Duration: N/A, start: 1796825786.353872, bitrate: ...`; this
 * returns `Math.round(start * 1000)`. That parsed stream-start is
 * the origin of the PCM timeline in the raw sidecar — the ffmpeg
 * process spawn precedes Pulse initialization and must not be used
 * for alignment. Returns `null` when the header is absent or its
 * `start:` value is malformed/non-positive; callers for `--audio`
 * must fail clearly in that case rather than fall back to spawn.
 */
export function parseFfmpegPulseStreamStartMs(text: string): number | null {
  const evidence = ffmpegStreamStartEvidence(text);
  return evidence.kind === "ok" ? evidence.startedAtMs : null;
}

export const parsePulseAudioStreamStartMs = parseFfmpegPulseStreamStartMs;
export const parseAudioCaptureStreamStartMs = parseFfmpegPulseStreamStartMs;
export const parseFfmpegStreamStartMs = parseFfmpegPulseStreamStartMs;

/** Default bounded wait for ffmpeg's Pulse input (stream-start) header after spawn. */
export const DEFAULT_PULSE_STREAM_START_TIMEOUT_MS = 5000;

/**
 * Per-segment ffmpeg argv: decode the whole-record sidecar, trim to
 * this segment's kept-frame window on the recording timeline
 * (`atrim`/`asetpts`), silence-pad (`apad` + final `atrim`) to the
 * exact kept-frame duration only when the capture ends short,
 * resample, and write a normalized WAV for concatenation. There is
 * deliberately no tempo adjustment anywhere in this chain —
 * recording-time audio is used as-is.
 *
 * Legacy Pulse sidecars are headerless raw s16le, so they keep the
 * exact historical input overrides (`-f s16le -ar <rate> -ac <n>`
 * before `-i`). Control sidecars are self-describing float WAVs:
 * they are decoded with no input format/rate/channel overrides so
 * ffmpeg reads the rate/channels the file actually carries, then
 * normalized to `pcm_s16le` segment WAVs by the same filter chain.
 * The format is selected by `captureMode`/`format`, else the trim's
 * `capture_mode`, else a `.wav` input suffix.
 */
export function buildAudioSegmentProcessingArgs(input: {
  ffmpegPath: string;
  rawPath: string;
  outPath: string;
  trim: Pick<LiveRecordingAudioTrim, "trimStartSec" | "trimEndSec" | "targetDurationSec"> & { capture_mode?: string };
  sampleRate?: number;
  channels?: number;
  /** Capture mode (`horizon_control_audio_api` selects WAV decoding). */
  captureMode?: string;
  capture_mode?: string;
  /** Input format selector: `wav`/`control` or `raw`/`pulse`/`s16le`. */
  format?: string;
  inputFormat?: string;
}): string[] {
  if (!input.ffmpegPath?.trim()) throw new UsageError("--ffmpeg-path must be a nonempty path for audio processing");
  if (!input.rawPath?.trim()) throw new UsageError("audio raw capture path must be nonempty");
  if (!input.outPath?.trim()) throw new UsageError("audio processed output path must be nonempty");
  const { sampleRate, channels } = validateAudioFormat(
    input.sampleRate ?? DEFAULT_AUDIO_SAMPLE_RATE,
    input.channels ?? DEFAULT_AUDIO_CHANNELS,
  );
  const { trimStartSec, trimEndSec, targetDurationSec } = input.trim;
  if (!Number.isFinite(trimStartSec) || trimStartSec < 0 || !Number.isFinite(trimEndSec) || trimEndSec <= trimStartSec) {
    throw new HarnessError(`audio segment trim window must be positive, got start=${trimStartSec}s end=${trimEndSec}s`);
  }
  if (!Number.isFinite(targetDurationSec) || targetDurationSec <= 0) {
    throw new HarnessError(`audio segment target duration must be positive, got ${targetDurationSec}s`);
  }
  if (Math.abs(trimEndSec - trimStartSec - targetDurationSec) > 0.01) {
    throw new HarnessError(
      `audio segment trim window (${trimEndSec - trimStartSec}s) must equal the exact kept-frame target duration (${targetDurationSec}s)`,
    );
  }
  const filter =
    `atrim=start=${formatFilterNumber(trimStartSec)}:end=${formatFilterNumber(trimEndSec)},` +
    `asetpts=PTS-STARTPTS,apad,atrim=end=${formatFilterNumber(targetDurationSec)},asetpts=PTS-STARTPTS,aresample=${sampleRate}`;
  const formatSelector = String(input.format ?? input.inputFormat ?? "").trim().toLowerCase();
  const modeSelector = input.captureMode ?? input.capture_mode ?? input.trim.capture_mode;
  const isWav =
    formatSelector === "wav" || formatSelector === "control"
      ? true
      : formatSelector === "raw" || formatSelector === "pulse" || formatSelector === "s16le"
        ? false
        : isControlAudioCaptureMode(modeSelector) || /\.wav$/i.test(input.rawPath.trim());
  if (isWav) {
    // Self-describing WAV: no `-f s16le`/`-ar`/`-ac` input overrides.
    return [
      input.ffmpegPath,
      "-y",
      "-i",
      input.rawPath,
      "-af",
      filter,
      "-c:a",
      "pcm_s16le",
      input.outPath,
    ];
  }
  return [
    input.ffmpegPath,
    "-y",
    "-f",
    "s16le",
    "-ar",
    String(sampleRate),
    "-ac",
    String(channels),
    "-i",
    input.rawPath,
    "-af",
    filter,
    "-c:a",
    "pcm_s16le",
    input.outPath,
  ];
}

export const buildAudioTrimArgs = buildAudioSegmentProcessingArgs;

/** Concatenation argv for the per-segment WAVs (filter concat, no shell/list file). */
export function buildAudioConcatArgs(input: {
  ffmpegPath: string;
  inputs: string[];
  outPath: string;
}): string[] {
  if (!input.ffmpegPath?.trim()) throw new UsageError("--ffmpeg-path must be a nonempty path for audio concatenation");
  if (!input.outPath?.trim()) throw new UsageError("audio combined output path must be nonempty");
  const inputs = input.inputs.filter((entry) => typeof entry === "string" && entry.trim() !== "");
  if (inputs.length !== input.inputs.length || inputs.length === 0) {
    throw new UsageError("audio concatenation needs at least one nonempty input path");
  }
  if (inputs.length === 1) {
    return [input.ffmpegPath, "-y", "-i", inputs[0] as string, "-c:a", "pcm_s16le", input.outPath];
  }
  const inputsArgv = inputs.flatMap((entry) => ["-i", entry]);
  const labels = inputs.map((_, index) => `[${index}:a]`).join("");
  const filter = `${labels}concat=n=${inputs.length}:v=0:a=1[aout]`;
  return [
    input.ffmpegPath,
    "-y",
    ...inputsArgv,
    "-filter_complex",
    filter,
    "-map",
    "[aout]",
    "-c:a",
    "pcm_s16le",
    input.outPath,
  ];
}

export interface PcmPeakAnalysis {
  peak: number;
  peak_dbfs: number | null;
  peakDbfs: number | null;
  rms: number;
  samples: number;
}

/** Peak/RMS amplitude of raw s16le PCM (optionally a byte slice of it). */
export function analyzeRawS16lePeak(
  data: Uint8Array,
  opts: { offsetBytes?: number; byteLength?: number; startOffsetBytes?: number; lengthBytes?: number } = {},
): PcmPeakAnalysis {
  let offset = Math.trunc(opts.offsetBytes ?? opts.startOffsetBytes ?? 0);
  if (!Number.isFinite(offset) || offset < 0) offset = 0;
  if (offset % 2 === 1) offset += 1;
  const requestedLength = opts.byteLength ?? opts.lengthBytes;
  const end =
    requestedLength === undefined
      ? data.length
      : Math.min(data.length, offset + Math.max(0, Math.trunc(requestedLength)));
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let peak = 0;
  let sumSquares = 0;
  let samples = 0;
  for (let pos = offset; pos + 1 < end; pos += 2) {
    const value = view.getInt16(pos, true);
    const amplitude = Math.abs(value) / 32768;
    if (amplitude > peak) peak = amplitude;
    sumSquares += amplitude * amplitude;
    samples += 1;
  }
  const rms = samples > 0 ? Math.sqrt(sumSquares / samples) : 0;
  const peakDbfs = peak > 0 ? 20 * Math.log10(peak) : null;
  return { peak, peak_dbfs: peakDbfs, peakDbfs, rms, samples };
}

export const computeRawPcmPeak = analyzeRawS16lePeak;
export const computePcmPeak = analyzeRawS16lePeak;

/** Peak/RMS amplitude of little-endian float32 PCM (optionally a byte slice of it). */
export function analyzeFloat32LePeak(
  data: Uint8Array,
  opts: { offsetBytes?: number; byteLength?: number; startOffsetBytes?: number; lengthBytes?: number } = {},
): PcmPeakAnalysis {
  let offset = Math.trunc(opts.offsetBytes ?? opts.startOffsetBytes ?? 0);
  if (!Number.isFinite(offset) || offset < 0) offset = 0;
  if (offset % 4 !== 0) offset += 4 - (offset % 4);
  const requestedLength = opts.byteLength ?? opts.lengthBytes;
  const end =
    requestedLength === undefined
      ? data.length
      : Math.min(data.length, offset + Math.max(0, Math.trunc(requestedLength)));
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let peak = 0;
  let sumSquares = 0;
  let samples = 0;
  for (let pos = offset; pos + 3 < end; pos += 4) {
    const value = view.getFloat32(pos, true);
    if (!Number.isFinite(value)) continue;
    const amplitude = Math.abs(value);
    if (amplitude > peak) peak = amplitude;
    sumSquares += amplitude * amplitude;
    samples += 1;
  }
  const rms = samples > 0 ? Math.sqrt(sumSquares / samples) : 0;
  const peakDbfs = peak > 0 ? 20 * Math.log10(peak) : null;
  return { peak, peak_dbfs: peakDbfs, peakDbfs, rms, samples };
}

export const analyzeFloat32Peak = analyzeFloat32LePeak;
export const computeFloatPcmPeak = analyzeFloat32LePeak;

/** Parsed RIFF/WAV header + `data` chunk location (chunk-walked, not assumed 44 bytes). */
export interface WavFileInfo {
  formatTag: number;
  audioFormat: number;
  channels: number;
  sampleRate: number;
  sample_rate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  bits_per_sample: number;
  /** Offset of the first audio-data byte. */
  dataOffset: number;
  data_offset: number;
  /** Declared data-chunk bytes, clamped to bytes actually present. */
  dataBytes: number;
  data_bytes: number;
  /** `formatTag === 3` (IEEE float) or `formatTag === 1` (PCM). */
  isFloat: boolean;
  isPcm: boolean;
  /** Bytes per sample for this file (bitsPerSample / 8). */
  bytesPerSample: number;
  bytes_per_sample: number;
  /** Whole frames in the data chunk (dataBytes / blockAlign). */
  frames: number;
}

function wavAscii(data: Uint8Array, offset: number, length: number): string {
  let text = "";
  for (let i = 0; i < length; i += 1) text += String.fromCharCode(data[offset + i] ?? 0);
  return text;
}

/**
 * Deterministic RIFF/WAV chunk-walk parser for the upstream
 * control capture (format 3, 32-bit float) and plain PCM16 WAVs.
 * Walks `fmt `/`data` and skips unknown chunks (odd sizes are
 * pad-byte aligned), so produced files are not assumed to have an
 * exactly 44-byte header. Throws `HarnessError` on malformed input.
 */
export function parseWavHeader(data: Uint8Array): WavFileInfo {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length < 44 || wavAscii(data, 0, 4) !== "RIFF" || wavAscii(data, 8, 4) !== "WAVE") {
    throw new HarnessError("recording audio WAV: missing RIFF/WAVE header");
  }
  let formatTag: number | null = null;
  let channels = 0;
  let sampleRate = 0;
  let byteRate = 0;
  let blockAlign = 0;
  let bitsPerSample = 0;
  let dataOffset: number | null = null;
  let declaredDataBytes: number | null = null;
  let offset = 12;
  while (offset + 8 <= data.length) {
    const chunkId = wavAscii(data, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    if (chunkId === "fmt " && bodyStart + 16 <= data.length && formatTag === null) {
      formatTag = view.getUint16(bodyStart, true);
      channels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      byteRate = view.getUint32(bodyStart + 8, true);
      blockAlign = view.getUint16(bodyStart + 12, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
    } else if (chunkId === "data" && dataOffset === null) {
      dataOffset = bodyStart;
      declaredDataBytes = chunkSize;
      break;
    }
    const advance = 8 + chunkSize + (chunkSize % 2 === 1 ? 1 : 0);
    if (advance <= 0) break;
    offset += advance;
  }
  if (formatTag === null || dataOffset === null || declaredDataBytes === null) {
    throw new HarnessError("recording audio WAV: missing fmt or data chunk");
  }
  validateAudioFormat(sampleRate, channels);
  const bytesPerSample = Math.trunc(bitsPerSample / 8);
  if (bytesPerSample <= 0 || blockAlign <= 0) {
    throw new HarnessError(`recording audio WAV: invalid bits-per-sample/block-align (${bitsPerSample}/${blockAlign})`);
  }
  const presentBytes = Math.max(0, data.length - dataOffset);
  const dataBytes = Math.min(declaredDataBytes, presentBytes);
  return {
    formatTag,
    audioFormat: formatTag,
    channels,
    sampleRate,
    sample_rate: sampleRate,
    byteRate,
    blockAlign,
    bitsPerSample,
    bits_per_sample: bitsPerSample,
    dataOffset,
    data_offset: dataOffset,
    dataBytes,
    data_bytes: dataBytes,
    isFloat: formatTag === 3,
    isPcm: formatTag === 1,
    bytesPerSample,
    bytes_per_sample: bytesPerSample,
    frames: Math.floor(dataBytes / blockAlign),
  };
}

export const parseWavFileHeader = parseWavHeader;
export const parseWavInfo = parseWavHeader;

/**
 * Peak/RMS over one window of a whole-record sidecar, dispatching on
 * capture mode: legacy pulse = raw s16le bytes; control = float WAV
 * data chunk (header excluded, offsets relative to the audio data).
 * `offsetBytes`/`byteLength` are relative to the audio data (the raw
 * file for pulse, the WAV data chunk for control).
 */
export function analyzeRecordingAudioPeak(
  data: Uint8Array,
  opts: {
    captureMode?: string;
    capture_mode?: string;
    format?: string;
    offsetBytes?: number;
    byteLength?: number;
  } = {},
): PcmPeakAnalysis {
  const mode = opts.captureMode ?? opts.capture_mode ?? opts.format;
  const offsetBytes = opts.offsetBytes ?? 0;
  const byteLength = opts.byteLength;
  if (isControlAudioCaptureMode(mode) || mode === "wav" || mode === "control" || mode === "float") {
    const info = parseWavHeader(data);
    if (!info.isFloat) {
      throw new HarnessError(`recording audio WAV: expected float (format 3) control capture, got format ${info.formatTag}`);
    }
    return analyzeFloat32LePeak(data, { offsetBytes: info.dataOffset + offsetBytes, byteLength });
  }
  if (mode === "wav16" || mode === "pcm16") {
    const info = parseWavHeader(data);
    return analyzeRawS16lePeak(data, { offsetBytes: info.dataOffset + offsetBytes, byteLength });
  }
  return analyzeRawS16lePeak(data, { offsetBytes, byteLength });
}

export const analyzeSidecarPeak = analyzeRecordingAudioPeak;

/** Audio-data bytes/offset of a sidecar buffer for a capture mode (WAV header excluded for control). */
export function recordingAudioDataExtent(
  data: Uint8Array,
  captureMode: string | null | undefined,
): { dataBytes: number; data_bytes: number; dataOffset: number; data_offset: number; bytesPerSample: number; bytes_per_sample: number } {
  if (isControlAudioCaptureMode(captureMode)) {
    const info = parseWavHeader(data);
    return {
      dataBytes: info.dataBytes,
      data_bytes: info.dataBytes,
      dataOffset: info.dataOffset,
      data_offset: info.dataOffset,
      bytesPerSample: info.bytesPerSample,
      bytes_per_sample: info.bytesPerSample,
    };
  }
  return { dataBytes: data.length, data_bytes: data.length, dataOffset: 0, data_offset: 0, bytesPerSample: 2, bytes_per_sample: 2 };
}

export interface AudioCaptureStopResult {
  rawPath: string;
  raw_path: string;
  source: string;
  /**
   * Epoch ms of the Pulse input stream's wallclock initial PTS as
   * reported by ffmpeg (`start: <epoch seconds>`), parsed — the
   * PCM timeline origin in the raw capture. Not the process spawn.
   */
  startedAtMs: number;
  started_at_ms: number;
  /** Same parsed stream-start origin as `startedAtMs`. */
  streamStartedAtMs?: number;
  stream_started_at_ms?: number;
  /**
   * Diagnostic only: epoch ms when the ffmpeg capture process was
   * spawned. Retained separately so it is never confused with the
   * parsed stream-start origin above; never used for alignment.
   */
  processSpawnedAtMs?: number;
  process_spawned_at_ms?: number;
  stoppedAtMs: number;
  stopped_at_ms: number;
  /** Actual sidecar file byte count (WAV header included for control captures). */
  bytes: number;
  /** Resolved backend / capture mode for this handle, when known. */
  captureMode?: string;
  capture_mode?: string;
  backend?: string;
  audioBackend?: string;
  audio_backend?: string;
  sampleRate?: number;
  sample_rate?: number;
  channels?: number;
  /** Audio-data bytes excluding any WAV header (control captures). */
  dataBytes?: number;
  data_bytes?: number;
  /** Upstream control capture snapshot (control backend). */
  controlCapture?: HorizonControlAudioCapture | null;
  capture?: HorizonControlAudioCapture | null;
}

export interface AudioCaptureHandle {
  rawPath: string;
  source: string;
  /**
   * Parsed Pulse stream-start origin (epoch ms), not process spawn.
   * For {@link PulseAudioCapture} this is `NaN` until ffmpeg's input
   * header has been parsed; {@link startPulseAudioCapture} waits for
   * the header (bounded) so a resolved handle always carries a
   * finite value here. Custom factories must likewise report the
   * stream-start origin their `stop()` reports.
   */
  /**
   * Capture timeline origin (epoch ms): the parsed Pulse
   * stream-start, or the control capture's `started_unix_ms` for
   * the control backend. Custom factories must report the origin
   * their `stop()` reports.
   */
  startedAtMs: number;
  /** Diagnostic only: ffmpeg process spawn time, when known. */
  processSpawnedAtMs?: number;
  process_spawned_at_ms?: number;
  captureMode?: string;
  capture_mode?: string;
  backend?: string;
  audioBackend?: string;
  sampleRate?: number;
  sample_rate?: number;
  channels?: number;
  controlCapture?: HorizonControlAudioCapture | null;
  capture?: HorizonControlAudioCapture | null;
  stop(): Promise<AudioCaptureStopResult>;
  terminate?: () => Promise<void> | void;
}

export interface AudioCaptureStartOptions {
  ffmpegPath?: string;
  source: string;
  rawPath: string;
  sampleRate?: number;
  channels?: number;
  env?: Record<string, string | undefined>;
  baseEnv?: Record<string, string | undefined>;
  pulseServer?: string;
  nowFn?: () => number;
  spawnFn?: (cmd: string[], opts: { env: Record<string, string> }) => ChildProcess;
  /**
   * Bounded wait (real time, not `nowFn`) for ffmpeg's Pulse input
   * stream-start header after spawn. Reinterpreted from the old
   * fixed startup-grace sleep: {@link startPulseAudioCapture}
   * returns as soon as the header is parsed, and fails clearly when
   * the header is missing/malformed by the deadline instead of
   * falling back to process spawn time. `0` allows only an
   * already/imminently arriving header (one macrotask tick).
   * Defaults to {@link DEFAULT_PULSE_STREAM_START_TIMEOUT_MS}.
   */
  startupGraceMs?: number;
  /** Preferred alias for `startupGraceMs`; wins when both are set. */
  streamStartTimeoutMs?: number;
  stopTimeoutMs?: number;
}

export type AudioCaptureFactory = (
  opts: AudioCaptureStartOptions & { ffmpegPath: string },
) => Promise<AudioCaptureHandle> | AudioCaptureHandle;

/**
 * Small spawn-based PulseAudio recorder wrapper. Raw s16le output has
 * no header, so killing the recorder never corrupts the capture.
 * `stop()` terminates ffmpeg (SIGTERM, then SIGKILL), then fails
 * clearly when the process died early or produced zero bytes — an
 * explicit `--audio` capture is never silently omitted.
 *
 * Timeline origin: `startedAtMs` is the epoch ms parsed from
 * ffmpeg's Pulse input header (`Duration: ..., start: <epoch
 * seconds>` under `-wallclock 1`), i.e. the origin of the PCM
 * timeline in the raw file — *not* the process spawn time, which
 * precedes Pulse initialization by a variable latency. The spawn
 * time is retained separately as `processSpawnedAtMs` /
 * `process_spawned_at_ms` for diagnostics and is never used for
 * alignment. Before the header is parsed `startedAtMs` is `NaN`
 * (see `streamStartedAtMs`, which is `null` then);
 * `startPulseAudioCapture` waits bounded for the header so the
 * handle it returns always has a finite parsed origin. A missing
 * or malformed header is a clear `HarnessError` at start/stop —
 * there is deliberately no fallback to spawn time.
 */
export class PulseAudioCapture implements AudioCaptureHandle {
  readonly source: string;
  readonly rawPath: string;
  /** Parsed Pulse stream-start origin (epoch ms); `NaN` until the input header is parsed. */
  startedAtMs: number = Number.NaN;
  /** Diagnostic only: when the ffmpeg process was spawned (never the alignment origin). */
  readonly processSpawnedAtMs: number;
  readonly process_spawned_at_ms: number;
  private readonly proc: ChildProcess | null;
  private readonly nowFn: () => number;
  private readonly stopTimeoutMs: number;
  private logText = "";
  private exited = false;
  private exitCode: number | null = null;
  private spawnError: Error | null = null;
  private stopRequested = false;
  private exitedBeforeStop = false;
  private exitWaiters: Array<() => void> = [];
  private stopPromise: Promise<AudioCaptureStopResult> | null = null;
  private parsedStreamStartMs: number | null = null;
  private malformedStreamStartToken: string | null = null;

  constructor(opts: AudioCaptureStartOptions & { ffmpegPath: string }) {
    this.source = validateAudioSource(opts.source);
    this.rawPath = opts.rawPath;
    this.nowFn = opts.nowFn ?? Date.now;
    this.processSpawnedAtMs = this.nowFn();
    this.process_spawned_at_ms = this.processSpawnedAtMs;
    this.stopTimeoutMs = opts.stopTimeoutMs ?? 5000;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(opts.env ?? opts.baseEnv ?? process.env)) {
      if (value !== undefined) env[key] = value;
    }
    const pulseServer =
      opts.pulseServer?.trim() || env["PULSE_SERVER"]?.trim() || resolvePulseServer({ env });
    if (pulseServer) env["PULSE_SERVER"] = pulseServer;
    const cmd = buildAudioCaptureArgs({
      ffmpegPath: opts.ffmpegPath,
      source: this.source,
      rawPath: this.rawPath,
      sampleRate: opts.sampleRate,
      channels: opts.channels,
    });
    try {
      this.proc = opts.spawnFn
        ? opts.spawnFn(cmd, { env })
        : spawn(cmd[0] as string, cmd.slice(1), { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      this.proc = null;
      this.spawnError = error instanceof Error ? error : new Error(String(error));
      this.exited = true;
      this.exitCode = -1;
      return;
    }
    const append = (chunk: Buffer) => {
      this.logText += chunk.toString("utf-8");
      if (this.logText.length > 65536) this.logText = this.logText.slice(-65536);
      this.refreshStreamStartEvidence(false);
    };
    this.proc.stdout?.on("data", append);
    this.proc.stderr?.on("data", append);
    this.proc.once("error", (error) => {
      this.spawnError = error instanceof Error ? error : new Error(String(error));
      this.logText += `${scrub(error)}\n`;
      this.finish(null);
    });
    this.proc.once("exit", (code) => this.finish(code));
  }

  private finish(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    if (!this.stopRequested) this.exitedBeforeStop = true;
    // A header arriving without a trailing delimiter is complete once the process is gone.
    this.refreshStreamStartEvidence(true);
    for (const resolve of this.exitWaiters.splice(0)) resolve();
  }

  /**
   * (Re)try parsing ffmpeg's Pulse input stream-start header from the
   * accumulated stderr. Strict mode requires a delimiter after the
   * `start:` token (so a pipe chunk split inside the number cannot be
   * misread); lenient mode also accepts end-of-buffer (final check at
   * exit/stop/timeout).
   */
  private refreshStreamStartEvidence(lenient: boolean): void {
    if (this.parsedStreamStartMs !== null || this.malformedStreamStartToken !== null) return;
    const evidence = ffmpegStreamStartEvidence(this.logText, { requireTerminator: !lenient });
    if (evidence.kind === "ok") {
      this.parsedStreamStartMs = evidence.startedAtMs;
      this.startedAtMs = evidence.startedAtMs;
    } else if (evidence.kind === "malformed") {
      this.malformedStreamStartToken = evidence.token;
    }
  }

  /** Parsed Pulse stream-start origin (epoch ms), or `null` until the input header arrives. */
  get streamStartedAtMs(): number | null {
    return this.parsedStreamStartMs;
  }

  get stream_started_at_ms(): number | null {
    return this.parsedStreamStartMs;
  }

  /** Alias for {@link streamStartedAtMs}. */
  get parsedStreamStartEpochMs(): number | null {
    return this.parsedStreamStartMs;
  }

  private streamStartFailureDetail(): string {
    if (this.malformedStreamStartToken !== null) {
      return (
        `malformed ffmpeg Pulse input stream-start header (Duration "start:" value ${reprValue(this.malformedStreamStartToken)} ` +
        `is not a positive epoch-seconds timestamp) for source ${reprValue(this.source)} ` +
        `(process_spawned_at_ms=${this.processSpawnedAtMs}); refusing to fall back to process spawn time`
      );
    }
    return (
      `missing ffmpeg Pulse input stream-start header (no Duration "start: <epoch seconds>" line parsed) ` +
      `for source ${reprValue(this.source)} (process_spawned_at_ms=${this.processSpawnedAtMs}); ` +
      `refusing to fall back to process spawn time`
    );
  }

  /**
   * Wait (bounded, real time) until ffmpeg's Pulse input header has
   * been parsed. Fails with a `HarnessError` on spawn/exit failure, a
   * malformed header, or when the deadline passes with no usable
   * `start:` evidence — never resolves on spawn time alone.
   */
  async waitForStreamStart(timeoutMs: number = DEFAULT_PULSE_STREAM_START_TIMEOUT_MS): Promise<number> {
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
    const deadline = Date.now() + budget;
    let tickedPastDeadline = false;
    for (;;) {
      this.refreshStreamStartEvidence(false);
      // Exit/spawn failures win over a parsed header: a recorder that
      // dies during startup is a failed start even if its header arrived.
      if (this.spawnError) {
        throw new HarnessError(`audio capture failed to start for source ${reprValue(this.source)}: ${scrub(this.spawnError)}`);
      }
      if (this.exitedBeforeStop) {
        this.refreshStreamStartEvidence(true);
        throw new HarnessError(this.startError() ?? `audio capture exited during startup for source ${reprValue(this.source)}`);
      }
      if (this.parsedStreamStartMs !== null) return this.parsedStreamStartMs;
      if (this.malformedStreamStartToken !== null) {
        throw new HarnessError(`audio capture stream-start failed: ${this.streamStartFailureDetail()}: ${scrub(this.logText.slice(-500))}`);
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        if (!tickedPastDeadline) {
          // Give an imminently arriving header (already-scheduled chunk) one macrotask.
          tickedPastDeadline = true;
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          continue;
        }
        this.refreshStreamStartEvidence(true);
        // Back to the loop top so exit/spawn failures still win over a just-parsed header.
        if (this.parsedStreamStartMs !== null) continue;
        if (this.malformedStreamStartToken !== null) {
          throw new HarnessError(`audio capture stream-start failed: ${this.streamStartFailureDetail()}: ${scrub(this.logText.slice(-500))}`);
        }
        throw new HarnessError(
          `audio capture stream-start timed out after ${budget}ms: missing ffmpeg Pulse input header ` +
            `(process_spawned_at_ms=${this.processSpawnedAtMs} for source ${reprValue(this.source)}); ` +
            `refusing to fall back to process spawn time (ffmpeg tail: ${scrub(this.logText.slice(-500)) || "empty"})`,
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(5, remainingMs)));
    }
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  poll(): number | null {
    if (!this.exited) return null;
    return this.exitCode ?? -1;
  }

  /** Spawn/startup failure observed so far, if any. */
  startError(): string | null {
    if (this.spawnError) return `audio capture failed to start for source ${reprValue(this.source)}: ${scrub(this.spawnError)}`;
    if (this.malformedStreamStartToken !== null) {
      return `audio capture stream-start failed: ${this.streamStartFailureDetail()}: ${scrub(this.logText.slice(-500))}`;
    }
    if (this.exitedBeforeStop) {
      const headerNote =
        this.parsedStreamStartMs === null
          ? `; ${this.streamStartFailureDetail()}`
          : "";
      return `audio capture exited during startup (code ${this.exitCode}) for source ${reprValue(this.source)}${headerNote}: ${scrub(this.logText.slice(-500))}`;
    }
    return null;
  }

  tail(limit = 2000): string {
    return scrub(this.logText.slice(-limit));
  }

  private waitExit(timeoutMs: number): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.exitWaiters = this.exitWaiters.filter((w) => w !== onExit);
        resolve();
      }, timeoutMs);
      const onExit = () => {
        clearTimeout(timer);
        resolve();
      };
      this.exitWaiters.push(onExit);
    });
  }

  stop(): Promise<AudioCaptureStopResult> {
    if (!this.stopPromise) this.stopPromise = this.stopOnce();
    return this.stopPromise;
  }

  private async stopOnce(): Promise<AudioCaptureStopResult> {
    this.stopRequested = true;
    if (this.spawnError) {
      throw new HarnessError(
        `audio capture failed to start for source ${reprValue(this.source)} at ${reprValue(this.rawPath)}: ${scrub(this.spawnError)}`,
      );
    }
    if (!this.exited && this.proc) {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // best effort; SIGKILL below is the backstop
      }
      await this.waitExit(this.stopTimeoutMs);
      if (!this.exited) {
        try {
          this.proc.kill("SIGKILL");
        } catch {
          // best effort cleanup
        }
        await this.waitExit(2000);
      }
    }
    const stoppedAtMs = this.nowFn();
    let bytes = 0;
    try {
      bytes = (await stat(this.rawPath)).size;
    } catch {
      bytes = 0;
    }
    this.refreshStreamStartEvidence(true);
    if (this.exitedBeforeStop && this.exitCode !== 0) {
      const headerNote = this.parsedStreamStartMs === null ? `; ${this.streamStartFailureDetail()}` : "";
      throw new HarnessError(
        `audio capture exited with code ${this.exitCode} before it was stopped for source ${reprValue(this.source)}${headerNote}: ${scrub(this.logText.slice(-500))}`,
      );
    }
    if (this.parsedStreamStartMs === null) {
      // No usable parsed stream-start: fail clearly, never fall back to spawn time.
      throw new HarnessError(
        `audio capture stream-start failed: ${this.streamStartFailureDetail()} at ${reprValue(this.rawPath)} ` +
          `(ffmpeg tail: ${scrub(this.logText.slice(-500)) || "empty"})`,
      );
    }
    if (bytes === 0) {
      throw new HarnessError(
        `audio capture produced no bytes for source ${reprValue(this.source)} at ${reprValue(this.rawPath)} ` +
          `(ffmpeg tail: ${scrub(this.logText.slice(-500)) || "empty"})`,
      );
    }
    const parsedStartedAtMs = this.parsedStreamStartMs;
    const result: AudioCaptureStopResult = {
      rawPath: this.rawPath,
      raw_path: this.rawPath,
      source: this.source,
      startedAtMs: parsedStartedAtMs,
      started_at_ms: parsedStartedAtMs,
      streamStartedAtMs: parsedStartedAtMs,
      stream_started_at_ms: parsedStartedAtMs,
      processSpawnedAtMs: this.processSpawnedAtMs,
      process_spawned_at_ms: this.process_spawned_at_ms,
      stoppedAtMs,
      stopped_at_ms: stoppedAtMs,
      bytes,
      captureMode: LIVE_RECORDING_AUDIO_CAPTURE_MODE,
      capture_mode: LIVE_RECORDING_AUDIO_CAPTURE_MODE,
      backend: "pulse",
      audioBackend: "pulse",
      audio_backend: "pulse",
    };
    this.proc?.stdout?.destroy?.();
    this.proc?.stderr?.destroy?.();
    return result;
  }

  async terminate(): Promise<void> {
    try {
      if (this.exited || !this.proc) return;
      this.proc.kill("SIGKILL");
      await this.waitExit(2000);
    } catch {
      // best-effort cleanup
    }
  }
}

/**
 * Start a PulseAudio capture and wait (bounded) until ffmpeg's Pulse
 * input header has been parsed, so the returned handle's
 * `startedAtMs` is the parsed stream-start origin — never the
 * process spawn time. A bad source/server makes ffmpeg exit
 * immediately (surfaced as a startup-exit failure); a missing or
 * malformed `Duration: ..., start: <epoch seconds>` header fails
 * clearly after the bounded timeout (see
 * {@link AudioCaptureStartOptions.startupGraceMs} /
 * `streamStartTimeoutMs`, default
 * {@link DEFAULT_PULSE_STREAM_START_TIMEOUT_MS}) and the recorder is
 * terminated. There is no spawn-time fallback for `--audio`.
 */
export async function startPulseAudioCapture(
  opts: AudioCaptureStartOptions & { ffmpegPath: string },
): Promise<PulseAudioCapture> {
  const capture = new PulseAudioCapture(opts);
  const timeoutMs = opts.streamStartTimeoutMs ?? opts.startupGraceMs ?? DEFAULT_PULSE_STREAM_START_TIMEOUT_MS;
  try {
    await capture.waitForStreamStart(timeoutMs);
  } catch (error) {
    await capture.terminate().catch(() => undefined);
    if (error instanceof HarnessError) throw error;
    throw new HarnessError(
      `audio capture failed to start for source ${reprValue(capture.source)}: ${scrub(error)}`,
    );
  }
  const failure = capture.startError();
  if (failure) {
    await capture.terminate();
    throw new HarnessError(failure);
  }
  return capture;
}

export const startAudioCapture = startPulseAudioCapture;
export const createPulseAudioCapture = startPulseAudioCapture;

// ---------------------------------------------------------------------------
// Horizon control-API audio capture (`audio record start/status/stop`)
// ---------------------------------------------------------------------------

/** Upstream control capture snapshot (exact fields of the custom client). */
export interface HorizonControlAudioCapture {
  active: boolean;
  failed: boolean;
  error: string | null;
  path: string;
  sample_rate: number;
  channels: number;
  frames_written: number;
  frames_pushed: number;
  bytes_written: number;
  started_stream_frame: number;
  ended_stream_frame: number | null;
  started_unix_ms: number;
  started_tick: number;
  duration_seconds: number;
}

export type ControlAudioCaptureSnapshot = HorizonControlAudioCapture;
export type HorizonAudioCapture = HorizonControlAudioCapture;

/** `audio status` output block (live output the capture taps). */
export interface HorizonControlAudioOutput {
  device?: string;
  sample_rate?: number;
  channels?: number;
  sample_format?: string;
  [key: string]: unknown;
}

/** Generic command channel for control-API audio (native or browser-shaped). */
export type AudioControlCommandFn = (line: string, timeoutSeconds?: number, signal?: AbortSignal) => Promise<unknown>;
export type AudioControlLike =
  | AudioControlCommandFn
  | { control: AudioControlCommandFn }
  | { command: (line: string, timeoutSeconds?: number) => Promise<unknown> };

function normalizeAudioControl(control: AudioControlLike): AudioControlCommandFn {
  if (typeof control === "function") return control;
  if (control && typeof control === "object") {
    if (typeof (control as { control?: unknown }).control === "function") {
      const fn = (control as { control: AudioControlCommandFn }).control.bind(control);
      return fn;
    }
    if (typeof (control as { command?: unknown }).command === "function") {
      const fn = (control as { command: (line: string, timeoutSeconds?: number) => Promise<unknown> }).command.bind(control);
      return async (line, timeoutSeconds) => await fn(line, timeoutSeconds);
    }
  }
  throw new HarnessError("control audio capture needs a control command function");
}

/** Unwrap one control reply layer (JSON string, reply/result/output/capture envelopes). */
function unwrapControlAudioReply(reply: unknown): unknown {
  let current: unknown = reply;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current === "string") {
      const trimmed = current.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          current = JSON.parse(trimmed) as unknown;
          continue;
        } catch {
          return current;
        }
      }
      return current;
    }
    if (!isPlainObject(current)) return current;
    const record = current as Record<string, unknown>;
    const envelope = ["reply", "result", "output", "response", "value"].find(
      (key) =>
        key in record &&
        !("features" in record) &&
        !("frames_written" in record) &&
        // An `audio status` reply carries `output` as a field beside
        // `live`/`capture`, not as an envelope around the payload.
        !(key === "output" && ("capture" in record || "live" in record)),
    );
    if (envelope === undefined) return current;
    current = record[envelope];
  }
  return current;
}

/**
 * True when a `hello` reply advertises the control audio feature
 * (`features` includes `"audio"`). Accepts the raw reply object, a
 * JSON string, or a reply envelope. Anything else is unsupported.
 */
export function helloHasAudioFeature(reply: unknown): boolean {
  const unwrapped = unwrapControlAudioReply(reply);
  if (!isPlainObject(unwrapped)) return false;
  const record = unwrapped as Record<string, unknown>;
  const features = record["features"] ?? (isPlainObject(record["hello"]) ? (record["hello"] as Record<string, unknown>)["features"] : undefined);
  return Array.isArray(features) && features.some((entry) => typeof entry === "string" && entry.trim() === "audio");
}

export const hasControlAudioFeature = helloHasAudioFeature;
export const parseHelloAudioSupport = helloHasAudioFeature;
export const helloSupportsAudio = helloHasAudioFeature;

/** Feature list from a `hello` reply (`[]` when absent/unparseable). */
export function helloFeatures(reply: unknown): string[] {
  const unwrapped = unwrapControlAudioReply(reply);
  if (!isPlainObject(unwrapped)) return [];
  const features = (unwrapped as Record<string, unknown>)["features"];
  return Array.isArray(features) ? features.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * Query `hello` and report audio-feature support. Never throws for
 * an unreachable/unparseable client: `supported` is false and the
 * scrubbed `error` is recorded (the caller decides whether that is
 * fatal — explicit `control` — or a Pulse fallback — `auto`).
 */
export async function fetchHelloAudioSupport(
  control: AudioControlLike,
  opts: { timeoutSeconds?: number; signal?: AbortSignal } = {},
): Promise<{ supported: boolean; features: string[]; reply: unknown; error: string | null }> {
  const command = normalizeAudioControl(control);
  try {
    const reply = await command("hello", opts.timeoutSeconds ?? 15, opts.signal);
    return { supported: helloHasAudioFeature(reply), features: helloFeatures(reply), reply, error: null };
  } catch (error) {
    if (error instanceof InterruptError) throw error;
    return { supported: false, features: [], reply: null, error: scrub(error) };
  }
}

export const queryHelloAudioSupport = fetchHelloAudioSupport;

/**
 * Resolve the requested backend against `hello` audio support:
 * `pulse` always wins when forced; `control` requires support and
 * fails clearly without it; `auto` prefers control, else pulse.
 */
export function resolveAudioCaptureBackend(
  requested: AudioCaptureBackend | string | undefined | null,
  helloSupported: boolean,
): ResolvedAudioCaptureBackend {
  const backend = validateAudioCaptureBackend(requested ?? undefined);
  if (backend === "pulse") return "pulse";
  if (backend === "control") {
    if (!helloSupported) {
      throw new HarnessError(
        "--audio-capture control requires the recording client's control API audio feature: the client's 'hello' reply " +
          "did not include 'audio' in features (a compatible/custom Horizon client build with a live output stream is " +
          "required); re-run with --audio-capture auto or --audio-capture pulse, or use a client build that advertises " +
          "the audio feature",
      );
    }
    return "control";
  }
  return helloSupported ? "control" : "pulse";
}

export const selectAudioCaptureBackend = resolveAudioCaptureBackend;
export const resolveResolvedAudioCaptureBackend = resolveAudioCaptureBackend;

function controlCaptureField(record: Record<string, unknown>, field: string): unknown {
  return record[field];
}

function requireControlCaptureNonnegativeInt(record: Record<string, unknown>, field: string, label: string): number {
  const value = controlCaptureField(record, field);
  if (!isFiniteNumber(value) || !Number.isInteger(Number(value)) || Number(value) < 0) {
    throw new HarnessError(`control audio capture ${label}: '${field}' must be a nonnegative integer, got ${reprValue(value)}`);
  }
  return Number(value);
}

function requireControlCaptureNullableNonnegativeInt(record: Record<string, unknown>, field: string, label: string): number | null {
  const value = controlCaptureField(record, field);
  if (value === null || value === undefined) return null;
  if (!isFiniteNumber(value) || !Number.isInteger(Number(value)) || Number(value) < 0) {
    throw new HarnessError(`control audio capture ${label}: '${field}' must be a nonnegative integer or null, got ${reprValue(value)}`);
  }
  return Number(value);
}

/**
 * Parse/validate one upstream control capture snapshot. Accepts the
 * direct capture JSON (`audio record start/stop`, possibly with a
 * sibling `ok:true`) or an `audio status`-shaped reply carrying the
 * snapshot under `capture`. A capture with `failed:true` or a
 * non-null/non-empty `error` is a failure even when `ok:true`.
 */
export function parseControlAudioCapture(reply: unknown, label = "capture"): HorizonControlAudioCapture {
  const unwrapped = unwrapControlAudioReply(reply);
  if (!isPlainObject(unwrapped)) {
    throw new HarnessError(`control audio ${label} reply must be a JSON object, got ${reprValue(unwrapped)}`);
  }
  let record = unwrapped as Record<string, unknown>;
  if (isPlainObject(record["capture"])) {
    record = record["capture"] as Record<string, unknown>;
  }
  const failed = record["failed"] === true;
  const errorValue = record["error"] ?? null;
  const errorText = errorValue === null ? null : typeof errorValue === "string" && errorValue.trim() === "" ? null : String(errorValue);
  if (failed || errorText !== null) {
    throw new HarnessError(
      `control audio ${label} failed${errorText !== null ? `: ${scrub(errorText)}` : ""}` +
        `${failed ? " (failed=true)" : ""} at ${reprValue(record["path"] ?? "unknown")}`,
    );
  }
  if (record["active"] !== undefined && typeof record["active"] !== "boolean") {
    throw new HarnessError(`control audio ${label}: 'active' must be a boolean when present, got ${reprValue(record["active"])}`);
  }
  const capturePath = record["path"];
  if (typeof capturePath !== "string" || capturePath.trim() === "") {
    throw new HarnessError(`control audio ${label}: 'path' must be a nonempty string, got ${reprValue(capturePath)}`);
  }
  let sampleRate: number;
  let channels: number;
  try {
    const format = validateAudioFormat(Number(record["sample_rate"]), Number(record["channels"]));
    sampleRate = format.sampleRate;
    channels = format.channels;
  } catch (error) {
    throw new HarnessError(`control audio ${label}: ${scrub(error)}`);
  }
  const startedUnixMs = record["started_unix_ms"];
  if (!isFiniteNumber(startedUnixMs) || Number(startedUnixMs) <= 0) {
    throw new HarnessError(`control audio ${label}: 'started_unix_ms' must be a positive epoch-ms number, got ${reprValue(startedUnixMs)}`);
  }
  const durationSeconds = record["duration_seconds"];
  if (durationSeconds !== undefined && durationSeconds !== null && (!isFiniteNumber(durationSeconds) || Number(durationSeconds) < 0)) {
    throw new HarnessError(`control audio ${label}: 'duration_seconds' must be a nonnegative finite number, got ${reprValue(durationSeconds)}`);
  }
  return {
    active: record["active"] === true,
    failed: false,
    error: null,
    path: capturePath.trim(),
    sample_rate: sampleRate,
    channels,
    frames_written: requireControlCaptureNonnegativeInt(record, "frames_written", label),
    frames_pushed: requireControlCaptureNonnegativeInt(record, "frames_pushed", label),
    bytes_written: requireControlCaptureNonnegativeInt(record, "bytes_written", label),
    started_stream_frame: requireControlCaptureNonnegativeInt(record, "started_stream_frame", label),
    ended_stream_frame: requireControlCaptureNullableNonnegativeInt(record, "ended_stream_frame", label),
    started_unix_ms: Math.round(Number(startedUnixMs)),
    started_tick: requireControlCaptureNonnegativeInt(record, "started_tick", label),
    duration_seconds: isFiniteNumber(durationSeconds) ? Number(durationSeconds) : 0,
  };
}

export const parseHorizonControlAudioCapture = parseControlAudioCapture;
export const parseAudioRecordCapture = parseControlAudioCapture;

/** Parse the `output` block of an `audio status` reply (best-effort tolerant). */
export function parseControlAudioStatus(reply: unknown): {
  live: boolean | null;
  output: HorizonControlAudioOutput | null;
  capture: HorizonControlAudioCapture | null;
} {
  // A direct status object carries `output` as a field, not an
  // envelope: keep it whole so `live`/`capture` survive.
  const unwrapped =
    isPlainObject(reply) && ("capture" in (reply as Record<string, unknown>) || "live" in (reply as Record<string, unknown>))
      ? reply
      : unwrapControlAudioReply(reply);
  if (!isPlainObject(unwrapped)) return { live: null, output: null, capture: null };
  const record = unwrapped as Record<string, unknown>;
  // Envelope unwrapping may already have reduced an `audio status`
  // reply to its `output` block; recognize that shape directly.
  if (isPlainObject(record["output"]) === false && ("device" in record || "sample_format" in record || "sample_rate" in record)) {
    return { live: typeof record["live"] === "boolean" ? record["live"] : null, output: record as HorizonControlAudioOutput, capture: null };
  }
  let capture: HorizonControlAudioCapture | null = null;
  try {
    capture = isPlainObject(record["capture"]) ? parseControlAudioCapture(record, "status") : null;
  } catch {
    capture = null;
  }
  return {
    live: typeof record["live"] === "boolean" ? record["live"] : null,
    output: isPlainObject(record["output"]) ? (record["output"] as HorizonControlAudioOutput) : null,
    capture,
  };
}

export const parseAudioStatus = parseControlAudioStatus;

/** Sanitize an upstream output-device name into a manifest `source` token. */
export function controlAudioSourceToken(device: string | null | undefined): string {
  const trimmed = typeof device === "string" ? device.trim() : "";
  if (trimmed !== "" && !/\s/.test(trimmed)) {
    try {
      return validateAudioSource(trimmed);
    } catch {
      // fall through to the stable placeholder
    }
  }
  return "horizon_control_audio_api";
}

/**
 * Map a finalized control capture to manifest `recording_audio`
 * metadata. `bytes` is the actual WAV file size (header included);
 * `data_bytes` is the capture's audio-data byte count. Counters are
 * copied from the capture snapshot; `capture_started_at_ms` is the
 * capture's `started_unix_ms` timeline origin.
 */
export function buildControlRecordingAudioMetadata(input: {
  capture: HorizonControlAudioCapture | Record<string, unknown>;
  fileBytes: number;
  stoppedAtMs: number;
  clockSync: RecordingAudioClockSync;
  source?: string;
  outputDevice?: string;
  sampleFormat?: string;
  rawPath?: string;
}): RecordingAudioMetadata {
  const capture = parseControlAudioCapture(input.capture, "metadata");
  if (!isFiniteNumber(input.fileBytes) || !Number.isInteger(Number(input.fileBytes)) || Number(input.fileBytes) <= 0) {
    throw new HarnessError(`control recording audio metadata: file byte count must be a positive integer, got ${reprValue(input.fileBytes)}`);
  }
  const fileBytes = Number(input.fileBytes);
  if (capture.bytes_written === 0 || capture.frames_written === 0) {
    throw new HarnessError(
      `control recording audio capture produced no audio data (bytes_written=${capture.bytes_written}, frames_written=${capture.frames_written}) ` +
        `at ${reprValue(capture.path)}: refusing to write silent/empty recording_audio metadata`,
    );
  }
  if (capture.bytes_written > fileBytes) {
    throw new HarnessError(
      `control recording audio metadata: capture data_bytes ${capture.bytes_written} exceeds the WAV file size ${fileBytes} at ${reprValue(capture.path)}`,
    );
  }
  const outputDevice = input.outputDevice?.trim() ? input.outputDevice.trim() : undefined;
  const source =
    input.source !== undefined && input.source.trim() !== "" && !/\s/.test(input.source.trim())
      ? validateAudioSource(input.source)
      : controlAudioSourceToken(outputDevice);
  const rawPath = input.rawPath?.trim() ? input.rawPath : capture.path;
  return {
    capture_mode: CONTROL_RECORDING_AUDIO_CAPTURE_MODE,
    source,
    sample_rate: capture.sample_rate,
    channels: capture.channels,
    file: path.basename(rawPath) || RECORDING_AUDIO_CONTROL_FILENAME,
    raw_path: rawPath,
    bytes: fileBytes,
    data_bytes: capture.bytes_written,
    bytes_written: capture.bytes_written,
    frames_written: capture.frames_written,
    frames_pushed: capture.frames_pushed,
    started_stream_frame: capture.started_stream_frame,
    ended_stream_frame: capture.ended_stream_frame,
    started_tick: capture.started_tick,
    duration_seconds: capture.duration_seconds,
    audio_backend: "control",
    ...(outputDevice !== undefined ? { output_device: outputDevice } : {}),
    ...(input.sampleFormat?.trim() ? { sample_format: input.sampleFormat.trim() } : {}),
    capture_started_at_ms: capture.started_unix_ms,
    capture_stopped_at_ms: Math.round(Number(input.stoppedAtMs)),
    clock_sync: input.clockSync,
  };
}

export const buildRecordingAudioMetadataFromControlCapture = buildControlRecordingAudioMetadata;

export interface ControlAudioCaptureStartOptions {
  /** Control channel (`hello`/`audio record ...` commands). */
  control: AudioControlLike;
  /** Absolute WAV destination passed to `audio record start <path>`. */
  wavPath: string;
  /** Alias for `wavPath`. */
  rawPath?: string;
  /** Manifest source token override (defaults to the output device/placeholder). */
  source?: string;
  outputDevice?: string;
  sampleFormat?: string;
  nowFn?: () => number;
  signal?: AbortSignal;
  timeoutSeconds?: number;
}

export type ControlAudioCaptureFactory = (
  opts: ControlAudioCaptureStartOptions,
) => Promise<AudioCaptureHandle> | AudioCaptureHandle;

/**
 * Validate a WAV destination interpolated into the newline-delimited
 * `audio record start <path>` control line. The upstream parser
 * splits the line on whitespace and rejoins the path tokens with
 * single spaces, so only paths that round-trip exactly through
 * `split_whitespace` + `join(" ")` are representable: no NUL/CR/LF
 * or other control characters, no non-space whitespace (tabs etc.),
 * and no leading/trailing or repeated spaces. Ordinary single
 * spaces inside the path are fine.
 */
export function validateControlAudioCapturePath(wavPath: string): string {
  if (typeof wavPath !== "string" || wavPath === "") {
    throw new HarnessError(`control audio capture WAV path must be a nonempty string, got ${reprValue(wavPath)}`);
  }
  if (/[\u0000\r\n]/.test(wavPath)) {
    throw new HarnessError(
      `control audio capture WAV path must not contain NUL, CR, or LF characters (the 'audio record start' control line is newline-delimited): ${JSON.stringify(wavPath)}`,
    );
  }
  if (/[^\S ]/.test(wavPath)) {
    throw new HarnessError(
      `control audio capture WAV path must not contain non-space whitespace such as tabs (the control parser splits on whitespace and rejoins with single spaces, so such a path cannot round-trip exactly): ${JSON.stringify(wavPath)}`,
    );
  }
  if (/[\u0000-\u001F\u007F]/.test(wavPath)) {
    throw new HarnessError(`control audio capture WAV path must not contain control characters: ${JSON.stringify(wavPath)}`);
  }
  if (wavPath.startsWith(" ") || wavPath.endsWith(" ")) {
    throw new HarnessError(
      `control audio capture WAV path must not have leading or trailing spaces (the control parser drops them, so such a path cannot round-trip exactly): ${JSON.stringify(wavPath)}`,
    );
  }
  if (wavPath.includes("  ")) {
    throw new HarnessError(
      `control audio capture WAV path must not contain repeated spaces (the control parser collapses whitespace runs to single spaces, so such a path cannot round-trip exactly): ${JSON.stringify(wavPath)}`,
    );
  }
  return wavPath;
}

/**
 * Whole-record capture driven through the Horizon control API
 * (`audio record start <wav>` before `studio record start`,
 * `audio record stop` after `studio record stop`). No external
 * recorder process is spawned: the client itself writes the float
 * WAV and reports the capture timeline origin as
 * `started_unix_ms`, which becomes `startedAtMs`. `stop()` fails
 * clearly on a failed/error capture, a missing file, or zero audio
 * data. `terminate()` is the best-effort cleanup used on
 * interruption/error (it asks the client to stop the capture and
 * swallows secondary errors so the original error is not masked).
 */
export class ControlAudioCapture implements AudioCaptureHandle {
  readonly source: string;
  rawPath: string;
  readonly wavPath: string;
  startedAtMs: number = Number.NaN;
  captureMode: string = CONTROL_RECORDING_AUDIO_CAPTURE_MODE;
  capture_mode: string = CONTROL_RECORDING_AUDIO_CAPTURE_MODE;
  backend = "control";
  audioBackend = "control";
  sampleRate: number | undefined;
  sample_rate: number | undefined;
  channels: number | undefined;
  controlCapture: HorizonControlAudioCapture | null = null;
  capture: HorizonControlAudioCapture | null = null;
  readonly outputDevice?: string;
  readonly sampleFormat?: string;
  private readonly command: AudioControlCommandFn;
  private readonly nowFn: () => number;
  private readonly signal?: AbortSignal;
  private readonly timeoutSeconds: number;
  private started = false;
  private stopPromise: Promise<AudioCaptureStopResult> | null = null;
  private stopResult: AudioCaptureStopResult | null = null;

  constructor(opts: ControlAudioCaptureStartOptions) {
    const requestedPath = opts.wavPath ?? opts.rawPath ?? "";
    if (!requestedPath.trim()) throw new UsageError("control audio capture WAV path must be nonempty");
    validateControlAudioCapturePath(requestedPath);
    this.command = normalizeAudioControl(opts.control);
    this.wavPath = requestedPath;
    this.rawPath = requestedPath;
    this.nowFn = opts.nowFn ?? Date.now;
    this.signal = opts.signal;
    this.timeoutSeconds = opts.timeoutSeconds ?? 30;
    this.outputDevice = opts.outputDevice?.trim() ? opts.outputDevice.trim() : undefined;
    this.sampleFormat = opts.sampleFormat?.trim() ? opts.sampleFormat.trim() : undefined;
    this.source =
      opts.source !== undefined && opts.source.trim() !== "" && !/\s/.test(opts.source.trim())
        ? validateAudioSource(opts.source)
        : controlAudioSourceToken(this.outputDevice);
  }

  private applyCapture(capture: HorizonControlAudioCapture): HorizonControlAudioCapture {
    this.controlCapture = capture;
    this.capture = capture;
    this.startedAtMs = capture.started_unix_ms;
    this.sampleRate = capture.sample_rate;
    this.sample_rate = capture.sample_rate;
    this.channels = capture.channels;
    if (capture.path.trim() !== "") this.rawPath = capture.path;
    return capture;
  }

  /** Current upstream capture snapshot (`audio record status`). */
  async status(): Promise<HorizonControlAudioCapture> {
    const reply = await this.command("audio record status", this.timeoutSeconds, this.signal);
    return this.applyCapture(parseControlAudioCapture(reply, "status"));
  }

  /** Start the upstream capture at the requested WAV path. */
  async start(): Promise<HorizonControlAudioCapture> {
    if (this.started) throw new HarnessError(`control audio capture was already started at ${reprValue(this.wavPath)}`);
    validateControlAudioCapturePath(this.wavPath);
    let reply: unknown;
    try {
      reply = await this.command(`audio record start ${this.wavPath}`, this.timeoutSeconds, this.signal);
    } catch (error) {
      throw new HarnessError(`control audio capture failed to start at ${reprValue(this.wavPath)}: ${scrub(error)}`);
    }
    let capture: HorizonControlAudioCapture;
    try {
      capture = parseControlAudioCapture(reply, "start");
      const requestedPath = canonicalPath(this.wavPath);
      const returnedPath = canonicalPath(capture.path);
      if (returnedPath !== requestedPath) {
        throw new HarnessError(
          `control audio capture start reply path ${reprValue(capture.path)} does not match the requested WAV path ${reprValue(this.wavPath)} ` +
            `(canonical paths ${reprValue(returnedPath)} != ${reprValue(requestedPath)}): refusing capture at a different destination`,
        );
      }
    } catch (error) {
      // The start command was sent but its reply was malformed or
      // mismatched: best-effort direct stop so no capture is left
      // running, without masking the original start error.
      try {
        await this.command("audio record stop", this.timeoutSeconds, this.signal);
      } catch {
        // best-effort cleanup only
      }
      throw error;
    }
    const applied = this.applyCapture(capture);
    this.started = true;
    return applied;
  }

  stop(): Promise<AudioCaptureStopResult> {
    if (!this.stopPromise) this.stopPromise = this.stopOnce();
    return this.stopPromise;
  }

  private async stopOnce(): Promise<AudioCaptureStopResult> {
    if (this.stopResult) return this.stopResult;
    if (!this.started && !this.controlCapture) {
      throw new HarnessError(`control audio capture was never started at ${reprValue(this.wavPath)}`);
    }
    let capture: HorizonControlAudioCapture;
    try {
      const reply = await this.command("audio record stop", this.timeoutSeconds, this.signal);
      capture = this.applyCapture(parseControlAudioCapture(reply, "stop"));
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      throw new HarnessError(`control audio capture failed to stop at ${reprValue(this.rawPath)}: ${scrub(error)}`);
    }
    const stoppedAtMs = Math.round(this.nowFn());
    let fileBytes = 0;
    try {
      fileBytes = (await stat(this.rawPath)).size;
    } catch {
      fileBytes = 0;
    }
    if (fileBytes <= 0) {
      throw new HarnessError(
        `control recording audio capture produced no WAV file at ${reprValue(this.rawPath)} ` +
          `(capture path ${reprValue(capture.path)}, bytes_written=${capture.bytes_written})`,
      );
    }
    if (capture.bytes_written === 0 || capture.frames_written === 0) {
      throw new HarnessError(
        `control recording audio capture produced no audio data at ${reprValue(this.rawPath)} ` +
          `(bytes_written=${capture.bytes_written}, frames_written=${capture.frames_written}, file_bytes=${fileBytes})`,
      );
    }
    if (!Number.isFinite(this.startedAtMs)) {
      throw new HarnessError(`control recording audio capture has no started_unix_ms origin at ${reprValue(this.rawPath)}`);
    }
    this.stopResult = {
      rawPath: this.rawPath,
      raw_path: this.rawPath,
      source: this.source,
      startedAtMs: this.startedAtMs,
      started_at_ms: this.startedAtMs,
      streamStartedAtMs: this.startedAtMs,
      stream_started_at_ms: this.startedAtMs,
      stoppedAtMs,
      stopped_at_ms: stoppedAtMs,
      bytes: fileBytes,
      captureMode: CONTROL_RECORDING_AUDIO_CAPTURE_MODE,
      capture_mode: CONTROL_RECORDING_AUDIO_CAPTURE_MODE,
      backend: "control",
      audioBackend: "control",
      audio_backend: "control",
      sampleRate: capture.sample_rate,
      sample_rate: capture.sample_rate,
      channels: capture.channels,
      dataBytes: capture.bytes_written,
      data_bytes: capture.bytes_written,
      controlCapture: capture,
      capture,
    };
    return this.stopResult;
  }

  /** Best-effort cleanup: stop the upstream capture, swallowing secondary errors. */
  async terminate(): Promise<void> {
    if (this.stopResult) return;
    if (!this.started && !this.controlCapture) return;
    try {
      await this.stop();
    } catch {
      // Best-effort: try one direct stop command, then give up quietly
      // so cleanup never masks the original error.
      try {
        const reply = await this.command("audio record stop", this.timeoutSeconds, this.signal);
        this.applyCapture(parseControlAudioCapture(reply, "stop"));
      } catch {
        // ignore: cleanup must not mask the original failure
      }
    }
  }
}

export const HorizonControlAudioCaptureHandle = ControlAudioCapture;

/**
 * Start a control-API capture (`audio record start <wav>`) and
 * return its handle with `startedAtMs` set from the capture's
 * `started_unix_ms`. A failed start is cleaned up best-effort and
 * rethrown clearly.
 */
export async function startControlAudioCapture(opts: ControlAudioCaptureStartOptions): Promise<ControlAudioCapture> {
  const capture = new ControlAudioCapture(opts);
  try {
    await capture.start();
  } catch (error) {
    await capture.terminate().catch(() => undefined);
    if (error instanceof HarnessError) throw error;
    throw new HarnessError(`control audio capture failed to start at ${reprValue(capture.wavPath)}: ${scrub(error)}`);
  }
  return capture;
}

export const startHorizonControlAudioCapture = startControlAudioCapture;
export const createControlAudioCapture = startControlAudioCapture;

/** Per-segment evidence for one trim of the whole-record sidecar (no tempo fields exist). */
export interface AudioSegmentMetadata {
  scene_id: string;
  segment_index: number;
  artifact_name: string;
  capture_mode: string;
  source: string;
  /** Whole-record sidecar path (shared by every segment). */
  raw_path: string;
  recording_audio_path: string;
  processed_path: string;
  wav_path: string;
  capture_started_at_ms: number | null;
  capture_stopped_at_ms: number | null;
  bytes: number | null;
  /** Manifest segment start (recording elapsed ms). */
  segment_start_ms: number;
  trim_start_frames: number;
  /** Recording elapsed ms of the first/last kept frame interval. */
  recording_start_ms: number;
  recording_end_ms: number;
  /** Capture-relative trim window (seconds into the sidecar). */
  trim_start_sec: number;
  trim_end_sec: number;
  captured_duration_sec: number;
  target_duration_sec: number;
  video_duration_sec: number;
  duration_sec: number;
  /** Silence padded past the capture end (seconds; 0 when fully covered). */
  padded_sec: number;
  peak: number | null;
  peak_dbfs: number | null;
  rms: number | null;
  warnings: string[];
}

export interface AudioOutcome {
  enabled: true;
  capture_mode: string;
  /** Resolved backend for this outcome (`control` or `pulse`). */
  audio_backend?: string;
  capture_backend?: string;
  backend?: string;
  source: string;
  bitrate: string;
  pulse_server: string | null;
  pulseServer: string | null;
  sample_rate: number;
  channels: number;
  /** Whole-record sidecar this outcome trimmed. */
  recording_audio_path: string;
  sidecar_path: string;
  clock_sync: RecordingAudioClockSync | null;
  recording_audio: RecordingAudioMetadata | null;
  segments: AudioSegmentMetadata[];
  raw_files: string[];
  files: string[];
  processed_files: string[];
  combined_path: string;
  combined_wav_path: string;
  final_audio_path: string;
  audio_path: string;
  combinedPath: string;
  finalAudioPath: string;
  duration_sec: number;
  total_duration_sec: number;
  warnings: string[];
}

export interface AudioSegmentProcessingInput {
  sceneId: string;
  scene_id?: string;
  segmentIndex: number;
  segment_index?: number;
  artifactName?: string;
  source: string;
  /** Whole-record sidecar path (same for every segment). */
  rawPath: string;
  processedPath: string;
  captureStartedAtMs?: number | null;
  captureStoppedAtMs?: number | null;
  bytes?: number | null;
  /** Recording-timeline trim of the sidecar for this segment's kept frames. */
  trim: LiveRecordingAudioTrim;
}

/**
 * Trim every segment's kept-frame window out of the whole-record
 * sidecar into a normalized WAV (trim/pad-to-exact/resample — never
 * tempo-adjusted), measuring the trimmed peak from the raw PCM, then
 * concatenate in scene order into the combined WAV that the final
 * encode muxes as AAC. Fails clearly on any ffmpeg error or
 * missing/empty intermediate — audio is never silently dropped.
 * Silent/quiet windows (sparse Minecraft music included) only warn:
 * the recorded track is shipped as-is.
 */
export async function processAudioSegments(
  runner: CommandRunnerFn,
  input: {
    ffmpegPath: string;
    segments: AudioSegmentProcessingInput[];
    combinedPath: string;
    bitrate?: string;
    pulseServer?: string | null;
    sampleRate?: number;
    channels?: number;
    clockSync?: RecordingAudioClockSync | null;
    recordingAudio?: RecordingAudioMetadata | null;
    /** Capture mode override (`horizon_control_audio_api` for control WAV sidecars). */
    captureMode?: string;
    capture_mode?: string;
  },
): Promise<AudioOutcome> {
  if (input.segments.length === 0) {
    throw new HarnessError("audio processing needs at least one live recording segment trim");
  }
  const sampleRate = input.sampleRate ?? input.recordingAudio?.sample_rate ?? DEFAULT_AUDIO_SAMPLE_RATE;
  const channels = input.channels ?? input.recordingAudio?.channels ?? DEFAULT_AUDIO_CHANNELS;
  validateAudioFormat(sampleRate, channels);
  const bitrate = validateAudioBitrate(input.bitrate ?? DEFAULT_AUDIO_BITRATE);
  const source = validateAudioSource((input.segments[0] as AudioSegmentProcessingInput).source);
  const captureMode =
    input.captureMode ??
    input.capture_mode ??
    input.recordingAudio?.capture_mode ??
    input.clockSync?.capture_mode ??
    (input.segments[0] as AudioSegmentProcessingInput).trim?.capture_mode ??
    LIVE_RECORDING_AUDIO_CAPTURE_MODE;
  const segments: AudioSegmentMetadata[] = [];
  const warnings: string[] = [];
  for (const segment of input.segments) {
    const sceneId = segment.sceneId ?? segment.scene_id;
    const segmentIndex = segment.segmentIndex ?? segment.segment_index ?? segments.length;
    const artifactName = segment.artifactName ?? segmentArtifactName(sceneId, segmentIndex);
    const trim = segment.trim;
    if (!trim) {
      throw new HarnessError(`live recording audio trim is missing for scene ${reprValue(sceneId)} segment ${segmentIndex}`);
    }
    const argv = buildAudioSegmentProcessingArgs({
      ffmpegPath: input.ffmpegPath,
      rawPath: segment.rawPath,
      outPath: segment.processedPath,
      trim,
      sampleRate,
      channels,
      captureMode: trim.capture_mode ?? captureMode,
    });
    const result = await runner(argv, { timeoutMs: 10 * 60 * 1000 });
    if (result.code !== 0) {
      throw new HarnessError(
        `ffmpeg audio processing failed for scene ${reprValue(sceneId)} with code ${result.code}: ${scrub((result.stderr || result.stdout).slice(-1000))}`,
      );
    }
    const processedStat = await stat(segment.processedPath).catch(() => null);
    if (processedStat === null || processedStat.size === 0) {
      throw new HarnessError(`ffmpeg audio processing produced no output for scene ${reprValue(sceneId)} at ${segment.processedPath}`);
    }
    // Peak/RMS over this segment's window of the whole-record sidecar.
    // A silent/quiet window is valid recorded audio (sparse music, or
    // sound assets not prepared during recording) — warn, never fail.
    let peak: number | null = null;
    let peakDbfs: number | null = null;
    let rms: number | null = null;
    let paddedSec = Math.max(0, Number(trim.paddedSec ?? trim.shortfallSec ?? 0));
    const segmentWarnings: string[] = [];
    try {
      const raw = await readFile(segment.rawPath);
      // Audio-data extent: the WAV data chunk for control captures
      // (header excluded), the whole file for legacy raw pulse.
      const extent = recordingAudioDataExtent(raw, trim.capture_mode ?? captureMode);
      const segmentFrameBytes = extent.bytesPerSample * channels;
      const startByte = Math.floor(trim.trimStartSec * sampleRate) * segmentFrameBytes;
      const lengthBytes = Math.floor(trim.targetDurationSec * sampleRate) * segmentFrameBytes;
      const analysis = analyzeRecordingAudioPeak(raw, {
        captureMode: trim.capture_mode ?? captureMode,
        offsetBytes: startByte,
        byteLength: lengthBytes,
      });
      peak = analysis.peak;
      peakDbfs = analysis.peak_dbfs;
      rms = analysis.rms;
      const availableSec = Math.floor(extent.dataBytes / segmentFrameBytes) / sampleRate;
      paddedSec = Math.max(paddedSec, Math.max(0, trim.trimEndSec - availableSec));
      if (extent.dataBytes < startByte + lengthBytes) {
        segmentWarnings.push(
          `live recording audio ends before the kept interval for scene ${reprValue(sceneId)} ends ` +
            `(${availableSec.toFixed(3)}s of sidecar available; padded ${paddedSec.toFixed(3)}s of silence to the exact kept-frame duration)`,
        );
      }
      if (analysis.samples === 0) {
        segmentWarnings.push(`no PCM samples in the trimmed audio window for scene ${reprValue(sceneId)} (window padded with silence)`);
      } else if (peak === 0) {
        segmentWarnings.push(
          `silent audio for scene ${reprValue(sceneId)} (peak 0): sound assets may not have been prepared during recording; ` +
            `run horizon-prepare sounds and re-record with --audio (re-exporting cannot recover live audio)`,
        );
      } else if (peakDbfs !== null && peakDbfs < -60) {
        segmentWarnings.push(`very quiet audio for scene ${reprValue(sceneId)} (peak ${formatFilterNumber(peak)} / ${formatFilterNumber(peakDbfs)} dBFS)`);
      }
    } catch (error) {
      segmentWarnings.push(`could not measure audio peak for scene ${reprValue(sceneId)}: ${scrub(error)}`);
    }
    warnings.push(...segmentWarnings);
    segments.push({
      scene_id: sceneId,
      segment_index: segmentIndex,
      artifact_name: artifactName,
      capture_mode: trim.capture_mode ?? captureMode,
      source: segment.source,
      raw_path: segment.rawPath,
      recording_audio_path: segment.rawPath,
      processed_path: segment.processedPath,
      wav_path: segment.processedPath,
      capture_started_at_ms: segment.captureStartedAtMs ?? input.clockSync?.capture_started_at_ms ?? input.recordingAudio?.capture_started_at_ms ?? null,
      capture_stopped_at_ms: segment.captureStoppedAtMs ?? input.clockSync?.capture_stopped_at_ms ?? input.recordingAudio?.capture_stopped_at_ms ?? null,
      bytes: segment.bytes ?? input.recordingAudio?.bytes ?? null,
      segment_start_ms: trim.segmentStartMs,
      trim_start_frames: trim.trimStartFrames,
      recording_start_ms: trim.recordingStartMs,
      recording_end_ms: trim.recordingEndMs,
      trim_start_sec: trim.trimStartSec,
      trim_end_sec: trim.trimEndSec,
      captured_duration_sec: trim.capturedDurationSec,
      target_duration_sec: trim.targetDurationSec,
      video_duration_sec: trim.targetDurationSec,
      duration_sec: trim.targetDurationSec,
      padded_sec: paddedSec,
      peak,
      peak_dbfs: peakDbfs,
      rms,
      warnings: segmentWarnings,
    });
  }
  const concatArgv = buildAudioConcatArgs({
    ffmpegPath: input.ffmpegPath,
    inputs: segments.map((segment) => segment.processed_path),
    outPath: input.combinedPath,
  });
  const concatResult = await runner(concatArgv, { timeoutMs: 10 * 60 * 1000 });
  if (concatResult.code !== 0) {
    throw new HarnessError(
      `ffmpeg audio concatenation failed with code ${concatResult.code}: ${scrub((concatResult.stderr || concatResult.stdout).slice(-1000))}`,
    );
  }
  const combinedStat = await stat(input.combinedPath).catch(() => null);
  if (combinedStat === null || combinedStat.size === 0) {
    throw new HarnessError(`ffmpeg audio concatenation produced no output at ${input.combinedPath}`);
  }
  if (segments.some((segment) => segment.peak === 0)) {
    warnings.push(
      "one or more audio segments are silent (peak 0): the muxed track is the live recording as-is; " +
        "prepare sound assets with horizon-prepare sounds and re-record with --audio for audible game audio",
    );
  }
  const durationSec = segments.reduce((sum, segment) => sum + segment.target_duration_sec, 0);
  const sidecarPath = (input.segments[0] as AudioSegmentProcessingInput).rawPath;
  return {
    enabled: true,
    capture_mode: captureMode,
    audio_backend: audioBackendForCaptureMode(captureMode),
    capture_backend: audioBackendForCaptureMode(captureMode),
    backend: audioBackendForCaptureMode(captureMode),
    source,
    bitrate,
    pulse_server: input.pulseServer ?? null,
    pulseServer: input.pulseServer ?? null,
    sample_rate: sampleRate,
    channels,
    recording_audio_path: sidecarPath,
    sidecar_path: sidecarPath,
    clock_sync: input.clockSync ?? input.recordingAudio?.clock_sync ?? null,
    recording_audio: input.recordingAudio ?? null,
    segments,
    raw_files: [sidecarPath],
    files: [sidecarPath],
    processed_files: segments.map((segment) => segment.processed_path),
    combined_path: input.combinedPath,
    combined_wav_path: input.combinedPath,
    final_audio_path: input.combinedPath,
    audio_path: input.combinedPath,
    combinedPath: input.combinedPath,
    finalAudioPath: input.combinedPath,
    duration_sec: durationSec,
    total_duration_sec: durationSec,
    warnings,
  };
}

export const processAudioSegmentsWithFfmpeg = processAudioSegments;

export function buildFfmpegEncodeArgs(input: {
  ffmpegPath: string;
  fps: number;
  pattern: string;
  crf: number;
  outPath: string;
  /**
   * Combined WAV audio track to mux (`--audio` only). When set, the
   * encode maps the sequence video + this audio input and encodes
   * AAC (`-map 0:v -map 1:a -c:a aac`); without it the argv is the
   * legacy video-only encode, byte for byte.
   */
  audioPath?: string;
  /** AAC bitrate for the muxed track (default {@link DEFAULT_AUDIO_BITRATE}). */
  audioBitrate?: string;
}): string[] {
  const argv = [
    input.ffmpegPath,
    "-y",
    "-framerate",
    String(input.fps),
    "-i",
    input.pattern,
  ];
  if (input.audioPath !== undefined) {
    if (!input.audioPath.trim()) {
      throw new UsageError("audio path for the ffmpeg encode must be nonempty when audio muxing is requested");
    }
    argv.push("-i", input.audioPath);
  }
  argv.push(
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-crf",
    String(Math.trunc(input.crf)),
    "-r",
    String(input.fps),
  );
  if (input.audioPath !== undefined) {
    argv.push(
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-c:a",
      "aac",
      "-b:a",
      validateAudioBitrate(input.audioBitrate ?? DEFAULT_AUDIO_BITRATE),
    );
  }
  argv.push(input.outPath);
  return argv;
}

/** Normalized view of a tolerant `export status` reply. */
export interface ExportStatusInfo {
  /** Hold-mode export awaiting a step: no step queued or running, not complete. */
  held: boolean;
  /** A step is queued but not yet running/finished. */
  queued: boolean;
  /** A step/export is actively running. */
  running: boolean;
  /** Queued or running (any export work in flight). */
  active: boolean;
  /** No work in flight and the export drained, or all frames are done. */
  idle: boolean;
  /** All requested frames are done (`frames_done >= frames_total`). */
  complete: boolean;
  state: string | null;
  frames_done: number | null;
  frames_total: number | null;
  frames_remaining: number | null;
}

const EXPORT_HELD_STATES = new Set(["held", "hold", "holding"]);
const EXPORT_QUEUED_STATES = new Set(["queued", "queueing", "queuing"]);
const EXPORT_RUNNING_STATES = new Set([
  "running",
  "exporting",
  "busy",
  "working",
  "in_progress",
  "inprogress",
  "active",
  "stepping",
  "processing",
  "draining",
]);
const EXPORT_DRAINING_STATES = new Set(["draining"]);
const EXPORT_IDLE_STATES = new Set(["idle", "done", "finished", "complete", "completed", "stopped"]);

function boolLike(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value !== 0;
  if (typeof value === "string") {
    const lowered = value.trim().toLowerCase();
    if (["true", "1", "yes", "y"].includes(lowered)) return true;
    if (["false", "0", "no", "n", ""].includes(lowered)) return false;
  }
  return null;
}

function firstBoolField(record: Record<string, unknown>, keys: string[]): boolean | null {
  for (const key of keys) {
    const value = boolLike(record[key]);
    if (value !== null) return value;
  }
  return null;
}

function firstNumberField(record: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    // `metricNumber` is declared below; function declarations hoist.
    const value = metricNumber(record[key]);
    if (value !== null) return value;
  }
  return null;
}

function normalizeExportState(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return normalized === "" ? null : normalized;
}

/**
 * Parse an `export status` reply into held/queued/running/idle/complete.
 * `held` means a hold-mode export is waiting for the next `export step`
 * (nothing queued or running, and not all frames done); it is distinct
 * from the final drained `idle`/`complete` state reached once every
 * requested frame has been exported. Queued/running work always wins
 * over held. Legacy shapes (`{exporting:false}`, `frames_remaining:0`,
 * plain-text replies) are still understood.
 *
 * Real Horizon replies are session-level plus step-level: while correctly
 * held they look like `{active:true, held:true, queued:0, state:"running",
 * frames_written:0, frames:56, ...}`. There `state:"running"`/`active:true`
 * only say the export *session* exists; the explicit step-level
 * `held`/`queued` fields say whether a step is queued/running. Those
 * step-level fields therefore win over the session-level signals (except
 * `state:"draining"`, which means output is still draining and is never
 * held). Progress comes from `frames_written`/`frames_submitted` when the
 * legacy `frames_done` synonyms are absent.
 */
export function parseExportStatus(reply: unknown): ExportStatusInfo {
  const empty: ExportStatusInfo = {
    held: false,
    queued: false,
    running: false,
    active: false,
    idle: false,
    complete: false,
    state: null,
    frames_done: null,
    frames_total: null,
    frames_remaining: null,
  };
  let parsed: unknown = reply;
  if (typeof parsed === "string") parsed = tryJson(parsed, parsed);
  if (typeof parsed === "string") {
    const text = parsed.toLowerCase();
    const queued = /\bqueued\b|\bqueue\b/.test(text);
    const running = /\b(running|exporting|busy|working|in[_ ]progress|stepping|draining)\b/.test(text);
    const idleWord = /\b(idle|done|finished|complete|completed|stopped)\b/.test(text);
    const heldWord = /\b(held|hold|holding)\b/.test(text);
    const held = heldWord && !queued && !running && !idleWord;
    return {
      ...empty,
      held,
      queued,
      running,
      active: queued || running,
      idle: !held && !queued && !running && idleWord,
      complete: !held && !queued && !running && idleWord,
    };
  }
  const unwrapped = unwrapStatusReply(parsed);
  if (!isPlainObject(unwrapped)) return empty;
  const record = unwrapped as Record<string, unknown>;
  const state = normalizeExportState(record["state"] ?? record["status"] ?? record["phase"]);
  const framesDone = firstNumberField(record, [
    "frames_done",
    "frames_written",
    "completed_frames",
    "frames_completed",
    "done_frames",
    "exported_frames",
    "frames_exported",
    "frames_submitted",
  ]);
  const framesTotal = firstNumberField(record, ["frames_total", "total_frames", "requested_frames", "expected_frames", "frames"]);
  const framesRemaining = firstNumberField(record, [
    "frames_remaining",
    "remaining_frames",
    "remaining",
    "pending_frames",
    "frames_pending",
  ]);
  const completeByFrames =
    framesTotal !== null && framesTotal > 0 && framesDone !== null && framesDone >= framesTotal;

  const queuedField = firstBoolField(record, [
    "queued",
    "is_queued",
    "step_queued",
    "queued_step",
    "has_queued_step",
    "pending_step",
  ]);
  const queuedFrames = firstNumberField(record, ["queued_frames", "frames_queued", "queued_count", "queued_steps"]);
  const hasQueuedField = queuedField !== null || queuedFrames !== null;
  const explicitQueued = queuedField === true || (queuedFrames !== null && queuedFrames > 0);
  const stateQueued = state !== null && EXPORT_QUEUED_STATES.has(state);

  const runningField = firstBoolField(record, [
    "running",
    "exporting",
    "busy",
    "working",
    "in_progress",
    "inProgress",
    "active",
    "is_exporting",
    "is_running",
  ]);
  // Step-level running fields only: unlike `runningField`, this excludes the
  // session-level `active` flag (and the session-level `state` string is
  // handled separately below).
  const stepRunningField = firstBoolField(record, [
    "running",
    "exporting",
    "busy",
    "working",
    "in_progress",
    "inProgress",
    "is_exporting",
    "is_running",
  ]);
  const sessionActiveField = firstBoolField(record, ["active", "is_active"]);
  const stateRunning = state !== null && EXPORT_RUNNING_STATES.has(state);
  const isDraining = state !== null && EXPORT_DRAINING_STATES.has(state);

  const heldField = firstBoolField(record, ["held", "is_held", "hold_mode", "hold", "holding"]);
  let explicitHeld: boolean;
  if (heldField !== null) explicitHeld = heldField;
  else explicitHeld = state !== null && EXPORT_HELD_STATES.has(state);

  // Real Horizon replies carry both step-level fields (`held`, numeric
  // `queued`) alongside session-level `state:"running"`/`active:true`.
  // When the step-level state is explicit (both fields present, an explicit
  // `held:true`, or a queued step), it decides held/queued and the
  // session-level signals must not mark the step running. A draining
  // session is the exception: it is running work, never held, even if a
  // legacy `held` field is still true.
  const explicitStepGate =
    !isDraining && ((heldField !== null && hasQueuedField) || heldField === true || explicitQueued);
  let queued: boolean;
  let running: boolean;
  if (isDraining) {
    queued = hasQueuedField ? explicitQueued : stateQueued;
    running = true;
  } else if (explicitStepGate) {
    queued = hasQueuedField ? explicitQueued : stateQueued;
    // Neither held nor queued with a live session is the one explicit case
    // where the session signals describe a currently executing step.
    running =
      stepRunningField === true ||
      (heldField === false && !queued && stepRunningField !== false && (sessionActiveField === true || stateRunning));
  } else {
    queued = explicitQueued || stateQueued;
    running = runningField === true || stateRunning;
  }

  const stateIdle = state !== null && EXPORT_IDLE_STATES.has(state);
  const complete = completeByFrames || stateIdle;
  const held = explicitHeld && !queued && !running && !complete && !isDraining;
  // Legacy inactive replies (`{exporting:false}`, `{active:false}`,
  // `frames_remaining:0`) read as idle, but never as held: hold mode is
  // reported explicitly via `held`/`state:"held"`.
  const legacyInactive =
    !explicitHeld &&
    !stateIdle &&
    !completeByFrames &&
    (runningField === false || framesRemaining === 0) &&
    !(framesRemaining !== null && framesRemaining > 0);
  const idle = !held && !queued && !running && (stateIdle || completeByFrames || legacyInactive);
  return {
    held,
    queued,
    running,
    active: queued || running,
    idle,
    complete: idle && (completeByFrames || stateIdle),
    state,
    frames_done: framesDone,
    frames_total: framesTotal,
    frames_remaining: framesRemaining,
  };
}

export const parseExportStatusReply = parseExportStatus;

/** True only for the intermediate hold state awaiting the next step. */
export function exportStatusIsHeld(reply: unknown): boolean {
  return parseExportStatus(reply).held;
}

export const exportStatusHeld = exportStatusIsHeld;
export const isExportHeld = exportStatusIsHeld;

/** Idle detection for tolerant `export status` replies (final drained state). */
export function exportStatusIsIdle(reply: unknown): boolean {
  return parseExportStatus(reply).idle;
}

export const exportStatusIsComplete = (reply: unknown): boolean => parseExportStatus(reply).complete;

/**
 * Settled detection for tolerant `studio replay status` replies.
 * Settled means: not seeking/loading/buffering, and the reported
 * position is *near* the seek target (within `toleranceMs` in both
 * directions). A position far past the target (e.g. still at the
 * end of the recording after a seek that never took effect) does
 * not count, and neither does a reply with no usable position —
 * without one there is nothing to verify proximity against.
 */
export function replayStatusIsSettled(reply: unknown, seekMs: number, toleranceMs = 1000): boolean {
  let parsed: unknown = reply;
  if (typeof parsed === "string") parsed = tryJson(parsed, null);
  if (!isPlainObject(parsed)) return false;
  for (const key of ["seeking", "loading", "buffering"]) {
    if (parsed[key] === true) return false;
  }
  const state = parsed["state"] ?? parsed["status"];
  if (typeof state === "string") {
    const lowered = state.trim().toLowerCase();
    if (["seeking", "loading", "buffering", "connecting"].includes(lowered)) return false;
  }
  const position = metricNumber(
    deepGet(
      parsed,
      "position_ms",
      "positionMs",
      "current_ms",
      "currentMs",
      "playback_ms",
      "time_ms",
      "elapsed_ms",
    ),
  );
  if (position === null) return false;
  const target = Number(seekMs);
  if (!Number.isFinite(target)) return false;
  return Math.abs(position - target) <= Math.max(0, toleranceMs);
}

/**
 * Numeric replay position (ms) from a tolerant `studio replay
 * status` reply, or null when no usable position is reported.
 */
export function replayStatusPositionMs(reply: unknown): number | null {
  let parsed: unknown = reply;
  if (typeof parsed === "string") parsed = tryJson(parsed, null);
  if (!isPlainObject(parsed)) return null;
  return metricNumber(
    deepGet(
      parsed,
      "position_ms",
      "positionMs",
      "current_ms",
      "currentMs",
      "playback_ms",
      "time_ms",
      "elapsed_ms",
    ),
  );
}

/**
 * Whether a tolerant `studio replay status` reply reports an active
 * replay driver (a replay is open), as opposed to no/inactive
 * replay. An explicit `active` flag wins; otherwise paused /
 * finished / positioned states still count as an open driver (a
 * finished-but-open replay at the end position is seekable), while
 * idle/stopped/closed/none states and bare `{ok:true}` do not.
 */
export function replayStatusIsActive(reply: unknown): boolean {
  let parsed: unknown = reply;
  if (typeof parsed === "string") parsed = tryJson(parsed, null);
  if (typeof parsed === "string") {
    const lowered = parsed.toLowerCase();
    if (/\binactive\b/.test(lowered) || /active\s*[:=]\s*false/.test(lowered)) return false;
    if (/active\s*[:=]\s*true/.test(lowered)) return true;
    if (/\b(paused|playing|seeking|buffering)\b/.test(lowered) && !/\bno replay\b|\bnot open\b/.test(lowered)) {
      return true;
    }
    return false;
  }
  const unwrapped = unwrapStatusReply(parsed);
  if (!isPlainObject(unwrapped)) return false;
  const root = unwrapped as Record<string, unknown>;
  const candidates: Record<string, unknown>[] = [root];
  if (isPlainObject(root["replay"])) candidates.push(root["replay"] as Record<string, unknown>);
  const inactiveStates = new Set(["idle", "stopped", "closed", "none", "no_replay", "inactive", "off"]);
  const activeStates = new Set([
    "playing",
    "paused",
    "seeking",
    "buffering",
    "loading",
    "open",
    "ready",
    "finished",
    "done",
    "active",
    "running",
  ]);
  for (const candidate of candidates) {
    const activeField = firstBoolField(candidate, ["active", "is_active"]);
    if (activeField !== null) return activeField;
  }
  for (const candidate of candidates) {
    for (const key of ["is_open", "open", "playing", "running", "loaded", "has_replay", "driver_active"]) {
      const value = boolLike(candidate[key]);
      if (value === true) return true;
    }
    const state = normalizeExportState(candidate["state"] ?? candidate["status"]);
    if (state !== null) {
      if (inactiveStates.has(state)) return false;
      if (activeStates.has(state)) return true;
    }
    if (replayStatusPositionMs(candidate) !== null) return true;
    for (const key of ["paused", "finished", "seeking", "playing"]) {
      if (candidate[key] !== undefined) return true;
    }
  }
  return false;
}

export const replayIsActive = replayStatusIsActive;

function metricNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function unwrapStatusReply(reply: unknown): unknown {
  let parsed: unknown = typeof reply === "string" ? tryJson(reply, null) : reply;
  for (let guard = 0; guard < 5; guard += 1) {
    if (!isPlainObject(parsed)) break;
    const envelope = parsed as Record<string, unknown>;
    const key = ["reply", "result", "output", "value", "response"].find((candidate) => candidate in envelope);
    if (!key) break;
    const inner = envelope[key];
    if (isPlainObject(inner) || Array.isArray(inner)) parsed = inner;
    else if (typeof inner === "string") parsed = tryJson(inner, null);
    else break;
    if (parsed === null) break;
  }
  return parsed;
}

function statusFieldIsFalsy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") return true;
  if (typeof value === "string") return ["0", "false", "no", "none"].includes(value.trim().toLowerCase());
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/**
 * Default scene-aware replay readiness tolerances (blocks) for the
 * strict pure helpers ({@link playerPositionIsClose} /
 * {@link replayWorldIsReady} when no tolerance is supplied).
 */
export const REPLAY_POSITION_HORIZONTAL_TOLERANCE = 5;
export const REPLAY_POSITION_VERTICAL_TOLERANCE = 8;
export const EXPECTED_PLAYER_HORIZONTAL_TOLERANCE = REPLAY_POSITION_HORIZONTAL_TOLERANCE;
export const EXPECTED_PLAYER_VERTICAL_TOLERANCE = REPLAY_POSITION_VERTICAL_TOLERANCE;
/**
 * Vertical tolerance used by the export replay readiness wait
 * ({@link waitForReplayWorldReady} / {@link exportSceneSegment})
 * when the caller does not explicitly request a vertical tolerance.
 *
 * Effectively unbounded (`Infinity`, beyond any world height):
 * while the replay is paused for readiness the local replay body
 * still simulates/falls, so its Y can be far from the expected
 * baked start pose / vantage (real exports: expected y=95 but
 * status y=68) even when x/z and the streamed chunk columns are
 * exactly right. Horizontal x/z is the reliable
 * scene-transition signal and is the dimension that matters for
 * chunk-column streaming, so export readiness keeps the
 * horizontal check and ignores vertical mismatch by default.
 * Callers that want the strict check can still pass an explicit
 * vertical tolerance (e.g. `REPLAY_POSITION_VERTICAL_TOLERANCE`).
 * Note this only relaxes the readiness gate: baked replay-mode
 * rendering from a fallen body stays fragile (pose mode, which
 * renders from deterministic client camera poses, is the
 * production export mode and needs no keepalive).
 */
export const EXPORT_REPLAY_VERTICAL_TOLERANCE = Number.POSITIVE_INFINITY;
export const REPLAY_EXPORT_VERTICAL_TOLERANCE = EXPORT_REPLAY_VERTICAL_TOLERANCE;
/** Scene-aware replay waits require repeated ready polls over a minimum elapsed time. */
export const REPLAY_READY_MIN_CONSECUTIVE_POLLS = 2;
export const REPLAY_READY_MIN_ELAPSED_MS = 2000;

export interface PlayerPositionOptions {
  expectedPosition?: readonly number[] | number[] | null;
  expectedPlayerPosition?: readonly number[] | number[] | null;
  vantage?: readonly number[] | number[] | null;
  bodyPosition?: readonly number[] | number[] | null;
  playerName?: string;
  positionToleranceHorizontal?: number;
  positionToleranceVertical?: number;
  horizontalTolerance?: number;
  verticalTolerance?: number;
  horizontalToleranceBlocks?: number;
  verticalToleranceBlocks?: number;
  /**
   * When true, readiness does not require `terrain_loading` /
   * `pending_uploads` to be idle (player presence, `chunks > 0`, and
   * the position check still apply). Export replay readiness uses
   * this (see {@link waitForReplayWorldReady}); the pure helper's
   * default stays strict.
   */
  ignoreTerrainBusy?: boolean;
  /**
   * Inverse spelling of {@link ignoreTerrainBusy}: `false` means
   * terrain busy fields are ignored, `true` (the default) requires
   * them idle. `ignoreTerrainBusy`, when set, wins.
   */
  requireTerrainIdle?: boolean;
  /**
   * When true, readiness does not require the player position to be
   * near the expected (shot-start) position; player presence and
   * `chunks > 0` (plus the terrain checks above, unless ignored)
   * still gate. Export warmup-shifted seeks use this: the capture
   * starts `warmup_ms` *before* the segment start, where the
   * replayed body is still at the pre-path vantage/staging (or the
   * previous scene), so requiring the shot-start pose there would
   * never pass. Default (unset/`false`) keeps the strict
   * expected-position gate.
   */
  ignoreExpectedPosition?: boolean;
  /** Alias for {@link ignoreExpectedPosition}. */
  skipExpectedPositionCheck?: boolean;
}

/**
 * Whether readiness should ignore `terrain_loading` /
 * `pending_uploads`. Default (neither option set) is strict: false.
 * The export replay wait supplies its own default; see
 * {@link waitForReplayWorldReady}.
 */
export function resolveIgnoreTerrainBusy(opts?: PlayerPositionOptions | null): boolean {
  if (opts?.ignoreTerrainBusy !== undefined) return opts.ignoreTerrainBusy === true;
  if (opts?.requireTerrainIdle !== undefined) return opts.requireTerrainIdle === false;
  return false;
}

export const terrainBusyShouldBeIgnored = resolveIgnoreTerrainBusy;

/**
 * Whether readiness should skip the expected-player-position gate.
 * Default (neither option set) is strict: false. The export
 * segment path sets this for warmup-shifted seeks only (see
 * {@link PlayerPositionOptions.ignoreExpectedPosition}).
 */
export function resolveIgnoreExpectedPosition(opts?: PlayerPositionOptions | null): boolean {
  if (opts?.ignoreExpectedPosition !== undefined) return opts.ignoreExpectedPosition === true;
  if (opts?.skipExpectedPositionCheck !== undefined) return opts.skipExpectedPositionCheck === true;
  return false;
}

export const expectedPositionShouldBeIgnored = resolveIgnoreExpectedPosition;
export const shouldIgnoreExpectedPosition = resolveIgnoreExpectedPosition;

export function resolveExpectedPlayerPosition(
  source?: PlayerPositionOptions | readonly number[] | number[] | null,
): [number, number, number] | null {
  if (Array.isArray(source)) {
    return source.length >= 3 ? numericTriple(source) : null;
  }
  if (!source) return null;
  const opts = source as PlayerPositionOptions;
  for (const candidate of [opts.expectedPlayerPosition, opts.expectedPosition, opts.vantage, opts.bodyPosition]) {
    if (Array.isArray(candidate) && candidate.length >= 3) {
      const triple = numericTriple(candidate);
      if (triple) return triple;
    }
  }
  return null;
}

/**
 * Expected replayed-body position for one manifest segment: the baked
 * camera-path `start_pose` when the segment has one (the body was
 * teleported along the path during the `preroll_ms` head that
 * precedes the segment-start capture, so the pose at the pre-roll
 * time is where it is at the segment start in replay), otherwise the
 * scene vantage fallback for old recordings without baked motion.
 */
export function expectedReplayPositionForSegment(
  segment: { camera_path?: CameraPathMetadata | null } | null | undefined,
  fallbackVantage?: readonly number[] | number[] | null,
): [number, number, number] | null {
  const startPose = segment?.camera_path?.start_pose;
  if (Array.isArray(startPose) && startPose.length >= 3) {
    const triple = numericTriple(startPose);
    if (triple) return triple;
  }
  if (Array.isArray(fallbackVantage) && fallbackVantage.length >= 3) return numericTriple(fallbackVantage);
  return null;
}

export const resolveExpectedReplayPosition = expectedReplayPositionForSegment;
export const exportExpectedPositionForSegment = expectedReplayPositionForSegment;

function numericTriple(value: readonly unknown[]): [number, number, number] | null {
  const values = [metricNumber(value[0]), metricNumber(value[1]), metricNumber(value[2])];
  return values.every((entry) => entry !== null) ? (values as [number, number, number]) : null;
}

function positionFromValue(value: unknown): [number, number, number] | null {
  if (Array.isArray(value) && value.length >= 3) return numericTriple(value);
  if (isPlainObject(value)) {
    const record = value as Record<string, unknown>;
    const xyz = [
      metricNumber(record["x"] ?? record["X"]),
      metricNumber(record["y"] ?? record["Y"]),
      metricNumber(record["z"] ?? record["Z"]),
    ];
    if (xyz.every((entry) => entry !== null)) return xyz as [number, number, number];
  }
  return null;
}

/**
 * Best-effort `[x, y, z]` from a native `status` reply's player:
 * `status.player.position` (array or `{x,y,z}`), `player.pos`/`location`,
 * a `players[]` entry (name-filtered when `playerName` is given), or a
 * root-level position. Returns null when no usable position is present.
 */
export function extractPlayerPosition(reply: unknown, playerName?: string): [number, number, number] | null {
  const parsed = unwrapStatusReply(reply);
  if (!isPlainObject(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  const candidates: unknown[] = [];
  const player = root["player"];
  if (Array.isArray(player)) candidates.push(...player);
  else if (player !== undefined) candidates.push(player);
  if (Array.isArray(root["players"])) candidates.push(...(root["players"] as unknown[]));
  candidates.push(root);
  for (const candidate of candidates) {
    if (!isPlainObject(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    const name = record["name"];
    if (playerName !== undefined && name !== null && name !== undefined && String(name) !== playerName) continue;
    for (const key of ["position", "pos", "location", "coordinates", "coords"]) {
      const position = positionFromValue(record[key]);
      if (position) return position;
    }
    const direct = positionFromValue(record);
    if (direct) return direct;
  }
  return null;
}

export const playerPositionFromStatus = extractPlayerPosition;
export const statusPlayerPosition = extractPlayerPosition;
export const extractStatusPlayerPosition = extractPlayerPosition;

export interface PositionTolerance {
  horizontal?: number;
  vertical?: number;
}

/**
 * Horizontal (XZ) distance <= horizontal tolerance and |dy| <=
 * vertical tolerance. Defaults are the strict 5 horizontal / 8
 * vertical blocks; pass an explicit vertical tolerance (e.g.
 * {@link EXPORT_REPLAY_VERTICAL_TOLERANCE}) for the export replay
 * readiness semantics, which ignore vertical mismatch.
 */
export function playerPositionIsClose(
  actual: readonly number[] | null | undefined,
  expected: readonly number[] | null | undefined,
  horizontalOrOptions: number | PositionTolerance = REPLAY_POSITION_HORIZONTAL_TOLERANCE,
  verticalTolerance: number = REPLAY_POSITION_VERTICAL_TOLERANCE,
): boolean {
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length < 3 || expected.length < 3) return false;
  const actualTriple = numericTriple(actual);
  const expectedTriple = numericTriple(expected);
  if (!actualTriple || !expectedTriple) return false;
  const horizontal =
    typeof horizontalOrOptions === "number" ? horizontalOrOptions : (horizontalOrOptions.horizontal ?? REPLAY_POSITION_HORIZONTAL_TOLERANCE);
  const vertical =
    typeof horizontalOrOptions === "number" ? verticalTolerance : (horizontalOrOptions.vertical ?? REPLAY_POSITION_VERTICAL_TOLERANCE);
  const horizontalDistance = Math.hypot(actualTriple[0] - expectedTriple[0], actualTriple[2] - expectedTriple[2]);
  return horizontalDistance <= horizontal && Math.abs(actualTriple[1] - expectedTriple[1]) <= vertical;
}

export const isPlayerPositionClose = playerPositionIsClose;
export const positionWithinTolerance = playerPositionIsClose;

function expectedPositionFromOptions(
  source?: PlayerPositionOptions | readonly number[] | number[] | null,
): PlayerPositionOptions | null {
  if (Array.isArray(source)) return source.length >= 3 ? { expectedPosition: source } : null;
  return (source as PlayerPositionOptions | undefined | null) ?? null;
}

/**
 * World-ready detection for native `status` replies: a player is present,
 * chunks are loaded (> 0), and terrain loading / pending uploads are idle.
 * When an expected player position is supplied (array, or options with
 * `expectedPlayerPosition`/`expectedPosition`/`vantage`), the player's
 * reported position must also be close to it (default <= 5 blocks
 * horizontal, <= 8 vertical), so stale readiness from the previous
 * scene cannot pass after a replay seek. This pure helper keeps
 * that strict default; the export readiness wait
 * ({@link waitForReplayWorldReady}) passes
 * {@link EXPORT_REPLAY_VERTICAL_TOLERANCE} by default instead,
 * because a paused replay body can fall vertically while its x/z
 * (and chunk columns) are already correct. Callers may pass
 * `ignoreTerrainBusy: true` (or `requireTerrainIdle: false`) to skip
 * the terrain-loading / pending-uploads checks — export replay
 * readiness does, because a paused replay can report
 * `terrain_loading` forever even with the scene's chunks present,
 * and the discarded export warmup head (see
 * {@link DEFAULT_EXPORT_WARMUP_MS}) lets terrain finish meshing
 * after the export starts instead. Callers may also pass
 * `ignoreExpectedPosition: true` to skip the expected-position
 * check entirely (player/chunk checks still apply) — the export
 * segment path does this for warmup-shifted seeks, whose capture
 * position intentionally precedes the baked body/path start, so
 * the shot-start pose cannot be required there. The default here
 * stays strict when the option is unset.
 */
export function replayWorldIsReady(
  reply: unknown,
  expectedOrOpts?: readonly number[] | number[] | PlayerPositionOptions | null,
  maybeOpts?: PlayerPositionOptions,
): boolean {
  const parsed = unwrapStatusReply(reply);
  if (!isPlainObject(parsed)) return false;
  const player = deepGet(parsed, "player");
  if (player === null || player === undefined || player === false || player === "") return false;
  if (Array.isArray(player) && player.length === 0) return false;
  if (isPlainObject(player) && Object.keys(player).length === 0) return false;
  if (typeof player === "string" && player.trim() === "") return false;
  const chunks = metricNumber(deepGet(parsed, "chunks", "chunk_count", "loaded_chunks", "chunkCount"));
  if (chunks === null || chunks <= 0) return false;
  const expectedOpts = expectedPositionFromOptions(expectedOrOpts);
  const opts: PlayerPositionOptions | null =
    expectedOpts || maybeOpts ? { ...(expectedOpts ?? {}), ...(maybeOpts ?? {}) } : null;
  if (!resolveIgnoreTerrainBusy(opts)) {
    if (!statusFieldIsFalsy(deepGet(parsed, "terrain_loading", "terrainLoading"))) return false;
    if (!statusFieldIsFalsy(deepGet(parsed, "pending_uploads", "pendingUploads"))) return false;
  }
  const expected = resolveExpectedPlayerPosition(opts ?? (Array.isArray(expectedOrOpts) ? expectedOrOpts : null));
  if (expected && !resolveIgnoreExpectedPosition(opts)) {
    // Player name is a preference only: a replayed recording may carry
    // the body name from record time, which can differ from the export
    // invocation's `--name` in --skip-record runs.
    const actual =
      extractPlayerPosition(parsed, opts?.playerName ?? maybeOpts?.playerName) ?? extractPlayerPosition(parsed);
    if (!actual) return false;
    return playerPositionIsClose(actual, expected, {
      horizontal:
        opts?.positionToleranceHorizontal ?? opts?.horizontalTolerance ?? opts?.horizontalToleranceBlocks,
      vertical: opts?.positionToleranceVertical ?? opts?.verticalTolerance ?? opts?.verticalToleranceBlocks,
    });
  }
  return true;
}

export const nativeStatusIsWorldReady = replayWorldIsReady;
export const replayWorldReady = replayWorldIsReady;

export interface SceneEntityEvidence {
  expected_kinds: string[];
  present_kinds: string[];
  missing_kinds: string[];
  count_by_kind: Record<string, number>;
  matched_count: number;
  total_tracked: number;
  warnings: string[];
  failed: boolean;
}

/**
 * Evaluate `mobs 100000` evidence for one scene. Fails only when none of
 * the expected kinds are visible near the scene center; partial visibility
 * is recorded as warnings.
 */
export function evaluateSceneEntityEvidence(
  payload: unknown,
  sceneOrKinds: Scene | { expected_kinds?: unknown; center?: unknown; id?: unknown } | string[],
  centerOverride?: unknown,
): SceneEntityEvidence {
  const isSceneObject = isPlainObject(sceneOrKinds);
  const expectedRaw: unknown = Array.isArray(sceneOrKinds)
    ? sceneOrKinds
    : isSceneObject
      ? (sceneOrKinds as { expected_kinds?: unknown }).expected_kinds
      : [];
  const center: unknown = centerOverride ?? (isSceneObject ? (sceneOrKinds as { center?: unknown }).center : undefined);
  const evaluation = evaluateEntityVisibility(payload, expectedRaw, center, ENTITY_MATCH_RADIUS);
  const sceneId = isSceneObject && !Array.isArray(sceneOrKinds) ? String((sceneOrKinds as { id?: unknown }).id ?? "scene") : "scene";
  const warnings = evaluation.missing_kinds.map(
    (kind) => `expected kind ${kind} not visible near ${sceneId} after staging`,
  );
  return {
    expected_kinds: evaluation.expected_kinds,
    present_kinds: evaluation.present_kinds,
    missing_kinds: evaluation.missing_kinds,
    count_by_kind: evaluation.count_by_kind,
    matched_count: evaluation.matched_count,
    total_tracked: evaluation.total_tracked,
    warnings,
    failed: evaluation.expected_kinds.length > 0 && evaluation.present_kinds.length === 0,
  };
}

export const evaluateEntityEvidence = evaluateSceneEntityEvidence;
export const assessSceneEntityEvidence = evaluateSceneEntityEvidence;

export interface ProofFrameAnalysis {
  path: string;
  label: string;
  index: number;
  mean_brightness: number | null;
  stddev: number | null;
  classification: string;
  suspicious: boolean;
  bytes?: number;
  /** SHA-256 hex of the exact file bytes, when readable. */
  hash?: string | null;
  sha256?: string | null;
}

export interface ProofFrameMetrics {
  mean_brightness?: unknown;
  mean?: unknown;
  stddev?: unknown;
  classification?: unknown;
  label?: unknown;
  index?: unknown;
  bytes?: unknown;
  hash?: unknown;
  sha256?: unknown;
  digest?: unknown;
  content_hash?: unknown;
  checksum?: unknown;
  /** Exact frame bytes (Uint8Array/Buffer/byte array), when available. */
  data?: unknown;
  content?: unknown;
}

export interface ProofFrameEvaluation {
  failed: boolean;
  suspicious: boolean;
  all_suspicious: boolean;
  passed: boolean;
  suspicious_count: number;
  sampled_count: number;
  /** The first sampled (first kept) frame is suspicious (near-black/flat). */
  first_suspicious?: boolean;
  first_frame_suspicious?: boolean;
  opening_suspicious?: boolean;
  /** Every sampled frame (>= 2) carries the same exact-bytes hash. */
  all_identical?: boolean;
  identical?: boolean;
  static?: boolean;
  distinct_hashes?: number;
}

/** SHA-256 hex digest of exact frame bytes. */
export function hashFrameBytes(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export const sha256Hex = hashFrameBytes;
export const hashBytes = hashFrameBytes;

function proofFrameIdentity(frame: ProofFrameMetrics | string | Uint8Array): string | null {
  if (frame instanceof Uint8Array) return `hash:${hashFrameBytes(frame)}`;
  if (typeof frame === "string" || !isPlainObject(frame)) return null;
  const record = frame as Record<string, unknown>;
  for (const key of ["hash", "sha256", "digest", "content_hash", "contentHash", "checksum"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return `hash:${value.trim().toLowerCase()}`;
    if (typeof value === "number" && Number.isFinite(value)) return `hash:${String(value)}`;
  }
  for (const key of ["data", "content", "bytes_data", "raw", "frame_bytes"]) {
    const value = record[key];
    if (value instanceof Uint8Array) return `hash:${hashFrameBytes(value)}`;
    if (Array.isArray(value) && value.every((entry) => typeof entry === "number")) {
      return `hash:${hashFrameBytes(Uint8Array.from(value as number[]))}`;
    }
    if (typeof value === "string" && value !== "") return `bytes:${value}`;
  }
  // `bytes` is a size when numeric (the normal proof-analysis shape);
  // only byte-like values count as exact content identity.
  const bytesValue = record["bytes"];
  if (bytesValue instanceof Uint8Array) return `hash:${hashFrameBytes(bytesValue)}`;
  return null;
}

export function proofFrameHash(frame: ProofFrameMetrics | string | Uint8Array): string | null {
  const identity = proofFrameIdentity(frame);
  return identity && identity.startsWith("hash:") ? identity.slice("hash:".length) : identity;
}

/**
 * True when at least two sampled frames are present and every one has
 * the same exact-bytes identity (hash or raw bytes). Frames without a
 * hash/content identity simply do not participate.
 */
export function allProofFramesIdentical(frames: Array<ProofFrameMetrics | string | Uint8Array>): boolean {
  if (frames.length < 2) return false;
  const identities = frames.map((frame) => proofFrameIdentity(frame));
  return identities.every((identity) => identity !== null) && new Set(identities).size === 1;
}

export const proofFramesAreIdentical = allProofFramesIdentical;
export const proofFramesAreStatic = allProofFramesIdentical;
export const allProofFramesStatic = allProofFramesIdentical;

/** True when metrics are near-black or flat (low variance). */
export function isSuspiciousProofFrame(metrics: ProofFrameMetrics | string | null | undefined): boolean {
  if (metrics === null || metrics === undefined) return false;
  if (typeof metrics === "string") {
    const lowered = metrics.toLowerCase();
    return lowered.includes("near_black") || lowered.includes("low_variance") || lowered.includes("flat");
  }
  if (!isPlainObject(metrics)) return false;
  const mean = metricNumber(metrics.mean_brightness ?? metrics.mean);
  const stddev = metricNumber(metrics.stddev);
  const classification =
    typeof metrics.classification === "string" && metrics.classification.trim() !== ""
      ? metrics.classification.toLowerCase()
      : classifyScreenshotMetrics(mean ?? undefined, stddev ?? undefined, metrics.bytes);
  if (
    classification.includes("near_black") ||
    classification.includes("low_variance") ||
    classification.includes("flat")
  ) {
    return true;
  }
  if (mean !== null && mean < NEAR_BLACK_MEAN) return true;
  if (stddev !== null && stddev < LOW_VARIANCE_STDDEV) return true;
  return false;
}

/**
 * Segment verdict: fail when every sampled proof frame is suspicious
 * (near-black or flat), *or* when the first sampled (first kept)
 * frame is suspicious — a dark/flat opening frame fails even if the
 * middle/last frames are healthy, because the segment would ship
 * with a black opening (e.g. the village replay-time dark opening,
 * immune to pose tuning and shifted warmup, which production now
 * trims via `trim_start_ms`) — *or* when every
 * sampled frame (>= 2, all with a hash/content identity) is
 * byte-identical/static — even if the frames are bright and varied,
 * identical exports mean the camera never moved (e.g. 56 identical
 * frames). A merely dark-but-varied scene (mean/stddev above the
 * suspicious thresholds) passes, as does a segment whose first kept
 * frame is healthy even if a later sampled frame is suspicious.
 * Proof frames are sampled first/middle/last (see
 * {@link selectProofFrames}), so the first element is the first kept
 * frame; an explicit `label: "first"` / `index: 0` takes precedence
 * when present.
 */
export function evaluateProofFrames(
  frames: Array<ProofFrameMetrics | string | Uint8Array>,
): ProofFrameEvaluation {
  const frameIsSuspicious = (frame: ProofFrameMetrics | string | Uint8Array): boolean =>
    frame instanceof Uint8Array ? false : isSuspiciousProofFrame(frame);
  const suspiciousCount = frames.filter(frameIsSuspicious).length;
  const allSuspicious = frames.length > 0 && suspiciousCount === frames.length;
  const firstFrame =
    frames.find(
      (frame) =>
        isPlainObject(frame) &&
        ((typeof frame["label"] === "string" && frame["label"].toLowerCase() === "first") || frame["index"] === 0),
    ) ?? frames[0];
  const firstSuspicious = firstFrame !== undefined && frameIsSuspicious(firstFrame);
  const identities = frames.map((frame) => proofFrameIdentity(frame)).filter((identity) => identity !== null);
  const allIdentical = allProofFramesIdentical(frames);
  const failed = allSuspicious || firstSuspicious || allIdentical;
  return {
    failed,
    suspicious: failed,
    all_suspicious: allSuspicious,
    first_suspicious: firstSuspicious,
    first_frame_suspicious: firstSuspicious,
    opening_suspicious: firstSuspicious,
    all_identical: allIdentical,
    identical: allIdentical,
    static: allIdentical,
    distinct_hashes: new Set(identities).size,
    passed: !failed,
    suspicious_count: suspiciousCount,
    sampled_count: frames.length,
  };
}

export function proofFramesIndicateFailure(
  frames: Array<ProofFrameMetrics | string | Uint8Array>,
): boolean {
  return evaluateProofFrames(frames).failed;
}

export const proofFramesFail = proofFramesIndicateFailure;

export function selectProofFrames(files: string[]): Array<{ path: string; label: string; index: number }> {
  if (files.length === 0) return [];
  const middle = Math.floor((files.length - 1) / 2);
  const picks: Array<{ path: string; label: string; index: number }> = [];
  const seen = new Set<number>();
  for (const [label, index] of [
    ["first", 0],
    ["middle", middle],
    ["last", files.length - 1],
  ] as Array<[string, number]>) {
    if (seen.has(index)) continue;
    seen.add(index);
    picks.push({ path: files[index] as string, label, index });
  }
  return picks;
}

export const proofFrameFiles = selectProofFrames;

/** SHA-256 of a frame file's exact bytes, or null when unreadable. */
export function hashProofFrameFile(filePath: string): string | null {
  try {
    return hashFrameBytes(readFileSync(filePath));
  } catch {
    return null;
  }
}

/** Analyze first/middle/last frame files with the probe screenshot decoder. */
export function analyzeProofFrames(files: string[]): ProofFrameAnalysis[] {
  return selectProofFrames(files).map(({ path: filePath, label, index }) => {
    const info = analyzeScreenshot(filePath);
    const classification =
      info.classification ?? classifyScreenshotMetrics(info.mean_brightness ?? undefined, info.stddev ?? undefined, info.bytes);
    const hash = hashProofFrameFile(filePath);
    return {
      path: filePath,
      label,
      index,
      mean_brightness: info.mean_brightness,
      stddev: info.stddev,
      classification,
      suspicious: isSuspiciousProofFrame(info),
      bytes: info.bytes,
      hash,
      sha256: hash,
    };
  });
}

export const analyzeProofFrameFiles = analyzeProofFrames;

/**
 * `studio replay open PATH` takes the path as a single whitespace-delimited
 * word in the native parser, so a `.mcpr` path with whitespace cannot be
 * represented; reject it clearly instead of quoting it.
 */
export function assertMcprPathHasNoWhitespace(mcprPath: string): string {
  if (/\s/.test(mcprPath)) {
    throw new HarnessError(
      `.mcpr path contains whitespace and cannot be used with 'studio replay open' (the native parser takes a single whitespace-delimited path word): ${reprValue(mcprPath)}; pass a path without spaces`,
    );
  }
  return mcprPath;
}

export const validateMcprPathForReplayOpen = assertMcprPathHasNoWhitespace;

// ---------------------------------------------------------------------------
// Native-client Unix-socket control protocol (one raw command line in, one
// JSON reply line out per short-lived connection)
// ---------------------------------------------------------------------------

export interface NativeControlLike {
  command(line: string, timeout?: number): Promise<unknown>;
  close(): void;
}

/** The native control socket speaks raw newline-delimited commands. */
export function encodeNativeCommand(line: string): string {
  return `${line}\n`;
}

/**
 * Parse one native control reply line. Error envelopes raise
 * {@link HarnessError}; `reply`/`result`/`output`/`value` envelopes are
 * unwrapped; anything else is returned as parsed (JSON) or raw text.
 */
export function parseNativeReply(text: string, line?: string): unknown {
  const parsed = tryJson(text, text);
  if (answerIsError(parsed)) {
    const detail = isPlainObject(parsed) && typeof parsed["error"] === "string" ? parsed["error"] : scrub(text).slice(0, 500);
    throw new HarnessError(`native control command ${reprValue(line ?? "")} failed: ${scrub(detail)}`);
  }
  if (isPlainObject(parsed)) {
    for (const key of ["reply", "result", "output", "response", "value"]) {
      if (key in parsed) {
        const inner = parsed[key];
        return typeof inner === "string" ? tryJson(inner, inner) : inner;
      }
    }
  }
  return parsed;
}

/**
 * Factory for per-command native control connections.
 *
 * Replies carry no command name and a blocking command must not
 * head-of-line block a following command, so there is deliberately no
 * persistent socket and no shared reply matching: every
 * {@link command} opens its own short-lived Unix socket connection,
 * writes one raw command line, reads one reply line, and closes. (The
 * export path no longer relies on concurrent `camera path play`; it
 * poses the camera frame-by-frame while the export is held.) Replies
 * are normally newline-terminated; a complete JSON reply (or, after
 * a short idle window, plain text) without a trailing newline is
 * also accepted so a peer that keeps the socket open cannot strand
 * the command until its timeout.
 */
export class UnixSocketControlClient implements NativeControlLike {
  private closed = false;

  constructor(readonly socketPath: string) {}

  /** Backwards-compatible factory entry point; performs no I/O itself. */
  static async connect(socketPath: string, _timeoutMs = 15_000): Promise<UnixSocketControlClient> {
    return new UnixSocketControlClient(socketPath);
  }

  async command(line: string, timeout = 30): Promise<unknown> {
    if (this.closed) throw new HarnessError("native control client is closed");
    const timeoutMs = Math.max(1, Math.round(timeout * 1000));
    const socketPath = this.socketPath;
    const text = await new Promise<string>((resolve, reject) => {
      let settled = false;
      let buffer = "";
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const socket: Socket = createConnection(socketPath);
      socket.setEncoding("utf-8");
      const finish = (error: unknown, value?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (idleTimer) clearTimeout(idleTimer);
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        if (error !== null && error !== undefined) reject(error);
        else resolve(value as string);
      };
      const timer = setTimeout(() => {
        const partial = buffer.trim();
        finish(
          new HarnessError(
            `timed out after ${timeoutMs}ms waiting for native control reply to ${reprValue(line)} ` +
              `(stage: ${reprValue(line)} on ${reprValue(socketPath)})` +
              (partial !== ""
                ? `: partial reply received without a trailing newline: ${scrub(partial.slice(0, 300))}`
                : `: no reply data received`),
          ),
        );
      }, timeoutMs);
      socket.once("error", (error) => {
        finish(new HarnessError(`native control command ${reprValue(line)} failed: ${scrub(error)}`));
      });
      socket.once("close", () => {
        // A reply line may have arrived without a trailing newline before
        // the peer closed; only an empty buffer means no reply at all.
        if (buffer.trim() !== "") finish(null, buffer.trim());
        else
          finish(
            new HarnessError(
              `native control socket closed before replying to ${reprValue(line)} (stage: ${reprValue(line)} on ${reprValue(socketPath)})`,
            ),
          );
      });
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        // Normal framing: one newline-terminated reply line (blank
        // leading lines are skipped, then the first real line wins).
        for (;;) {
          const index = buffer.indexOf("\n");
          if (index < 0) break;
          const replyLine = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          if (replyLine.trim() !== "") {
            finish(null, replyLine);
            return;
          }
        }
        if (settled) return;
        const trimmed = buffer.trim();
        if (trimmed === "") return;
        // A peer may send a complete JSON reply without a trailing
        // newline and keep the socket open. One command per
        // connection means a buffer that parses as complete JSON is
        // the whole reply, so resolve immediately instead of hanging
        // until the command timeout.
        try {
          JSON.parse(trimmed);
          finish(null, trimmed);
          return;
        } catch {
          // incomplete JSON (more chunks may follow) or plain text
        }
        // Plain-text newline-less replies: no further chunk for a
        // short idle window means the buffer is the whole reply.
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          const text = buffer.trim();
          if (text !== "") finish(null, text);
        }, NATIVE_REPLY_NO_NEWLINE_IDLE_FLUSH_MS);
      });
      socket.once("connect", () => {
        try {
          socket.write(encodeNativeCommand(line));
        } catch (error) {
          finish(new HarnessError(`failed sending native control command ${reprValue(line)}: ${scrub(error)}`));
        }
      });
    });
    return parseNativeReply(text, line);
  }

  close(): void {
    this.closed = true;
  }
}

/** Create a per-command native control factory for `socketPath`. */
export function createNativeControlClient(socketPath: string): UnixSocketControlClient {
  return new UnixSocketControlClient(socketPath);
}

/** Probe whether a Unix socket accepts a connection (no command sent). */
export async function probeUnixSocket(socketPath: string, timeoutMs = 2000): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket: Socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, Math.max(1, timeoutMs));
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

// ---------------------------------------------------------------------------
// Native client process + generic command runner (ffmpeg)
// ---------------------------------------------------------------------------

export interface NativeClientLaunch {
  cmd: string[];
  cwd: string;
  env: Record<string, string>;
}

export function buildNativeClientCommand(input: {
  binary: string;
  gameDir: string;
  homeDir: string;
  resourcesDir: string;
  socketPath: string;
  extraArgs?: string[];
  baseEnv?: Record<string, string | undefined>;
  /** Live-recording mode only: join this server as `name`. */
  server?: string;
  name?: string;
  renderDistance?: number;
  width?: number;
  height?: number;
  /**
   * Opt-in game audio (`--audio`; used by the *recording* client —
   * export launches silently). When enabled the launch sets
   * `HORIZON_AUDIO=1`, removes `HORIZON_NO_AUDIO`, and resolves
   * `PULSE_SERVER` (see {@link resolvePulseServer}) from the caller's
   * original env when absent. Aliases: `audioEnabled`, `enableAudio`.
   * Default (unset/false) keeps the legacy `HORIZON_NO_AUDIO=1`
   * behavior.
   */
  audio?: boolean;
  /** Alias for {@link buildNativeClientCommand}`s `audio` option. */
  audioEnabled?: boolean;
  /** Alias for {@link buildNativeClientCommand}`s `audio` option. */
  enableAudio?: boolean;
  /** Explicit PulseAudio server socket; wins over env/symlink discovery. */
  pulseServer?: string;
}): NativeClientLaunch {
  const baseEnv = input.baseEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) env[key] = value;
  }
  // Do NOT override HOME with the scratch dir: a real offscreen client
  // needs the caller's HOME for X/EGL authority ("Authorization required...
  // Failed to open connection to X server"). Isolation is via the
  // `--home` CLI flag plus HORIZON_HOME / XDG dirs instead.
  env["HORIZON_HOME"] = input.homeDir;
  if (audioEnabledOf(input)) {
    // Real game audio during live recording: cpal/ALSA needs a
    // reachable PulseAudio server, which without PULSE_SERVER may
    // only be discoverable via the ~/.config/pulse/*-runtime
    // symlinks — resolved here from the caller's *original* env
    // (before the isolated XDG_CONFIG_HOME override below).
    delete env["HORIZON_NO_AUDIO"];
    env["HORIZON_AUDIO"] = "1";
    const pulseServer =
      input.pulseServer?.trim() ||
      env["PULSE_SERVER"]?.trim() ||
      resolvePulseServer({ env: baseEnv });
    if (pulseServer) env["PULSE_SERVER"] = pulseServer;
  } else {
    delete env["HORIZON_AUDIO"];
    env["HORIZON_NO_AUDIO"] = "1";
  }
  env["HORIZON_LAUNCHER_NO_SELF_UPDATE"] = "1";
  env["XDG_CONFIG_HOME"] = path.join(path.dirname(input.homeDir), "xdg-config");
  env["XDG_DATA_HOME"] = path.join(path.dirname(input.homeDir), "xdg-data");
  env["XDG_CACHE_HOME"] = path.join(path.dirname(input.homeDir), "xdg-cache");
  const cmd = [
    input.binary,
    "--offscreen",
    "--game-dir",
    input.gameDir,
    "--home",
    input.homeDir,
    "--resources",
    input.resourcesDir,
    "--control-socket",
    input.socketPath,
    ...(input.server ? ["--server", input.server] : []),
    ...(input.name ? ["--name", input.name] : []),
    ...(input.renderDistance !== undefined ? ["--render-distance", String(Math.trunc(input.renderDistance))] : []),
    ...(input.width !== undefined ? ["--width", String(Math.trunc(input.width))] : []),
    ...(input.height !== undefined ? ["--height", String(Math.trunc(input.height))] : []),
    ...(input.extraArgs ?? []),
  ];
  return { cmd, cwd: input.gameDir, env };
}

/**
 * Resolve the path returned by a native `studio record stop` (e.g.
 * `recordings/name.mcpr`, relative to the game dir) to an absolute
 * filesystem path. Absolute returns are used as-is; relative returns
 * must stay inside `gameDir` — traversal (`../`, absolute-escape via
 * `..` segments) is rejected.
 */
export function resolveNativeRecordingPath(recordedPath: string, gameDir: string): string {
  const raw = recordedPath.trim();
  if (raw === "") {
    throw new HarnessError("native recording path is empty");
  }
  if (path.isAbsolute(raw)) {
    return path.resolve(raw);
  }
  const gameRoot = path.resolve(gameDir);
  const resolved = path.resolve(gameRoot, raw);
  const relative = path.relative(gameRoot, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new HarnessError(
      `native recording path ${reprValue(recordedPath)} escapes the game dir ${reprValue(gameDir)}`,
    );
  }
  return resolved;
}

export const resolveRecordingPathUnderGameDir = resolveNativeRecordingPath;

export class NativeClientProcess {
  readonly label = "horizon-client";
  private readonly proc: ChildProcess;
  private logText = "";
  private exited = false;
  private exitCode: number | null = null;
  private exitWaiters: Array<() => void> = [];

  constructor(
    readonly cmd: string[],
    cwd: string,
    env: Record<string, string>,
  ) {
    try {
      this.proc = spawn(cmd[0] as string, cmd.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      throw new HarnessError(`failed to start ${this.label}: ${scrub(error)}`);
    }
    const append = (chunk: Buffer) => {
      this.logText += chunk.toString("utf-8");
      if (this.logText.length > 65536) this.logText = this.logText.slice(-65536);
    };
    this.proc.stdout?.on("data", append);
    this.proc.stderr?.on("data", append);
    this.proc.once("error", (error) => {
      this.logText += `${scrub(error)}\n`;
      this.finish(null);
    });
    this.proc.once("exit", (code) => this.finish(code));
  }

  private finish(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    for (const resolve of this.exitWaiters.splice(0)) resolve();
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  poll(): number | null {
    if (!this.exited) return null;
    return this.exitCode ?? -1;
  }

  tail(limit = 2000): string {
    return scrub(this.logText.slice(-limit));
  }

  private waitExit(timeoutMs: number): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.exitWaiters = this.exitWaiters.filter((w) => w !== onExit);
        resolve();
      }, timeoutMs);
      const onExit = () => {
        clearTimeout(timer);
        resolve();
      };
      this.exitWaiters.push(onExit);
    });
  }

  async terminate(): Promise<void> {
    try {
      if (this.exited) return;
      this.proc.kill("SIGTERM");
      await this.waitExit(5000);
      if (!this.exited) this.proc.kill("SIGKILL");
      this.proc.stdout?.destroy();
      this.proc.stderr?.destroy();
    } catch {
      // best-effort cleanup
    }
  }
}

export interface CommandRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type CommandRunnerFn = (
  cmd: string[],
  opts?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
) => Promise<CommandRunResult>;

export const spawnCommandRunner: CommandRunnerFn = (cmd, opts = {}) =>
  new Promise<CommandRunResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(cmd[0] as string, cmd.slice(1), {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    let stdout = "";
    let stderr = "";
    const append = (target: "stdout" | "stderr") => (chunk: Buffer) => {
      const text = chunk.toString("utf-8");
      if (target === "stdout") stdout = (stdout + text).slice(-65536);
      else stderr = (stderr + text).slice(-65536);
    };
    child.stdout?.on("data", append("stdout"));
    child.stderr?.on("data", append("stderr"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, opts.timeoutMs);
    }
    child.once("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });

function isNotFound(error: unknown): boolean {
  return (error as { code?: string }).code === "ENOENT";
}

export async function ensureFfmpeg(runner: CommandRunnerFn, ffmpegPath: string): Promise<string> {
  let result: CommandRunResult;
  try {
    result = await runner([ffmpegPath, "-version"], { timeoutMs: 15_000 });
  } catch (error) {
    if (isNotFound(error)) {
      throw new HarnessError(
        `ffmpeg not found at ${reprValue(ffmpegPath)}: install ffmpeg or pass --ffmpeg-path PATH (${scrub(error)})`,
      );
    }
    throw new HarnessError(`ffmpeg at ${reprValue(ffmpegPath)} could not be run: ${scrub(error)}`);
  }
  if (result.code !== 0) {
    throw new HarnessError(
      `ffmpeg at ${reprValue(ffmpegPath)} exited with code ${result.code}: ${scrub((result.stderr || result.stdout).slice(-500))}`,
    );
  }
  return scrub((result.stdout || result.stderr).split(/\r?\n/)[0] ?? ffmpegPath);
}

export async function encodeVideoWithFfmpeg(
  runner: CommandRunnerFn,
  input: {
    ffmpegPath: string;
    fps: number;
    pattern: string;
    crf: number;
    outPath: string;
    audioPath?: string;
    audioBitrate?: string;
  },
): Promise<string[]> {
  const argv = buildFfmpegEncodeArgs(input);
  let result: CommandRunResult;
  try {
    result = await runner(argv, { timeoutMs: 30 * 60 * 1000 });
  } catch (error) {
    if (isNotFound(error)) {
      throw new HarnessError(`ffmpeg not found at ${reprValue(input.ffmpegPath)}: install ffmpeg or pass --ffmpeg-path PATH`);
    }
    throw new HarnessError(`ffmpeg encode failed to run: ${scrub(error)}`);
  }
  if (result.code !== 0) {
    throw new HarnessError(
      `ffmpeg encode exited with code ${result.code}: ${scrub((result.stderr || result.stdout).slice(-1000))}`,
    );
  }
  return argv;
}

// ---------------------------------------------------------------------------
// waits (injectable clock/sleep for tests)
// ---------------------------------------------------------------------------

export interface WaitOptions extends PlayerPositionOptions {
  timeoutMs?: number;
  pollMs?: number;
  minWaitMs?: number;
  /** Consecutive ready polls required (default 1; scene waits use 2). */
  minConsecutiveReady?: number;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  onCommand?: (line: string) => void;
  /**
   * Concise progress sink for this wait (start / state-change /
   * heartbeat / pass / fail lines). Production export waits receive
   * {@link defaultExportProgressLog}; omit for silence (tests).
   */
  logFn?: ProgressLogFn;
  signal?: AbortSignal;
}

async function trackedNativeCommand(
  client: NativeControlLike,
  line: string,
  timeout = 30,
  onCommand?: (line: string) => void,
): Promise<unknown> {
  onCommand?.(line);
  const reply = await client.command(line, timeout);
  if (answerIsError(reply)) {
    const detail = typeof reply === "string" ? reply : (JSON.stringify(reply) ?? String(reply));
    throw new HarnessError(`native control command ${reprValue(line)} failed: ${scrub(detail).slice(0, 500)}`);
  }
  return reply;
}

export async function waitForReplaySettled(
  client: NativeControlLike,
  seekMs: number,
  opts: WaitOptions = {},
): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? REPLAY_SETTLE_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 500;
  const minWaitMs = opts.minWaitMs ?? 1500;
  const sleepFn = opts.sleepFn ?? ((ms: number) => sleep(ms));
  const nowFn = opts.nowFn ?? Date.now;
  const started = nowFn();
  const tracker = newProgressTracker(started);
  logExportProgress(
    `[export] replay settle start seek_ms=${Math.round(seekMs)} timeout_ms=${timeoutMs}`,
    opts.logFn,
  );
  let lastError: unknown = null;
  let lastReply: unknown = null;
  let polls = 0;
  for (;;) {
    try {
      polls += 1;
      lastReply = await trackedNativeCommand(client, "studio replay status", 15, opts.onCommand);
      if (opts.logFn) {
        const signature = summarizeNativeReply(lastReply, 200);
        if (progressShouldLog(tracker, signature, nowFn())) {
          logExportProgress(
            `[export] replay settle waiting seek_ms=${Math.round(seekMs)} poll=${polls} status=${signature}`,
            opts.logFn,
          );
        }
      }
      if (nowFn() - started >= minWaitMs && replayStatusIsSettled(lastReply, seekMs)) {
        logExportProgress(
          `[export] replay settle pass seek_ms=${Math.round(seekMs)} position_ms=${replayStatusPositionMs(lastReply)} after_ms=${nowFn() - started} polls=${polls}`,
          opts.logFn,
        );
        return lastReply;
      }
    } catch (error) {
      if (error instanceof InterruptError) throw error;
      lastError = error;
    }
    const remaining = timeoutMs - (nowFn() - started);
    if (remaining <= 0) break;
    await sleepFn(Math.min(pollMs, remaining));
  }
  const lastPosition = replayStatusPositionMs(lastReply);
  logExportProgress(
    `[export] replay settle fail seek_ms=${Math.round(seekMs)} last_position_ms=${lastPosition} after_ms=${nowFn() - started} polls=${polls} error=${lastError ? scrub(lastError) : summarizeNativeReply(lastReply)}`,
    opts.logFn,
  );
  throw new HarnessError(
    `replay did not settle after seek to ${Math.round(seekMs)}ms within ${timeoutMs}ms ` +
      `(target seek_ms=${Math.round(seekMs)}, last position_ms=${lastPosition === null ? "unavailable" : lastPosition})` +
      (lastError ? `: ${scrub(lastError)}` : `: last status ${scrub(JSON.stringify(lastReply)?.slice(0, 300) ?? "")}`),
  );
}

/**
 * Wait until `studio replay status` reports an active replay driver.
 * Used defensively after `studio replay open`: the open reply alone
 * should imply a driver exists, but this guards against
 * control/reply timing races before the first pause/seek is sent.
 */
export async function waitForReplayActive(
  client: NativeControlLike,
  opts: WaitOptions = {},
): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? REPLAY_ACTIVE_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 500;
  const sleepFn = opts.sleepFn ?? ((ms: number) => sleep(ms, opts.signal));
  const nowFn = opts.nowFn ?? Date.now;
  const started = nowFn();
  const tracker = newProgressTracker(started);
  logExportProgress(`[export] replay active wait start timeout_ms=${timeoutMs}`, opts.logFn);
  let lastError: unknown = null;
  let lastReply: unknown = null;
  let polls = 0;
  for (;;) {
    if (opts.signal?.aborted) throw new InterruptError();
    try {
      polls += 1;
      lastReply = await trackedNativeCommand(client, "studio replay status", 15, opts.onCommand);
      if (opts.logFn) {
        const signature = summarizeNativeReply(lastReply, 200);
        if (progressShouldLog(tracker, signature, nowFn())) {
          logExportProgress(
            `[export] replay active waiting poll=${polls} status=${signature}`,
            opts.logFn,
          );
        }
      }
      if (replayStatusIsActive(lastReply)) {
        logExportProgress(
          `[export] replay active pass after_ms=${nowFn() - started} polls=${polls} status=${summarizeNativeReply(lastReply, 200)}`,
          opts.logFn,
        );
        return lastReply;
      }
    } catch (error) {
      if (error instanceof InterruptError) throw error;
      lastError = error;
    }
    const remaining = timeoutMs - (nowFn() - started);
    if (remaining <= 0) break;
    await sleepFn(Math.min(pollMs, remaining));
  }
  logExportProgress(
    `[export] replay active fail after_ms=${nowFn() - started} polls=${polls} error=${lastError ? scrub(lastError) : summarizeNativeReply(lastReply)}`,
    opts.logFn,
  );
  throw new HarnessError(
    `replay did not become active within ${timeoutMs}ms after 'studio replay open'` +
      (lastError ? `: ${scrub(lastError)}` : `: last status ${scrub(JSON.stringify(lastReply)?.slice(0, 300) ?? "")}`),
  );
}

export const waitForReplayDriverActive = waitForReplayActive;

/**
 * Wait until the replayed world itself is ready, based on native `status`:
 * a player is present and `chunks > 0` (plus, by default for this
 * export replay wait, *not* `terrain_loading` / `pending_uploads`
 * idle — see below). When `seekMs` is given, the replay-position
 * check ({@link waitForReplaySettled}) runs first as a preliminary check.
 * When an expected player position is supplied (scene vantage/body
 * position), `status.player.position` must be close to it as well, and
 * by default the wait requires {@link REPLAY_READY_MIN_CONSECUTIVE_POLLS}
 * consecutive ready polls over at least
 * {@link REPLAY_READY_MIN_ELAPSED_MS}ms so stale readiness carried over
 * from the previous scene immediately after a seek cannot pass.
 *
 * Export readiness semantics: unless the caller explicitly supplies
 * a vertical tolerance (`positionToleranceVertical` /
 * `verticalTolerance` / `verticalToleranceBlocks`), the vertical
 * tolerance defaults to {@link EXPORT_REPLAY_VERTICAL_TOLERANCE}
 * (effectively unbounded) — a paused replay body can fall, so Y is
 * not a reliable readiness signal, while horizontal x/z (and the
 * streamed chunk columns) is. The strict pure-helper default
 * remains available by passing an explicit vertical tolerance.
 * Likewise, unless the caller explicitly requires terrain idle
 * (`requireTerrainIdle: true` / `ignoreTerrainBusy: false`), this
 * replay wait defaults to `ignoreTerrainBusy: true`: in a paused
 * replay `terrain_loading` can stay true forever even with the
 * scene's chunks present, and the discarded export warmup head
 * lets terrain finish meshing after the export starts (native
 * settle is intentionally not used: it advances the segmented
 * replay clock while waiting and can consume the segment).
 * Live recording readiness ({@link waitForNativeWorldReady}) and the
 * pure helper keep their strict defaults.
 *
 * Warmup-shifted export seeks pass `ignoreExpectedPosition: true`:
 * the capture position is intentionally before the baked
 * body/path (and shot) start, so the shot-start position cannot be
 * required there. Player presence, `chunks > 0`, the consecutive-
 * poll/min-elapsed stale guards, and the replay-settled check all
 * still apply. Unshifted seeks keep the strict position gate.
 */
export async function waitForReplayWorldReady(
  client: NativeControlLike,
  seekMsOrOpts?: number | WaitOptions,
  maybeOpts: WaitOptions = {},
): Promise<unknown> {
  let seekMs: number | undefined;
  let opts: WaitOptions;
  if (typeof seekMsOrOpts === "number") {
    seekMs = seekMsOrOpts;
    opts = maybeOpts;
  } else {
    opts = seekMsOrOpts ?? {};
  }
  if (seekMs !== undefined) {
    await waitForReplaySettled(client, seekMs, opts);
  }
  const expected = resolveExpectedPlayerPosition(opts);
  const hasExplicitVerticalTolerance =
    opts.positionToleranceVertical !== undefined || opts.verticalTolerance !== undefined || opts.verticalToleranceBlocks !== undefined;
  // Export replay path default: ignore terrain-busy fields (a paused
  // replay can report terrain_loading forever; the discarded export
  // warmup head handles meshing after the export starts) unless the
  // caller explicitly requires terrain idle.
  const ignoreTerrainBusy =
    opts.ignoreTerrainBusy ?? (opts.requireTerrainIdle === undefined ? true : !opts.requireTerrainIdle);
  const effectiveOpts: WaitOptions = expected
    ? {
        ...opts,
        ignoreTerrainBusy,
        minConsecutiveReady: opts.minConsecutiveReady ?? REPLAY_READY_MIN_CONSECUTIVE_POLLS,
        minWaitMs: opts.minWaitMs ?? REPLAY_READY_MIN_ELAPSED_MS,
        // Export path default: ignore vertical mismatch (paused
        // replay body can fall; x/z + chunk columns are the
        // signal) unless a strict tolerance was explicitly asked for.
        ...(hasExplicitVerticalTolerance ? {} : { positionToleranceVertical: EXPORT_REPLAY_VERTICAL_TOLERANCE }),
      }
    : { ...opts, ignoreTerrainBusy };
  return await waitForStatusWorldReady(client, effectiveOpts, "replay world");
}

async function waitForStatusWorldReady(
  client: NativeControlLike,
  opts: WaitOptions,
  label: string,
): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? REPLAY_SETTLE_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 500;
  const sleepFn = opts.sleepFn ?? ((ms: number) => sleep(ms, opts.signal));
  const nowFn = opts.nowFn ?? Date.now;
  const started = nowFn();
  const requiredConsecutive = Math.max(1, Math.trunc(opts.minConsecutiveReady ?? 1));
  const minWaitMs = Math.max(0, opts.minWaitMs ?? 0);
  const ignoreExpectedPosition = resolveIgnoreExpectedPosition(opts);
  const suppliedExpectedPosition = resolveExpectedPlayerPosition(opts);
  const expectedPosition = ignoreExpectedPosition ? null : suppliedExpectedPosition;
  const horizontalTolerance =
    opts.positionToleranceHorizontal ?? opts.horizontalTolerance ?? opts.horizontalToleranceBlocks ?? REPLAY_POSITION_HORIZONTAL_TOLERANCE;
  const verticalTolerance =
    opts.positionToleranceVertical ?? opts.verticalTolerance ?? opts.verticalToleranceBlocks ?? REPLAY_POSITION_VERTICAL_TOLERANCE;
  const ignoreTerrainBusy = resolveIgnoreTerrainBusy(opts);
  const tracker = newProgressTracker(started);
  logExportProgress(
    `[export] ${label} readiness start timeout_ms=${timeoutMs} expected_position=${expectedPosition ? JSON.stringify(expectedPosition) : "none"} ignore_expected_position=${ignoreExpectedPosition} ignore_terrain_busy=${ignoreTerrainBusy}`,
    opts.logFn,
  );
  let consecutiveReady = 0;
  let lastError: unknown = null;
  let lastReply: unknown = null;
  let lastPlayerPosition: [number, number, number] | null = null;
  let polls = 0;
  const terrainDetail = (reply: unknown): string => {
    const parsed = unwrapStatusReply(reply);
    if (!isPlainObject(parsed)) return "terrain_loading=unavailable pending_uploads=unavailable chunks=unavailable";
    return (
      `terrain_loading=${JSON.stringify(deepGet(parsed, "terrain_loading", "terrainLoading") ?? null)} ` +
      `pending_uploads=${JSON.stringify(deepGet(parsed, "pending_uploads", "pendingUploads") ?? null)} ` +
      `chunks=${JSON.stringify(deepGet(parsed, "chunks", "chunk_count", "loaded_chunks", "chunkCount") ?? null)}`
    );
  };
  for (;;) {
    if (opts.signal?.aborted) throw new InterruptError();
    try {
      polls += 1;
      lastReply = await trackedNativeCommand(client, "status", 15, opts.onCommand);
      lastPlayerPosition =
        extractPlayerPosition(lastReply, opts.playerName) ?? extractPlayerPosition(lastReply) ?? lastPlayerPosition;
      if (opts.logFn) {
        const signature =
          `pos=${lastPlayerPosition ? JSON.stringify(lastPlayerPosition) : "unavailable"} ${terrainDetail(lastReply)}`;
        if (progressShouldLog(tracker, signature, nowFn())) {
          logExportProgress(
            `[export] ${label} readiness waiting poll=${polls} ${signature} consecutive_ready=${consecutiveReady}/${requiredConsecutive}`,
            opts.logFn,
          );
        }
      }
      if (
        replayWorldIsReady(lastReply, {
          expectedPosition,
          playerName: opts.playerName,
          positionToleranceHorizontal: horizontalTolerance,
          positionToleranceVertical: verticalTolerance,
          ignoreTerrainBusy,
          requireTerrainIdle: opts.requireTerrainIdle,
          ignoreExpectedPosition,
        })
      ) {
        consecutiveReady += 1;
        // A single ready answer right after a teleport can be stale
        // (streaming of the new area may not have begun yet); scene
        // waits therefore require consecutive ready polls over a
        // minimum elapsed time, mirroring the browser wait.
        if (consecutiveReady >= requiredConsecutive && nowFn() - started >= minWaitMs) {
          logExportProgress(
            `[export] ${label} readiness pass after_ms=${nowFn() - started} polls=${polls} player_position=${lastPlayerPosition ? JSON.stringify(lastPlayerPosition) : "unavailable"} ${terrainDetail(lastReply)}`,
            opts.logFn,
          );
          return lastReply;
        }
      } else {
        consecutiveReady = 0;
      }
    } catch (error) {
      if (error instanceof InterruptError) throw error;
      consecutiveReady = 0;
      lastError = error;
    }
    const remaining = timeoutMs - (nowFn() - started);
    if (remaining <= 0) break;
    await sleepFn(Math.min(pollMs, remaining));
  }
  const verticalToleranceDetail = Number.isFinite(verticalTolerance) ? `${verticalTolerance} blocks` : "unbounded";
  const positionDetail = expectedPosition
    ? `; expected player position ${JSON.stringify(expectedPosition)} (horizontal tolerance ${horizontalTolerance} blocks, vertical tolerance ${verticalToleranceDetail}), last player position ${
        lastPlayerPosition ? JSON.stringify(lastPlayerPosition) : "unavailable"
      }`
    : "";
  const lastTerrainDetail = lastReply !== null ? `; last ${terrainDetail(lastReply)}` : "";
  logExportProgress(
    `[export] ${label} readiness fail after_ms=${nowFn() - started} polls=${polls} last_player_position=${lastPlayerPosition ? JSON.stringify(lastPlayerPosition) : "unavailable"} ${terrainDetail(lastReply)} error=${lastError ? scrub(lastError) : summarizeNativeReply(lastReply)}`,
    opts.logFn,
  );
  throw new HarnessError(
    `${label} did not become ready within ${timeoutMs}ms${positionDetail}${lastTerrainDetail}` +
      (lastError ? `: ${scrub(lastError)}` : `: last status ${scrub(JSON.stringify(lastReply)?.slice(0, 300) ?? "")}`),
  );
}

/**
 * Wait until a **live** (joined-server) native client's world is ready,
 * based on native `status`: a player is present, `chunks > 0`, and
 * `terrain_loading` / `pending_uploads` are falsy. This is the native
 * replacement for the browser readiness poll during recording.
 * Unlike the export replay wait, its defaults stay strict if an
 * expected position is supplied (no unbounded vertical tolerance).
 */
export async function waitForNativeWorldReady(client: NativeControlLike, opts: WaitOptions = {}): Promise<unknown> {
  return await waitForStatusWorldReady(client, opts, "native world");
}

export const waitForLiveWorldReady = waitForNativeWorldReady;

/** Wait for a native client's control socket to accept connections. */
export async function waitForNativeControlSocket(
  socketPath: string,
  proc?: { poll(): number | null; tail(limit?: number): string; label?: string },
  opts: WaitOptions = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? NATIVE_START_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 250;
  const sleepFn = opts.sleepFn ?? ((ms: number) => sleep(ms, opts.signal));
  const nowFn = opts.nowFn ?? Date.now;
  const deadline = nowFn() + timeoutMs;
  for (;;) {
    if (opts.signal?.aborted) throw new InterruptError();
    const code = proc?.poll() ?? null;
    if (code !== null) {
      throw new HarnessError(
        `${proc?.label ?? "horizon-client"} exited with code ${code} before its control socket was ready:\n${proc?.tail() ?? ""}`,
      );
    }
    if (await probeUnixSocket(socketPath, 2000)) return;
    if (nowFn() >= deadline) break;
    await sleepFn(Math.min(pollMs, Math.max(0, deadline - nowFn())));
  }
  throw new HarnessError(
    `native control socket ${socketPath} never became connectable within ${timeoutMs}ms; client output:\n${proc?.tail() ?? ""}`,
  );
}

function exportStatusSignature(reply: unknown): string {
  const parsed = parseExportStatus(reply);
  return (
    `state=${parsed.state ?? "unknown"} held=${parsed.held} queued=${parsed.queued} running=${parsed.running} ` +
    `idle=${parsed.idle} frames_done=${parsed.frames_done ?? "unknown"} frames_total=${parsed.frames_total ?? "unknown"}`
  );
}

/** Options for {@link waitForExportHeld}. */
export interface WaitForExportHeldOptions extends WaitOptions {
  /**
   * Also accept a drained idle/complete export as success (the final
   * state after the final `export step 1`, where the native export
   * drains directly to `state:"idle"`/`held:false` and never returns
   * to the intermediate held state). Default `false`: a drained idle
   * export is not held and this wait times out, which is the correct
   * gate before sending a `camera pose` for a *next* frame. Callers
   * that use this after a step must check the returned reply: only a
   * reply that {@link parseExportStatus} reports as `held` may be
   * followed by another pose; an idle/complete reply ends the loop.
   */
  acceptIdleComplete?: boolean;
}

/**
 * Wait until a hold-mode export is held: `export status` reports the
 * intermediate held state with no step queued or running (and not all
 * frames done). This is the gate for sending a `camera pose` command:
 * the native export rejects camera commands while a step is
 * queued/running, so a pose may only be sent after this wait returns.
 * A drained idle/complete export is *not* held and times out here,
 * unless `acceptIdleComplete` is set (see
 * {@link WaitForExportHeldOptions}): after the final step the native
 * export drains (`state:"draining"`, frames still being written)
 * directly to `state:"idle"`/`held:false` and never becomes held
 * again, so waiting for held there would hang until the timeout.
 * Clock/sleep are injectable for tests via {@link WaitOptions}.
 */
export async function waitForExportHeld(
  client: NativeControlLike,
  opts: WaitForExportHeldOptions = {},
): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? EXPORT_IDLE_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 250;
  const sleepFn = opts.sleepFn ?? ((ms: number) => sleep(ms, opts.signal));
  const nowFn = opts.nowFn ?? Date.now;
  const started = nowFn();
  const tracker = newProgressTracker(started);
  logExportProgress(`[export] export held wait start timeout_ms=${timeoutMs}`, opts.logFn);
  let lastError: unknown = null;
  let lastReply: unknown = null;
  let polls = 0;
  for (;;) {
    if (opts.signal?.aborted) throw new InterruptError();
    try {
      polls += 1;
      lastReply = await trackedNativeCommand(client, "export status", 15, opts.onCommand);
      if (opts.logFn) {
        const signature = exportStatusSignature(lastReply);
        if (progressShouldLog(tracker, signature, nowFn())) {
          logExportProgress(`[export] export held waiting poll=${polls} ${signature}`, opts.logFn);
        }
      }
      const parsed = parseExportStatus(lastReply);
      // A drained idle/complete export (after the final step) also
      // satisfies this wait when the caller opted in via
      // `acceptIdleComplete`; `state:"draining"` alone never does —
      // polling continues through it until held or the drained idle
      // state arrives. Legacy idle shapes that are not complete
      // (`{exporting:false}`) do not count either.
      const drainedIdle = parsed.idle && parsed.complete;
      if (parsed.held || (opts.acceptIdleComplete === true && drainedIdle)) {
        logExportProgress(
          `[export] export held pass after_ms=${nowFn() - started} polls=${polls} ` +
            `${parsed.held ? "held=true" : "held=false drained_idle=true"} ${exportStatusSignature(lastReply)}`,
          opts.logFn,
        );
        return lastReply;
      }
    } catch (error) {
      if (error instanceof InterruptError) throw error;
      lastError = error;
    }
    const remaining = timeoutMs - (nowFn() - started);
    if (remaining <= 0) break;
    await sleepFn(Math.min(pollMs, remaining));
  }
  logExportProgress(
    `[export] export held wait fail after_ms=${nowFn() - started} polls=${polls} ${exportStatusSignature(lastReply)} error=${lastError ? scrub(lastError) : summarizeNativeReply(lastReply)}`,
    opts.logFn,
  );
  throw new HarnessError(
    `export did not become held within ${timeoutMs}ms; last export status ${exportStatusSignature(lastReply)}` +
      (lastError ? `: ${scrub(lastError)}` : `: last status ${scrub(JSON.stringify(lastReply)?.slice(0, 300) ?? "")}`),
  );
}

export const waitForExportHold = waitForExportHeld;

/**
 * Wait after an `export step 1` for either the intermediate held
 * state (safe to pose the next frame) or the drained idle/complete
 * state reached after the final step (the export is finished; no
 * further pose/step may be sent). This is {@link waitForExportHeld}
 * with `acceptIdleComplete: true`: the native export drains directly
 * to idle after the final frame and never returns to held, so a
 * held-only wait there hangs until the export timeout. Intermediate
 * frames still only resume posing on a genuinely held reply — the
 * caller must check {@link parseExportStatus} on the result and stop
 * when it is not held.
 */
export async function waitForExportHeldOrIdle(
  client: NativeControlLike,
  opts: WaitForExportHeldOptions = {},
): Promise<unknown> {
  return waitForExportHeld(client, { ...opts, acceptIdleComplete: true });
}

export const waitForExportHeldOrDrained = waitForExportHeldOrIdle;

/**
 * Wait for the final drained export state (idle/complete). Distinct
 * from {@link waitForExportHeld}: an intermediate held export awaiting
 * the next step does not satisfy this wait.
 */
export async function waitForExportIdle(
  client: NativeControlLike,
  opts: WaitOptions = {},
): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? EXPORT_IDLE_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 500;
  const sleepFn = opts.sleepFn ?? ((ms: number) => sleep(ms, opts.signal));
  const nowFn = opts.nowFn ?? Date.now;
  const started = nowFn();
  const tracker = newProgressTracker(started);
  logExportProgress(`[export] export idle wait start timeout_ms=${timeoutMs}`, opts.logFn);
  let lastError: unknown = null;
  let lastReply: unknown = null;
  let polls = 0;
  for (;;) {
    if (opts.signal?.aborted) throw new InterruptError();
    try {
      polls += 1;
      lastReply = await trackedNativeCommand(client, "export status", 15, opts.onCommand);
      if (opts.logFn) {
        const signature = exportStatusSignature(lastReply);
        if (progressShouldLog(tracker, signature, nowFn())) {
          logExportProgress(`[export] export idle waiting poll=${polls} ${signature}`, opts.logFn);
        }
      }
      if (exportStatusIsIdle(lastReply)) {
        logExportProgress(
          `[export] export idle pass after_ms=${nowFn() - started} polls=${polls} ${exportStatusSignature(lastReply)}`,
          opts.logFn,
        );
        return lastReply;
      }
    } catch (error) {
      if (error instanceof InterruptError) throw error;
      lastError = error;
    }
    const remaining = timeoutMs - (nowFn() - started);
    if (remaining <= 0) break;
    await sleepFn(Math.min(pollMs, remaining));
  }
  logExportProgress(
    `[export] export idle wait fail after_ms=${nowFn() - started} polls=${polls} ${exportStatusSignature(lastReply)} error=${lastError ? scrub(lastError) : summarizeNativeReply(lastReply)}`,
    opts.logFn,
  );
  throw new HarnessError(
    `export did not become idle within ${timeoutMs}ms; last export status ${exportStatusSignature(lastReply)}` +
      (lastError ? `: ${scrub(lastError)}` : `: last status ${scrub(JSON.stringify(lastReply)?.slice(0, 300) ?? "")}`),
  );
}

// ---------------------------------------------------------------------------
// Frame file collection
// ---------------------------------------------------------------------------

export async function listImageFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) found.push(full);
    }
  }
  return sortFrameFiles(found);
}

// ---------------------------------------------------------------------------
// Mod / server-admin helpers (checked core calls, soft cleanup calls)
// ---------------------------------------------------------------------------

async function modChecked(
  modBase: string,
  token: string,
  method: string,
  reqPath: string,
  body: unknown,
  label: string,
): Promise<unknown> {
  const [code, payload] = await modRequest(modBase, token, method, reqPath, body, 20);
  if (code !== 200) {
    throw new HarnessError(`${label} returned HTTP ${code}: ${scrub(String(payload).slice(0, 500))}`);
  }
  return payload;
}

async function modSoft(
  modBase: string,
  token: string,
  method: string,
  reqPath: string,
  body: unknown,
  sink: string[],
  label: string,
): Promise<unknown> {
  try {
    const [code, payload] = await modRequest(modBase, token, method, reqPath, body, 20);
    if (code !== 200) sink.push(`${label}: HTTP ${code}: ${scrub(String(payload).slice(0, 300))}`);
    return payload;
  } catch (error) {
    if (error instanceof InterruptError) throw error;
    sink.push(`${label}: ${scrub(error)}`);
    return null;
  }
}

async function adminChecked(apiCfg: ServerApiConfig, line: string): Promise<void> {
  const result = await serverAdminCommand(apiCfg, line);
  if (!result.success) {
    throw new HarnessError(
      `server admin command ${reprValue(line)} failed (HTTP ${result.http_status}): ${scrub(result.output_text || result.error || "").slice(0, 400)}`,
    );
  }
}

function summonKind(spec: unknown): string {
  if (typeof spec === "string") return spec;
  if (isPlainObject(spec)) {
    for (const key of ["kind", "type", "entity_type"]) {
      if (spec[key]) return String(spec[key]);
    }
  }
  return "";
}

async function stageSceneEntities(apiCfg: ServerApiConfig, scene: Scene, log: AnyRecord[]): Promise<boolean> {
  let allOk = true;
  for (const spec of scene.summons ?? []) {
    let succeeded = false;
    for (const direct of [false, true]) {
      const command = buildSummonCommands([spec], scene.center, direct)[0] as string;
      const result = await serverAdminCommand(apiCfg, command);
      const entry: AnyRecord = {
        kind: summonKind(spec),
        offset: isPlainObject(spec) ? spec["offset"] : null,
        mode: direct ? "direct_y" : "execute_motion_blocking",
        command,
        http_status: result.http_status,
        success: Boolean(result.success),
        output_lines: result.output_lines,
      };
      if (result.error) entry["error"] = result.error;
      log.push(entry);
      if (entry["success"]) {
        succeeded = true;
        break;
      }
    }
    if (!succeeded) allOk = false;
  }
  return allOk;
}

// ---------------------------------------------------------------------------
// Phase A: browser recording
// ---------------------------------------------------------------------------

export interface CinematicVideoArgs {
  server: string;
  serverApi: string;
  webRoot: string;
  resources: string;
  horizonClient: string;
  horizonResources: string;
  horizonArgs: string[];
  sceneConfig: string;
  shotConfig: string;
  outDir: string;
  modBase: string;
  modToken: string;
  name: string;
  joinTimeout: number;
  chromePath?: string;
  fps?: number;
  /** Export size (native export phase); decoupled from browser viewport. */
  width?: number;
  height?: number;
  crf?: number;
  ffmpegPath: string;
  mcpr: string;
  manifest: string;
  skipRecord: boolean;
  recordOnly: boolean;
  keepStagedEntities: boolean;
  /** Recording driver; defaults to `native` when omitted (manual callers). */
  recorder?: RecorderMode;
  /** Export camera source; defaults to `replay` (baked path) when omitted. */
  exportCamera?: ExportCameraMode;
  /**
   * Discarded export warmup head in ms (`--export-warmup-ms`, default
   * {@link DEFAULT_EXPORT_WARMUP_MS}); converted to frames at the
   * resolved export fps. `0` disables the warmup head.
   */
  exportWarmupMs?: number;
  /** Native recording client render distance (2..32, default 6). */
  renderDistance?: number;
  /** Browser-mode viewport size only (default 320x180). */
  browserWidth?: number;
  browserHeight?: number;
  /**
   * Opt-in live recording audio (`--audio`; default off): the native
   * recording client plays game audio and the whole recording is
   * captured to a sidecar. See {@link validateAudioExportOptions}.
   */
  audio?: boolean;
  /** Alias of {@link CinematicVideoArgs.audio} (kept in sync by the CLI parser). */
  audioEnabled?: boolean;
  /** PulseAudio monitor source; auto-detected (`pactl`) when omitted. */
  audioSource?: string;
  /** AAC mux bitrate (default {@link DEFAULT_AUDIO_BITRATE}). */
  audioBitrate?: string;
  /** Capture backend selector (`--audio-capture`, default `auto`). */
  audioCapture?: AudioCaptureBackend | string;
  /** Alias of {@link CinematicVideoArgs.audioCapture} (kept in sync by the CLI parser). */
  audioCaptureBackend?: AudioCaptureBackend | string;
  /** Injectable live-capture starter for tests (defaults to {@link startPulseAudioCapture}). */
  audioCaptureFactory?: AudioCaptureFactory;
  /** Injectable control-capture starter for tests (defaults to {@link startControlAudioCapture}). */
  controlAudioCaptureFactory?: ControlAudioCaptureFactory;
}

export interface RecordingOutcome {
  manifest: RecordingManifest;
  manifestPath: string;
  mcprPath: string;
  mcprBytes: number;
  segments: RecordingSegment[];
  sceneLogs: AnyRecord[];
  cleanupErrors: string[];
  /** Live whole-record audio metadata when `--audio` captured a sidecar; else null. */
  audio: RecordingAudioMetadata | null;
  /** Whole-record sidecar path when `--audio` was enabled; else null. */
  recordingAudioPath: string | null;
}

async function captureRecordingElapsed(
  control: ControlClientLike,
  startedAtMs: number,
  nowFn: () => number,
  signal?: AbortSignal,
): Promise<{ elapsed_ms: number; source: string; status_elapsed_ms: number | null }> {
  const local = Math.max(0, nowFn() - startedAtMs);
  try {
    const answer = await control.control("studio record status", 15, signal);
    const fromStatus = extractRecordingElapsedMs(answer);
    if (fromStatus !== null) {
      return { elapsed_ms: fromStatus, source: "studio_record_status", status_elapsed_ms: fromStatus };
    }
    return { elapsed_ms: Math.round(local), source: "local_clock", status_elapsed_ms: null };
  } catch (error) {
    if (error instanceof InterruptError) throw error;
    return { elapsed_ms: Math.round(local), source: "local_clock", status_elapsed_ms: null };
  }
}

/** Adapt a native control client to the browser-style `ControlClientLike`. */
export function adaptNativeControl(client: NativeControlLike): ControlClientLike {
  return {
    control: async (line: string, timeout?: number, _signal?: AbortSignal) => await client.command(line, timeout),
    close: () => client.close(),
  };
}

export const nativeControlToControlClient = adaptNativeControl;

async function cleanupRecordingWorldState(
  args: CinematicVideoArgs,
  apiCfg: ServerApiConfig,
  cleanupErrors: string[],
): Promise<void> {
  if (!args.keepStagedEntities) {
    const result = await serverAdminCommand(apiCfg, buildTagKillCommand());
    if (!result.success) {
      cleanupErrors.push(`kill tagged entities: HTTP ${result.http_status} ${scrub(result.output_text || result.error || "").slice(0, 200)}`);
    }
  }
  // Stop any baked camera path first (also clears the view center);
  // best effort so a failed stop never masks the original error.
  await modSoft(args.modBase, args.modToken, "POST", "/v1/camera/stop", { player: args.name }, cleanupErrors, "cleanup camera/stop");
  await modSoft(args.modBase, args.modToken, "POST", "/v1/camera/chunk-area", { player: args.name, off: true }, cleanupErrors, "cleanup chunk-area off");
  await modSoft(args.modBase, args.modToken, "POST", "/v1/camera/view-center", { player: args.name, off: true }, cleanupErrors, "cleanup view-center off");
  await modSoft(args.modBase, args.modToken, "POST", "/v1/tick-rate", { rate: DEFAULT_TICK_RATE }, cleanupErrors, "cleanup tick-rate 20");
}

export interface RecordScenesDeps {
  control: ControlClientLike;
  /** Wait for this scene's terrain; must set `loaded` on the scene log and throw on timeout. */
  waitSceneReady: (scene: Scene, sceneLog: AnyRecord) => Promise<void>;
  adminChecked: (line: string) => Promise<void>;
  modChecked: (method: string, reqPath: string, body: unknown, label: string) => Promise<unknown>;
  modSoft: (method: string, reqPath: string, body: unknown, sink: string[], label: string) => Promise<unknown>;
  stageEntities: (scene: Scene, log: AnyRecord[]) => Promise<boolean>;
  killTagged: () => Promise<{ http_status: number | null; success: boolean }>;
  recordStartedAt: number;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

/**
 * Shared per-scene recording loop (browser and native): weather/time,
 * tick rate, teleport/view-center/chunk-area, readiness wait, tagged
 * summons, `mobs 100000` evidence, baked server camera path
 * start → pre-roll sleep → elapsed-ms segment capture → shortened
 * hold → end capture → path stop, and per-scene cleanup. Recording
 * must already be started by the caller.
 */
export async function recordScenes(
  args: CinematicVideoArgs,
  scenes: Scene[],
  shots: Map<string, Shot>,
  fps: number,
  deps: RecordScenesDeps,
): Promise<{ segments: RecordingSegment[]; sceneLogs: AnyRecord[]; cleanupErrors: string[] }> {
  const signal = deps.signal;
  const nowFn = deps.nowFn ?? Date.now;
  const sleepFn = deps.sleepFn ?? ((ms: number) => sleep(ms, signal));
  const segments: RecordingSegment[] = [];
  const sceneLogs: AnyRecord[] = [];
  const cleanupErrors: string[] = [];

  for (const scene of scenes) {
    const shot = shots.get(scene.id) as Shot;
    const sceneLog: AnyRecord = { scene_id: scene.id, staging: [], loaded: {}, errors: [] };
    sceneLogs.push(sceneLog);
    const radius = Math.trunc(Number(scene.chunk_area_radius ?? 2));

    await deps.adminChecked(WEATHER_CLEAR_COMMAND);
    // Per-shot time: `time set <time_set>` when the shot sets one,
    // otherwise the historical `time set day` exactly.
    const timeSetCommand = buildTimeSetCommand(shot);
    sceneLog["time_command"] = timeSetCommand;
    if (shot.time_set !== undefined) sceneLog["time_set"] = validateTimeSet(shot.time_set);
    await deps.adminChecked(timeSetCommand);
    await deps.modChecked("POST", "/v1/tick-rate", { rate: Math.trunc(Number(shot.tick_rate)) }, "tick-rate");
    await deps.modChecked(
      "POST",
      "/v1/camera/teleport",
      {
        player: args.name,
        x: scene.vantage[0],
        y: scene.vantage[1],
        z: scene.vantage[2],
        yaw: scene.vantage[3],
        pitch: scene.vantage[4],
      },
      "camera/teleport",
    );
    await deps.modChecked(
      "POST",
      "/v1/camera/view-center",
      { player: args.name, x: scene.center[0], z: scene.center[2] },
      "camera/view-center",
    );
    await deps.modChecked(
      "POST",
      "/v1/camera/chunk-area",
      { player: args.name, x: scene.center[0], z: scene.center[2], radius, ticking: true },
      "camera/chunk-area",
    );

    await deps.waitSceneReady(scene, sceneLog);
    await sleepFn(SCENE_SETTLE_SECONDS * 1000);

    const stagingOk = await deps.stageEntities(scene, sceneLog["staging"] as AnyRecord[]);
    sceneLog["staging_all_succeeded"] = stagingOk;
    if (!stagingOk) {
      throw new HarnessError(`scene ${reprValue(scene.id)}: staging did not fully succeed for all summoned entities`);
    }
    await sleepFn(2000);

    // Entity evidence before the segment start is captured: if no
    // expected kind is visible near the scene after staging, the
    // recording would miss the AddEntity packets entirely, so fail
    // loudly instead of capturing an empty segment. Partial visibility
    // is recorded as warnings only.
    const mobsAnswer = await deps.control.control("mobs 100000", 30, signal);
    if (answerIsError(mobsAnswer)) {
      throw new HarnessError(
        `scene ${reprValue(scene.id)}: 'mobs 100000' failed before segment capture: ${scrub(String(mobsAnswer).slice(0, 500))}`,
      );
    }
    const entityEvidence = evaluateSceneEntityEvidence(mobsAnswer, scene);
    sceneLog["entity_evidence"] = entityEvidence;
    sceneLog["entity_warnings"] = entityEvidence.warnings;
    if (entityEvidence.failed) {
      throw new HarnessError(
        `scene ${reprValue(scene.id)}: no expected entity kinds visible after staging (expected: ${entityEvidence.expected_kinds.join(", ")}); ` +
          `recording segment start would capture no AddEntity packets`,
      );
    }

    // Bake this shot's orbit into the recording as a dense
    // server-driven camera path. The pure orbit pose is sampled every
    // ~250ms of wall-clock shot time and the mod teleports the body
    // along it every server tick (duration tick-rate-compensated:
    // e.g. 7000ms at tick rate 80 is sent as 28000ms), so replay
    // carries the real camera motion instead of falling to terrain
    // after a one-shot teleport. Shot defaults only affect roll/fov,
    // which the server points do not carry, so `{}` is exact here.
    // Building the path/metadata also validates the shot is longer
    // than the pre-roll below (too-short shots fail here, before any
    // path is started). The total sent path duration is unchanged by
    // the pre-roll; only the segment-start capture is delayed.
    const cameraPath = buildServerCameraPath(shot, scene.center);
    const holdMsAfterPreroll = cameraPathHoldMsAfterPreroll(shotDurationMs(shot), cameraPath.metadata.preroll_ms);
    sceneLog["camera_path"] = cameraPath.metadata;
    // Validate scheduled sound cues *before* starting the path (a
    // malformed cue fails before any segment/path exists), but only
    // *execute* them after the segment-start capture below: a sound
    // started before recording/segment-start would not necessarily
    // exist when seeking in replay, because its transient packet
    // would fall outside the exported segment.
    const soundEvents = shot.sound_events;
    const soundCueLog: SoundCueLogEntry[] = [];
    if (soundEvents !== undefined) {
      validateSoundEvents(soundEvents, {
        sceneId: scene.id,
        shotDurationMs: shotDurationMs(shot),
        defaultTarget: args.name,
      });
      sceneLog["sound_events"] = soundCueLog;
      sceneLog["sound_cues"] = soundCueLog;
    }
    const sink: string[] = [];
    let startCap: Awaited<ReturnType<typeof captureRecordingElapsed>>;
    let endCap: Awaited<ReturnType<typeof captureRecordingElapsed>>;
    let pathStarted = false;
    try {
      // Start the path, then sleep the pre-roll *before* capturing
      // the segment start: at the POST instant the activation/first
      // teleport packets are not yet in the `.mcpr`, so replay at
      // exactly `start_ms` would still report the pre-path vantage
      // and readiness would wait forever for `start_pose`. The
      // pre-roll head is deliberately discarded (the initial
      // teleport is not visible as a jump), the hold after the start
      // capture is shortened by the same amount so the end capture
      // aligns with the original path end, and the exported segment
      // is the shot duration minus the pre-roll.
      await deps.modChecked(
        "POST",
        "/v1/camera/path",
        { player: args.name, duration_ms: cameraPath.metadata.server_duration_ms, points: cameraPath.points },
        "camera/path",
      );
      pathStarted = true;
      await sleepFn(cameraPath.metadata.preroll_ms);
      startCap = await captureRecordingElapsed(deps.control, deps.recordStartedAt, nowFn, signal);
      if (soundEvents === undefined) {
        await sleepFn(holdMsAfterPreroll);
      } else {
        // Scheduled cues fire during the hold, after startCap and
        // before the end capture, so their packets are inside the
        // exported segment; the runner absorbs admin execution time
        // into later sleeps (real elapsed via nowFn) so the hold/path
        // end is not overrun by cue latency. A failed cue throws
        // here (and is logged in sceneLog["sound_events"]) to stop
        // the path and fail the scene clearly.
        await runSoundEventsDuringHold({
          events: soundEvents,
          holdMs: holdMsAfterPreroll,
          execute: (command) => deps.adminChecked(command),
          sleepFn,
          nowFn,
          defaultTarget: args.name,
          center: scene.center,
          sceneId: scene.id,
          shotDurationMs: shotDurationMs(shot),
          log: soundCueLog,
        });
      }
      endCap = await captureRecordingElapsed(deps.control, deps.recordStartedAt, nowFn, signal);
    } catch (error) {
      // Error cleanup: a started path must not keep driving the body
      // into the next scene (the caller also stops it globally).
      if (pathStarted) {
        try {
          await deps.modSoft("POST", "/v1/camera/stop", { player: args.name }, sink, "camera/stop error cleanup");
        } catch (stopError) {
          if (stopError instanceof InterruptError) throw stopError;
          sink.push(`camera/stop error cleanup: ${scrub(stopError)}`);
        }
        sceneLog["cleanup_errors"] = [...sink];
        cleanupErrors.push(...sink.map((entry) => `${scene.id}: ${entry}`));
      }
      throw error;
    }
    // Segment end captured: stop the path (best effort; failures land
    // in this scene's cleanup sink instead of failing the recording).
    await deps.modSoft("POST", "/v1/camera/stop", { player: args.name }, sink, "camera/stop after segment");

    const segment = buildRecordingSegment({
      scene,
      shot,
      fps,
      startMs: startCap.elapsed_ms,
      endMs: endCap.elapsed_ms,
      startSource: startCap.source,
      endSource: endCap.source,
      stagingAllSucceeded: stagingOk,
      entityEvidence,
      cameraPath: cameraPath.metadata,
    });
    segments.push(segment);
    sceneLog["segment"] = segment;

    // Per-segment world cleanup so staged entities / areas never leak
    // into the next biome; the accelerated village rate resets here.
    if (!args.keepStagedEntities) {
      const killResult = await deps.killTagged();
      sceneLog["kill_attempt"] = { http_status: killResult.http_status, success: Boolean(killResult.success) };
      if (!killResult.success) sink.push(`kill tagged entities after ${scene.id}`);
    }
    await deps.modSoft("POST", "/v1/camera/chunk-area", { player: args.name, off: true }, sink, "chunk-area off after segment");
    await deps.modSoft("POST", "/v1/camera/view-center", { player: args.name, off: true }, sink, "view-center off after segment");
    if (Math.trunc(Number(shot.tick_rate)) !== DEFAULT_TICK_RATE) {
      await deps.modSoft("POST", "/v1/tick-rate", { rate: DEFAULT_TICK_RATE }, sink, "tick-rate reset after segment");
    }
    sceneLog["cleanup_errors"] = sink;
    cleanupErrors.push(...sink.map((entry) => `${scene.id}: ${entry}`));
  }

  return { segments, sceneLogs, cleanupErrors };
}

function recordingSceneDeps(
  args: CinematicVideoArgs,
  apiCfg: ServerApiConfig,
  control: ControlClientLike,
  waitSceneReady: RecordScenesDeps["waitSceneReady"],
  recordStartedAt: number,
  signal?: AbortSignal,
): RecordScenesDeps {
  return {
    control,
    waitSceneReady,
    adminChecked: (line) => adminChecked(apiCfg, line),
    modChecked: (method, reqPath, body, label) => modChecked(args.modBase, args.modToken, method, reqPath, body, label),
    modSoft: (method, reqPath, body, sink, label) => modSoft(args.modBase, args.modToken, method, reqPath, body, sink, label),
    stageEntities: (scene, log) => stageSceneEntities(apiCfg, scene, log),
    killTagged: async () => {
      const result = await serverAdminCommand(apiCfg, buildTagKillCommand());
      return { http_status: result.http_status, success: Boolean(result.success) };
    },
    recordStartedAt,
    signal,
  };
}

export async function runBrowserRecordingPhase(
  args: CinematicVideoArgs,
  scenes: Scene[],
  shots: Map<string, Shot>,
  fps: number,
  signal?: AbortSignal,
): Promise<RecordingOutcome> {
  if (audioEnabledOf(args)) {
    throw new HarnessError(
      "--audio requires --recorder native: live player audio is captured for the whole native recording " +
        "(the browser recorder has no comparable native-client audio path); re-run with --recorder native --audio",
    );
  }
  if (!args.server.includes(":")) {
    throw new HarnessError(`--server must be HOST:PORT, got ${reprValue(args.server)}`);
  }
  rememberSecret(args.modToken);
  if (!args.modToken) {
    throw new HarnessError("no mod token: pass --mod-token or set LIVECAM_TOKEN");
  }
  const apiCfg = await loadServerApiConfig(args.serverApi);
  const webRoot = canonicalPath(args.webRoot);
  const resources = canonicalPath(args.resources);
  for (const [label, candidate] of [
    ["web-root/target/debug/horizon-web-relay", path.join(webRoot, "target", "debug", "horizon-web-relay")],
    ["web-root/web/dist", path.join(webRoot, "web", "dist")],
    ["resources", resources],
  ] as Array<[string, string]>) {
    if (!existsSync(candidate)) {
      throw new HarnessError(`required path does not exist: ${label} (${candidate})`);
    }
  }

  const outDir = canonicalPath(args.outDir);
  await mkdir(outDir, { recursive: true });
  const mcprPath = canonicalPath(args.mcpr);
  const manifestPath = canonicalPath(args.manifest);
  // Browser viewport is decoupled from export size (--width/--height):
  // the small default keeps CPU/SwiftShader meshing load down.
  const width = args.browserWidth ?? DEFAULT_BROWSER_WIDTH;
  const height = args.browserHeight ?? DEFAULT_BROWSER_HEIGHT;

  const cameraToken = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  rememberSecret(cameraToken);

  const cleanupErrors: string[] = [];
  let segments: RecordingSegment[] = [];
  let sceneLogs: AnyRecord[] = [];
  let serve: StaticWebServer | null = null;
  let relay: ManagedProcess | null = null;
  let browser: Browser | null = null;
  let controlClient: ControlClient | null = null;
  let recordingStarted = false;

  try {
    serve = await startServe(webRoot, resources);
    const serveBase = serve.baseUrl;
    await waitForHttp(serve, `${serveBase}/`, 30);

    const [relayHandle, relayPort] = await startRelay(webRoot, args.server, cameraToken);
    relay = relayHandle;
    await waitForTcp(relay, "127.0.0.1", relayPort, 30);

    const relayWs = `ws://127.0.0.1:${relayPort}/`;
    const quotedToken = encodeURIComponent(cameraToken);
    const browserControlWs = `ws://127.0.0.1:${relayPort}/?camera=main&token=${quotedToken}`;
    const operatorWs = `ws://127.0.0.1:${relayPort}/?operator=main&token=${quotedToken}`;
    const gameArgs = `--server ${args.server} --name ${args.name} --render-distance 4 --width ${width} --height ${height}`;
    const pageQuery = new URLSearchParams({
      autoplay: "1",
      camera: "1",
      relay: relayWs,
      args: gameArgs,
      control: browserControlWs,
    });
    const pageUrl = `${serveBase}/?${pageQuery.toString()}`;

    browser = await launchChromium({ chromePath: args.chromePath, headless: !process.env["DISPLAY"] });
    const page: Page = await browser.newPage({ viewport: { width, height } });
    await page.goto(pageUrl, { waitUntil: "load", timeout: 120000 });

    let lastError: unknown = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        controlClient = await connectControlClient(operatorWs);
        break;
      } catch (error) {
        if (error instanceof InterruptError) throw error;
        lastError = error;
        await sleep(1000, signal);
      }
    }
    if (controlClient === null) {
      throw new HarnessError(`could not connect operator websocket: ${scrub(lastError)}`);
    }
    const control = controlClient;

    const [joined, joinObservation] = await waitBrowserReady(control, args.name, args.joinTimeout, { signal });
    if (!joined) {
      throw new HarnessError(
        `browser player ${reprValue(args.name)} did not reach ready state within ${args.joinTimeout}s (polls=${joinObservation["polls"]})`,
      );
    }

    // ONE recording for the whole multi-biome take, started before the
    // first scene is streamed; segments are cut out by elapsed-ms.
    const startAnswer = await control.control(`studio record start ${RECORDING_NAME}`, 30, signal);
    if (answerIsError(startAnswer)) {
      throw new HarnessError(`studio record start failed: ${scrub(String(startAnswer).slice(0, 500))}`);
    }
    recordingStarted = true;
    const recordStartedAt = Date.now();

    const recorded = await recordScenes(
      args,
      scenes,
      shots,
      fps,
      recordingSceneDeps(
        args,
        apiCfg,
        control,
        async (scene, sceneLog) => {
          const [ready, observation] = await waitBrowserReady(control, args.name, SCENE_LOADED_TIMEOUT, { signal });
          sceneLog["loaded"] = { passed: ready, polls: observation["polls"], elapsed_s: observation["elapsed_s"] };
          if (!ready) {
            throw new HarnessError(`scene ${reprValue(scene.id)}: browser terrain did not become ready within ${SCENE_LOADED_TIMEOUT}s`);
          }
        },
        recordStartedAt,
        signal,
      ),
    );
    segments = recorded.segments;
    sceneLogs = recorded.sceneLogs;
    cleanupErrors.push(...recorded.cleanupErrors);

    const stopAnswer = await control.control("studio record stop", 60, signal);
    if (answerIsError(stopAnswer)) {
      throw new HarnessError(`studio record stop failed: ${scrub(String(stopAnswer).slice(0, 500))}`);
    }
    recordingStarted = false;
    const recordingPath = extractRecordingPath(stopAnswer);
    if (!recordingPath) {
      throw new HarnessError(`studio record stop returned no .mcpr path: ${scrub(String(stopAnswer).slice(0, 500))}`);
    }
    const data = await readOpfsFile(page, normalizeOpfsRecordingPath(recordingPath));
    await mkdir(path.dirname(mcprPath), { recursive: true });
    await writeFile(mcprPath, data);
    await validateMcpr(data);

    const manifest: RecordingManifest = {
      version: 1,
      recording_name: RECORDING_NAME,
      mcpr_path: mcprPath,
      generated_at: new Date().toISOString(),
      segments,
    };
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");

    return { manifest, manifestPath, mcprPath, mcprBytes: data.length, segments, sceneLogs, cleanupErrors, audio: null, recordingAudioPath: null };
  } finally {
    // Even on error/interruption: stop a live recording, remove tagged
    // entities, clear areas/view-center, and reset the tick rate.
    if (recordingStarted && controlClient !== null) {
      try {
        await controlClient.control("studio record stop", 30);
      } catch (error) {
        if (!(error instanceof InterruptError)) cleanupErrors.push(`cleanup studio record stop: ${scrub(error)}`);
      }
      recordingStarted = false;
    }
    try {
      await cleanupRecordingWorldState(args, apiCfg, cleanupErrors);
    } catch (error) {
      if (!(error instanceof InterruptError)) cleanupErrors.push(`cleanup world state: ${scrub(error)}`);
    }
    if (controlClient !== null) controlClient.close();
    if (browser !== null) {
      try {
        await browser.close();
      } catch {
        // ignore
      }
    }
    if (relay !== null) await relay.terminate();
    if (serve !== null) await serve.terminate();
  }
}

// ---------------------------------------------------------------------------
// Phase A (native): record with the caller-supplied horizon-client directly
// ---------------------------------------------------------------------------

export interface NativeRecordingPhaseDeps {
  /** Command runner for `pactl` source detection (defaults to {@link spawnCommandRunner}). */
  commandRunner?: CommandRunnerFn;
  /** Wall-clock source for clock-sync sampling (defaults to `Date.now`). */
  nowFn?: () => number;
  /** Pulse live-audio capture starter override for tests (defaults to {@link startPulseAudioCapture}). */
  audioCaptureFactory?: AudioCaptureFactory;
  /** Control live-audio capture starter override for tests (defaults to {@link startControlAudioCapture}). */
  controlAudioCaptureFactory?: ControlAudioCaptureFactory;
}

export async function runNativeRecordingPhase(
  args: CinematicVideoArgs,
  scenes: Scene[],
  shots: Map<string, Shot>,
  fps: number,
  signal?: AbortSignal,
  deps: NativeRecordingPhaseDeps = {},
): Promise<RecordingOutcome> {
  const nowFn = deps.nowFn ?? Date.now;
  if (!args.server.includes(":")) {
    throw new HarnessError(`--server must be HOST:PORT, got ${reprValue(args.server)}`);
  }
  rememberSecret(args.modToken);
  if (!args.modToken) {
    throw new HarnessError("no mod token: pass --mod-token or set LIVECAM_TOKEN");
  }
  const apiCfg = await loadServerApiConfig(args.serverApi);
  for (const [label, candidate] of [
    ["horizon-client", canonicalPath(args.horizonClient)],
    ["horizon-resources", canonicalPath(args.horizonResources)],
  ] as Array<[string, string]>) {
    if (!args.horizonClient || !existsSync(candidate)) {
      throw new HarnessError(`required path does not exist: ${label} (${candidate})`);
    }
  }

  const outDir = canonicalPath(args.outDir);
  await mkdir(outDir, { recursive: true });
  const mcprPath = canonicalPath(args.mcpr);
  const manifestPath = canonicalPath(args.manifest);
  const width = args.width ?? DEFAULT_EXPORT_WIDTH;
  const height = args.height ?? DEFAULT_EXPORT_HEIGHT;
  const renderDistance = validateRenderDistance(args.renderDistance ?? DEFAULT_RENDER_DISTANCE);
  // Live player audio (`--audio`): resolve the monitor source and
  // PulseAudio server before launching the recording client with game
  // audio enabled, so a bad source/server fails before any recording.
  const liveAudioEnabled = audioEnabledOf(args);
  const liveAudioRunner = deps.commandRunner ?? spawnCommandRunner;
  const liveAudioSource = liveAudioEnabled
    ? await resolveAudioSource({ audioSource: args.audioSource, runner: liveAudioRunner })
    : undefined;
  const liveAudioPulseServer = liveAudioEnabled ? resolvePulseServer({ env: process.env }) : undefined;

  const scratchRoot = await mkdtemp(path.join(outDir, ".native-record-scratch-"));
  const gameDir = path.join(scratchRoot, "game");
  const homeDir = path.join(scratchRoot, "home");
  await mkdir(gameDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  let socketPath = path.join(scratchRoot, "control.sock");
  if (socketPath.length > 100) {
    const shortRoot = await mkdtemp(path.join(tmpdir(), "cinevid-rec-"));
    socketPath = path.join(shortRoot, "c.sock");
  }

  const launch = buildNativeClientCommand({
    binary: canonicalPath(args.horizonClient),
    gameDir,
    homeDir,
    resourcesDir: canonicalPath(args.horizonResources),
    socketPath,
    extraArgs: args.horizonArgs,
    server: args.server,
    name: args.name,
    renderDistance,
    width,
    height,
    // The *recording* client is the one that plays game audio: its
    // listener follows the teleported body/eye, exactly what a real
    // player there receives. (Export launches silently.)
    audio: liveAudioEnabled,
    pulseServer: liveAudioPulseServer,
  });
  const proc = new NativeClientProcess(launch.cmd, launch.cwd, launch.env);
  console.error(`started ${proc.label} (pid ${proc.pid})`);

  const cleanupErrors: string[] = [];
  let segments: RecordingSegment[] = [];
  let sceneLogs: AnyRecord[] = [];
  let client: UnixSocketControlClient | null = null;
  let recordingStarted = false;
  // Whole-record live-audio state (inert unless `--audio`).
  let liveAudioHandle: AudioCaptureHandle | null = null;
  let liveAudioSamples: RecordingClockSyncSampleInput[] = [];
  let liveAudioRecordStartBracket: RecordingStartBracket | null = null;
  let liveAudioPath: string | null = null;
  let liveAudioStopped = false;
  let liveAudioStopResult: AudioCaptureStopResult | null = null;
  let liveAudioBackend: ResolvedAudioCaptureBackend | null = null;
  let liveAudioCaptureMode: string = LIVE_RECORDING_AUDIO_CAPTURE_MODE;
  let liveAudioOutputDevice: string | undefined;
  let liveAudioSampleFormat: string | undefined;
  const stopLiveAudioCapture = async (): Promise<AudioCaptureStopResult> => {
    if (liveAudioStopResult) return liveAudioStopResult;
    if (!liveAudioHandle) throw new HarnessError("live recording audio capture was never started");
    const stopped = await liveAudioHandle.stop();
    if (!stopped || !(stopped.bytes > 0)) {
      throw new HarnessError(
        `live recording audio capture produced no bytes at ${reprValue(stopped?.rawPath ?? liveAudioPath ?? "unknown")}`,
      );
    }
    if (!Number.isFinite(stopped.startedAtMs)) {
      throw new HarnessError(
        `live recording audio capture has no capture stream-start origin (startedAtMs=${reprValue(stopped.startedAtMs)} ` +
          `at ${reprValue(stopped.rawPath ?? liveAudioPath ?? "unknown")}); refusing to align on a process spawn time`,
      );
    }
    // Only a successful stop disarms cleanup: a failed stop must still
    // get best-effort terminate() in the finally block below.
    liveAudioStopped = true;
    liveAudioStopResult = stopped;
    return stopped;
  };
  const sleepFn = (ms: number): Promise<void> => sleep(ms, signal);

  try {
    await waitForNativeControlSocket(socketPath, proc, { sleepFn, signal });
    client = new UnixSocketControlClient(socketPath);
    const control = adaptNativeControl(client);

    try {
      await waitForNativeWorldReady(client, {
        timeoutMs: Math.max(1, Math.round(args.joinTimeout * 1000)),
        sleepFn,
        signal,
        minConsecutiveReady: 2,
        minWaitMs: 4000,
      });
    } catch (error) {
      if (error instanceof InterruptError) throw error;
      throw new HarnessError(
        `native player ${reprValue(args.name)} did not reach ready state within ${args.joinTimeout}s: ${scrub(error)}`,
      );
    }

    // Live player audio: start the whole-record capture just
    // *before* `studio record start` (during recording there is only
    // this one native client). A startup failure fails the run
    // clearly — audio is never silently dropped. Backend selection:
    // `pulse` forces the legacy ffmpeg PulseAudio monitor capture
    // (`recording-audio.raw`); `control` requires the client's
    // `hello` audio feature and captures through the control API
    // (`recording-audio.wav`, no external recorder spawned); `auto`
    // prefers control and falls back to pulse. Sidecars live in
    // `<out-dir>` root (not the export-cleaned `audio/` dir).
    if (liveAudioEnabled) {
      const requestedBackend = audioCaptureBackendOf(args);
      if (requestedBackend === "pulse") {
        liveAudioBackend = "pulse";
      } else {
        const hello = await fetchHelloAudioSupport(control, { signal });
        // Throws clearly for explicit `control` without the feature.
        liveAudioBackend = resolveAudioCaptureBackend(requestedBackend, hello.supported);
        if (hello.error !== null) {
          console.error(
            `live recording audio hello probe failed requested_backend=${requestedBackend} selected_backend=${liveAudioBackend}: ${scrub(hello.error)}`,
          );
        }
      }
      liveAudioCaptureMode =
        liveAudioBackend === "control" ? CONTROL_RECORDING_AUDIO_CAPTURE_MODE : LIVE_RECORDING_AUDIO_CAPTURE_MODE;
      console.error(
        `live recording audio capture backend selected requested_backend=${requestedBackend} backend=${liveAudioBackend} capture_mode=${liveAudioCaptureMode}`,
      );
      if (liveAudioBackend === "control") {
        // Best-effort output info (device/sample format for metadata);
        // the capture start below is authoritative and fails clearly.
        try {
          const statusReply = await control.control("audio status", 15, signal);
          const status = parseControlAudioStatus(statusReply);
          const device = typeof status.output?.["device"] === "string" ? (status.output["device"] as string) : undefined;
          const sampleFormat =
            typeof status.output?.["sample_format"] === "string" ? (status.output["sample_format"] as string) : undefined;
          liveAudioOutputDevice = device?.trim() ? device : undefined;
          liveAudioSampleFormat = sampleFormat?.trim() ? sampleFormat : undefined;
          console.error(
            `live recording audio control output device=${liveAudioOutputDevice ?? "unknown"} sample_format=${liveAudioSampleFormat ?? "unknown"} live=${status.live ?? "unknown"}`,
          );
        } catch (error) {
          if (error instanceof InterruptError) throw error;
          console.error(`live recording audio control status unavailable (continuing to capture start): ${scrub(error)}`);
        }
        liveAudioPath = path.join(outDir, RECORDING_AUDIO_CONTROL_FILENAME);
        await mkdir(path.dirname(liveAudioPath), { recursive: true });
        const controlFactory: ControlAudioCaptureFactory =
          deps.controlAudioCaptureFactory ?? args.controlAudioCaptureFactory ?? startControlAudioCapture;
        try {
          liveAudioHandle = await controlFactory({
            control,
            wavPath: liveAudioPath,
            rawPath: liveAudioPath,
            outputDevice: liveAudioOutputDevice,
            sampleFormat: liveAudioSampleFormat,
            nowFn,
            signal,
          });
        } catch (error) {
          throw new HarnessError(
            `live recording audio control capture failed to start at ${reprValue(liveAudioPath)}: ${scrub(error)}`,
          );
        }
        if (liveAudioHandle.rawPath) liveAudioPath = liveAudioHandle.rawPath;
        console.error(
          `started live recording audio capture backend=control capture_mode=${CONTROL_RECORDING_AUDIO_CAPTURE_MODE} ` +
            `source=${liveAudioHandle.source} path=${liveAudioPath} started_at_ms=${liveAudioHandle.startedAtMs} ` +
            `sample_rate=${liveAudioHandle.sampleRate ?? liveAudioHandle.sample_rate ?? "unknown"} channels=${liveAudioHandle.channels ?? "unknown"}`,
        );
      } else {
        liveAudioPath = path.join(outDir, RECORDING_AUDIO_FILENAME);
        await mkdir(path.dirname(liveAudioPath), { recursive: true });
        const factory: AudioCaptureFactory =
          deps.audioCaptureFactory ?? args.audioCaptureFactory ?? startPulseAudioCapture;
        try {
          liveAudioHandle = await factory({
            ffmpegPath: args.ffmpegPath,
            source: liveAudioSource as string,
            rawPath: liveAudioPath,
            sampleRate: DEFAULT_AUDIO_SAMPLE_RATE,
            channels: DEFAULT_AUDIO_CHANNELS,
            pulseServer: liveAudioPulseServer,
            nowFn,
          });
        } catch (error) {
          throw new HarnessError(
            `live recording audio capture failed to start for source ${reprValue(liveAudioSource)} at ${reprValue(liveAudioPath)}: ${scrub(error)}`,
          );
        }
        if (liveAudioHandle.rawPath) liveAudioPath = liveAudioHandle.rawPath;
        console.error(
          `started live recording audio capture backend=pulse capture_mode=${LIVE_RECORDING_AUDIO_CAPTURE_MODE} source=${liveAudioSource} path=${liveAudioPath} started_at_ms=${liveAudioHandle.startedAtMs} ` +
            `process_spawned_at_ms=${liveAudioHandle.processSpawnedAtMs ?? liveAudioHandle.process_spawned_at_ms ?? "unknown"}`,
        );
      }
    }

    // ONE recording for the whole multi-biome take, started before the
    // first scene transition; segments are cut out by elapsed-ms.
    // Bracket the start command with wall-clock reads: recording-zero
    // occurs while it is processed, so this is an elapsed=0 interval
    // constraint for clock sync (stored in the sync metadata).
    const recordStartWallBeforeMs = nowFn();
    const startAnswer = await control.control(`studio record start ${RECORDING_NAME}`, 30, signal);
    const recordStartWallAfterMs = nowFn();
    if (answerIsError(startAnswer)) {
      throw new HarnessError(`studio record start failed: ${scrub(String(startAnswer).slice(0, 500))}`);
    }
    recordingStarted = true;
    if (liveAudioEnabled) {
      liveAudioRecordStartBracket = { wall_before_ms: recordStartWallBeforeMs, wall_after_ms: recordStartWallAfterMs };
    }
    let recordStartedAt = recordStartWallAfterMs;
    if (liveAudioEnabled) {
      // Clock sync: bracket `studio record status` replies with
      // wall-clock reads and estimate recording-zero by intersecting
      // their zero intervals with the record-start bracket and the
      // capture stream-start lower bound (see
      // RecordingAudioClockSync). Segment elapsed times keep using
      // studio_record_status authoritatively; this only maps that
      // timeline onto the capture.
      liveAudioSamples = await sampleRecordingClockSync(control, { nowFn, signal });
      if (liveAudioSamples.length === 0) {
        throw new HarnessError(
          "live recording audio clock sync failed: 'studio record status' returned no elapsed_ms to estimate recording-zero; " +
            "--audio requires the authoritative studio_record_status elapsed time to align the sidecar",
        );
      }
      recordStartedAt = estimateRecordingZeroWallMs(liveAudioSamples, {
        lowerBoundWallMs:
          liveAudioHandle && Number.isFinite(liveAudioHandle.startedAtMs) ? liveAudioHandle.startedAtMs : undefined,
        recordStartBracket: liveAudioRecordStartBracket,
      }).recording_zero_wall_ms;
      console.error(
        `live recording audio clock sync recording_zero_wall_ms=${recordStartedAt} samples=${liveAudioSamples.length}`,
      );
    }

    const recorded = await recordScenes(
      args,
      scenes,
      shots,
      fps,
      recordingSceneDeps(
        args,
        apiCfg,
        control,
        async (scene, sceneLog) => {
          try {
            await waitForNativeWorldReady(client as UnixSocketControlClient, {
              timeoutMs: SCENE_LOADED_TIMEOUT * 1000,
              sleepFn,
              signal,
              minConsecutiveReady: 2,
              minWaitMs: 4000,
            });
            sceneLog["loaded"] = { passed: true };
          } catch (error) {
            if (error instanceof InterruptError) throw error;
            sceneLog["loaded"] = { passed: false, error: scrub(error) };
            throw new HarnessError(
              `scene ${reprValue(scene.id)}: native terrain did not become ready within ${SCENE_LOADED_TIMEOUT}s: ${scrub(error)}`,
            );
          }
        },
        recordStartedAt,
        signal,
      ),
    );
    segments = recorded.segments;
    sceneLogs = recorded.sceneLogs;
    cleanupErrors.push(...recorded.cleanupErrors);

    const stopAnswer = await control.control("studio record stop", 60, signal);
    if (answerIsError(stopAnswer)) {
      throw new HarnessError(`studio record stop failed: ${scrub(String(stopAnswer).slice(0, 500))}`);
    }
    recordingStarted = false;
    const recordingPath = extractRecordingPath(stopAnswer);
    if (!recordingPath) {
      throw new HarnessError(`studio record stop returned no .mcpr path: ${scrub(String(stopAnswer).slice(0, 500))}`);
    }
    const sourcePath = resolveNativeRecordingPath(recordingPath, gameDir);
    let data: Buffer;
    try {
      data = await readFile(sourcePath);
    } catch (error) {
      throw new HarnessError(`native recording does not exist at ${sourcePath}: ${scrub(error)}`);
    }
    await validateMcpr(data);
    await mkdir(path.dirname(mcprPath), { recursive: true });
    if (path.resolve(sourcePath) !== path.resolve(mcprPath)) {
      await copyFile(sourcePath, mcprPath);
    }

    // Stop the whole-record capture only after `studio record stop`:
    // the tail past the last segment is trimmed away at export, and
    // stopping here still fails clearly (no manifest) when the
    // recorder died early or produced no bytes.
    let recordingAudio: RecordingAudioMetadata | null = null;
    if (liveAudioEnabled) {
      const stopped = await stopLiveAudioCapture();
      const resolvedCaptureMode = stopped.captureMode ?? stopped.capture_mode ?? liveAudioCaptureMode;
      const backend = (stopped.backend ?? stopped.audioBackend ?? stopped.audio_backend ?? liveAudioBackend ?? audioBackendForCaptureMode(resolvedCaptureMode)) as string;
      const clockSync = buildRecordingAudioClockSync({
        captureStartedAtMs: stopped.startedAtMs,
        captureStoppedAtMs: stopped.stoppedAtMs,
        samples: liveAudioSamples,
        recordStartBracket: liveAudioRecordStartBracket,
        captureMode: resolvedCaptureMode,
      });
      const stoppedProcessSpawnedAtMs = stopped.processSpawnedAtMs ?? stopped.process_spawned_at_ms;
      if (backend === "control") {
        const controlCapture = stopped.controlCapture ?? stopped.capture ?? liveAudioHandle?.controlCapture ?? liveAudioHandle?.capture;
        if (!controlCapture) {
          throw new HarnessError(
            `live recording audio control capture finished without a capture snapshot at ${reprValue(liveAudioPath)}; ` +
              `refusing to persist recording_audio metadata without started_unix_ms/counters`,
          );
        }
        recordingAudio = buildControlRecordingAudioMetadata({
          capture: controlCapture,
          fileBytes: stopped.bytes,
          stoppedAtMs: stopped.stoppedAtMs,
          clockSync,
          source: stopped.source,
          outputDevice: liveAudioOutputDevice,
          sampleFormat: liveAudioSampleFormat,
          rawPath: liveAudioPath as string,
        });
      } else {
        recordingAudio = {
          capture_mode: LIVE_RECORDING_AUDIO_CAPTURE_MODE,
          source: liveAudioSource as string,
          sample_rate: stopped.sampleRate ?? stopped.sample_rate ?? DEFAULT_AUDIO_SAMPLE_RATE,
          channels: stopped.channels ?? DEFAULT_AUDIO_CHANNELS,
          file: RECORDING_AUDIO_FILENAME,
          raw_path: liveAudioPath as string,
          bytes: stopped.bytes,
          audio_backend: "pulse",
          // Parsed Pulse stream-start origin (see RecordingAudioClockSync), not spawn.
          capture_started_at_ms: stopped.startedAtMs,
          capture_stopped_at_ms: stopped.stoppedAtMs,
          ...(typeof stoppedProcessSpawnedAtMs === "number" && Number.isFinite(stoppedProcessSpawnedAtMs)
            ? { process_spawned_at_ms: stoppedProcessSpawnedAtMs }
            : {}),
          clock_sync: clockSync,
        };
      }
      console.error(
        `stopped live recording audio capture backend=${backend} capture_mode=${resolvedCaptureMode} path=${liveAudioPath} bytes=${stopped.bytes} ` +
          `started_at_ms=${stopped.startedAtMs} process_spawned_at_ms=${stoppedProcessSpawnedAtMs ?? "unknown"} ` +
          `stopped_at_ms=${stopped.stoppedAtMs} capture_offset_ms=${clockSync.capture_offset_ms}`,
      );
    }

    const manifest: RecordingManifest = {
      version: 1,
      recording_name: RECORDING_NAME,
      mcpr_path: mcprPath,
      generated_at: new Date().toISOString(),
      segments,
      ...(recordingAudio ? { recording_audio: recordingAudio } : {}),
    };
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");

    return {
      manifest,
      manifestPath,
      mcprPath,
      mcprBytes: data.length,
      segments,
      sceneLogs,
      cleanupErrors,
      audio: recordingAudio,
      recordingAudioPath: liveAudioEnabled ? liveAudioPath : null,
    };
  } finally {
    // Even on error/interruption: stop a live recording, remove tagged
    // entities, clear areas/view-center, and reset the tick rate.
    if (recordingStarted && client !== null) {
      try {
        await client.command("studio record stop", 30);
      } catch (error) {
        if (!(error instanceof InterruptError)) cleanupErrors.push(`cleanup studio record stop: ${scrub(error)}`);
      }
      recordingStarted = false;
    }
    // Never leave the audio recorder running on error/interruption.
    if (liveAudioHandle && !liveAudioStopped) {
      try {
        if (typeof liveAudioHandle.terminate === "function") {
          liveAudioStopped = true;
          await liveAudioHandle.terminate();
        } else {
          await stopLiveAudioCapture();
        }
      } catch (error) {
        if (!(error instanceof InterruptError)) cleanupErrors.push(`cleanup live recording audio capture: ${scrub(error)}`);
      }
    }
    try {
      await cleanupRecordingWorldState(args, apiCfg, cleanupErrors);
    } catch (error) {
      if (!(error instanceof InterruptError)) cleanupErrors.push(`cleanup world state: ${scrub(error)}`);
    }
    if (client !== null) client.close();
    await proc.terminate();
  }
}

// ---------------------------------------------------------------------------
// Phase B: native-client export
// ---------------------------------------------------------------------------

export interface ExportSegmentInput {
  sceneId: string;
  /**
   * Manifest segment index (0-based). When set, the native export
   * name — and, in the export phase, the copied-frame directory
   * and proof prefix — are the unique segment-indexed
   * {@link segmentArtifactName} instead of the bare sanitized scene
   * id, so scene ids that sanitize to the same name (`a/b` vs
   * `a_b`) or repeat cannot overwrite each other's artifacts.
   * Production passes this for every segment; direct callers that
   * omit it keep the legacy sanitized-scene-id export name.
   */
  segmentIndex?: number;
  /** Alias for {@link ExportSegmentInput.segmentIndex}. */
  segment_index?: number;
  /**
   * Production segment start in the recording (manifest
   * `start_ms`). This is reported back as the result `seek_ms`;
   * the position actually sent to `studio replay seek` is the
   * warmup-shifted capture seek (`max(0, seekMs - warmupMs)`, see
   * {@link exportWarmupCaptureSeekMs}), reported separately as
   * `capture_seek_ms`/`warmup_seek_ms`.
   */
  seekMs: number;
  durationMs: number;
  frames: number;
  fps: number;
  width: number;
  height: number;
  /**
   * Export camera source (default `replay`, kept for compatibility):
   * `replay` sends no camera commands and bulk-steps the baked
   * recording motion; `pose` is the production per-frame posing mode
   * (shot/poses/keyframes below) whose deterministic client camera
   * poses render independently of the simulated replay body.
   */
  exportCamera?: ExportCameraMode | string;
  /**
   * Discarded warmup head duration in ms (`--export-warmup-ms`):
   * this many extra frames are exported before the kept `frames`
   * and then discarded (see {@link DEFAULT_EXPORT_WARMUP_MS}). The
   * replay additionally seeks this far *before* the production
   * segment start so the head consumes pre-shot recording time,
   * not the shot tail (`0` disables both the head and the shift).
   * Defaults to {@link DEFAULT_EXPORT_WARMUP_MS} when neither the
   * input nor deps sets a warmup value.
   */
  warmupMs?: number | string;
  /** Alias for {@link ExportSegmentInput.warmupMs}. */
  exportWarmupMs?: number | string;
  /**
   * Explicit warmup frame count; wins over the ms fields when set.
   * The segment still exports `frames + warmupFrames` in total.
   */
  warmupFrames?: number;
  /** Alias for {@link ExportSegmentInput.warmupFrames}. */
  exportWarmupFrames?: number;
  /**
   * Editorial head trim in ms, discarded from the kept production
   * frames *after* the warmup head (`ceil(trim_start_ms * fps /
   * 1000)` frames; see {@link validateTrimStartMs}). Defaults to
   * the shot's `trim_start_ms` when neither input nor deps sets one.
   * `frames` (and `frames_requested`) stay the pre-trim production
   * count; `frames_found`/`frame_files` and all downstream
   * proof/copy/sequence/encode work describe post-trim frames.
   */
  trimStartMs?: number;
  /** Alias for {@link ExportSegmentInput.trimStartMs}. */
  trim_start_ms?: number;
  /** Baked path metadata from the manifest segment; its `start_pose` wins readiness. */
  cameraPath?: CameraPathMetadata | null;
  cameraPathStartPose?: readonly number[] | number[] | null;
  /**
   * Shot + scene center (pose mode only): per-frame poses are computed
   * directly from the orbit at each output frame timestamp.
   */
  shot?: Shot;
  center?: readonly number[];
  sceneCenter?: readonly number[];
  shotDefaults?: ShotConfigDefaults;
  defaults?: ShotConfigDefaults;
  /**
   * Precomputed per-frame poses for the kept `frames` (takes
   * precedence over shot/keyframes). The warmup head prepends
   * frozen copies of the first pose, so these describe only the
   * kept production frames.
   */
  poses?: ReadonlyArray<CameraPose | ShotKeyframe>;
  framePoses?: ReadonlyArray<CameraPose | ShotKeyframe>;
  /** Legacy keyframe series, interpolated to frames when no shot/poses are given. */
  keyframes?: ShotKeyframe[];
  /**
   * Scene vantage/body position `[x, y, z, ...]`; export replay
   * readiness requires `status.player.position` to match its x/z
   * horizontally before the export starts (vertical mismatch is
   * ignored by default — a paused replay body can fall — see
   * {@link EXPORT_REPLAY_VERTICAL_TOLERANCE}). A baked
   * `camera_path` `start_pose` (above) takes precedence when
   * present. Exception: for a warmup-shifted seek the capture
   * starts before the shot, so this shot-start position gate is
   * skipped (player/chunk readiness still applies); with warmup
   * `0` or no shift it stays strict.
   */
  expectedPlayerPosition?: readonly number[] | number[];
  expectedPosition?: readonly number[] | number[];
  vantage?: readonly number[] | number[];
  sceneVantage?: readonly number[] | number[];
  bodyPosition?: readonly number[] | number[];
  expectedBodyPosition?: readonly number[] | number[];
  playerName?: string;
  replaySpeed: number;
  // No audio fields: export never captures game audio. Live recording
  // audio (the whole-record sidecar) is trimmed in the export phase
  // on the recording timeline after all segments are exported.
}

/**
 * Resolve the deterministic per-frame poses for an export segment:
 * explicit `poses` first, then the shot orbit at each frame timestamp,
 * then legacy keyframes interpolated by timestamp.
 */
export function resolveExportFramePoses(input: ExportSegmentInput): ShotKeyframe[] {
  const frames = Math.max(1, Math.trunc(Number(input.frames)) || 1);
  const defaults = input.shotDefaults ?? input.defaults ?? {};
  const normalize = (pose: CameraPose | ShotKeyframe, timeMs: number): ShotKeyframe => ({
    x: Number(pose.x),
    y: Number(pose.y),
    z: Number(pose.z),
    yaw: Number(pose.yaw),
    pitch: Number(pose.pitch),
    roll: Number(pose.roll ?? defaults.roll ?? 0),
    fov: Number(pose.fov ?? defaults.fov ?? 55),
    time_ms: timeMs,
  });
  const supplied = input.poses ?? input.framePoses;
  if (supplied && supplied.length > 0) {
    if (supplied.length === frames) {
      return supplied.map((pose, index) => normalize(pose, "time_ms" in pose ? pose.time_ms : Math.round((index * 1000) / input.fps)));
    }
    const duration = Number(input.durationMs) || 0;
    const asKeyframes = supplied.map((pose, index) =>
      normalize(
        pose,
        "time_ms" in pose ? pose.time_ms : supplied.length === 1 ? 0 : Math.round((duration * index) / (supplied.length - 1)),
      ),
    );
    return interpolateShotKeyframes(asKeyframes, frames, input.fps, duration || undefined);
  }
  const center = input.center ?? input.sceneCenter;
  if (input.shot && center) {
    return generateShotFramePoses(input.shot, center, frames, input.fps, defaults);
  }
  if (input.keyframes && input.keyframes.length > 0) {
    return interpolateShotKeyframes(input.keyframes, frames, input.fps, Number(input.durationMs) || undefined);
  }
  throw new HarnessError(
    `export segment ${reprValue(input.sceneId)} needs a shot+center, explicit poses, or keyframes to compute per-frame camera poses`,
  );
}

export const resolveExportPoses = resolveExportFramePoses;

/**
 * Prepend the warmup head to a kept-frame pose sequence: the first
 * `warmupFrames` poses are frozen copies of pose 0 (so terrain can
 * mesh without visible camera motion), followed by the untouched
 * per-frame pose sequence (`pose0, pose1, ...`). With no warmup the
 * sequence is returned unchanged (as copies).
 */
export function expandExportPosesWithWarmup(
  poses: ReadonlyArray<ShotKeyframe>,
  warmupFrames: number,
): ShotKeyframe[] {
  const warmup = validateExportWarmupFrames(warmupFrames);
  if (warmup === 0) return poses.map((pose) => ({ ...pose }));
  const first = poses[0];
  if (!first) {
    throw new HarnessError(`cannot freeze pose 0 for ${warmup} warmup frames: no export poses were resolved`);
  }
  const head: ShotKeyframe[] = [];
  for (let index = 0; index < warmup; index += 1) head.push({ ...first });
  return [...head, ...poses.map((pose) => ({ ...pose }))];
}

export const withExportWarmupPoses = expandExportPosesWithWarmup;
export const buildExportPoseSequence = expandExportPosesWithWarmup;

export interface ExportSegmentResult {
  export_camera: ExportCameraMode;
  scene_id: string;
  export_name: string;
  /**
   * Production segment start in the recording (manifest
   * `start_ms`, i.e. `input.seekMs`). Kept frames land here after
   * the discarded warmup head; this is never the shifted value.
   */
  seek_ms: number;
  /** Alias of {@link ExportSegmentResult.seek_ms} (production segment start). */
  segment_start_ms: number;
  /** Alias of {@link ExportSegmentResult.seek_ms} (production segment start). */
  production_seek_ms: number;
  /**
   * Warmup-shifted capture seek actually sent to
   * `studio replay seek`: `max(0, seek_ms - warmup_ms)`. The
   * warmup frames are captured from here so they consume pre-shot
   * recording time instead of the shot tail.
   */
  capture_seek_ms: number;
  /** Alias of {@link ExportSegmentResult.capture_seek_ms}. */
  warmup_seek_ms: number;
  /**
   * How far the capture seek was shifted before the production
   * seek (`seek_ms - capture_seek_ms`, after clamping at 0). Zero
   * when warmup is disabled or the segment starts at 0.
   */
  warmup_shift_ms: number;
  /** Production frames requested before trimming (`input.frames`). */
  frames_requested: number;
  /** Kept production frames after discarding the warmup head and trimming the start. */
  frames_found: number;
  /** Post-trim frame files only (warmup frames already discarded). */
  frame_files: string[];
  /** Discarded warmup head duration in ms. */
  warmup_ms: number;
  /** Discarded warmup head frame count. */
  warmup_frames: number;
  /** Total frames asked from the native export (`frames_requested + warmup_frames`). */
  frames_exported_total: number;
  /** Alias of {@link ExportSegmentResult.frames_exported_total}. */
  total_frames_exported: number;
  /** Total frames collected before discarding the warmup head. */
  frames_collected_total: number;
  /** Alias of {@link ExportSegmentResult.frames_collected_total}. */
  total_frames_collected: number;
  /** Warmup frames actually discarded from the collected frames. */
  frames_discarded: number;
  /** Alias of {@link ExportSegmentResult.frames_discarded}. */
  discarded_frames: number;
  /** Editorial head trim in ms (`trim_start_ms`, default 0). */
  trim_start_ms: number;
  /** Editorial head trim converted to frames (`ceil(trim_start_ms * fps / 1000)`). */
  trim_start_frames: number;
  /** Production frames actually trimmed after the warmup head was discarded. */
  frames_trimmed: number;
  commands: string[];
  play_error: string | null;
  passed: boolean;
  error: string | null;
  proof_frames?: ProofFrameAnalysis[];
  proof_frame_evaluation?: ProofFrameEvaluation;
  visual_suspicious?: boolean;
  poses_sent?: number;
}

export interface ExportSceneSegmentDeps extends WaitOptions {
  /** Export camera source override when the input does not set one. */
  exportCamera?: ExportCameraMode | string;
  /** Warmup head override when the input does not set one (see {@link ExportSegmentInput.warmupMs}). */
  warmupMs?: number | string;
  /** Alias for {@link ExportSceneSegmentDeps.warmupMs}. */
  exportWarmupMs?: number | string;
  /** Explicit warmup frame count override when the input does not set one. */
  warmupFrames?: number;
  /** Alias for {@link ExportSceneSegmentDeps.warmupFrames}. */
  exportWarmupFrames?: number;
  /** Editorial head trim override when the input and shot do not set one. */
  trimStartMs?: number;
  /** Alias for {@link ExportSceneSegmentDeps.trimStartMs}. */
  trim_start_ms?: number;
  snapshotFrames?: () => Promise<Set<string>>;
  collectFrames?: (before: Set<string>) => Promise<string[]>;
  proofFrameAnalyzer?: (files: string[]) => ProofFrameAnalysis[];
}

export async function exportSceneSegment(
  client: NativeControlLike,
  input: ExportSegmentInput,
  deps: ExportSceneSegmentDeps = {},
): Promise<ExportSegmentResult> {
  const exportCameraMode = parseExportCameraMode(input.exportCamera ?? deps.exportCamera);
  // Warmup head: `input.frames` is the kept production count; the
  // native export asks for kept + warmup frames total. An explicit
  // warmup frame count wins, otherwise the ms value (input, then
  // deps, else the 2000ms default) converted at the export fps.
  const warmupMsSource =
    input.exportWarmupMs ?? deps.exportWarmupMs ?? input.warmupMs ?? deps.warmupMs;
  const explicitWarmupFrames =
    input.warmupFrames ?? deps.warmupFrames ?? input.exportWarmupFrames ?? deps.exportWarmupFrames;
  const warmupFrames = resolveExportWarmupFrames({
    warmupMs: input.warmupMs ?? deps.warmupMs,
    exportWarmupMs: input.exportWarmupMs ?? deps.exportWarmupMs,
    warmupFrames: input.warmupFrames ?? deps.warmupFrames,
    exportWarmupFrames: input.exportWarmupFrames ?? deps.exportWarmupFrames,
    fps: input.fps,
  });
  // Report the ms head that corresponds to the frame head: with an
  // explicit frame count and no ms value, back-convert at the fps
  // instead of implying the 2000ms default (production passes both
  // consistently, so this only affects direct segment callers).
  const warmupMs =
    warmupMsSource !== undefined
      ? parseExportWarmupMs(warmupMsSource)
      : explicitWarmupFrames !== undefined && Number.isFinite(input.fps) && input.fps > 0
        ? Math.round((warmupFrames * 1000) / input.fps)
        : DEFAULT_EXPORT_WARMUP_MS;
  // Editorial start trim: explicit input/deps wins, otherwise the
  // shot's `trim_start_ms`, otherwise 0. Applied after the warmup
  // head is discarded (see collection below); `frames_requested`
  // stays this pre-trim production count and the exported total is
  // still production + warmup (trimming adds no native frames).
  const trimStartMs = resolveTrimStartMs({
    trimStartMs: input.trimStartMs ?? deps.trimStartMs,
    trim_start_ms: input.trim_start_ms ?? deps.trim_start_ms,
    shot: input.shot ?? null,
  });
  const trimStartFrames = trimStartFrameCount(trimStartMs, input.fps);
  const keptFrames = Math.trunc(Number(input.frames)) || 0;
  const totalExportFrames = keptFrames + warmupFrames;
  // Warmup-shifted capture seek: the replay seeks this far before
  // the production segment start so the discarded warmup frames
  // consume pre-shot recording time instead of the shot tail (see
  // exportWarmupCaptureSeekMs). `seek_ms` in the result stays the
  // production start; only the capture seek is shifted. With no
  // warmup frames there is no head to play out, so no shift.
  const productionSeekMs = Math.round(input.seekMs);
  const warmupSeek = resolveExportWarmupSeek(productionSeekMs, warmupFrames > 0 ? warmupMs : 0);
  const captureSeekMs = warmupSeek.captureSeekMs;
  const warmupShiftMs = warmupSeek.warmupShiftMs;
  const warmupShifted = warmupSeek.warmupShifted;
  const commands: string[] = [];
  const exportName = resolveSegmentExportName(input.sceneId, input.segmentIndex ?? input.segment_index);
  const result: ExportSegmentResult = {
    export_camera: exportCameraMode,
    scene_id: input.sceneId,
    export_name: exportName,
    seek_ms: productionSeekMs,
    segment_start_ms: productionSeekMs,
    production_seek_ms: productionSeekMs,
    capture_seek_ms: captureSeekMs,
    warmup_seek_ms: captureSeekMs,
    warmup_shift_ms: warmupShiftMs,
    frames_requested: input.frames,
    frames_found: 0,
    frame_files: [],
    warmup_ms: warmupMs,
    warmup_frames: warmupFrames,
    frames_exported_total: totalExportFrames,
    total_frames_exported: totalExportFrames,
    frames_collected_total: 0,
    total_frames_collected: 0,
    frames_discarded: 0,
    discarded_frames: 0,
    trim_start_ms: trimStartMs,
    trim_start_frames: trimStartFrames,
    frames_trimmed: 0,
    commands,
    play_error: null,
    passed: false,
    error: null,
    poses_sent: 0,
  };
  const onCommand = (line: string): void => {
    commands.push(line);
  };
  const logFn = deps.logFn;
  const log = (message: string): void => logExportProgress(message, logFn);
  const cmd = (line: string, timeout = 30): Promise<unknown> => trackedNativeCommand(client, line, timeout, onCommand);
  try {
    // Pose mode resolves deterministic per-frame poses from the shot
    // orbit timestamps. Neither mode depends on `camera path play`
    // (or its async reply): racing it against `export step` let the
    // step win, after which the native gate rejected the camera
    // command, and the resultant static frames were only caught
    // downstream.
    // Kept-frame poses first, then the warmup head frozen at pose 0
    // is prepended (pose mode only; replay mode sends no camera
    // commands but still captures the extra warmup frames).
    const poses =
      exportCameraMode === "pose"
        ? expandExportPosesWithWarmup(resolveExportFramePoses(input), warmupFrames)
        : [];
    // Readiness expects the baked path start pose when the segment
    // has one (that is where the replayed body is at segment start);
    // old recordings without one fall back to the scene vantage.
    const cameraPathExpected = expectedReplayPositionForSegment(
      { camera_path: input.cameraPath ?? null },
      input.cameraPathStartPose ?? null,
    );
    const expectedPosition =
      cameraPathExpected ??
      resolveExpectedPlayerPosition({
        expectedPlayerPosition: input.expectedPlayerPosition ?? deps.expectedPlayerPosition,
        expectedPosition: input.expectedPosition ?? deps.expectedPosition,
        vantage: input.vantage ?? input.sceneVantage ?? deps.vantage,
        bodyPosition: input.bodyPosition ?? input.expectedBodyPosition ?? deps.bodyPosition,
      });

    log(
      `[export] scene ${input.sceneId} start seek_ms=${productionSeekMs} capture_seek_ms=${captureSeekMs} warmup_shift_ms=${warmupShiftMs} frames=${keptFrames} warmup_ms=${warmupMs} warmup_frames=${warmupFrames} total_frames=${totalExportFrames} trim_start_ms=${trimStartMs} trim_start_frames=${trimStartFrames} camera=${exportCameraMode} expected_position=${expectedPosition ? JSON.stringify(expectedPosition) : "none"} expected_position_gate=${warmupShifted ? "skipped-warmup-shifted" : "strict"}`,
    );
    const pauseReply = await cmd("studio replay pause");
    log(`[export] scene ${input.sceneId} replay pause reply=${summarizeNativeReply(pauseReply)}`);
    log(
      `[export] scene ${input.sceneId} replay seek start seek_ms=${productionSeekMs} capture_seek_ms=${captureSeekMs} warmup_shift_ms=${warmupShiftMs} timeout_s=${REPLAY_SEEK_TIMEOUT_SECONDS}`,
    );
    const seekReply = await cmd(
      `studio replay seek ${captureSeekMs}`,
      REPLAY_SEEK_TIMEOUT_SECONDS,
    );
    log(
      `[export] scene ${input.sceneId} replay seek reply seek_ms=${productionSeekMs} capture_seek_ms=${captureSeekMs} position_ms=${replayStatusPositionMs(seekReply)} reply=${summarizeNativeReply(seekReply)}`,
    );
    const speedReply = await cmd(`studio replay speed ${fmtNum(input.replaySpeed)}`);
    log(`[export] scene ${input.sceneId} replay speed reply=${summarizeNativeReply(speedReply)}`);
    await waitForReplaySettled(client, captureSeekMs, { ...deps, onCommand, logFn });
    await waitForReplayWorldReady(client, {
      ...deps,
      onCommand,
      logFn,
      // Export-only terrain semantics: do not require
      // `terrain_loading`/`pending_uploads` idle before starting the
      // export. A paused replay can report terrain busy forever even
      // with the scene's chunks present (chunks > 0 still gates
      // here, plus x/z unless the seek was warmup-shifted — see
      // below); terrain meshing is instead absorbed by the
      // discarded warmup head captured after the export starts
      // (`--no-settle`, see the export start below). Strict terrain
      // semantics stay available via deps (`requireTerrainIdle:
      // true` / `ignoreTerrainBusy: false`) and remain the
      // live-recording default.
      ignoreTerrainBusy:
        deps.ignoreTerrainBusy ?? (deps.requireTerrainIdle === undefined ? true : !deps.requireTerrainIdle),
      expectedPosition: expectedPosition ?? undefined,
      // Warmup-shifted seeks capture from before the shot, where
      // the replayed body is still at the pre-path vantage/staging
      // (or the previous scene) and the baked body/path has not
      // reached the shot-start pose yet — requiring that pose at
      // the shifted position would wait forever. Skip only the
      // position gate in that case; replay-settled, player/chunk,
      // and consecutive-poll readiness still apply. With warmup 0
      // or no shift (segment at 0) the strict gate is preserved
      // (an explicit deps opt-in can still relax it).
      ignoreExpectedPosition: warmupShifted || resolveIgnoreExpectedPosition(deps),
      playerName: input.playerName ?? deps.playerName,
      // Export readiness verifies x/z only by default: the paused
      // replay body can fall vertically (correct x/z + streamed
      // chunk columns, wrong Y), so vertical mismatch must not
      // gate the export. An explicitly supplied vertical tolerance
      // in deps still wins (strict check on request). This also
      // covers pose mode, whose deterministic client camera poses
      // render correctly regardless of the fallen body (no
      // keepalive needed); baked replay-mode rendering from such
      // a body remains fragile.
      positionToleranceVertical:
        deps.positionToleranceVertical ?? deps.verticalTolerance ?? deps.verticalToleranceBlocks ?? EXPORT_REPLAY_VERTICAL_TOLERANCE,
      minConsecutiveReady: deps.minConsecutiveReady ?? REPLAY_READY_MIN_CONSECUTIVE_POLLS,
      minWaitMs: deps.minWaitMs ?? REPLAY_READY_MIN_ELAPSED_MS,
    });

    const before = deps.snapshotFrames ? await deps.snapshotFrames() : new Set<string>();
    // Production exports pass `--no-settle` on purpose (harness
    // workaround, not a claim upstream behaviour is correct):
    // Horizon's native settle currently advances the segmented
    // replay while waiting for terrain — `export_draw` calls
    // `settle_export_replay()` without consuming a capture, and
    // `export start` pre-rolls standalone replays by seeking
    // 1000ms before the position and replaying ticks — so settle
    // can run the replay clock to the end of the recording and
    // produce zero frames for the segment (real run: seek 36485ms,
    // one queued step, position ended at 249060ms with no frame
    // written). Instead the harness captures a warmup head of
    // `warmupFrames` extra frames (pose0 frozen in pose mode) so
    // terrain can mesh after the export starts, validates the
    // total, discards exactly those warmup frames below, then
    // editorially trims `trimStartFrames` production frames,
    // before proof/copy/encode.
    const exportStartLine =
      `export start ${exportName} --size ${Math.trunc(input.width)}x${Math.trunc(input.height)} ` +
      `--fps ${Math.trunc(input.fps)} --frames ${totalExportFrames} --hold --no-settle`;
    log(`[export] scene ${input.sceneId} export start send ${exportStartLine}`);
    const exportStartReply = await cmd(exportStartLine, 60);
    log(
      `[export] scene ${input.sceneId} export start reply frames=${keptFrames} warmup_frames=${warmupFrames} total_frames=${totalExportFrames} camera=${exportCameraMode} reply=${summarizeNativeReply(exportStartReply)}`,
    );

    if (exportCameraMode === "replay") {
      // Baked server camera motion is replayed from the recording: no
      // `camera pose`/`camera path*` commands are sent, so one bulk
      // step right after `export start` cannot race a camera command
      // against the native export gate.
      // Replay mode sends no camera commands, but still captures
      // the same discarded warmup head: the bulk step covers the
      // total (kept + warmup) frames.
      log(
        `[export] scene ${input.sceneId} export step start frames=${keptFrames} warmup_frames=${warmupFrames} total_frames=${totalExportFrames} camera=replay`,
      );
      const stepReply = await cmd(`export step ${totalExportFrames}`, 600);
      log(`[export] scene ${input.sceneId} export step reply=${summarizeNativeReply(stepReply)}`);
      result.poses_sent = 0;
    } else {
      // Pose mode (production), frame-stepped posing: a `camera pose` is
      // only sent while the export is held (no step queued/running),
      // followed by exactly one `export step 1`; the next pose waits
      // until the export is held again. No camera command is ever
      // sent concurrently with a queued/running step. The expanded
      // pose sequence starts with the warmup head frozen at pose0,
      // so terrain meshes without visible camera motion; those
      // frames are discarded after collection.
      // Strict held gate before the first pose: no step has been sent
      // yet, so a drained idle reply here means there is no live
      // hold-mode export to pose into and must not be accepted.
      await waitForExportHeld(client, { ...deps, onCommand, logFn });
      let posesSent = 0;
      for (let index = 0; index < poses.length; index += 1) {
        await cmd(buildCameraPoseCommand(poses[index] as ShotKeyframe));
        posesSent += 1;
        result.poses_sent = posesSent;
        if (posesSent % 25 === 0) {
          log(`[export] scene ${input.sceneId} posing poses_sent=${posesSent}/${poses.length}`);
        }
        await cmd("export step 1", 600);
        // After each step wait for held again before posing the next
        // frame — except that the final step never becomes held: the
        // native export drains directly to idle/complete
        // (`state:"draining"` with frames still being written, then
        // `state:"idle"`/`held:false`). Accepting that drained state
        // here (and stopping) avoids hanging in a held-only wait
        // until the 600s export timeout. A pose is only ever sent
        // after a genuinely held reply: a drained reply breaks the
        // loop so no further `camera pose`/`export step` is sent
        // into a finished export. The frame-count validation below
        // still reports any shortfall if the native export drained
        // before every requested frame was written.
        const afterStepReply = await waitForExportHeldOrIdle(client, { ...deps, onCommand, logFn });
        if (!parseExportStatus(afterStepReply).held) {
          log(
            `[export] scene ${input.sceneId} export drained after step poses_sent=${posesSent}/${poses.length} status=${exportStatusSignature(afterStepReply)}`,
          );
          break;
        }
      }
      result.poses_sent = posesSent;
    }
    // Wait for the drained completion/idle state, which is distinct
    // from the intermediate held state (pose mode) above.
    await waitForExportIdle(client, { ...deps, onCommand, logFn });

    const collected = deps.collectFrames ? await deps.collectFrames(before) : [];
    const collectedSorted = sortFrameFiles(collected);
    // Validate against the TOTAL exported (production frames +
    // warmup, before any trimming), then discard exactly the
    // warmup head, then editorially trim the shot's `trim_start_ms`
    // head. `frames_found`/`frame_files` (and therefore proof
    // analysis, copying, sequencing, and the encoded video)
    // describe only the post-trim kept production frames.
    result.frames_collected_total = collectedSorted.length;
    result.total_frames_collected = collectedSorted.length;
    log(
      `[export] scene ${input.sceneId} frames collected frames_found=${Math.max(0, collectedSorted.length - warmupFrames - trimStartFrames)} frames_collected_total=${collectedSorted.length} frames_requested=${keptFrames} warmup_frames=${warmupFrames} trim_start_ms=${trimStartMs} trim_start_frames=${trimStartFrames} total_frames=${totalExportFrames} poses_sent=${result.poses_sent ?? 0}`,
    );
    if (collectedSorted.length === 0) {
      throw new HarnessError(`export for scene ${reprValue(input.sceneId)} produced no frame files under the native-client scratch dir`);
    }
    if (collectedSorted.length <= warmupFrames) {
      throw new HarnessError(
        `export for scene ${reprValue(input.sceneId)} produced no frame files to keep: ` +
          `collected ${collectedSorted.length} frames, which does not exceed ${warmupFrames} warmup frames ` +
          `(warmup_ms=${warmupMs}): no kept production frames remain after discarding the warmup head ` +
          `(expected ${totalExportFrames} exported frames in total)`,
      );
    }
    result.frames_discarded = warmupFrames;
    result.discarded_frames = warmupFrames;
    const afterWarmupFrames = discardWarmupFrames(collectedSorted, warmupFrames);
    // Editorial trim: `ceil(trim_start_ms * fps / 1000)` initial
    // production frames. A trim that would consume every remaining
    // production frame fails this segment clearly (no silent cap
    // to one dark frame).
    if (afterWarmupFrames.length <= trimStartFrames) {
      throw new HarnessError(
        `export for scene ${reprValue(input.sceneId)}: trim_start_ms=${trimStartMs} ` +
          `(${trimStartFrames} trim frames at ${input.fps}fps) would consume all ` +
          `${afterWarmupFrames.length} production frames remaining after discarding ` +
          `${warmupFrames} warmup frames: no kept production frames remain after trimming ` +
          `(collected ${collectedSorted.length} of ${totalExportFrames} exported frames in total)`,
      );
    }
    result.frame_files = discardTrimStartFrames(afterWarmupFrames, trimStartFrames);
    result.frames_trimmed = trimStartFrames;
    result.frames_found = result.frame_files.length;
    log(
      `[export] scene ${input.sceneId} warmup discarded warmup_frames=${warmupFrames} frames_discarded=${result.frames_discarded} trim_start_ms=${trimStartMs} trim_start_frames=${trimStartFrames} frames_trimmed=${result.frames_trimmed} frames_found=${result.frames_found} frames_collected_total=${result.frames_collected_total}`,
    );
    result.passed = result.frames_found >= 1;
    if (result.frames_collected_total !== totalExportFrames) {
      const trimSuffix =
        result.frames_trimmed > 0
          ? ` and trimming ${result.frames_trimmed} start frames (trim_start_ms=${trimStartMs})`
          : "";
      result.error =
        `expected ${totalExportFrames} exported frames in total ` +
        `(${keptFrames} kept + ${warmupFrames} warmup), collected ${result.frames_collected_total} ` +
        `(${result.frames_found} kept after discarding ${result.frames_discarded} warmup frames${trimSuffix})`;
      // A count mismatch is recorded (not hidden), but usable kept
      // frames still encode; overall verdict reflects it via `error`.
      result.passed = false;
    }
    // Visual proof-frame validation on the POST-TRIM kept frames
    // only (warmup head and editorial trim were discarded above):
    // analyze first/middle/last frames and fail the segment when
    // the first kept frame is suspicious (opening frame
    // near-black/flat), when every sampled frame is near-black/flat,
    // or when all sampled frames are byte-identical/static.
    try {
      const analyzed = deps.proofFrameAnalyzer
        ? deps.proofFrameAnalyzer(result.frame_files)
        : analyzeProofFrames(result.frame_files);
      const analyses = analyzed.map((frame) => {
        if ((frame.hash ?? frame.sha256) || typeof frame.path !== "string") return frame;
        const hash = hashProofFrameFile(frame.path);
        return { ...frame, hash, sha256: hash };
      });
      result.proof_frames = analyses;
      const evaluation = evaluateProofFrames(analyses);
      result.proof_frame_evaluation = evaluation;
      result.visual_suspicious = evaluation.failed;
      if (evaluation.failed) {
        const detail = analyses
          .map((frame) => `${frame.label} mean_brightness=${frame.mean_brightness} stddev=${frame.stddev} classification=${frame.classification}`)
          .join("; ");
        const reasons: string[] = [];
        if (evaluation.first_suspicious) {
          reasons.push(`opening frame near-black/flat (first kept proof frame is suspicious): ${detail}`);
        }
        if (evaluation.all_suspicious) {
          reasons.push(`all sampled proof frames are suspicious (near-black/flat): ${detail}`);
        }
        if (evaluation.all_identical) {
          const hashes = analyses.map((frame) => frame.hash ?? frame.sha256 ?? "unknown").join(", ");
          reasons.push(`all sampled proof frames are byte-identical/static (identical frame bytes/hash): ${hashes}; ${detail}`);
        }
        const message = reasons.join("; ");
        result.error = result.error ? `${result.error}; ${message}` : message;
        result.passed = false;
      }
    } catch (error) {
      if (error instanceof InterruptError) throw error;
      const message = `proof-frame analysis failed: ${scrub(error)}`;
      result.error = result.error ? `${result.error}; ${message}` : message;
      result.passed = false;
      result.visual_suspicious = true;
    }
    log(
      `[export] scene ${input.sceneId} done seek_ms=${result.seek_ms} capture_seek_ms=${result.capture_seek_ms} warmup_shift_ms=${result.warmup_shift_ms} frames_found=${result.frames_found} frames_requested=${keptFrames} warmup_ms=${warmupMs} warmup_frames=${warmupFrames} frames_discarded=${result.frames_discarded} trim_start_ms=${trimStartMs} trim_start_frames=${trimStartFrames} frames_trimmed=${result.frames_trimmed} frames_collected_total=${result.frames_collected_total} frames_exported_total=${result.frames_exported_total} passed=${result.passed} poses_sent=${result.poses_sent ?? 0}${result.error ? ` error=${scrub(result.error).slice(0, 300)}` : ""}`,
    );
  } catch (error) {
    if (error instanceof InterruptError) {
      log(`[export] scene ${input.sceneId} aborted frames_found=${result.frames_found}`);
      throw error;
    }
    result.error = scrub(error);
    result.passed = false;
    log(
      `[export] scene ${input.sceneId} failed seek_ms=${result.seek_ms} capture_seek_ms=${result.capture_seek_ms} warmup_shift_ms=${result.warmup_shift_ms} frames_found=${result.frames_found} frames_requested=${keptFrames} warmup_ms=${warmupMs} warmup_frames=${warmupFrames} frames_discarded=${result.frames_discarded} trim_start_ms=${trimStartMs} trim_start_frames=${trimStartFrames} frames_trimmed=${result.frames_trimmed} frames_collected_total=${result.frames_collected_total} frames_exported_total=${result.frames_exported_total} error=${scrub(result.error).slice(0, 500)}`,
    );
  }
  return result;
}

export interface ExportOutcome {
  segments: ExportSegmentResult[];
  /** Post-trim kept production frames encoded into the video. */
  totalFrames: number;
  /** Discarded warmup head duration in ms (per segment). */
  warmupMs: number;
  /** Discarded warmup head frames per segment. */
  warmupFrames: number;
  /** Total frames asked from the native export across segments (kept + warmup). */
  totalFramesExported: number;
  /** Total frames collected across segments before discarding warmup heads. */
  totalFramesCollected: number;
  /** Warmup frames discarded across segments. */
  framesDiscarded: number;
  /** Editorial start-trim frames discarded across segments (after warmup). */
  totalFramesTrimmed: number;
  /** Alias of {@link ExportOutcome.totalFramesTrimmed}. */
  framesTrimmed: number;
  videoPath: string;
  videoBytes: number;
  ffmpegArgv: string[];
  ffmpegVersion: string;
  scratchDir: string;
  cleanupErrors: string[];
  /** Opt-in audio outcome (`--audio`); null when audio was disabled. */
  audio: AudioOutcome | null;
  /** Whether audio capture/muxing was enabled for this export. */
  audioEnabled: boolean;
  /** Combined WAV audio track path (pre-mux); null when disabled. */
  audioPath: string | null;
  /** Aligned audio duration in seconds; null when disabled. */
  audioDurationSec: number | null;
  /** Audio warnings (e.g. silent segments); empty when disabled. */
  audioWarnings: string[];
}

/**
 * Snake-case warmup metadata for `summary.json` (`summary["export"]`):
 * the per-segment warmup head plus aggregate exported/collected/
 * discarded totals. `total_frames` there stays the kept-frame count.
 */
export function exportOutcomeWarmupMetadata(
  outcome: Pick<
    ExportOutcome,
    "warmupMs" | "warmupFrames" | "totalFramesExported" | "totalFramesCollected" | "framesDiscarded"
  >,
): Record<string, number> {
  return {
    warmup_ms: outcome.warmupMs,
    warmup_frames: outcome.warmupFrames,
    export_warmup_ms: outcome.warmupMs,
    export_warmup_frames: outcome.warmupFrames,
    total_frames_exported: outcome.totalFramesExported,
    frames_exported_total: outcome.totalFramesExported,
    total_frames_collected: outcome.totalFramesCollected,
    frames_collected_total: outcome.totalFramesCollected,
    frames_discarded: outcome.framesDiscarded,
    discarded_frames: outcome.framesDiscarded,
    total_frames_discarded: outcome.framesDiscarded,
  };
}

/**
 * Snake-case editorial-trim metadata for `summary.json`
 * (`summary["export"]`): aggregate `trim_start_ms` frames trimmed
 * after the warmup heads (per-segment `trim_start_ms` stays on each
 * segment result). Kept separate from
 * {@link exportOutcomeWarmupMetadata} so warmup totals keep their
 * established meaning.
 */
export function exportOutcomeTrimMetadata(
  outcome: Pick<ExportOutcome, "totalFramesTrimmed">,
): Record<string, number> {
  return {
    total_frames_trimmed: outcome.totalFramesTrimmed,
    frames_trimmed: outcome.totalFramesTrimmed,
  };
}

async function runExportPhase(
  args: CinematicVideoArgs,
  scenesById: Map<string, Scene>,
  shots: Map<string, Shot>,
  shotDefaults: ShotConfigDefaults,
  manifest: RecordingManifest,
  mcprPath: string,
  resolved: { fps: number; width: number; height: number; crf: number },
  runner: CommandRunnerFn,
  signal: AbortSignal | undefined,
  summaryFfmpegVersion: string,
): Promise<ExportOutcome> {
  const mcprCanonical = assertMcprPathHasNoWhitespace(canonicalPath(mcprPath));
  const outDir = canonicalPath(args.outDir);
  // Reject inputs inside the harness-owned output directories before
  // cleanExportOutputDirs deletes them below (applies whether the
  // recording was just made or reused via --skip-record).
  assertExportInputsOutsideOutputDirs({
    outDir,
    mcprPath: mcprCanonical,
    manifestPath: canonicalPath(args.manifest),
  });
  await mkdir(outDir, { recursive: true });
  // Live recording audio (`--audio`): export captures nothing. Before
  // creating scratch dirs or launching the (silent) export client,
  // require the matching whole-record sidecar + manifest clock sync
  // and fail clearly here rather than after a long export.
  const audioOptions = validateAudioExportOptions({
    audioEnabled: audioEnabledOf(args),
    audioSource: args.audioSource,
    audioBitrate: args.audioBitrate,
    audioCapture: args.audioCapture,
    audioCaptureBackend: args.audioCaptureBackend,
    exportCamera: exportCameraModeOf(args),
    recorder: recorderModeOf(args),
    skipRecord: Boolean(args.skipRecord),
  });
  const liveAudio = audioOptions.enabled
    ? await assertRecordingAudioSidecarForExport({
        outDir,
        manifestPath: canonicalPath(args.manifest),
        mcprPath: mcprCanonical,
        manifest,
      })
    : null;
  const audioPulseServer = liveAudio ? resolvePulseServer({ env: process.env }) : undefined;
  const scratchRoot = await mkdtemp(path.join(outDir, ".native-scratch-"));
  const gameDir = path.join(scratchRoot, "game");
  const homeDir = path.join(scratchRoot, "home");
  await mkdir(gameDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  let socketPath = path.join(scratchRoot, "control.sock");
  if (socketPath.length > 100) {
    // Unix socket paths are length-limited; fall back to a short tmp path.
    const shortRoot = await mkdtemp(path.join(tmpdir(), "cinevid-"));
    socketPath = path.join(shortRoot, "c.sock");
  }

  const launch = buildNativeClientCommand({
    binary: canonicalPath(args.horizonClient),
    gameDir,
    homeDir,
    resourcesDir: canonicalPath(args.horizonResources),
    socketPath,
    extraArgs: args.horizonArgs,
    // Export playback is silent: game audio exists only in the live
    // recording sidecar trimmed below.
    audio: false,
  });
  const proc = new NativeClientProcess(launch.cmd, launch.cwd, launch.env);
  console.error(`started ${proc.label} (pid ${proc.pid})`);

  const cleanupErrors: string[] = [];
  let client: UnixSocketControlClient | null = null;
  const sleepFn = (ms: number): Promise<void> => sleep(ms, signal);
  try {
    // Wait for the control socket (client starts offscreen at the title
    // screen; commands still work before joining any server). The client
    // itself is a per-command factory, so readiness is probed with a bare
    // connection that sends no command.
    await waitForNativeControlSocket(socketPath, proc, { sleepFn, signal });
    client = new UnixSocketControlClient(socketPath);

    const logExport = (message: string): void => logExportProgress(message, defaultExportProgressLog);
    logExport(
      `[export] replay open start path=${mcprCanonical} timeout_s=${REPLAY_OPEN_TIMEOUT_SECONDS}`,
    );
    let openReply: unknown;
    try {
      openReply = await client.command(`studio replay open ${mcprCanonical}`, REPLAY_OPEN_TIMEOUT_SECONDS);
    } catch (error) {
      logExport(`[export] replay open failed error=${scrub(error).slice(0, 500)}`);
      throw error;
    }
    logExport(`[export] replay open reply=${summarizeNativeReply(openReply)}`);
    if (answerIsError(openReply)) {
      throw new HarnessError(`studio replay open failed: ${scrub(String(openReply).slice(0, 500))}`);
    }
    // Defensively confirm an active replay driver before any
    // pause/seek is sent (guards control/reply timing races).
    await waitForReplayActive(client, { sleepFn, signal, logFn: defaultExportProgressLog });
    logExport(`[export] replay open active confirmed segments=${manifest.segments.length}`);

    const segmentResults: ExportSegmentResult[] = [];
    const copiedSegments: Array<{ scene_id: string; frames: string[] }> = [];
    // Clean the harness-owned frames/proof/sequence directories
    // before writing this export: reusing an `--out-dir` after a
    // longer run must not leave stale per-scene/proof artifacts or
    // stale high-numbered sequence files for ffmpeg to append.
    const { framesDir: framesRoot, proofDir: proofRoot, sequenceDir, audioDir } = await cleanExportOutputDirs(outDir);

    const exportCamera = exportCameraModeOf(args);
    // Discarded warmup head per segment (default 2000ms): each
    // segment exports kept + warmup frames in total (production
    // passes `--no-settle`; see exportSceneSegment), seeking
    // warmup_ms before the segment start so the head consumes
    // pre-shot recording time instead of the shot tail, then the
    // warmup frames are discarded before copy/proof/encode below.
    const warmupMs = exportWarmupMsOf(args);
    const warmupFrames = exportWarmupFrameCount(warmupMs, resolved.fps);
    logExport(
      `[export] warmup head warmup_ms=${warmupMs} warmup_frames=${warmupFrames} fps=${resolved.fps} segments=${manifest.segments.length}`,
    );
    for (let segmentIndex = 0; segmentIndex < manifest.segments.length; segmentIndex += 1) {
      const segment = manifest.segments[segmentIndex] as RecordingSegment;
      const scene = scenesById.get(segment.scene_id) as Scene;
      const shot = shots.get(segment.scene_id) as Shot;
      // Actual manifest segment duration (full shot minus any discarded
      // pre-roll head on new manifests; full duration on old ones), so
      // export never overruns into the next scene/static tail. Pose mode
      // below receives this same count.
      const frames = segmentFrameCountForDurationMs(Number(segment.duration_ms), resolved.fps);
      // Scene-aware readiness expects the baked path start pose when
      // the segment has one, otherwise the scene vantage. That gate
      // is skipped inside exportSceneSegment for warmup-shifted
      // seeks (capture starts before the shot); `seekMs` here stays
      // the production segment start.
      const expectedReplayPosition = expectedReplayPositionForSegment(segment, scene.vantage);
      const segResult = await exportSceneSegment(
        client,
        {
          sceneId: segment.scene_id,
          segmentIndex,
          seekMs: Number(segment.start_ms),
          durationMs: Number(segment.duration_ms),
          frames,
          fps: resolved.fps,
          width: resolved.width,
          height: resolved.height,
          exportCamera,
          warmupMs,
          warmupFrames,
          // Per-shot editorial trim (default 0; village 1700ms to
          // discard the dark opening): applied by
          // exportSceneSegment after the warmup head, before
          // copy/proof/sequence/encode below.
          trimStartMs: Number(shot.trim_start_ms ?? 0),
          cameraPath: segment.camera_path ?? null,
          // Replay mode sends no camera commands and bulk-steps the
          // baked motion (kept + warmup total); pose (production)
          // mode poses deterministically from the shot orbit at each
          // kept frame timestamp, with the warmup head frozen at
          // pose0 prepended by exportSceneSegment. The poses given
          // here are the kept frames only.
          shot,
          center: scene.center,
          shotDefaults,
          ...(exportCamera === "pose"
            ? { poses: generateShotFramePoses(shot, scene.center, frames, resolved.fps, shotDefaults) }
            : {}),
          expectedPlayerPosition: expectedReplayPosition ?? scene.vantage,
          vantage: scene.vantage,
          playerName: args.name,
          replaySpeed: Number(shot.replay_speed ?? shotDefaults.replay_speed ?? 1),
        },
        {
          sleepFn,
          signal,
          logFn: defaultExportProgressLog,
          snapshotFrames: async () => new Set(await listImageFiles(scratchRoot)),
          collectFrames: async (before) => newImageFiles(before, await listImageFiles(scratchRoot)),
        },
      );
      segmentResults.push(segResult);

      // Copy this segment's KEPT frames (warmup already discarded
      // and the editorial trim already applied by
      // exportSceneSegment) into outDir/frames/<segment-artifact>/
      // and keep first/middle/last kept frames as proof artifacts.
      // The artifact name carries the manifest segment index, so
      // colliding/repeated scene ids never overwrite each other.
      const copiedSegment = await copySegmentFrames({
        framesRoot,
        proofRoot,
        sceneId: segment.scene_id,
        segmentIndex,
        frameFiles: segResult.frame_files,
      });
      const copied = copiedSegment.frames;
      copiedSegments.push({ scene_id: segment.scene_id, frames: copied });
      logExport(
        `[export] scene ${segment.scene_id} copied seek_ms=${segResult.seek_ms} capture_seek_ms=${segResult.capture_seek_ms} warmup_shift_ms=${segResult.warmup_shift_ms} frames_found=${segResult.frames_found} frames_requested=${frames} warmup_ms=${segResult.warmup_ms} warmup_frames=${segResult.warmup_frames} frames_discarded=${segResult.frames_discarded} trim_start_ms=${segResult.trim_start_ms} trim_start_frames=${segResult.trim_start_frames} frames_trimmed=${segResult.frames_trimmed} frames_collected_total=${segResult.frames_collected_total} frames_exported_total=${segResult.frames_exported_total} copied=${copied.length} passed=${segResult.passed}`,
      );
    }

    const failed = segmentResults.filter((seg) => !seg.passed);
    const allFrames = copiedSegments.flatMap((seg) => seg.frames);
    if (allFrames.length === 0) {
      throw new HarnessError(`native export produced no frames for any segment (${failed.map((s) => `${s.scene_id}: ${s.error}`).join("; ")})`);
    }

    // Live recording audio: trim the whole-record sidecar at each
    // segment's kept-frame recording interval (warmup never shifts
    // production audio; `trim_start_ms` does, via its frame count),
    // pad only an exact-duration tail if the capture ends short,
    // concatenate, and mux AAC below. No audio is captured during
    // export and nothing is tempo-adjusted; any trim failure aborts
    // the encode instead of silently omitting the requested track.
    let audioOutcome: AudioOutcome | null = null;
    if (audioOptions.enabled && liveAudio) {
      const processingInputs: AudioSegmentProcessingInput[] = [];
      for (let segmentIndex = 0; segmentIndex < segmentResults.length; segmentIndex += 1) {
        const segResult = segmentResults[segmentIndex] as ExportSegmentResult;
        const manifestSegment = manifest.segments[segmentIndex] as RecordingSegment;
        const artifactName = segmentArtifactName(segResult.scene_id, segmentIndex);
        let trim: LiveRecordingAudioTrim;
        try {
          trim = computeLiveRecordingAudioTrim({
            segmentStartMs: Number(manifestSegment.start_ms),
            trimStartFrames: segResult.trim_start_frames,
            framesFound: segResult.frame_files.length,
            fps: resolved.fps,
            recordingAudio: liveAudio.metadata,
            captureBytes: liveAudio.bytes,
          });
        } catch (error) {
          throw new HarnessError(
            `live recording audio trim failed for scene ${reprValue(segResult.scene_id)} segment ${segmentIndex}: ${scrub(error)}; ` +
              `--audio was requested, so the export fails instead of silently omitting the audio track`,
          );
        }
        processingInputs.push({
          sceneId: segResult.scene_id,
          segmentIndex,
          artifactName,
          source: liveAudio.metadata.source,
          rawPath: liveAudio.sidecarPath,
          processedPath: path.join(audioDir, `segment-${artifactName}.wav`),
          captureStartedAtMs: liveAudio.metadata.capture_started_at_ms,
          captureStoppedAtMs: liveAudio.metadata.capture_stopped_at_ms,
          bytes: liveAudio.bytes,
          trim,
        });
        logExport(
          `[export] scene ${segResult.scene_id} live audio trim recording_ms=${Math.round(trim.recordingStartMs)}..${Math.round(trim.recordingEndMs)} capture_s=${trim.trimStartSec.toFixed(3)}..${trim.trimEndSec.toFixed(3)} target_s=${trim.targetDurationSec.toFixed(3)} padded_s=${trim.paddedSec.toFixed(3)}`,
        );
      }
      const combinedPath = path.join(audioDir, "combined.wav");
      logExport(
        `[export] audio processing start capture_mode=${liveAudio.metadata.capture_mode} backend=${liveAudio.metadata.audio_backend ?? audioBackendForCaptureMode(liveAudio.metadata.capture_mode)} source=${liveAudio.metadata.source} bitrate=${audioOptions.bitrate} segments=${processingInputs.length} sidecar=${liveAudio.sidecarPath} combined_path=${combinedPath}`,
      );
      audioOutcome = await processAudioSegments(runner, {
        ffmpegPath: args.ffmpegPath,
        segments: processingInputs,
        combinedPath,
        bitrate: audioOptions.bitrate,
        pulseServer: audioPulseServer ?? null,
        clockSync: liveAudio.metadata.clock_sync,
        recordingAudio: liveAudio.metadata,
      });
      for (const warning of audioOutcome.warnings) {
        logExport(`[export] audio warning ${warning}`);
      }
      logExport(
        `[export] audio processing done combined_path=${audioOutcome.combined_path} duration_s=${audioOutcome.duration_sec.toFixed(3)} warnings=${audioOutcome.warnings.length}`,
      );
    }

    // Renumber into ONE sequence and encode a single MP4 with ffmpeg.
    // writeFrameSequence resets the sequence directory first, so
    // only this run's frames are present for the frame-%06d pattern.
    const ext = path.extname(allFrames[0] as string).toLowerCase() || ".png";
    const plan = await writeFrameSequence(sequenceDir, copiedSegments, ext);
    const videoPath = path.join(outDir, VIDEO_FILENAME);
    const pattern = path.join(sequenceDir, `frame-%06d${ext}`);
    logExport(`[export] encode start total_frames=${plan.length} path=${videoPath}`);
    const ffmpegArgv = await encodeVideoWithFfmpeg(runner, {
      ffmpegPath: args.ffmpegPath,
      fps: resolved.fps,
      pattern,
      crf: resolved.crf,
      outPath: videoPath,
      ...(audioOutcome
        ? { audioPath: audioOutcome.combined_path, audioBitrate: audioOptions.bitrate }
        : {}),
    });
    const videoStat = await stat(videoPath).catch(() => null);
    if (videoStat === null || videoStat.size === 0) {
      throw new HarnessError(`ffmpeg exited successfully but produced no video at ${videoPath}`);
    }
    logExport(`[export] encode done total_frames=${plan.length} video_bytes=${videoStat.size} path=${videoPath}`);
    const ffmpegVersionLine = String(summaryFfmpegVersion);

    return {
      segments: segmentResults,
      // Post-trim kept production frames only; warmup and trim
      // totals are reported separately in the aggregate fields.
      totalFrames: plan.length,
      warmupMs,
      warmupFrames,
      totalFramesExported: segmentResults.reduce((sum, seg) => sum + seg.frames_exported_total, 0),
      totalFramesCollected: segmentResults.reduce((sum, seg) => sum + seg.frames_collected_total, 0),
      framesDiscarded: segmentResults.reduce((sum, seg) => sum + seg.frames_discarded, 0),
      totalFramesTrimmed: segmentResults.reduce((sum, seg) => sum + seg.frames_trimmed, 0),
      framesTrimmed: segmentResults.reduce((sum, seg) => sum + seg.frames_trimmed, 0),
      videoPath,
      videoBytes: videoStat?.size ?? 0,
      ffmpegArgv,
      ffmpegVersion: ffmpegVersionLine,
      scratchDir: scratchRoot,
      cleanupErrors,
      audio: audioOutcome,
      audioEnabled: audioOptions.enabled,
      audioPath: audioOutcome?.combined_path ?? null,
      audioDurationSec: audioOutcome?.duration_sec ?? null,
      audioWarnings: audioOutcome?.warnings ?? [],
    };
  } finally {
    if (client !== null) client.close();
    await proc.terminate();
  }
}

// ---------------------------------------------------------------------------
// CLI / main flow
// ---------------------------------------------------------------------------

export const CINEMATIC_VIDEO_USAGE = `usage: bun run tools/cinematic_video.ts [--recorder native|browser] [--export-camera replay|pose] [--export-warmup-ms N] --server HOST:PORT --server-api PATH [--web-root DIR --resources PATH] --horizon-client PATH --horizon-resources DIR --out-dir DIR [--scene-config PATH] [--shot-config PATH] [--name NAME] [--chrome-path PATH] [--fps N] [--width N] [--height N] [--browser-width N] [--browser-height N] [--render-distance N] [--crf N] [--ffmpeg-path PATH] [--horizon-args "FLAGS"] [--mcpr PATH] [--manifest PATH] [--skip-record] [--record-only] [--keep-staged-entities] [--audio] [--no-audio] [--audio-capture auto|control|pulse] [--audio-source SOURCE] [--audio-bitrate RATE]`;

const VIDEO_OPTIONS = new Set([
  "server",
  "server-api",
  "web-root",
  "resources",
  "horizon-client",
  "horizon-resources",
  "horizon-args",
  "scene-config",
  "shot-config",
  "out-dir",
  "mod-base",
  "mod-token",
  "name",
  "join-timeout",
  "chrome-path",
  "fps",
  "width",
  "height",
  "crf",
  "ffmpeg-path",
  "mcpr",
  "manifest",
  "skip-record",
  "record-only",
  "keep-staged-entities",
  "recorder",
  "export-camera",
  "export-warmup-ms",
  "render-distance",
  "browser-width",
  "browser-height",
  "audio",
  "no-audio",
  "audio-capture",
  "audio-source",
  "audio-bitrate",
]);

export function parseCinematicVideoArgs(argv: string[]): CinematicVideoArgs {
  const parsed = parseArgv(argv, ["skip-record", "record-only", "keep-staged-entities", "audio", "no-audio"]);
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unrecognized arguments: ${parsed.positionals.join(" ")}`);
  }
  for (const name of parsed.options.keys()) {
    if (!VIDEO_OPTIONS.has(name)) throw new UsageError(`unrecognized arguments: --${name}`);
  }
  const skipRecord = optBool(parsed, "skip-record");
  const recordOnly = optBool(parsed, "record-only");
  if (skipRecord && recordOnly) throw new UsageError("--skip-record and --record-only cannot be combined");
  const recorder = parseRecorderMode(optString(parsed, "recorder"));
  const exportCamera = parseExportCameraMode(optString(parsed, "export-camera"));
  // Opt-in live audio (default off): `--audio`/`--no-audio` conflict,
  // the source/bitrate options require `--audio`, and a fresh browser
  // recording is rejected (native recorder only; `--skip-record`
  // reusing a native sidecar and `--record-only` are both allowed).
  const audioFlag = optBool(parsed, "audio");
  const noAudioFlag = optBool(parsed, "no-audio");
  if (audioFlag && noAudioFlag) throw new UsageError("--audio and --no-audio cannot be combined");
  const audioSourceRaw = optString(parsed, "audio-source");
  const audioBitrateRaw = optString(parsed, "audio-bitrate");
  const audioCaptureRaw = optString(parsed, "audio-capture");
  if (!audioFlag && audioSourceRaw !== undefined) {
    throw new UsageError("--audio-source requires --audio");
  }
  if (!audioFlag && audioBitrateRaw !== undefined) {
    throw new UsageError("--audio-bitrate requires --audio");
  }
  if (!audioFlag && audioCaptureRaw !== undefined) {
    // Invalid values still fail with the backend message first.
    validateAudioCaptureBackend(audioCaptureRaw);
    throw new UsageError("--audio-capture requires --audio");
  }
  const audioOptions = validateAudioExportOptions({
    audioEnabled: audioFlag,
    audioSource: audioSourceRaw,
    audioBitrate: audioBitrateRaw,
    audioCapture: audioCaptureRaw,
    exportCamera,
    recordOnly,
    recorder,
    skipRecord,
  });
  // Discarded warmup head (default 2000ms, cap 10000ms): parsed as a
  // float first so `abc` is a clear usage error, then validated as a
  // nonnegative finite integer number of milliseconds.
  const exportWarmupMs = parseExportWarmupMs(optFloat(parsed, "export-warmup-ms"));
  const renderDistance = validateRenderDistance(optInt(parsed, "render-distance") ?? DEFAULT_RENDER_DISTANCE);
  const browserWidth = optInt(parsed, "browser-width") ?? DEFAULT_BROWSER_WIDTH;
  const browserHeight = optInt(parsed, "browser-height") ?? DEFAULT_BROWSER_HEIGHT;
  if (browserWidth <= 0) throw new UsageError(`--browser-width must be a positive integer, got ${browserWidth}`);
  if (browserHeight <= 0) throw new UsageError(`--browser-height must be a positive integer, got ${browserHeight}`);
  const fps = optInt(parsed, "fps");
  const width = optInt(parsed, "width");
  const height = optInt(parsed, "height");
  const crf = optInt(parsed, "crf");
  if (fps !== undefined && fps <= 0) throw new UsageError(`--fps must be a positive integer, got ${fps}`);
  // Export dimensions must be positive and even: odd sizes would
  // only fail at the final libx264/yuv420p encode, after all the
  // recording/export work. Reject them here, before any of it runs.
  // (The browser viewport above is decoupled from the encode size
  // and is intentionally not subject to the even-dimension rule.)
  if (width !== undefined) validateExportDimension("--width", width);
  if (height !== undefined) validateExportDimension("--height", height);
  if (crf !== undefined && (crf < 0 || crf > 51)) throw new UsageError(`--crf must be an integer in 0..51, got ${crf}`);
  const recording = !skipRecord;
  const needsBrowser = recording && recorder === "browser";
  // Native client/resources are needed to record natively (even with
  // --record-only), to export after a browser recording, and for the
  // export-only --skip-record path. Browser + --record-only is the only
  // recording mode that needs no native client.
  const needsHorizon = skipRecord ? true : recorder === "native" || !recordOnly;
  const outDir = optString(parsed, "out-dir") ?? "/tmp/cinematic-video";
  const horizonArgsText = optString(parsed, "horizon-args") ?? "";
  const mcprPath = assertMcprPathHasNoWhitespace(canonicalPath(optString(parsed, "mcpr") ?? path.join(outDir, MCPR_FILENAME)));
  return {
    server: recording ? requiredString(parsed, "server") : (optString(parsed, "server") ?? ""),
    serverApi: recording ? requiredString(parsed, "server-api") : (optString(parsed, "server-api") ?? ""),
    webRoot: needsBrowser ? requiredString(parsed, "web-root") : (optString(parsed, "web-root") ?? ""),
    resources: needsBrowser ? requiredString(parsed, "resources") : (optString(parsed, "resources") ?? ""),
    horizonClient: needsHorizon ? requiredString(parsed, "horizon-client") : (optString(parsed, "horizon-client") ?? ""),
    horizonResources: needsHorizon ? requiredString(parsed, "horizon-resources") : (optString(parsed, "horizon-resources") ?? ""),
    horizonArgs: horizonArgsText.trim() === "" ? [] : horizonArgsText.trim().split(/\s+/),
    sceneConfig: optString(parsed, "scene-config") ?? "tools/cinematic_scenes_seed1234.json",
    shotConfig: optString(parsed, "shot-config") ?? "tools/cinematic_shots_seed1234.json",
    outDir,
    modBase: optString(parsed, "mod-base") ?? "http://127.0.0.1:8765",
    modToken: optString(parsed, "mod-token") ?? process.env["LIVECAM_TOKEN"] ?? "",
    name: optString(parsed, "name") ?? "CameraBot",
    joinTimeout: optFloat(parsed, "join-timeout", { defaultValue: 240 }) as number,
    chromePath: resolveChromePath(optString(parsed, "chrome-path")),
    fps,
    width,
    height,
    crf,
    ffmpegPath: optString(parsed, "ffmpeg-path") ?? "ffmpeg",
    mcpr: mcprPath,
    manifest: canonicalPath(optString(parsed, "manifest") ?? path.join(outDir, MANIFEST_FILENAME)),
    skipRecord,
    recordOnly,
    keepStagedEntities: optBool(parsed, "keep-staged-entities"),
    recorder,
    exportCamera,
    exportWarmupMs,
    renderDistance,
    browserWidth,
    browserHeight,
    audio: audioOptions.enabled,
    audioEnabled: audioOptions.enabled,
    audioSource: audioOptions.source,
    audioBitrate: audioOptions.bitrate,
    audioCapture: audioOptions.captureBackend,
    audioCaptureBackend: audioOptions.captureBackend,
  };
}

export async function run(
  args: CinematicVideoArgs,
  deps: { commandRunner?: CommandRunnerFn; signal?: AbortSignal } = {},
): Promise<AnyRecord> {
  const runner = deps.commandRunner ?? spawnCommandRunner;
  const signal = deps.signal;
  const outDir = canonicalPath(args.outDir);
  // Provisional (requested) backend/mode for the initial summary;
  // success paths below overwrite these with the resolved values.
  let provisionalAudioBackend: AudioCaptureBackend | null = null;
  if (audioEnabledOf(args)) {
    try {
      provisionalAudioBackend = audioCaptureBackendOf(args);
    } catch {
      provisionalAudioBackend = DEFAULT_AUDIO_CAPTURE_BACKEND;
    }
  }
  const provisionalAudioCaptureMode =
    provisionalAudioBackend === "control"
      ? CONTROL_RECORDING_AUDIO_CAPTURE_MODE
      : provisionalAudioBackend === "pulse"
        ? LIVE_RECORDING_AUDIO_CAPTURE_MODE
        : null;
  const provisionalAudioPath = path.join(
    outDir,
    provisionalAudioBackend === "control" ? RECORDING_AUDIO_CONTROL_FILENAME : RECORDING_AUDIO_FILENAME,
  );
  const summary: AnyRecord = {
    generated_at: new Date().toISOString(),
    out_dir: outDir,
    scene_config: canonicalPath(resolveSceneConfigPath(args.sceneConfig)),
    shot_config: canonicalPath(resolveSiblingConfigPath(args.shotConfig)),
    recording_name: RECORDING_NAME,
    recorder: recorderModeOf(args),
    export_camera: exportCameraModeOf(args),
    render_distance: args.renderDistance ?? DEFAULT_RENDER_DISTANCE,
    browser_width: args.browserWidth ?? DEFAULT_BROWSER_WIDTH,
    browser_height: args.browserHeight ?? DEFAULT_BROWSER_HEIGHT,
    skip_record: Boolean(args.skipRecord),
    record_only: Boolean(args.recordOnly),
    audio_enabled: audioEnabledOf(args),
    audio_capture_backend: provisionalAudioBackend,
    audio_capture_mode: provisionalAudioCaptureMode,
    audio_source: args.audioSource ?? null,
    audio_bitrate: (() => {
      try {
        return audioBitrateOf(args);
      } catch {
        return DEFAULT_AUDIO_BITRATE;
      }
    })(),
    audio: {
      enabled: audioEnabledOf(args),
      capture_mode: provisionalAudioCaptureMode,
      audio_capture_backend: provisionalAudioBackend,
      capture_backend: provisionalAudioBackend,
      backend: provisionalAudioBackend,
      source: args.audioSource ?? null,
      bitrate: (() => {
        try {
          return audioBitrateOf(args);
        } catch {
          return DEFAULT_AUDIO_BITRATE;
        }
      })(),
      sample_rate: DEFAULT_AUDIO_SAMPLE_RATE,
      channels: DEFAULT_AUDIO_CHANNELS,
      recording_audio_path: audioEnabledOf(args) ? provisionalAudioPath : null,
      sidecar_path: audioEnabledOf(args) ? provisionalAudioPath : null,
      clock_sync: null,
      segments: [] as unknown[],
      files: [] as string[],
      warnings: [] as string[],
    },
    errors: [],
    overall: "FAIL",
    exit_code: 1,
  };
  rememberSecret(args.modToken);
  try {
    await mkdir(outDir, { recursive: true });
    // Manual (non-CLI) callers get the same early audio validation as
    // parseCinematicVideoArgs: native live recording only.
    validateAudioExportOptions({
      audioEnabled: audioEnabledOf(args),
      audioSource: args.audioSource,
      audioBitrate: args.audioBitrate,
      audioCapture: args.audioCapture,
      audioCaptureBackend: args.audioCaptureBackend,
      exportCamera: exportCameraModeOf(args),
      recordOnly: Boolean(args.recordOnly),
      recorder: recorderModeOf(args),
      skipRecord: Boolean(args.skipRecord),
    });
    if (!args.skipRecord && !args.server.includes(":")) {
      throw new HarnessError(`--server must be HOST:PORT, got ${reprValue(args.server)}`);
    }
    if (!args.recordOnly) {
      assertMcprPathHasNoWhitespace(canonicalPath(args.mcpr));
      // Fail fast (and again in runExportPhase) if an input sits inside
      // a harness-owned output directory that export cleanup deletes.
      assertExportInputsOutsideOutputDirs({
        outDir,
        mcprPath: canonicalPath(args.mcpr),
        manifestPath: canonicalPath(args.manifest),
      });
    }
    const recorder = recorderModeOf(args);
    const needsHorizon = args.skipRecord ? true : recorder === "native" || !args.recordOnly;
    if (needsHorizon) {
      for (const [label, raw, candidate] of [
        ["horizon-client", args.horizonClient, canonicalPath(args.horizonClient)],
        ["horizon-resources", args.horizonResources, canonicalPath(args.horizonResources)],
      ] as Array<[string, string, string]>) {
        if (!raw || !existsSync(candidate)) {
          throw new HarnessError(`required path does not exist: ${label} (${candidate})`);
        }
      }
    }
    if (!args.recordOnly) {
      summary["ffmpeg_version"] = await ensureFfmpeg(runner, args.ffmpegPath);
    }

    const sceneConfig: SceneConfig = await loadSceneConfig(summary["scene_config"] as string);
    const shotConfig = await loadShotConfig(summary["shot_config"] as string, sceneConfig);
    const shots = shotsBySceneId(shotConfig);
    const defaults = shotConfig.defaults ?? {};
    const resolved = {
      fps: args.fps ?? (typeof defaults.fps === "number" ? defaults.fps : 8),
      width: args.width ?? (typeof defaults.width === "number" ? defaults.width : 640),
      height: args.height ?? (typeof defaults.height === "number" ? defaults.height : 360),
      crf: args.crf ?? (typeof defaults.crf === "number" ? defaults.crf : 18),
    };
    // Validate the resolved export size before any recording/export
    // work: CLI values are already checked in parseCinematicVideoArgs,
    // this also covers odd sizes coming from the shot-config defaults
    // (which parseCinematicVideoArgs cannot see).
    validateExportDimensions(resolved.width, resolved.height);
    summary["fps"] = resolved.fps;
    summary["width"] = resolved.width;
    summary["height"] = resolved.height;
    summary["crf"] = resolved.crf;
    // Discarded export warmup head (per segment): production
    // exports pass `--no-settle` and capture/discard this many
    // extra frames at the head of each scene instead of using
    // Horizon's native settle (see exportSceneSegment).
    const exportWarmupMs = exportWarmupMsOf(args);
    const exportWarmupFrames = exportWarmupFrameCount(exportWarmupMs, resolved.fps);
    summary["warmup_ms"] = exportWarmupMs;
    summary["warmup_frames"] = exportWarmupFrames;
    summary["export_warmup_ms"] = exportWarmupMs;
    summary["export_warmup_frames"] = exportWarmupFrames;
    summary["scene_ids"] = sceneConfig.scenes.map((scene) => scene.id);

    let manifest: RecordingManifest;
    if (!args.skipRecord) {
      const outcome =
        recorderModeOf(args) === "browser"
          ? await runBrowserRecordingPhase(args, sceneConfig.scenes, shots, resolved.fps, signal)
          : await runNativeRecordingPhase(args, sceneConfig.scenes, shots, resolved.fps, signal, {
              commandRunner: runner,
            });
      manifest = outcome.manifest;
      summary["recording"] = {
        mcpr_path: outcome.mcprPath,
        mcpr_bytes: outcome.mcprBytes,
        manifest_path: outcome.manifestPath,
        segments: outcome.segments,
        scene_logs: outcome.sceneLogs,
        cleanup_errors: outcome.cleanupErrors,
        recording_audio: outcome.audio,
        recording_audio_path: outcome.recordingAudioPath,
      };
      if (outcome.audio) {
        // Live sidecar evidence (also the final audio summary shape
        // for --record-only runs, which never reach export).
        summary["audio"] = {
          enabled: true,
          capture_mode: outcome.audio.capture_mode,
          audio_capture_backend: outcome.audio.audio_backend ?? audioBackendForCaptureMode(outcome.audio.capture_mode),
          audio_backend: outcome.audio.audio_backend ?? audioBackendForCaptureMode(outcome.audio.capture_mode),
          capture_backend: outcome.audio.audio_backend ?? audioBackendForCaptureMode(outcome.audio.capture_mode),
          backend: outcome.audio.audio_backend ?? audioBackendForCaptureMode(outcome.audio.capture_mode),
          source: outcome.audio.source,
          bitrate: audioBitrateOf(args),
          sample_rate: outcome.audio.sample_rate,
          channels: outcome.audio.channels,
          recording_audio_path: outcome.recordingAudioPath,
          sidecar_path: outcome.recordingAudioPath,
          clock_sync: outcome.audio.clock_sync,
          recording_audio: outcome.audio,
          segments: [] as unknown[],
          files: outcome.recordingAudioPath ? [outcome.recordingAudioPath] : [],
          warnings: [] as string[],
        };
        summary["audio_source"] = outcome.audio.source;
      }
      summary["manifest_path"] = outcome.manifestPath;
      summary["mcpr_path"] = outcome.mcprPath;
    } else {
      const mcprPath = canonicalPath(args.mcpr);
      const manifestPath = canonicalPath(args.manifest);
      if (!existsSync(mcprPath)) throw new HarnessError(`--skip-record .mcpr does not exist: ${mcprPath}`);
      if (!existsSync(manifestPath)) throw new HarnessError(`--skip-record manifest does not exist: ${manifestPath}`);
      const manifestData = JSON.parse(await readFile(manifestPath, "utf-8")) as unknown;
      manifest = validateRecordingManifest(manifestData);
      const scenesByIdCheck = new Map(sceneConfig.scenes.map((scene) => [scene.id, scene]));
      for (const segment of manifest.segments) {
        if (!scenesByIdCheck.has(segment.scene_id)) {
          throw new HarnessError(`manifest segment ${reprValue(segment.scene_id)} has no matching scene`);
        }
        if (!shots.has(segment.scene_id)) {
          throw new HarnessError(`manifest segment ${reprValue(segment.scene_id)} has no shot`);
        }
      }
      const mcprBytes = await readFile(mcprPath);
      await validateMcpr(mcprBytes);
      manifest = { ...manifest, mcpr_path: mcprPath };
      // `--skip-record --audio` reuses a recording only when its
      // matching live sidecar + clock-sync metadata are present;
      // otherwise fail here clearly (re-record with --audio) instead
      // of falling back to the removed export-stepped capture.
      let skippedAudioPath: string | null = null;
      if (audioEnabledOf(args)) {
        const liveAudio = await assertRecordingAudioSidecarForExport({
          outDir,
          manifestPath,
          mcprPath,
          manifest,
        });
        skippedAudioPath = liveAudio.sidecarPath;
        // Propagate the recomputed (interval-intersection) metadata
        // so summary/export use it instead of any stale stored offset.
        manifest = { ...manifest, recording_audio: liveAudio.metadata };
        summary["audio"] = {
          enabled: true,
          capture_mode: liveAudio.metadata.capture_mode,
          audio_capture_backend:
            liveAudio.metadata.audio_backend ?? audioBackendForCaptureMode(liveAudio.metadata.capture_mode),
          audio_backend: liveAudio.metadata.audio_backend ?? audioBackendForCaptureMode(liveAudio.metadata.capture_mode),
          capture_backend:
            liveAudio.metadata.audio_backend ?? audioBackendForCaptureMode(liveAudio.metadata.capture_mode),
          backend: liveAudio.metadata.audio_backend ?? audioBackendForCaptureMode(liveAudio.metadata.capture_mode),
          source: liveAudio.metadata.source,
          bitrate: audioBitrateOf(args),
          sample_rate: liveAudio.metadata.sample_rate,
          channels: liveAudio.metadata.channels,
          recording_audio_path: skippedAudioPath,
          sidecar_path: skippedAudioPath,
          clock_sync: liveAudio.metadata.clock_sync,
          recording_audio: liveAudio.metadata,
          segments: [] as unknown[],
          files: [skippedAudioPath],
          warnings: [] as string[],
        };
        summary["audio_source"] = liveAudio.metadata.source;
      }
      summary["recording"] = {
        skipped: true,
        mcpr_path: mcprPath,
        mcpr_bytes: mcprBytes.length,
        manifest_path: manifestPath,
        segments: manifest.segments,
        recording_audio: manifest.recording_audio ?? null,
        recording_audio_path: skippedAudioPath,
      };
      summary["manifest_path"] = manifestPath;
      summary["mcpr_path"] = mcprPath;
    }

    if (args.recordOnly) {
      summary["overall"] = "RECORDED";
      summary["exit_code"] = 0;
    } else {
      const scenesById = new Map(sceneConfig.scenes.map((scene) => [scene.id, scene]));
      const exportOutcome = await runExportPhase(
        args,
        scenesById,
        shots,
        defaults,
        manifest,
        canonicalPath(args.mcpr),
        resolved,
        runner,
        signal,
        String(summary["ffmpeg_version"] ?? ""),
      );
      summary["export"] = {
        segments: exportOutcome.segments,
        // Post-trim kept production frames encoded into the video;
        // warmup totals (exported/collected/discarded) and trim
        // totals are separate.
        total_frames: exportOutcome.totalFrames,
        ...exportOutcomeWarmupMetadata(exportOutcome),
        ...exportOutcomeTrimMetadata(exportOutcome),
        scratch_dir: exportOutcome.scratchDir,
        cleanup_errors: exportOutcome.cleanupErrors,
        audio: exportOutcome.audio,
        audio_enabled: exportOutcome.audioEnabled,
        audio_capture_backend:
          exportOutcome.audio?.audio_backend ??
          (exportOutcome.audio ? audioBackendForCaptureMode(exportOutcome.audio.capture_mode) : provisionalAudioBackend),
        audio_capture_mode: exportOutcome.audio?.capture_mode ?? null,
        audio_path: exportOutcome.audioPath,
        audio_duration_sec: exportOutcome.audioDurationSec,
        audio_warnings: exportOutcome.audioWarnings,
      };
      summary["audio"] = exportOutcome.audio ?? {
        enabled: false,
        capture_mode: null,
        source: args.audioSource ?? null,
        bitrate: audioBitrateOf(args),
        segments: [],
        files: [],
        warnings: [],
      };
      summary["audio_enabled"] = exportOutcome.audioEnabled;
      summary["audio_capture_backend"] =
        exportOutcome.audio?.audio_backend ?? (exportOutcome.audio ? audioBackendForCaptureMode(exportOutcome.audio.capture_mode) : provisionalAudioBackend);
      summary["audio_capture_mode"] = exportOutcome.audio?.capture_mode ?? null;
      summary["audio_source"] = exportOutcome.audio?.source ?? args.audioSource ?? null;
      summary["audio_bitrate"] = exportOutcome.audio?.bitrate ?? audioBitrateOf(args);
      summary["audio_path"] = exportOutcome.audioPath;
      summary["audio_duration_sec"] = exportOutcome.audioDurationSec;
      summary["audio_warnings"] = exportOutcome.audioWarnings;
      summary["video_path"] = exportOutcome.videoPath;
      summary["video_bytes"] = exportOutcome.videoBytes;
      summary["ffmpeg_argv"] = exportOutcome.ffmpegArgv;
      const segmentErrors = exportOutcome.segments.filter((seg) => seg.error !== null || !seg.passed);
      if (segmentErrors.length === 0 && exportOutcome.totalFrames > 0) {
        summary["overall"] = "PASS";
        summary["exit_code"] = 0;
      } else {
        summary["overall"] = "FAIL";
        summary["exit_code"] = 1;
        for (const seg of segmentErrors) {
          (summary["errors"] as string[]).push(`export segment ${seg.scene_id}: ${seg.error ?? "did not pass"}`);
        }
      }
    }
  } catch (error) {
    if (error instanceof InterruptError) {
      summary["errors"].push("interrupted");
      throw error;
    }
    summary["errors"].push(error instanceof HarnessError ? scrub(error) : `${(error as Error).name}: ${scrub(error)}`);
    summary["overall"] = "FAIL";
    summary["exit_code"] = 1;
  } finally {
    summary["finished_at"] = new Date().toISOString();
    if (summary["exit_code"] === null || summary["exit_code"] === undefined) {
      summary["exit_code"] = summary["overall"] === "PASS" || summary["overall"] === "RECORDED" ? 0 : 1;
    }
    try {
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf-8");
    } catch (error) {
      console.error(`error: could not write summary.json: ${scrub(error)}`);
    }
  }
  return summary;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let args: CinematicVideoArgs;
  try {
    const parsed = parseArgv(argv, ["skip-record", "record-only", "keep-staged-entities", "audio", "no-audio"]);
    if (parsed.help) {
      console.log(CINEMATIC_VIDEO_USAGE);
      return 0;
    }
    args = parseCinematicVideoArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${scrub(error)}\n${CINEMATIC_VIDEO_USAGE}`);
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
    const result = await run(args, { signal: controller.signal });
    console.log(JSON.stringify(result));
    return Number(result["exit_code"] ?? 1);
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
