#!/usr/bin/env bun
/**
 * Development harness for the multi-biome cinematic feasibility probe.
 *
 * This is NOT part of the runtime mod. It reuses the browser/relay helpers in
 * `tools/validate_browser_recording.ts` to drive one long-lived Horizon Web
 * browser session through several scouted seed-1234 scenes: teleport the
 * camera body, stage entities with the dedicated server's admin API, prove
 * the browser client is tracking each expected kind via its `mobs` control,
 * screenshot each scene, exercise one timelapse/`.mcpr` movement probe and
 * short camera paths elsewhere, then clean up and write `summary.json`.
 *
 * Both the livecam mod token and the server admin token are read without ever
 * being printed; every recorded error/log string is scrubbed. Visual quality
 * (screenshot brightness/variance) is evidence only -- a suspicious screenshot
 * alone does not fail a scene whose entities and chunk loading are proven.
 *
 * The static web server is the TypeScript server in
 * `validate_browser_recording.ts`; this harness never invokes Horizon Web's
 * `web/serve.py`.
 *
 * Example (dev/test environments only):
 *
 *     LIVECAM_TOKEN=... bun run tools/cinematic_probe.ts \
 *         --server HOST:PORT --server-api SERVER_DIR/.horizon/api.json \
 *         --web-root /path/to/horizon --resources /path/to/resources \
 *         --out-dir /tmp/cinematic-probe
 *
 * Browser executable: `--chrome-path` wins, then `$CHROME_PATH`, then the
 * Playwright-downloaded Chromium. Headed mode is used whenever `$DISPLAY`
 * is set (run under `xvfb-run -a` on headless machines).
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import type { Browser } from "playwright";
import { isMainModule, optBool, optFloat, optString, parseArgv, requiredString, UsageError } from "./args.ts";
import {
  answerIsError,
  canonicalPath,
  connectControlClient,
  ControlClient,
  type ControlClientLike,
  HarnessError,
  InterruptError,
  launchChromium,
  modRequest,
  type ModRequestFn,
  normalizeOpfsRecordingPath,
  pyTruthy,
  readOpfsFile,
  recordingIsActive,
  rememberSecret,
  reprValue,
  resolveChromePath,
  scrub,
  extractPacketCount,
  extractRecordingPath,
  deepGet,
  positionFrom,
  sleep,
  startRelay,
  startServe,
  statusIsReady,
  tryJson,
  validateMcpr,
  waitForHttp,
  waitForTcp,
  isPlainObject,
  type ManagedProcess,
  type StaticWebServer,
} from "./validate_browser_recording.ts";

// Re-exported for parity with the Python module surface (`_canonical_path`
// lived on cinematic_probe); the implementation lives in the shared harness.
export { canonicalPath };

export const MOVEMENT_THRESHOLD = 0.15;
export const ENTITY_MATCH_RADIUS = 24;
// Unique NBT tag carried only by entities summoned by this probe. Cleanup
// kills by this tag (never by kind+distance alone), so natural wildlife is
// never killed and staged entities that wandered off are still cleaned up.
export const PROBE_TAG = "livecam_probe";
export const READY_MIN_CONSECUTIVE_POLLS = 2;
export const READY_MIN_ELAPSED_S = 4.0;
export const SCENE_LOADED_TIMEOUT = 90;
export const SCENE_SETTLE_SECONDS = 2;
export const PATH_END_TOLERANCE = 0.5;
export const NEAR_BLACK_MEAN = 10.0;
export const LOW_VARIANCE_STDDEV = 2.5;
export const SMALL_SCREENSHOT_BYTES = 4096;

const ADMIN_FAILURE_MARKERS = [
  "not loaded",
  "no entity was found",
  "unknown command",
  "failed to",
  "could not",
  "invalid",
  "syntax",
  "error",
] as const;

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Pure helpers (no browser/server; covered by cinematic_probe.test.ts)
// ---------------------------------------------------------------------------

export function normalizeKind(kind: unknown): string {
  /** Normalize an entity kind: lowercase, strip whitespace/namespace. */
  if (kind === null || kind === undefined) return "";
  let text = String(kind).trim().replace(/^["']+|["']+$/g, "").toLowerCase();
  if (text.includes(":")) text = text.slice(text.lastIndexOf(":") + 1);
  return text.trim();
}

export function asFloat(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(trimmed)) return Number(trimmed);
    if (trimmed === "inf" || trimmed === "+inf") return Infinity;
    if (trimmed === "-inf") return -Infinity;
    if (trimmed === "nan") return NaN;
  }
  return null;
}

function isNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value);
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

function extractPos(entry: unknown): number[] | null {
  /** Best-effort [x, y, z] floats from a mob entry, else None. */
  if (!isPlainObject(entry)) return null;
  for (const key of ["pos", "position", "location"]) {
    const pos = entry[key];
    if (Array.isArray(pos) && pos.length >= 3) {
      const values = [asFloat(pos[0]), asFloat(pos[1]), asFloat(pos[2])];
      if (values.every((v) => v !== null)) return values as number[];
    }
    if (isPlainObject(pos)) {
      const values = [asFloat(pos["x"]), asFloat(pos["y"]), asFloat(pos["z"])];
      if (values.every((v) => v !== null)) return values as number[];
    }
  }
  return null;
}

function entryKind(entry: unknown): string {
  if (!isPlainObject(entry)) return "";
  for (const key of ["kind", "type", "entity_type", "entityType", "name"]) {
    if (pyTruthy(entry[key])) return normalizeKind(entry[key]);
  }
  return "";
}

function entryId(entry: unknown): string | null {
  if (!isPlainObject(entry)) return null;
  for (const key of ["id", "entity_id", "entityId", "uuid"]) {
    const value = entry[key];
    if (value !== null && value !== undefined && String(value).trim() !== "") {
      return String(value);
    }
  }
  return null;
}

export function tryParseJson(text: unknown, fallback: unknown = null): unknown {
  if (isPlainObject(text) || Array.isArray(text)) return text;
  if (typeof text !== "string") return fallback;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return fallback;
  }
}

export function extractMobEntries(payload: unknown): Array<Record<string, unknown>> {
  /** Normalize a `mobs` answer (dict/list/JSON string) to entry dicts. */
  if (payload === null || payload === undefined) return [];
  if (typeof payload === "string") {
    const parsed = tryParseJson(payload, null);
    return parsed !== null && parsed !== undefined ? extractMobEntries(parsed) : [];
  }
  if (Array.isArray(payload)) {
    return payload.filter(isPlainObject);
  }
  if (isPlainObject(payload)) {
    for (const key of ["near", "entities", "mobs", "tracked", "nearby", "list"]) {
      const value = payload[key];
      if (Array.isArray(value)) return value.filter(isPlainObject);
    }
    if (entryKind(payload) || entryId(payload) !== null) {
      return [payload];
    }
  }
  return [];
}

export function horizontalDistance(pos: unknown, center: unknown): number | null {
  /** XZ-plane distance between pos and center (None if unusable). */
  if (!Array.isArray(pos) || !Array.isArray(center) || pos.length < 3 || center.length < 3) return null;
  const dx = asFloat(pos[0]);
  const dz = asFloat(pos[2]);
  const cx = asFloat(center[0]);
  const cz = asFloat(center[2]);
  if (dx === null || dz === null || cx === null || cz === null) return null;
  return Math.hypot(dx - cx, dz - cz);
}

export function distance3d(posA: unknown, posB: unknown): number | null {
  if (!Array.isArray(posA) || !Array.isArray(posB) || posA.length < 3 || posB.length < 3) return null;
  const a = [asFloat(posA[0]), asFloat(posA[1]), asFloat(posA[2])];
  const b = [asFloat(posB[0]), asFloat(posB[1]), asFloat(posB[2])];
  if (a.some((v) => v === null) || b.some((v) => v === null)) return null;
  return Math.sqrt(
    ((a[0] as number) - (b[0] as number)) ** 2 +
      ((a[1] as number) - (b[1] as number)) ** 2 +
      ((a[2] as number) - (b[2] as number)) ** 2,
  );
}

export interface AnnotatedEntity extends Record<string, unknown> {
  normalized_kind: string;
  distance_to_center: number;
}

export function filterEntitiesByKindAndDistance(
  entries: unknown,
  expectedKinds: unknown,
  center: unknown,
  radius: number = ENTITY_MATCH_RADIUS,
): AnnotatedEntity[] {
  /**
   * Entries whose normalized kind is expected and within radius of center.
   *
   * Distance is horizontal (XZ): entities summoned with motion_blocking sit
   * on the local surface, whose Y may differ from the scouted center Y, so
   * an XZ radius is the useful tracking criterion. Returned dicts are copies
   * annotated with `normalized_kind` and `distance_to_center`.
   */
  const expected = new Set<string>();
  if (Array.isArray(expectedKinds)) {
    for (const kind of expectedKinds) {
      const normalized = normalizeKind(kind);
      if (normalized) expected.add(normalized);
    }
  }
  const matched: AnnotatedEntity[] = [];
  for (const entry of extractMobEntries(entries)) {
    const kind = entryKind(entry);
    if (!expected.has(kind)) continue;
    const pos = extractPos(entry);
    const dist = horizontalDistance(pos, center);
    if (pos === null || dist === null || dist > radius) continue;
    matched.push({
      ...entry,
      normalized_kind: kind,
      distance_to_center: roundTo(dist, 3),
    });
  }
  return matched;
}

export interface EntityVisibility {
  expected_kinds: string[];
  present_kinds: string[];
  missing_kinds: string[];
  count_by_kind: Record<string, number>;
  matched: Array<Record<string, unknown>>;
  matched_count: number;
  total_tracked: number;
  radius: number;
  passed: boolean;
}

export function evaluateEntityVisibility(
  payload: unknown,
  expectedKinds: unknown,
  center: unknown,
  radius: number = ENTITY_MATCH_RADIUS,
): EntityVisibility {
  /** Compare a `mobs` payload against expected kinds near center. */
  const expected: string[] = [];
  if (Array.isArray(expectedKinds)) {
    for (const kind of expectedKinds) {
      const normalized = normalizeKind(kind);
      if (normalized && !expected.includes(normalized)) expected.push(normalized);
    }
  }
  const entries = extractMobEntries(payload);
  const matched = filterEntitiesByKindAndDistance(entries, expected, center, radius);
  const present: string[] = [];
  const counts: Record<string, number> = {};
  for (const entry of matched) {
    const kind = entry.normalized_kind;
    counts[kind] = (counts[kind] ?? 0) + 1;
    if (!present.includes(kind)) present.push(kind);
  }
  const missing = expected.filter((kind) => !(kind in counts));
  const sanitized = matched.map((entry) => ({
    id: entryId(entry),
    kind: entry.normalized_kind,
    pos: extractPos(entry),
    distance_to_center: entry["distance_to_center"] ?? null,
  }));
  return {
    expected_kinds: expected,
    present_kinds: [...present].sort(),
    missing_kinds: missing,
    count_by_kind: counts,
    matched: sanitized,
    matched_count: sanitized.length,
    total_tracked: entries.length,
    radius,
    passed: expected.length > 0 && missing.length === 0,
  };
}

export function matchEntities(
  payload: unknown,
  expectedKinds: unknown,
  center: unknown,
  radius: number = ENTITY_MATCH_RADIUS,
): EntityVisibility {
  /** Alias for evaluateEntityVisibility (matching + verdict in one). */
  return evaluateEntityVisibility(payload, expectedKinds, center, radius);
}

export interface MovedEntity {
  id: string;
  kind: string;
  before: number[];
  after: number[];
  distance: number;
}

export interface MovementResult {
  moved_count: number;
  matched_count: number;
  threshold: number;
  moved: MovedEntity[];
}

export function countMovedEntities(
  before: unknown,
  after: unknown,
  threshold: number = MOVEMENT_THRESHOLD,
): MovementResult {
  /**
   * Count entities that moved, matched only by a stable entity id.
   *
   * Movement is the 3D distance between positions strictly greater than
   * `threshold` blocks (default 0.15). A before/after pair counts only
   * when both entries share the same non-empty entity id: a nearest
   * same-kind fallback would invent movement when one entity is untracked
   * and a different one is newly tracked. Unmatched before/after entries
   * are ignored. Accepts raw payloads or entry lists.
   */
  const beforeEntries = extractMobEntries(before);
  const afterEntries = extractMobEntries(after);
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of beforeEntries) {
    const id = entryId(entry);
    if (id !== null && !byId.has(id)) byId.set(id, entry);
  }
  const usedIds = new Set<string>();
  const moved: MovedEntity[] = [];
  let matchedCount = 0;
  for (const entry of afterEntries) {
    const id = entryId(entry);
    if (id === null || usedIds.has(id)) continue;
    const beforeEntry = byId.get(id);
    if (!beforeEntry) continue;
    const afterPos = extractPos(entry);
    const beforePos = extractPos(beforeEntry);
    const dist = distance3d(beforePos, afterPos);
    if (dist === null || afterPos === null || beforePos === null) continue;
    usedIds.add(id);
    matchedCount += 1;
    if (dist > threshold) {
      moved.push({
        id,
        kind: entryKind(entry) || entryKind(beforeEntry),
        before: beforePos,
        after: afterPos,
        distance: roundTo(dist, 4),
      });
    }
  }
  return {
    moved_count: moved.length,
    matched_count: matchedCount,
    threshold,
    moved,
  };
}

export function countMovedMobs(
  before: unknown,
  after: unknown,
  threshold: number = MOVEMENT_THRESHOLD,
): number {
  /** Convenience int form of countMovedEntities. */
  return countMovedEntities(before, after, threshold).moved_count;
}

export interface MovementForSceneResult extends MovementResult {
  expected_kinds: string[];
  radius: number;
  before_filtered_count: number;
  after_filtered_count: number;
}

export function movementForScene(
  beforePayload: unknown,
  afterPayload: unknown,
  expectedKinds: unknown,
  center: unknown,
  radius: number = ENTITY_MATCH_RADIUS,
  threshold: number = MOVEMENT_THRESHOLD,
): MovementForSceneResult {
  /**
   * Count moved entities among staged/expected scene entities only.
   *
   * Both payloads are first filtered by expected kind and distance to
   * `center` (see filterEntitiesByKindAndDistance), then
   * countMovedEntities runs on the filtered lists. Movement by unrelated
   * client-tracked entities elsewhere, or by other kinds near the center,
   * therefore cannot satisfy a scene/timelapse probe.
   */
  const expected: string[] = [];
  if (Array.isArray(expectedKinds)) {
    for (const kind of expectedKinds) {
      const normalized = normalizeKind(kind);
      if (normalized && !expected.includes(normalized)) expected.push(normalized);
    }
  }
  const beforeFiltered = filterEntitiesByKindAndDistance(beforePayload, expected, center, radius);
  const afterFiltered = filterEntitiesByKindAndDistance(afterPayload, expected, center, radius);
  const result = countMovedEntities(beforeFiltered, afterFiltered, threshold);
  return {
    ...result,
    expected_kinds: expected,
    radius,
    before_filtered_count: beforeFiltered.length,
    after_filtered_count: afterFiltered.length,
  };
}

export function pendingChunksIsNonzero(value: unknown): boolean {
  /** True when a pending-chunks value reports work still to stream. */
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (Array.isArray(value) || typeof value === "string") return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  if (value instanceof Set) return value.size > 0;
  return pyTruthy(value);
}

export interface TimelapseCriteriaInput {
  recordingActive?: unknown;
  packetCount?: unknown;
  statusAvailable?: unknown;
  statusError?: unknown;
  afterEvaluation?: unknown;
  movement?: unknown;
  mcprValid?: unknown;
  mcprError?: unknown;
  threshold?: number;
}

export interface TimelapseCriteriaResult {
  passed: boolean;
  status: string;
  criteria: Record<string, boolean>;
  failure_reasons: string[];
  recording_active: unknown;
  packet_count: unknown;
  recording_status_available: boolean;
  after_present_kinds: string[] | null;
  after_missing_kinds: string[] | null;
  moved_count: number | null;
  threshold: number;
  mcpr_valid: boolean;
}

export function evaluateTimelapseCriteria(input: TimelapseCriteriaInput = {}): TimelapseCriteriaResult {
  /**
   * Evaluate every timelapse PASS criterion; unavailable counts as fail.
   *
   * All of these must hold for a timelapse PASS (a structurally valid
   * `.mcpr` alone is not enough):
   *
   * * recording status was available and shows recording active and/or
   *   packet_count > 0;
   * * every expected kind is still present after the timelapse
   *   (`afterEvaluation` from evaluateEntityVisibility);
   * * at least one filtered/staged entity moved beyond `threshold`
   *   (`movement` from movementForScene);
   * * the `.mcpr` was recovered and is structurally valid.
   *
   * Each failing/unavailable criterion contributes an exact reason string
   * to `failure_reasons`; `passed` is True only when there are none.
   */
  const failureReasons: string[] = [];
  const criteria: Record<string, boolean> = {};
  const recordingActive = input.recordingActive;
  let packetCount: unknown = input.packetCount;
  const threshold = input.threshold ?? MOVEMENT_THRESHOLD;

  // --- recording active / packet count ---------------------------------
  if (typeof packetCount === "boolean") packetCount = null;
  const packetCountFloat = packetCount === null || packetCount === undefined ? null : asFloat(packetCount);
  const packetGt0 = packetCount !== null && packetCount !== undefined && packetCountFloat !== null && packetCountFloat > 0;
  let statusAvailable: unknown = input.statusAvailable;
  if (statusAvailable === null || statusAvailable === undefined) {
    statusAvailable =
      !pyTruthy(input.statusError) &&
      (recordingActive !== null && recordingActive !== undefined ||
        packetCount !== null && packetCount !== undefined);
  }
  statusAvailable = Boolean(statusAvailable) && !pyTruthy(input.statusError);
  let recordingOk = false;
  if (pyTruthy(input.statusError)) {
    failureReasons.push(`recording status unavailable: ${scrub(input.statusError)}`);
  } else if (!statusAvailable) {
    failureReasons.push("recording status unavailable");
  } else if ((recordingActive === null || recordingActive === undefined) && (packetCount === null || packetCount === undefined)) {
    failureReasons.push("recording status unavailable: status answer had no active flag or packet count");
  } else if (recordingActive === true || packetGt0) {
    recordingOk = true;
  } else if (recordingActive === false) {
    failureReasons.push(
      `recording is not active and packet_count is not > 0 (packet_count=${reprValue(packetCount)})`,
    );
  } else {
    failureReasons.push(
      `packet_count is not > 0 (packet_count=${reprValue(packetCount)}, recording_active=${reprValue(recordingActive)})`,
    );
  }
  criteria["recording_status_active_or_packets_gt0"] = recordingOk;

  // --- every expected kind still present after the timelapse ----------
  let presentKinds: string[] | null = null;
  let missingKinds: string[] | null = null;
  let kindsOk = false;
  const afterEvaluation = input.afterEvaluation;
  if (afterEvaluation === null || afterEvaluation === undefined) {
    failureReasons.push(
      "after-timelapse entity evaluation unavailable: expected kinds still present could not be verified",
    );
  } else if (typeof afterEvaluation === "boolean") {
    missingKinds = [];
    if (afterEvaluation) {
      kindsOk = true;
    } else {
      failureReasons.push("expected kinds missing after timelapse: after evaluation did not pass");
    }
  } else if (isPlainObject(afterEvaluation)) {
    const presentRaw = afterEvaluation["present_kinds"];
    if (Array.isArray(presentRaw)) {
      presentKinds = presentRaw.map((k) => normalizeKind(k)).filter((k) => k !== "");
    }
    const missingRaw = afterEvaluation["missing_kinds"];
    if (Array.isArray(missingRaw)) {
      missingKinds = missingRaw.map((k) => normalizeKind(k)).filter((k) => k !== "");
    } else if (presentKinds !== null && Array.isArray(afterEvaluation["expected_kinds"])) {
      const expectedNorm: string[] = [];
      for (const kind of afterEvaluation["expected_kinds"] as unknown[]) {
        const normalized = normalizeKind(kind);
        if (normalized && !expectedNorm.includes(normalized)) expectedNorm.push(normalized);
      }
      missingKinds = expectedNorm.filter((k) => !presentKinds?.includes(k));
    }
    if (missingKinds === null) {
      if (afterEvaluation["passed"] === true) {
        missingKinds = [];
        kindsOk = true;
      } else {
        failureReasons.push(
          "after-timelapse entity evaluation unavailable: no missing_kinds/present_kinds to verify expected kinds",
        );
      }
    } else if (missingKinds.length > 0) {
      failureReasons.push(`expected kinds missing after timelapse: ${missingKinds.join(", ")}`);
    } else if (afterEvaluation["passed"] === false) {
      failureReasons.push("expected kinds missing after timelapse: after evaluation did not pass");
    } else {
      kindsOk = true;
    }
  } else {
    failureReasons.push(
      `after-timelapse entity evaluation unavailable: unusable evaluation ${reprValue(afterEvaluation)}`,
    );
  }
  criteria["expected_kinds_present_after"] = kindsOk;

  // --- at least one filtered/staged entity moved -----------------------
  let movedCount: number | null = null;
  let effectiveThreshold = threshold;
  const movement = input.movement;
  if (isPlainObject(movement)) {
    if (movement["threshold"] !== null && movement["threshold"] !== undefined) {
      const movementThreshold = asFloat(movement["threshold"]);
      if (movementThreshold !== null) effectiveThreshold = movementThreshold;
      else effectiveThreshold = movement["threshold"] as number;
    }
    let rawMoved = movement["moved_count"];
    if ((rawMoved === null || rawMoved === undefined) && Array.isArray(movement["moved"])) {
      rawMoved = (movement["moved"] as unknown[]).length;
    }
    if (typeof rawMoved !== "boolean" && rawMoved !== null && rawMoved !== undefined && asFloat(rawMoved) !== null) {
      movedCount = Math.trunc(asFloat(rawMoved) as number);
    }
  } else if (typeof movement === "number") {
    movedCount = Math.trunc(movement);
  }
  let movedOk = false;
  if (movement === null || movement === undefined || movedCount === null) {
    failureReasons.push("filtered entity movement unavailable: moved_count could not be determined");
  } else if (movedCount > 0) {
    movedOk = true;
  } else {
    failureReasons.push(
      `no filtered/staged entity moved beyond threshold ${effectiveThreshold} (moved_count=0)`,
    );
  }
  criteria["filtered_entity_moved"] = movedOk;

  // --- .mcpr recovered and structurally valid --------------------------
  let mcprOk = false;
  if (pyTruthy(input.mcprError)) {
    failureReasons.push(`.mcpr not recovered or invalid: ${scrub(input.mcprError)}`);
  } else if (input.mcprValid === true) {
    mcprOk = true;
  } else if (input.mcprValid === false) {
    failureReasons.push(".mcpr not recovered or invalid");
  } else {
    failureReasons.push(".mcpr validity unavailable: recording was not recovered/validated");
  }
  criteria["mcpr_valid"] = mcprOk;

  const passed = failureReasons.length === 0 && Object.values(criteria).every(Boolean);
  return {
    passed,
    status: passed ? "PASS" : "FAIL",
    criteria,
    failure_reasons: failureReasons,
    recording_active: recordingActive ?? null,
    packet_count: packetCount ?? null,
    recording_status_available: Boolean(statusAvailable),
    after_present_kinds: presentKinds,
    after_missing_kinds: missingKinds,
    moved_count: movedCount,
    threshold: effectiveThreshold,
    mcpr_valid: mcprOk,
  };
}

/** Alias with the other natural name for the same strict-criteria check. */
export const evaluateTimelapsePass = evaluateTimelapseCriteria;

export function classifyScreenshotMetrics(
  meanBrightness?: unknown,
  stddev?: unknown,
  fileBytes?: unknown,
): string {
  /**
   * Classify screenshot metrics as ok / near_black / low_variance / ...
   *
   * Thresholds are deliberately evidence-grade, not a beauty contest: a
   * near-black mean (<10/255) or a flat frame (stddev <2.5) is suspicious.
   * Without pixel metrics, only a tiny file is suspicious.
   */
  const labels: string[] = [];
  const mean = meanBrightness === null || meanBrightness === undefined ? null : asFloat(meanBrightness);
  const spread = stddev === null || stddev === undefined ? null : asFloat(stddev);
  if (mean !== null && mean < NEAR_BLACK_MEAN) labels.push("near_black");
  if (spread !== null && spread < LOW_VARIANCE_STDDEV) labels.push("low_variance");
  if (labels.length > 0) return labels.join("_");
  if (mean !== null || spread !== null) return "ok";
  if (fileBytes !== null && fileBytes !== undefined) {
    const bytes = asFloat(fileBytes);
    if (bytes !== null && bytes < SMALL_SCREENSHOT_BYTES) return "suspicious_small_file";
  }
  return "unknown";
}

export function isSuspiciousScreenshot(metrics: unknown): boolean {
  /** True when a metrics dict (or classification string) looks wrong. */
  if (typeof metrics === "string") {
    return !["ok", "unknown", ""].includes(metrics);
  }
  if (!isPlainObject(metrics)) return false;
  const classification = metrics["classification"];
  if (pyTruthy(classification)) {
    return !["ok", "unknown"].includes(String(classification));
  }
  return !["ok", "unknown"].includes(
    classifyScreenshotMetrics(metrics["mean_brightness"], metrics["stddev"], metrics["bytes"]),
  );
}

/**
 * Minimal PNG grayscale mean/population-stddev decoder for screenshots.
 *
 * Handles the non-interlaced 8-bit PNGs Chromium screenshots produce
 * (color types 0/2/3/4/6). Anything else returns null so callers fall back
 * to the file-size heuristic, mirroring the old Pillow-unavailable path.
 */
export function decodePngMeanStddev(data: Uint8Array): { mean: number; stddev: number } | null {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (data.length < 8 || signature.some((byte, i) => data[i] !== byte)) return null;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let offset = 8;
  let sawIend = false;
  while (offset + 8 <= data.length) {
    const length =
      ((data[offset] as number) << 24) |
      ((data[offset + 1] as number) << 16) |
      ((data[offset + 2] as number) << 8) |
      (data[offset + 3] as number);
    const type = String.fromCharCode(
      data[offset + 4] as number,
      data[offset + 5] as number,
      data[offset + 6] as number,
      data[offset + 7] as number,
    );
    const chunkStart = offset + 8;
    if (length < 0 || chunkStart + length > data.length) return null;
    const chunk = data.subarray(chunkStart, chunkStart + length);
    if (type === "IHDR") {
      if (chunk.length < 13) return null;
      width = ((chunk[0] as number) << 24) | ((chunk[1] as number) << 16) | ((chunk[2] as number) << 8) | (chunk[3] as number);
      height = ((chunk[4] as number) << 24) | ((chunk[5] as number) << 16) | ((chunk[6] as number) << 8) | (chunk[7] as number);
      bitDepth = chunk[8] as number;
      colorType = chunk[9] as number;
      interlace = chunk[12] as number;
      if ((chunk[10] as number) !== 0 || (chunk[11] as number) !== 0) return null;
    } else if (type === "PLTE") {
      palette = chunk;
    } else if (type === "IDAT") {
      idatParts.push(chunk);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    offset = chunkStart + length + 4;
  }
  if (!sawIend && idatParts.length === 0) return null;
  if (width <= 0 || height <= 0 || width * height > 50_000_000) return null;
  if (bitDepth !== 8 || interlace !== 0) return null;
  const channelsByType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (channels === undefined) return null;
  if (colorType === 3 && palette === null) return null;

  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idatParts));
  } catch {
    return null;
  }
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return null;

  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  let sum = 0;
  let sumSquares = 0;
  let count = 0;
  let previous = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filterType = raw[rowStart] as number;
    if (filterType > 4) return null;
    const recon = new Uint8Array(stride);
    for (let i = 0; i < stride; i += 1) {
      const filtered = raw[rowStart + 1 + i] as number;
      const left = i >= channels ? (recon[i - channels] as number) : 0;
      const up = previous[i] as number;
      const upLeft = i >= channels ? (previous[i - channels] as number) : 0;
      let value: number;
      switch (filterType) {
        case 0:
          value = filtered;
          break;
        case 1:
          value = filtered + left;
          break;
        case 2:
          value = filtered + up;
          break;
        case 3:
          value = filtered + Math.floor((left + up) / 2);
          break;
        default:
          value = filtered + paeth(left, up, upLeft);
      }
      recon[i] = value & 0xff;
    }
    for (let x = 0; x < width; x += 1) {
      let luma: number;
      if (colorType === 0) {
        luma = recon[x] as number;
      } else if (colorType === 4) {
        luma = recon[x * 2] as number;
      } else if (colorType === 3) {
        const paletteIndex = (recon[x] as number) * 3;
        if (!palette || paletteIndex + 2 >= palette.length) return null;
        luma =
          ((palette[paletteIndex] as number) * 299 +
            (palette[paletteIndex + 1] as number) * 587 +
            (palette[paletteIndex + 2] as number) * 114) /
          1000;
      } else if (colorType === 2) {
        const i = x * 3;
        luma =
          ((recon[i] as number) * 299 + (recon[i + 1] as number) * 587 + (recon[i + 2] as number) * 114) / 1000;
      } else {
        const i = x * 4;
        luma =
          ((recon[i] as number) * 299 + (recon[i + 1] as number) * 587 + (recon[i + 2] as number) * 114) / 1000;
      }
      sum += luma;
      sumSquares += luma * luma;
      count += 1;
    }
    previous = recon;
  }
  if (count === 0) return null;
  const mean = sum / count;
  const variance = Math.max(0, sumSquares / count - mean * mean);
  return { mean, stddev: Math.sqrt(variance) };
}

export interface ScreenshotInfo {
  path: string;
  bytes: number;
  mean_brightness: number | null;
  stddev: number | null;
  image_analysis: string;
  classification?: string;
  suspicious?: boolean;
  error?: string;
}

export function analyzeScreenshot(pathIn: string): ScreenshotInfo {
  /**
   * Record size + (built-in PNG decoder permitting) mean/stddev for a
   * screenshot file. Without a decodable PNG the result is a file-size-only
   * heuristic with `image_analysis: unavailable`.
   */
  let size = 0;
  try {
    size = statSync(pathIn).size;
  } catch {
    size = 0;
  }
  const info: ScreenshotInfo = {
    path: pathIn,
    bytes: size,
    mean_brightness: null,
    stddev: null,
    image_analysis: "unavailable",
  };
  if (size <= 0) {
    info.classification = classifyScreenshotMetrics(undefined, undefined, size);
    info.suspicious = true;
    return info;
  }
  let decoded: { mean: number; stddev: number } | null = null;
  try {
    decoded = decodePngMeanStddev(readFileSync(pathIn));
  } catch {
    decoded = null;
  }
  if (decoded === null) {
    info.classification = classifyScreenshotMetrics(undefined, undefined, size);
    info.suspicious = isSuspiciousScreenshot(info);
    return info;
  }
  info.mean_brightness = roundTo(decoded.mean, 3);
  info.stddev = roundTo(decoded.stddev, 3);
  info.image_analysis = "png";
  info.classification = classifyScreenshotMetrics(decoded.mean, decoded.stddev, size);
  info.suspicious = isSuspiciousScreenshot(info);
  return info;
}

function fmtNum(value: unknown): string {
  const number = Number(value);
  if (Number.isInteger(number)) return String(Math.trunc(number));
  return number.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

function offsetXyz(raw: unknown): [number, number, number] {
  const values = Array.isArray(raw) ? raw : [];
  if (values.length === 2) return [Number(values[0]), 0.0, Number(values[1])];
  if (values.length >= 3) return [Number(values[0]), Number(values[1]), Number(values[2])];
  return [0.0, 0.0, 0.0];
}

function kindOf(spec: unknown): string {
  if (typeof spec === "string") return normalizeKind(spec);
  if (isPlainObject(spec)) {
    for (const key of ["kind", "type", "entity_type"]) {
      if (pyTruthy(spec[key])) return normalizeKind(spec[key]);
    }
  }
  return "";
}

function probeNbt(): string {
  /** NBT fragment tagging a summoned entity as probe-staged. */
  return `{PersistenceRequired:1b,Tags:["${PROBE_TAG}"]}`;
}

export function buildSummonCommands(summons: unknown, center: unknown[], direct = false): string[] {
  /**
   * Summon command lines for summon specs around center.
   *
   * Every summoned entity carries `PersistenceRequired:1b` plus the unique
   * probe tag (`Tags:["livecam_probe"]`) so cleanup can kill exactly the
   * staged entities wherever they have wandered.
   *
   * Default form places via motion_blocking (needs a loaded chunk):
   *
   *     execute positioned X 0 Z positioned over motion_blocking run
   *     summon minecraft:kind ~ ~ ~ {PersistenceRequired:1b,Tags:["livecam_probe"]}
   *
   * `direct=true` is the fallback with the configured Y:
   *
   *     summon minecraft:kind X Y Z {PersistenceRequired:1b,Tags:["livecam_probe"]}
   */
  const lines: string[] = [];
  const specs = Array.isArray(summons) ? summons : [];
  for (const spec of specs) {
    const kind = kindOf(spec);
    if (!kind) continue;
    const rawOffset = isPlainObject(spec) ? spec["offset"] : [0, 0, 0];
    const [dx, dy, dz] = offsetXyz(rawOffset);
    const x = Number(center[0]) + dx;
    const y = Number(center[1]) + dy;
    const z = Number(center[2]) + dz;
    if (direct) {
      lines.push(`summon minecraft:${kind} ${fmtNum(x)} ${fmtNum(y)} ${fmtNum(z)} ${probeNbt()}`);
    } else {
      lines.push(
        `execute positioned ${fmtNum(x)} 0 ${fmtNum(z)} positioned over motion_blocking run summon minecraft:${kind} ~ ~ ~ ${probeNbt()}`,
      );
    }
  }
  return lines;
}

export function buildTagKillCommand(): string {
  /** Single tag-only kill command for all probe-staged entities. */
  return `kill @e[tag=${PROBE_TAG}]`;
}

export function buildKillCommands(
  expectedKinds?: unknown,
  _center?: unknown,
  _radius?: unknown,
): string[] {
  /**
   * Tag-constrained kill commands, one per unique kind.
   *
   * `center`/`radius` are accepted only for backward compatibility and are
   * intentionally unused: cleanup must kill only entities carrying the
   * probe tag (never untagged natural entities near a scene center), and
   * must not miss staged entities that wandered outside any radius. With
   * no kinds, a single tag-only command is returned.
   */
  void _center;
  void _radius;
  const lines: string[] = [];
  const seen: string[] = [];
  if (Array.isArray(expectedKinds)) {
    for (const kind of expectedKinds) {
      const normalized = normalizeKind(kind);
      if (!normalized || seen.includes(normalized)) continue;
      seen.push(normalized);
      lines.push(`kill @e[type=minecraft:${normalized},tag=${PROBE_TAG}]`);
    }
  }
  if (lines.length === 0) lines.push(buildTagKillCommand());
  return lines;
}

export function yawPitchTowards(fromPos: unknown[], target: unknown[]): [number, number] {
  /** Minecraft [yaw, pitch] aiming fromPos at target (pitch + = down). */
  const dx = Number(target[0]) - Number(fromPos[0]);
  const dy = Number(target[1]) - Number(fromPos[1]);
  const dz = Number(target[2]) - Number(fromPos[2]);
  const yaw = (Math.atan2(-dx, dz) * 180) / Math.PI;
  const horizontal = Math.hypot(dx, dz);
  let pitch: number;
  if (horizontal === 0) {
    pitch = dy < 0 ? 90.0 : dy > 0 ? -90.0 : 0.0;
  } else {
    pitch = (-Math.atan2(dy, horizontal) * 180) / Math.PI;
  }
  pitch = Math.max(-90.0, Math.min(90.0, pitch));
  return [roundTo(yaw, 1), roundTo(pitch, 1)];
}

export function farVantageForCenter(
  center: unknown[],
  dx = 320,
  dz = 320,
  dy = 40,
): [number, number, number, number, number] {
  /** Body pose far from center, for the VM-54 view-center-only probe. */
  const far = [Number(center[0]) + dx, Number(center[1]) + dy, Number(center[2]) + dz];
  const [yaw, pitch] = yawPitchTowards(far, center);
  return [far[0] as number, far[1] as number, far[2] as number, yaw, pitch];
}

export interface Vm54Result {
  status: string;
  comparison: string | null;
  reason: string;
}

export function evaluateVm54(
  farEvaluation?: unknown,
  opts: { nearEvaluation?: unknown; farReady?: unknown; nearPassed?: unknown } = {},
): Vm54Result {
  /**
   * Judge the VM-54 far/near comparison from entity evaluations.
   *
   * `farReady` must be True before far tracking is interpreted at all:
   * when it is explicitly False the result is BLOCKED/inconclusive, never
   * a comparison. Labels are precise about the far result:
   *
   * * no expected kinds missing -> `entities_present_when_body_far`;
   * * near body did not pass (and far was not fully present) ->
   *   `entities_incomplete_when_body_near`;
   * * every expected kind missing far (`matched_count == 0`) and near
   *   passed -> `entities_absent_when_body_far_present_when_body_near`;
   * * only some kinds missing far and near passed ->
   *   `entities_partially_absent_when_body_far_present_when_body_near`.
   */
  if (opts.farReady === false) {
    return {
      status: "BLOCKED",
      comparison: "inconclusive_far_body_not_loaded",
      reason: "far readiness did not pass before far tracking; VM-54 inconclusive",
    };
  }
  if (!isPlainObject(farEvaluation) || Object.keys(farEvaluation).length === 0) {
    return {
      status: "BLOCKED",
      comparison: null,
      reason: "far mobs query returned no evaluation; VM-54 inconclusive",
    };
  }
  let nearPassed: unknown = opts.nearPassed;
  if (nearPassed === null || nearPassed === undefined) {
    if (typeof opts.nearEvaluation === "boolean") {
      nearPassed = opts.nearEvaluation;
    } else if (isPlainObject(opts.nearEvaluation)) {
      nearPassed = opts.nearEvaluation["passed"];
    } else {
      nearPassed = null;
    }
  }
  const farMissing: string[] = [];
  const rawMissing = farEvaluation["missing_kinds"];
  if (Array.isArray(rawMissing)) {
    for (const kind of rawMissing) {
      const normalized = normalizeKind(kind);
      if (normalized && !farMissing.includes(normalized)) farMissing.push(normalized);
    }
  }
  const farPresent: string[] = [];
  const rawPresent = farEvaluation["present_kinds"];
  if (Array.isArray(rawPresent)) {
    for (const kind of rawPresent) {
      const normalized = normalizeKind(kind);
      if (normalized && !farPresent.includes(normalized)) farPresent.push(normalized);
    }
  }
  // An evaluation with no present kinds recorded is not evidence of
  // presence; fall through to the near-completeness check below.
  let comparison: string | null =
    farMissing.length === 0 && farPresent.length > 0 ? "entities_present_when_body_far" : null;
  if (comparison === null) {
    if (nearPassed !== true) {
      comparison = "entities_incomplete_when_body_near";
    } else {
      let matchedCount = farEvaluation["matched_count"];
      if ((matchedCount === null || matchedCount === undefined) && Array.isArray(farEvaluation["matched"])) {
        matchedCount = (farEvaluation["matched"] as unknown[]).length;
      }
      const expected: string[] = [];
      const rawExpected = farEvaluation["expected_kinds"];
      if (Array.isArray(rawExpected)) {
        for (const kind of rawExpected) {
          const normalized = normalizeKind(kind);
          if (normalized && !expected.includes(normalized)) expected.push(normalized);
        }
      }
      const totalAbsent =
        matchedCount === 0 ||
        (farPresent.length === 0 && expected.length > 0 && expected.every((k) => farMissing.includes(k))) ||
        (farPresent.length === 0 && expected.length === 0);
      comparison = totalAbsent
        ? "entities_absent_when_body_far_present_when_body_near"
        : "entities_partially_absent_when_body_far_present_when_body_near";
    }
  }
  return {
    status: "DONE",
    comparison,
    reason: "far query completed; near comparison recorded after body-near query",
  };
}

export function sceneFailureReasons(
  sceneResult: unknown,
  opts: { expectedKinds?: unknown; designatedTimelapse?: boolean; skipRecording?: boolean } = {},
): string[] {
  /**
   * Exact failure reasons for a scene result dict (empty list == PASS).
   *
   * `staging_all_succeeded` is a pass criterion in its own right: entity
   * visibility can pass via natural entities even when a summon failed,
   * and that must not pass the scene.
   */
  const result: Record<string, unknown> = isPlainObject(sceneResult) ? sceneResult : {};
  const expectedSource =
    opts.expectedKinds !== null && opts.expectedKinds !== undefined
      ? opts.expectedKinds
      : (result["expected_kinds"] ?? []);
  const expected: string[] = [];
  if (Array.isArray(expectedSource)) {
    for (const kind of expectedSource) {
      const normalized = normalizeKind(kind);
      if (normalized && !expected.includes(normalized)) expected.push(normalized);
    }
  }
  const reasons: string[] = [];
  const loaded = isPlainObject(result["loaded"]) ? (result["loaded"] as Record<string, unknown>) : {};
  if (!pyTruthy(loaded["passed"])) {
    reasons.push("browser did not report loaded/no-pending state within timeout");
  }
  if (!pyTruthy(result["staging_all_succeeded"])) {
    reasons.push("staging_all_succeeded=False: staging did not fully succeed for all summoned entities");
  }
  if (!pyTruthy(result["entity_visibility_passed"])) {
    const entityMatch = isPlainObject(result["entity_match"])
      ? (result["entity_match"] as Record<string, unknown>)
      : {};
    const rawMissing = entityMatch["missing_kinds"];
    const missing = pyTruthy(rawMissing) && Array.isArray(rawMissing) ? rawMissing.map(String) : expected;
    reasons.push(`missing expected kinds in browser tracking: ${missing.join(", ")}`);
  }
  if (opts.designatedTimelapse && !opts.skipRecording) {
    const timelapse = isPlainObject(result["timelapse"]) ? (result["timelapse"] as Record<string, unknown>) : {};
    if (!pyTruthy(timelapse["passed"])) {
      reasons.push("timelapse/.mcpr probe failed");
    }
  }
  if (!opts.designatedTimelapse) {
    const scenePath = isPlainObject(result["path"]) ? (result["path"] as Record<string, unknown>) : {};
    if (!pyTruthy(scenePath["passed"])) {
      reasons.push("camera path probe failed");
    }
  }
  return reasons;
}

export async function runWithCleanup(
  body: () => Promise<unknown> | unknown,
  cleanup: () => Promise<unknown> | unknown,
  handlers: {
    onError?: (error: unknown) => void;
    onCleanupError?: (error: unknown) => void;
  } = {},
): Promise<void> {
  /**
   * Run `body()` then always attempt `cleanup()`.
   *
   * Ordinary exceptions from the body are handed to `onError` and ordinary
   * cleanup errors to `onCleanupError` (both recorded by the caller, neither
   * re-raised). Interrupts (`InterruptError`, the KeyboardInterrupt analog)
   * still run the cleanup and then propagate -- they are never swallowed.
   */
  let interrupt: unknown = null;
  let hasInterrupt = false;
  try {
    await body();
  } catch (error) {
    const isInterrupt =
      error instanceof InterruptError ||
      (error instanceof Error && error.name === "AbortError");
    if (isInterrupt) {
      interrupt = error;
      hasInterrupt = true;
    } else if (handlers.onError) {
      handlers.onError(error);
    }
  } finally {
    try {
      await cleanup();
    } catch (error) {
      if (handlers.onCleanupError) handlers.onCleanupError(error);
    }
  }
  if (hasInterrupt) throw interrupt;
}

export interface SummonSpec {
  kind?: unknown;
  type?: unknown;
  entity_type?: unknown;
  offset?: unknown;
  [key: string]: unknown;
}

export interface Scene {
  id: string;
  label?: string;
  center: number[];
  vantage: number[];
  expected_kinds: string[];
  summons: Array<string | SummonSpec>;
  path: number[][];
  path_duration_ms?: number;
  chunk_area_radius?: number;
  probe_timelapse?: boolean;
  timelapse?: { tick_rate?: number; duration_ms?: number };
  [key: string]: unknown;
}

export interface SceneConfig {
  seed?: unknown;
  version?: unknown;
  description?: string;
  scenes: Scene[];
  [key: string]: unknown;
}

export function validateSceneConfig(data: unknown): SceneConfig {
  /** Validate a scene fixture; throw Error with a plain message. */
  if (!isPlainObject(data) || !Array.isArray(data["scenes"]) || (data["scenes"] as unknown[]).length === 0) {
    throw new Error("scene config must be an object with a non-empty 'scenes' list");
  }
  const seenIds = new Set<string>();
  for (const rawScene of data["scenes"] as unknown[]) {
    if (!isPlainObject(rawScene)) throw new Error("each scene must be an object");
    const scene = rawScene as unknown as Scene;
    const sceneId = scene["id"];
    if (!sceneId || typeof sceneId !== "string") throw new Error("each scene needs a string 'id'");
    if (seenIds.has(sceneId)) throw new Error(`duplicate scene id ${reprValue(sceneId)}`);
    seenIds.add(sceneId);
    const center = scene["center"];
    if (!(Array.isArray(center) && center.length === 3 && center.every(isNumber))) {
      throw new Error(`scene ${reprValue(sceneId)}: 'center' must be [x, y, z] numbers`);
    }
    const vantage = scene["vantage"];
    if (!(Array.isArray(vantage) && vantage.length === 5 && vantage.every(isNumber))) {
      throw new Error(`scene ${reprValue(sceneId)}: 'vantage' must be [x, y, z, yaw, pitch]`);
    }
    if (!(-90 <= Number(vantage[4]) && Number(vantage[4]) <= 90)) {
      throw new Error(`scene ${reprValue(sceneId)}: vantage pitch must be within -90..90`);
    }
    const expected = scene["expected_kinds"];
    if (!(Array.isArray(expected) && expected.length > 0 && expected.every((k) => kindOf(k) !== ""))) {
      throw new Error(`scene ${reprValue(sceneId)}: 'expected_kinds' must be a non-empty list`);
    }
    const summons = scene["summons"];
    if (!Array.isArray(summons) || summons.length === 0) {
      throw new Error(`scene ${reprValue(sceneId)}: 'summons' must be a non-empty list`);
    }
    for (const spec of summons as unknown[]) {
      if (!kindOf(spec)) throw new Error(`scene ${reprValue(sceneId)}: a summon spec has no kind`);
      const offset = isPlainObject(spec) ? spec["offset"] : undefined;
      if (!(Array.isArray(offset) && (offset.length === 2 || offset.length === 3) && offset.every(isNumber))) {
        throw new Error(`scene ${reprValue(sceneId)}: a summon 'offset' must be [dx, dy, dz] numbers`);
      }
    }
    const scenePath = scene["path"];
    if (!(Array.isArray(scenePath) && scenePath.length >= 2)) {
      throw new Error(`scene ${reprValue(sceneId)}: 'path' needs at least two points`);
    }
    for (const point of scenePath as unknown[]) {
      if (!(Array.isArray(point) && point.length === 5 && point.every(isNumber))) {
        throw new Error(`scene ${reprValue(sceneId)}: each path point must be [x, y, z, yaw, pitch]`);
      }
      if (!(-90 <= Number(point[4]) && Number(point[4]) <= 90)) {
        throw new Error(`scene ${reprValue(sceneId)}: path pitch must be within -90..90`);
      }
    }
  }
  return data as unknown as SceneConfig;
}

export async function loadSceneConfig(pathIn: string): Promise<SceneConfig> {
  /** Load and validate a scene fixture JSON file. */
  let text: string;
  try {
    text = await readFile(pathIn, "utf-8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      throw new HarnessError(`scene config does not exist: ${pathIn}`);
    }
    throw new HarnessError(`could not load scene config ${pathIn}: ${scrub(error)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text) as unknown;
  } catch (error) {
    throw new HarnessError(`could not load scene config ${pathIn}: ${scrub(error)}`);
  }
  try {
    return validateSceneConfig(data);
  } catch (error) {
    throw new HarnessError(`invalid scene config ${pathIn}: ${scrub(error)}`);
  }
}

export function resolveSceneConfigPath(pathIn: string): string {
  /** Resolve --scene-config, falling back to the sibling fixture. */
  const candidate = pathIn;
  if (existsSync(candidate)) return candidate;
  const sibling = path.join(TOOLS_DIR, path.basename(candidate));
  if (existsSync(sibling)) return sibling;
  const repoRelative = path.join(TOOLS_DIR, "..", candidate);
  if (existsSync(repoRelative)) return repoRelative;
  return candidate;
}

export function extractAdminOutput(payload: unknown): string[] {
  /** Normalize a server-admin answer to a list of output lines. */
  if (payload === null || payload === undefined) return [];
  if (typeof payload === "string") {
    const parsed = tryParseJson(payload, null);
    if (parsed !== null && parsed !== undefined && parsed !== payload) {
      return extractAdminOutput(parsed);
    }
    return payload.split(/\r?\n/).filter((line) => line.trim() !== "");
  }
  if (Array.isArray(payload)) {
    const lines: string[] = [];
    for (const item of payload) lines.push(...extractAdminOutput(item));
    return lines;
  }
  if (isPlainObject(payload)) {
    for (const key of ["output", "outputs", "lines", "result", "results", "message", "messages", "text", "value"]) {
      if (key in payload) return extractAdminOutput(payload[key]);
    }
    if (pyTruthy(payload["error"])) return [String(payload["error"])];
  }
  return [];
}

export function adminOutputIndicatesFailure(text: unknown): boolean {
  const lowered = String(text).toLowerCase();
  return ADMIN_FAILURE_MARKERS.some((marker) => lowered.includes(marker));
}

export function summarizePrometheusLines(payload: unknown, limit = 60): string[] {
  /** Keep metric lines likely to describe TPS/players/chunks/entities. */
  let text: string;
  if (payload instanceof Uint8Array) {
    text = new TextDecoder().decode(payload);
  } else if (Array.isArray(payload)) {
    text = payload.map(String).join("\n");
  } else {
    text = pyTruthy(payload) ? String(payload) : "";
  }
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = scrub(raw).trim();
    if (!line || line.startsWith("#")) continue;
    const lowered = line.toLowerCase();
    if (["tps", "player", "chunk", "entit", "tick", "server"].some((token) => lowered.includes(token))) {
      lines.push(line.slice(0, 300));
      if (lines.length >= limit) break;
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Server admin API (SERVER_DIR/.horizon/api.json; token never printed)
// ---------------------------------------------------------------------------

export interface ServerApiConfig {
  address: string;
  token: string;
}

export async function loadServerApiConfig(pathIn: string): Promise<ServerApiConfig> {
  /** Load {address, token} from api.json and remember the token. */
  let text: string;
  try {
    text = await readFile(pathIn, "utf-8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      throw new HarnessError(`server api file does not exist: ${pathIn}`);
    }
    throw new HarnessError(`could not load server api file ${pathIn}: ${scrub(error)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text) as unknown;
  } catch (error) {
    throw new HarnessError(`could not load server api file ${pathIn}: ${scrub(error)}`);
  }
  if (!isPlainObject(data)) {
    throw new HarnessError(`server api file ${pathIn} is not a JSON object`);
  }
  const address = data["address"] || data["base_url"] || data["url"] || "";
  const token = data["token"] || "";
  if (!address || !token) {
    throw new HarnessError(`server api file ${pathIn} must contain 'address' and 'token' fields`);
  }
  rememberSecret(token);
  return { address: String(address), token: String(token) };
}

export function serverApiBase(address: unknown): string {
  /** Turn an api.json address (with or without scheme) into a base URL. */
  let text: string;
  if (isPlainObject(address)) {
    const host = address["host"] || address["address"] || "127.0.0.1";
    const port = address["port"];
    text = pyTruthy(port) ? `${String(host)}:${String(port)}` : String(host);
  } else {
    text = String(address).trim();
  }
  if (/^\d+$/.test(text)) return `http://127.0.0.1:${text}`;
  if (text.startsWith("http://") || text.startsWith("https://")) {
    return text.replace(/\/$/, "");
  }
  return `http://${text.replace(/\/$/, "")}`;
}

async function httpText(
  base: string,
  token: string,
  method: string,
  reqPath: string,
  body?: unknown,
  timeout = 20,
): Promise<[number, string]> {
  const headers: Record<string, string> = { Accept: "application/json, text/plain" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let data: string | undefined;
  if (body !== undefined && body !== null) {
    data = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
  }
  try {
    const response = await fetch(base.replace(/\/$/, "") + reqPath, {
      method,
      headers,
      body: data,
      signal: AbortSignal.timeout(timeout * 1000),
    });
    return [response.status, await response.text()];
  } catch (error) {
    const reason =
      (error as { cause?: { message?: string } }).cause?.message ?? (error as Error).message ?? error;
    throw new HarnessError(`server api request ${method} ${reqPath} failed: ${scrub(reason)}`);
  }
}

export interface AdminCommandResult {
  line: string;
  http_status: number | null;
  success: boolean;
  output_lines: string[];
  output_text: string;
  error?: string;
}

export async function serverAdminCommand(
  apiCfg: ServerApiConfig,
  line: string,
  timeout = 20,
): Promise<AdminCommandResult> {
  /** POST one command line to /api/v1/command; never raises for refusals. */
  const base = serverApiBase(apiCfg.address);
  let code: number;
  let text: string;
  try {
    [code, text] = await httpText(base, apiCfg.token, "POST", "/api/v1/command", { line }, timeout);
  } catch (error) {
    return {
      line,
      http_status: null,
      success: false,
      output_lines: [],
      output_text: "",
      error: scrub(error),
    };
  }
  const payload = tryParseJson(text, text);
  const outputLines = extractAdminOutput(payload).map((item) => scrub(item));
  const outputText = outputLines.join("\n");
  return {
    line,
    http_status: code,
    success: code === 200 && !adminOutputIndicatesFailure(outputText),
    output_lines: outputLines.slice(0, 20),
    output_text: scrub(outputText).slice(0, 2000),
  };
}

export async function collectServerMetrics(apiCfg: ServerApiConfig): Promise<Record<string, unknown>> {
  /** Best-effort GET /api/v1/metrics/prometheus summary (never raises). */
  const base = serverApiBase(apiCfg.address);
  let code: number;
  let text: string;
  try {
    [code, text] = await httpText(base, apiCfg.token, "GET", "/api/v1/metrics/prometheus", undefined, 15);
  } catch (error) {
    return { available: false, error: scrub(error) };
  }
  if (code !== 200) {
    return { available: false, http_status: code, error: `metrics endpoint HTTP ${code}` };
  }
  return { available: true, http_status: code, lines: summarizePrometheusLines(text) };
}

// ---------------------------------------------------------------------------
// Mod / browser helpers (thin wrappers over validate_browser_recording)
// ---------------------------------------------------------------------------

type AnyRecord = Record<string, any>;

async function modCallChecked(
  modBase: string,
  token: string,
  method: string,
  reqPath: string,
  body?: unknown,
  label?: string,
  timeout = 20,
): Promise<unknown> {
  const [code, payload] = await modRequest(modBase, token, method, reqPath, body, timeout);
  if (code !== 200) {
    throw new HarnessError(
      `${label ?? `${method} ${reqPath}`} returned HTTP ${code}: ${scrub(String(payload).slice(0, 500))}`,
    );
  }
  return payload;
}

async function modCallSoft(
  modBase: string,
  token: string,
  method: string,
  reqPath: string,
  body?: unknown,
  timeout = 20,
): Promise<[number | null, unknown, string | null]> {
  /** ([code, payload, errorStr]) -- errors are returned, not raised. */
  let code: number;
  let payload: unknown;
  try {
    [code, payload] = await modRequest(modBase, token, method, reqPath, body, timeout);
  } catch (error) {
    return [null, null, scrub(error)];
  }
  if (code !== 200) {
    return [code, payload, `HTTP ${code}: ${scrub(String(payload).slice(0, 300))}`];
  }
  return [code, payload, null];
}

function tryJsonValue(value: unknown): unknown {
  return typeof value === "string" ? tryJson(value, null) : value;
}

export function statusSnapshot(payload: unknown, name: string): AnyRecord {
  const parsed = tryJsonValue(payload);
  if (!isPlainObject(parsed)) {
    return { parseable: false };
  }
  const position = positionFrom(parsed, name);
  const listener = parsed["listener"];
  let listenerEnabled: unknown;
  if (isPlainObject(listener) && "enabled" in listener) {
    listenerEnabled = listener["enabled"];
  } else if ("listener_enabled" in parsed) {
    listenerEnabled = parsed["listener_enabled"];
  } else {
    listenerEnabled = deepGet(parsed, "listener.enabled", "enabled");
  }
  return {
    parseable: true,
    ok: parsed["ok"] ?? null,
    tick: parsed["tick"] ?? null,
    server_active: parsed["server_active"] ?? null,
    current_tick_rate: parsed["current_tick_rate"] ?? null,
    listener_enabled: listenerEnabled ?? null,
    active_path: parsed["active_path"] ?? null,
    position,
  };
}

export interface Vm00HealthResult {
  passed: boolean;
  tick_advanced: boolean;
  criteria: Record<string, boolean>;
  failure_reasons: string[];
  first?: AnyRecord;
  second?: AnyRecord;
}

export function evaluateVm00Health(firstSnapshot: unknown, secondSnapshot: unknown): Vm00HealthResult {
  /**
   * Judge VM-00 from two status snapshots (see statusSnapshot).
   *
   * The tick advancing is necessary but not sufficient: the second
   * snapshot must also report `current_tick_rate == 20` (an accelerated
   * server at e.g. 80 tps fails), `ok` true, `server_active` true and
   * `listener_enabled` true.
   */
  const snap1: Record<string, unknown> = isPlainObject(firstSnapshot) ? firstSnapshot : {};
  const snap2: Record<string, unknown> = isPlainObject(secondSnapshot) ? secondSnapshot : {};
  const tick1 = snap1["tick"];
  const tick2 = snap2["tick"];
  const advanced =
    typeof tick1 === "number" &&
    typeof tick2 === "number" &&
    tick2 > tick1;
  const tickRate = snap2["current_tick_rate"];
  const tickRateFloat = asFloat(tickRate);
  const tickRateOk = typeof tickRate !== "boolean" && tickRateFloat !== null && tickRateFloat === 20.0;
  const okTrue = snap2["ok"] === true;
  const serverActiveTrue = snap2["server_active"] === true;
  const listenerEnabledTrue = snap2["listener_enabled"] === true;
  const criteria: Record<string, boolean> = {
    tick_advanced: advanced,
    current_tick_rate_is_20: tickRateOk,
    ok_is_true: okTrue,
    server_active_is_true: serverActiveTrue,
    listener_enabled_is_true: listenerEnabledTrue,
  };
  const failureReasons: string[] = [];
  if (!advanced) failureReasons.push(`tick did not advance (tick=${reprValue(tick1)} -> ${reprValue(tick2)})`);
  if (!tickRateOk) {
    failureReasons.push(`current_tick_rate is not 20 (current_tick_rate=${reprValue(tickRate)})`);
  }
  if (!okTrue) failureReasons.push(`ok is not true (ok=${reprValue(snap2["ok"])})`);
  if (!serverActiveTrue) {
    failureReasons.push(`server_active is not true (server_active=${reprValue(snap2["server_active"])})`);
  }
  if (!listenerEnabledTrue) {
    failureReasons.push(`listener_enabled is not true (listener_enabled=${reprValue(snap2["listener_enabled"])})`);
  }
  const passed = failureReasons.length === 0 && Object.values(criteria).every(Boolean);
  return {
    passed,
    tick_advanced: advanced,
    criteria,
    failure_reasons: failureReasons,
  };
}

export interface ProbeVm00Deps {
  modRequest?: ModRequestFn;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

export async function probeVm00Health(
  modBase: string,
  token: string,
  name: string,
  deps: ProbeVm00Deps = {},
): Promise<Vm00HealthResult> {
  /** Two /v1/status reads a few seconds apart; see evaluateVm00Health. */
  const requestFn = deps.modRequest ?? modRequest;
  const wait = deps.sleep ?? ((ms: number) => sleep(ms, deps.signal));
  const [code1, first] = await requestFn(modBase, token, "GET", "/v1/status");
  if (code1 !== 200) {
    throw new HarnessError(
      `VM-00 health: GET /v1/status returned HTTP ${code1}: ${scrub(String(first).slice(0, 300))}`,
    );
  }
  await wait(2000);
  const [code2, second] = await requestFn(modBase, token, "GET", "/v1/status");
  if (code2 !== 200) {
    throw new HarnessError(`VM-00 health: second GET /v1/status returned HTTP ${code2}`);
  }
  const snap1 = statusSnapshot(first, name);
  const snap2 = statusSnapshot(second, name);
  const verdict = evaluateVm00Health(snap1, snap2);
  verdict.first = snap1;
  verdict.second = snap2;
  return verdict;
}

async function queryMobs(controlClient: ControlClientLike, signal?: AbortSignal): Promise<unknown> {
  const answer = await controlClient.control("mobs 100000", 30, signal);
  if (answerIsError(answer)) {
    throw new HarnessError(`browser 'mobs 100000' failed: ${scrub(String(answer).slice(0, 500))}`);
  }
  return answer;
}

export interface MobsPollInfo {
  attempts: number;
  errors: string[];
}

async function pollMobs(
  controlClient: ControlClientLike,
  scene: Scene,
  attempts = 5,
  interval = 2,
  signal?: AbortSignal,
): Promise<[unknown, EntityVisibility | null, MobsPollInfo]> {
  let payload: unknown = null;
  let evaluation: EntityVisibility | null = null;
  const errors: string[] = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      payload = await queryMobs(controlClient, signal);
      evaluation = evaluateEntityVisibility(payload, scene.expected_kinds ?? [], scene.center, ENTITY_MATCH_RADIUS);
      if (evaluation.passed) break;
    } catch (error) {
      if (error instanceof InterruptError) throw error;
      errors.push(scrub(error));
    }
    if (attempt < attempts) await sleep(interval * 1000, signal);
  }
  return [payload, evaluation, { attempts, errors }];
}

export interface WaitBrowserReadyOptions {
  minConsecutiveReady?: number;
  minElapsedS?: number;
  pollIntervalS?: number;
  signal?: AbortSignal;
}

export async function waitBrowserReady(
  controlClient: ControlClientLike,
  name: string,
  timeout: number,
  opts: WaitBrowserReadyOptions = {},
): Promise<[boolean, AnyRecord]> {
  /**
   * Wait until the browser status is ready -- conservatively.
   *
   * After a teleport, `server.loaded` can remain true and
   * `pending_chunks` can stay 0 before the server has begun streaming the
   * new area, so a single ready answer may be stale. Ready therefore
   * requires at least `minConsecutiveReady` consecutive ready answers
   * (default 2) *and* at least `minElapsedS` seconds elapsed since the
   * wait began (default 4s), still bounded by `timeout`. Every poll is
   * recorded in the observation, including whether pending_chunks was ever
   * observed nonzero (recorded as evidence only, never required: some
   * connections may already have their data).
   */
  let requiredConsecutive = READY_MIN_CONSECUTIVE_POLLS;
  {
    const raw = opts.minConsecutiveReady ?? READY_MIN_CONSECUTIVE_POLLS;
    const asNumber = Number(raw);
    requiredConsecutive = Number.isFinite(asNumber) ? Math.max(1, Math.trunc(asNumber)) : 1;
  }
  let requiredElapsed = READY_MIN_ELAPSED_S;
  {
    const raw = opts.minElapsedS ?? READY_MIN_ELAPSED_S;
    const asNumber = Number(raw);
    requiredElapsed = Number.isNaN(asNumber) ? 0 : Math.max(0, asNumber);
  }
  let pollInterval = 1.0;
  {
    const raw = opts.pollIntervalS ?? 1.0;
    const asNumber = Number(raw);
    pollInterval = Number.isNaN(asNumber) ? 1.0 : asNumber;
  }
  const signal = opts.signal;

  const startedMs = Date.now();
  const deadline = startedMs + timeout * 1000;
  let polls = 0;
  let consecutiveReady = 0;
  let last: AnyRecord = { loaded: null, terrain_loading: null, pending_chunks: null };
  let lastError: string | null = null;
  let ready = false;
  let pendingChunksSeenNonzero = false;
  const observations: AnyRecord[] = [];

  const sleepBeforeNextPoll = async (): Promise<void> => {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return;
    if (pollInterval > 0) {
      await sleep(Math.min(pollInterval * 1000, remainingMs), signal);
    } else {
      await sleep(Math.min(50, remainingMs), signal);
    }
  };

  while (Date.now() < deadline) {
    polls += 1;
    let status: unknown;
    try {
      const remainingS = Math.max(1.0, (deadline - Date.now()) / 1000);
      status = await controlClient.control("status", Math.min(15, remainingS), signal);
    } catch (error) {
      if (error instanceof InterruptError) throw error;
      lastError = scrub(error);
      consecutiveReady = 0;
      observations.push({
        poll: polls,
        elapsed_s: roundTo((Date.now() - startedMs) / 1000, 3),
        ready: false,
        consecutive_ready: 0,
        loaded: last["loaded"] ?? null,
        terrain_loading: last["terrain_loading"] ?? null,
        pending_chunks: last["pending_chunks"] ?? null,
        error: lastError,
      });
      await sleepBeforeNextPoll();
      continue;
    }
    const parsed = tryJsonValue(status);
    last = {
      loaded: deepGet(parsed, "server.loaded", "loaded"),
      terrain_loading: deepGet(parsed, "terrain_loading", "terrainLoading"),
      pending_chunks: deepGet(parsed, "pending_chunks", "pendingChunks"),
    };
    if (pendingChunksIsNonzero(last["pending_chunks"])) {
      pendingChunksSeenNonzero = true;
    }
    const isReady = statusIsReady(status, name);
    consecutiveReady = isReady ? consecutiveReady + 1 : 0;
    const elapsedNowS = (Date.now() - startedMs) / 1000;
    observations.push({
      poll: polls,
      elapsed_s: roundTo(elapsedNowS, 3),
      ready: isReady,
      consecutive_ready: consecutiveReady,
      loaded: last["loaded"] ?? null,
      terrain_loading: last["terrain_loading"] ?? null,
      pending_chunks: last["pending_chunks"] ?? null,
    });
    if (isReady && consecutiveReady >= requiredConsecutive && elapsedNowS >= requiredElapsed) {
      ready = true;
      break;
    }
    await sleepBeforeNextPoll();
  }
  const observation: AnyRecord = {
    ready,
    polls,
    elapsed_s: roundTo((Date.now() - startedMs) / 1000, 3),
    last_loaded: last["loaded"] ?? null,
    last_terrain_loading: last["terrain_loading"] ?? null,
    last_pending_chunks: last["pending_chunks"] ?? null,
    timeout_s: timeout,
    required_consecutive_ready: requiredConsecutive,
    min_consecutive_ready: requiredConsecutive,
    consecutive_ready: consecutiveReady,
    min_elapsed_s: requiredElapsed,
    pending_chunks_seen_nonzero: pendingChunksSeenNonzero,
    pending_chunks_ever_nonzero: pendingChunksSeenNonzero,
    observations,
  };
  if (lastError) observation["last_error"] = lastError;
  return [ready, observation];
}

async function stageEntities(
  apiCfg: ServerApiConfig,
  scene: Scene,
  stagingLog: AnyRecord[],
): Promise<boolean> {
  /** Stage every summon spec; motion_blocking first, direct-Y fallback. */
  let allOk = true;
  for (const spec of scene.summons ?? []) {
    const kind = kindOf(spec);
    let succeeded = false;
    for (const direct of [false, true]) {
      const command = buildSummonCommands([spec], scene.center, direct)[0] as string;
      const result = await serverAdminCommand(apiCfg, command);
      const entry: AnyRecord = {
        kind,
        offset: isPlainObject(spec) ? spec["offset"] : null,
        mode: direct ? "direct_y" : "execute_motion_blocking",
        command,
        http_status: result.http_status,
        success: Boolean(result.success),
        output_lines: result.output_lines,
      };
      if (result.error) entry["error"] = result.error;
      stagingLog.push(entry);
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
// CLI / main flow
// ---------------------------------------------------------------------------

export interface CinematicArgs {
  server: string;
  serverApi: string;
  webRoot: string;
  resources: string;
  outDir: string;
  modBase: string;
  modToken: string;
  name: string;
  sceneConfig: string;
  joinTimeout: number;
  keepStagedEntities: boolean;
  skipRecording: boolean;
  chromePath?: string;
}

export const CINEMATIC_USAGE = `usage: bun run tools/cinematic_probe.ts --server HOST:PORT --server-api PATH --web-root DIR --resources PATH --out-dir DIR [--mod-base URL] [--mod-token TOKEN] [--name NAME] [--scene-config PATH] [--join-timeout SECONDS] [--chrome-path PATH] [--keep-staged-entities] [--skip-recording]`;

const CINEMATIC_OPTIONS = new Set([
  "server",
  "server-api",
  "web-root",
  "resources",
  "out-dir",
  "mod-base",
  "mod-token",
  "name",
  "scene-config",
  "join-timeout",
  "chrome-path",
  "keep-staged-entities",
  "skip-recording",
]);

export function parseCinematicArgs(argv: string[]): CinematicArgs {
  const parsed = parseArgv(argv, ["keep-staged-entities", "skip-recording"]);
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unrecognized arguments: ${parsed.positionals.join(" ")}`);
  }
  for (const name of parsed.options.keys()) {
    if (!CINEMATIC_OPTIONS.has(name)) throw new UsageError(`unrecognized arguments: --${name}`);
  }
  return {
    server: requiredString(parsed, "server"),
    serverApi: requiredString(parsed, "server-api"),
    webRoot: requiredString(parsed, "web-root"),
    resources: requiredString(parsed, "resources"),
    outDir: requiredString(parsed, "out-dir"),
    modBase: optString(parsed, "mod-base") ?? "http://127.0.0.1:8765",
    modToken: optString(parsed, "mod-token") ?? process.env["LIVECAM_TOKEN"] ?? "",
    name: optString(parsed, "name") ?? "CameraBot",
    sceneConfig: optString(parsed, "scene-config") ?? "tools/cinematic_scenes_seed1234.json",
    joinTimeout: optFloat(parsed, "join-timeout", { defaultValue: 240 }) as number,
    keepStagedEntities: optBool(parsed, "keep-staged-entities"),
    skipRecording: optBool(parsed, "skip-recording"),
    chromePath: resolveChromePath(optString(parsed, "chrome-path")),
  };
}

async function runProbe(args: CinematicArgs, summary: AnyRecord, outDir: string, signal?: AbortSignal): Promise<void> {
  if (!args.server.includes(":")) {
    throw new HarnessError(`--server must be HOST:PORT, got ${reprValue(args.server)}`);
  }
  // The browser/relay stack is exercised below; fail early and clearly when
  // the global WebSocket needed for the operator channel is unavailable.
  rememberSecret(args.modToken);
  if (!args.modToken) {
    throw new HarnessError("no mod token: pass --mod-token or set LIVECAM_TOKEN");
  }

  const apiCfg = await loadServerApiConfig(args.serverApi);
  const scenePath = resolveSceneConfigPath(args.sceneConfig);
  const sceneData = await loadSceneConfig(scenePath);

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

  const scenes = sceneData.scenes;
  summary["seed"] = sceneData.seed ?? null;
  summary["scene_config"] = scenePath;
  summary["scene_ids"] = scenes.map((scene) => scene.id);
  summary["mod_base"] = args.modBase;
  summary["name"] = args.name;
  summary["skip_recording"] = Boolean(args.skipRecording);
  summary["keep_staged_entities"] = Boolean(args.keepStagedEntities);
  summary["server_api_loaded"] = true;

  // Metrics before (best effort), deterministic world state, VM-00 health.
  summary["metrics_before"] = await collectServerMetrics(apiCfg);

  const worldSetup: AnyRecord[] = [];
  for (const line of ["time set day", "weather clear 1000"]) {
    const result = await serverAdminCommand(apiCfg, line);
    const entry: AnyRecord = {
      line,
      http_status: result.http_status,
      success: Boolean(result.success),
      output_lines: result.output_lines,
    };
    if (result.error) entry["error"] = result.error;
    worldSetup.push(entry);
    if (!result.success) {
      summary["world_setup"] = worldSetup;
      throw new HarnessError(
        `server admin setup command ${reprValue(line)} failed (HTTP ${result.http_status}): ${scrub(result.output_text || result.error || "").slice(0, 400)}`,
      );
    }
  }
  summary["world_setup"] = worldSetup;

  const health = await probeVm00Health(args.modBase, args.modToken, args.name, { signal });
  summary["health_probe"] = health;
  if (!health.passed) {
    const second = (health.second ?? {}) as AnyRecord;
    throw new HarnessError(
      `VM-00 health probe failed (tick_advanced=${reprValue(health.tick_advanced)}, ok=${reprValue(second["ok"])}, server_active=${reprValue(second["server_active"])}, current_tick_rate=${reprValue(second["current_tick_rate"])}, listener_enabled=${reprValue(second["listener_enabled"])})`,
    );
  }

  const cameraToken = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  rememberSecret(cameraToken);

  let serve: StaticWebServer | null = null;
  let relay: ManagedProcess | null = null;
  let browser: Browser | null = null;
  let controlClient: ControlClient | null = null;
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
    const gameArgs = `--server ${args.server} --name ${args.name} --render-distance 4 --width 640 --height 360`;
    const pageQuery = new URLSearchParams({
      autoplay: "1",
      camera: "1",
      relay: relayWs,
      args: gameArgs,
      control: browserControlWs,
    });
    const pageUrl = `${serveBase}/?${pageQuery.toString()}`;

    const pageMessages: string[] = [];
    browser = await launchChromium({ chromePath: args.chromePath, headless: !process.env["DISPLAY"] });
    const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
    page.on("console", (msg) => pageMessages.push(`console: ${msg.text()}`));
    page.on("pageerror", (err) => pageMessages.push(`pageerror: ${String(err)}`));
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

    const [ready, joinObservation] = await waitBrowserReady(control, args.name, args.joinTimeout, { signal });
    summary["join"] = joinObservation;
    if (!ready) {
      let hint = "";
      if (pageMessages.length > 0) {
        hint = `\nlast browser messages:\n${pageMessages.slice(-20).map((m) => scrub(m)).join("\n")}`;
      }
      throw new HarnessError(
        `browser player ${reprValue(args.name)} did not reach ready state within ${args.joinTimeout}s${hint}`,
      );
    }

    // -- per-scene nested helpers (closure over page/control/api) --
    const softMod = async (
      method: string,
      reqPath: string,
      body: unknown,
      errorSink: string[],
      label: string,
    ): Promise<unknown> => {
      const [, payload, error] = await modCallSoft(args.modBase, args.modToken, method, reqPath, body);
      if (error) errorSink.push(`${label}: ${error}`);
      return payload;
    };

    const clearSceneState = async (sink: string[]): Promise<void> => {
      await softMod("POST", "/v1/timelapse/stop", { player: args.name }, sink, "pre-clear timelapse/stop");
      await softMod("POST", "/v1/camera/stop", { player: args.name }, sink, "pre-clear camera/stop");
      await softMod(
        "POST",
        "/v1/camera/chunk-area",
        { player: args.name, off: true },
        sink,
        "pre-clear chunk-area off",
      );
      await softMod(
        "POST",
        "/v1/camera/view-center",
        { player: args.name, off: true },
        sink,
        "pre-clear view-center off",
      );
      await softMod("POST", "/v1/tick-rate", { rate: 20 }, sink, "pre-clear tick-rate 20");
    };

    const placeBodyAt = async (pose: number[], center: number[], radius: number): Promise<void> => {
      await modCallChecked(
        args.modBase,
        args.modToken,
        "POST",
        "/v1/camera/teleport",
        {
          player: args.name,
          x: pose[0],
          y: pose[1],
          z: pose[2],
          yaw: pose[3],
          pitch: pose[4],
        },
        "camera/teleport",
      );
      await modCallChecked(
        args.modBase,
        args.modToken,
        "POST",
        "/v1/camera/view-center",
        { player: args.name, x: center[0], z: center[2] },
        "camera/view-center",
      );
      await modCallChecked(
        args.modBase,
        args.modToken,
        "POST",
        "/v1/camera/chunk-area",
        { player: args.name, x: center[0], z: center[2], radius, ticking: true },
        "camera/chunk-area",
      );
    };

    const runTimelapseProbe = async (scene: Scene, sceneResult: AnyRecord): Promise<AnyRecord> => {
      const timelapseCfg = isPlainObject(scene["timelapse"]) ? scene["timelapse"] : {};
      const tickRate = Math.trunc(Number(timelapseCfg["tick_rate"] ?? 80));
      const durationMs = Math.trunc(Number(timelapseCfg["duration_ms"] ?? 5000));
      const info: AnyRecord = {
        status: "FAIL",
        passed: false,
        tick_rate: tickRate,
        duration_ms: durationMs,
        points: scene.path ?? [],
        failure_reasons: [],
      };
      let recordingStarted = false;
      let recordingStopped = false;
      let timelapseAttempted = false;
      // Criterion inputs, kept in scope so the error path can still record
      // an exact per-criterion verdict.
      let recordStatusAvailable = false;
      let recordStatusError: string | null = null;
      let afterEvaluation: EntityVisibility | null = null;
      let movement: MovementForSceneResult | null = null;
      let mcprValid = false;
      let mcprError: string | null = null;
      try {
        const [beforePayload, beforeEvaluation, beforePoll] = await pollMobs(control, scene, 1, 0, signal);
        if (beforePayload === null || beforePayload === undefined) {
          throw new HarnessError(`mobs query before timelapse failed: ${beforePoll.errors.join("; ")}`);
        }
        const beforeEntries = extractMobEntries(beforePayload);
        info["before_count"] = beforeEntries.length;
        info["before_evaluation"] = beforeEvaluation;
        info["before_present_kinds"] = beforeEvaluation?.present_kinds ?? [];

        const startAnswer = await control.control("studio record start cinematicprobe", 30, signal);
        if (answerIsError(startAnswer)) {
          throw new HarnessError(`studio record start failed: ${scrub(String(startAnswer).slice(0, 500))}`);
        }
        recordingStarted = true;

        timelapseAttempted = true;
        const [code, body] = await modRequest(args.modBase, args.modToken, "POST", "/v1/timelapse/start", {
          player: args.name,
          tick_rate: tickRate,
          duration_ms: durationMs,
          points: scene.path ?? [],
        });
        if (code !== 200) {
          throw new HarnessError(
            `POST /v1/timelapse/start returned HTTP ${code}: ${scrub(String(body).slice(0, 500))}`,
          );
        }
        if (!(isPlainObject(body) && body["recording_note"])) {
          throw new HarnessError(`timelapse/start response has no recording_note: ${scrub(String(body).slice(0, 500))}`);
        }
        info["recording_note_present"] = true;

        const wallSeconds = (durationMs / 1000.0) * (20.0 / tickRate);
        await sleep(Math.max(2.0, wallSeconds + 2.0) * 1000, signal);

        try {
          const recordStatus = await control.control("studio record status", 30, signal);
          recordStatusAvailable = true;
          info["packet_count"] = extractPacketCount(recordStatus);
          info["recording_active"] = recordingIsActive(recordStatus);
        } catch (error) {
          if (error instanceof InterruptError) throw error;
          recordStatusError = scrub(error);
          info["record_status_error"] = recordStatusError;
        }

        const [afterPayload, afterEval, afterPoll] = await pollMobs(control, scene, 1, 0, signal);
        afterEvaluation = afterEval;
        if (afterPayload === null || afterPayload === undefined) {
          throw new HarnessError(`mobs query after timelapse failed: ${afterPoll.errors.join("; ")}`);
        }
        const afterEntries = extractMobEntries(afterPayload);
        info["after_count"] = afterEntries.length;
        info["after_evaluation"] = afterEvaluation;
        info["after_present_kinds"] = afterEvaluation?.present_kinds ?? [];
        info["after_missing_kinds"] = afterEvaluation?.missing_kinds ?? [];
        // Filtered/staged scene entities only: unrelated client-tracked
        // entities must not count as movement.
        movement = movementForScene(
          beforePayload,
          afterPayload,
          scene.expected_kinds ?? [],
          scene.center,
          ENTITY_MATCH_RADIUS,
          MOVEMENT_THRESHOLD,
        );
        info["movement"] = movement;
        info["moved_count"] = movement.moved_count;

        const stopAnswer = await control.control("studio record stop", 60, signal);
        if (answerIsError(stopAnswer)) {
          throw new HarnessError(`studio record stop failed: ${scrub(String(stopAnswer).slice(0, 500))}`);
        }
        recordingStopped = true;
        const recordingPath = extractRecordingPath(stopAnswer);
        if (!recordingPath) {
          throw new HarnessError(
            `studio record stop returned no .mcpr path: ${scrub(String(stopAnswer).slice(0, 500))}`,
          );
        }
        try {
          const data = await readOpfsFile(page, normalizeOpfsRecordingPath(recordingPath));
          const mcprPath = path.join(outDir, `${scene.id}.mcpr`);
          await writeFile(mcprPath, data);
          info["mcpr_path"] = mcprPath;
          info["mcpr_bytes"] = data.length;
          await validateMcpr(data);
          mcprValid = true;
        } catch (error) {
          if (error instanceof InterruptError) throw error;
          mcprValid = false;
          mcprError = scrub(error);
          info["mcpr_error"] = mcprError;
        }

        // PASS requires every criterion, not just .mcpr validity: recording
        // status, expected kinds still present after, filtered movement,
        // valid .mcpr.
        const criteriaResult = evaluateTimelapseCriteria({
          recordingActive: info["recording_active"],
          packetCount: info["packet_count"],
          statusAvailable: recordStatusAvailable,
          statusError: recordStatusError,
          afterEvaluation,
          movement,
          mcprValid,
          mcprError,
          threshold: MOVEMENT_THRESHOLD,
        });
        info["criteria"] = criteriaResult.criteria;
        info["failure_reasons"] = criteriaResult.failure_reasons;
        info["passed"] = criteriaResult.passed;
        info["status"] = criteriaResult.status;
        if (!criteriaResult.passed) {
          for (const reason of criteriaResult.failure_reasons) {
            (sceneResult["errors"] as string[]).push(`timelapse probe: ${reason}`);
          }
        }
        return info;
      } catch (error) {
        if (error instanceof InterruptError) throw error;
        info["error"] = scrub(error);
        info["passed"] = false;
        info["status"] = "FAIL";
        if (!pyTruthy(info["failure_reasons"])) {
          try {
            const criteriaResult = evaluateTimelapseCriteria({
              recordingActive: info["recording_active"],
              packetCount: info["packet_count"],
              statusAvailable: recordStatusAvailable,
              statusError: recordStatusError,
              afterEvaluation,
              movement,
              mcprValid,
              mcprError,
              threshold: MOVEMENT_THRESHOLD,
            });
            info["criteria"] = criteriaResult.criteria;
            info["failure_reasons"] =
              criteriaResult.failure_reasons.length > 0 ? criteriaResult.failure_reasons : [info["error"]];
          } catch {
            info["failure_reasons"] = [info["error"]];
          }
        }
        (sceneResult["errors"] as string[]).push(`timelapse probe: ${info["error"]}`);
        return info;
      } finally {
        if (recordingStarted && !recordingStopped) {
          try {
            const cleanupAnswer = await control.control("studio record stop", 30, signal);
            info["recording_stop_cleanup"] = `attempted: ${scrub(String(cleanupAnswer).slice(0, 200))}`;
          } catch (error) {
            if (!(error instanceof InterruptError)) {
              info["recording_stop_cleanup_error"] = scrub(error);
            }
          }
        }
        if (timelapseAttempted) {
          const [code, , error] = await modCallSoft(args.modBase, args.modToken, "POST", "/v1/timelapse/stop", {
            player: args.name,
          });
          info["timelapse_stop_http_status"] = code;
          if (error) {
            info["timelapse_stop_error"] = error;
            const [, , rateError] = await modCallSoft(args.modBase, args.modToken, "POST", "/v1/tick-rate", {
              rate: 20,
            });
            if (rateError) info["tick_rate_reset_error"] = rateError;
          }
          const [, statusPayload] = await modCallSoft(args.modBase, args.modToken, "GET", "/v1/status");
          if (isPlainObject(statusPayload)) {
            info["tick_rate_after_stop"] = statusPayload["current_tick_rate"] ?? null;
            info["active_path_after_stop"] = statusPayload["active_path"] ?? null;
          }
        }
      }
    };

    const runCameraPathProbe = async (scene: Scene, sceneResult: AnyRecord): Promise<AnyRecord> => {
      const durationMs = Math.trunc(Number(scene.path_duration_ms ?? 4000));
      const points = scene.path ?? [];
      const info: AnyRecord = {
        status: "FAIL",
        passed: false,
        mode: "camera_path",
        duration_ms: durationMs,
        points,
        tolerance: PATH_END_TOLERANCE,
      };
      try {
        const [code, body] = await modRequest(args.modBase, args.modToken, "POST", "/v1/camera/path", {
          player: args.name,
          duration_ms: durationMs,
          points,
        });
        if (code !== 200) {
          throw new HarnessError(
            `POST /v1/camera/path returned HTTP ${code}: ${scrub(String(body).slice(0, 500))}`,
          );
        }
        await sleep(durationMs + 1000, signal);
        const deadline = Date.now() + 15000;
        let snapshot: AnyRecord = {};
        let position: number[] | null = null;
        while (Date.now() < deadline) {
          const [, statusPayload] = await modCallSoft(args.modBase, args.modToken, "GET", "/v1/status");
          snapshot = isPlainObject(statusPayload) ? statusSnapshot(statusPayload, args.name) : {};
          position = (snapshot["position"] as number[] | null) ?? null;
          if ((snapshot["active_path"] ?? null) === null && position !== null) break;
          await sleep(1000, signal);
        }
        info["end_snapshot"] = snapshot;
        if (position === null) {
          throw new HarnessError("could not determine body position after camera/path");
        }
        const lastPoint = points[points.length - 1] as number[];
        const expected = [Number(lastPoint[0]), Number(lastPoint[1]), Number(lastPoint[2])];
        const dist = Math.sqrt(expected.reduce((sum, value, i) => sum + ((position as number[])[i] as number - value) ** 2, 0));
        info["end_position"] = position;
        info["expected_end"] = expected;
        info["distance_to_end"] = roundTo(dist, 3);
        info["passed"] = dist <= PATH_END_TOLERANCE && (snapshot["active_path"] ?? null) === null;
        info["status"] = info["passed"] ? "PASS" : "FAIL";
        if (!info["passed"]) {
          const sink: string[] = [];
          await softMod("POST", "/v1/camera/stop", { player: args.name }, sink, "camera/stop after path");
          if (sink.length > 0) info["stop_errors"] = sink;
        }
        return info;
      } catch (error) {
        if (error instanceof InterruptError) throw error;
        info["error"] = scrub(error);
        (sceneResult["errors"] as string[]).push(`camera path probe: ${info["error"]}`);
        const sink: string[] = [];
        await softMod("POST", "/v1/camera/stop", { player: args.name }, sink, "camera/stop after path error");
        if (sink.length > 0) info["stop_errors"] = sink;
        return info;
      }
    };

    const cleanupScene = async (scene: Scene, sceneResult: AnyRecord): Promise<AnyRecord> => {
      const cleanup: AnyRecord = { keep_staged_entities: Boolean(args.keepStagedEntities) };
      const errors: string[] = [];
      if (!args.keepStagedEntities) {
        const attempts: AnyRecord[] = [];
        for (const command of buildKillCommands(scene.expected_kinds ?? [])) {
          const result = await serverAdminCommand(apiCfg, command);
          const attempt: AnyRecord = {
            command,
            http_status: result.http_status,
            success: Boolean(result.success),
            output_lines: result.output_lines,
          };
          if (result.error) attempt["error"] = result.error;
          attempts.push(attempt);
          if (!attempt["success"]) {
            const detail = result.output_text || result.error || "";
            errors.push(`kill cleanup ${reprValue(command)} HTTP ${result.http_status}: ${scrub(detail).slice(0, 200)}`);
          }
        }
        cleanup["kill_attempts"] = attempts;
      } else {
        cleanup["kill_attempts"] = [];
        cleanup["kill_skipped"] = "--keep-staged-entities";
      }
      const sink: string[] = [];
      await softMod("POST", "/v1/camera/chunk-area", { player: args.name, off: true }, sink, "cleanup chunk-area off");
      await softMod("POST", "/v1/camera/view-center", { player: args.name, off: true }, sink, "cleanup view-center off");
      errors.push(...sink);
      const [, statusPayload, statusError] = await modCallSoft(args.modBase, args.modToken, "GET", "/v1/status");
      const snapshot = isPlainObject(statusPayload) ? statusSnapshot(statusPayload, args.name) : {};
      cleanup["final_status"] = snapshot;
      if (statusError) {
        errors.push(`cleanup final status: ${statusError}`);
      } else if (snapshot["current_tick_rate"] !== null && snapshot["current_tick_rate"] !== undefined && snapshot["current_tick_rate"] !== 20) {
        const [code, , error] = await modCallSoft(args.modBase, args.modToken, "POST", "/v1/timelapse/stop", {
          player: args.name,
        });
        cleanup["extra_timelapse_stop_http_status"] = code;
        if (error) errors.push(`cleanup timelapse/stop: ${error}`);
      }
      sceneResult["cleanup"] = cleanup;
      sceneResult["cleanup_errors"] = errors;
      return cleanup;
    };

    const probeScene = async (scene: Scene, index: number): Promise<AnyRecord> => {
      const expected: string[] = [];
      for (const kind of scene.expected_kinds ?? []) {
        const normalized = normalizeKind(kind);
        if (normalized && !expected.includes(normalized)) expected.push(normalized);
      }
      const designatedTimelapse = Boolean(scene["probe_timelapse"]) || scene.id === "village_plains";
      const sceneResult: AnyRecord = {
        id: scene.id,
        label: scene.label ?? scene.id,
        center: scene.center,
        vantage: scene.vantage,
        expected_kinds: expected,
        designated_timelapse: designatedTimelapse,
        staging: [],
        staging_all_succeeded: false,
        loaded: { passed: false },
        entity_match: {},
        entity_visibility_passed: false,
        screenshot: {},
        timelapse: {},
        path: {},
        cleanup: {},
        cleanup_errors: [],
        pre_clear_errors: [],
        errors: [],
        verdict: "FAIL",
        passed: false,
      };
      (summary["scenes"] as AnyRecord[]).push(sceneResult);
      const startedMs = Date.now();
      const radius = Math.trunc(Number(scene.chunk_area_radius ?? 2));
      let staged = false;

      const sceneBody = async (): Promise<void> => {
        await clearSceneState(sceneResult["pre_clear_errors"] as string[]);

        // VM-54 attempt on the first scene only: stage while the body is far
        // away (view-center + ticking area only), query tracked mobs, then
        // compare after body-near.
        if (index === 0) {
          const farPose = farVantageForCenter(scene.center);
          const vm54: AnyRecord = {
            status: "BLOCKED",
            reason: "not attempted",
            far_body_pose: farPose,
            far_entity_match: {},
            near_present_kinds: [],
            comparison: null,
          };
          sceneResult["vm54"] = vm54;
          try {
            await placeBodyAt(farPose, scene.center, radius);
            const [farReady, farObservation] = await waitBrowserReady(control, args.name, 30, { signal });
            vm54["far_loaded"] = { passed: farReady, observation: farObservation };
            await sleep(SCENE_SETTLE_SECONDS * 1000, signal);
            const farStagingOk = await stageEntities(apiCfg, scene, sceneResult["staging"] as AnyRecord[]);
            vm54["staging_all_succeeded"] = farStagingOk;
            if (farStagingOk) {
              staged = true;
              await sleep(2000, signal);
              const [, farEvaluation, farPoll] = await pollMobs(control, scene, 3, 2, signal);
              vm54["far_poll"] = farPoll;
              if (farEvaluation !== null) {
                vm54["far_entity_match"] = farEvaluation;
                if (farReady) {
                  vm54["status"] = "DONE";
                  vm54["reason"] = "far query completed; near comparison recorded after body-near query";
                } else {
                  // Far tracking is only interpretable once the far area
                  // actually loaded; a timed-out readiness wait makes VM-54
                  // inconclusive.
                  vm54["status"] = "BLOCKED";
                  vm54["comparison"] = "inconclusive_far_body_not_loaded";
                  vm54["reason"] =
                    "far readiness did not pass before far tracking; VM-54 inconclusive";
                }
              } else {
                vm54["reason"] = "entities staged far but far mobs query returned no evaluation";
              }
            } else {
              vm54["reason"] = "staging failed while body was far; falling back to body-near staging";
            }
          } catch (error) {
            if (error instanceof InterruptError) throw error;
            vm54["status"] = "BLOCKED";
            vm54["reason"] = scrub(error);
            staged = false;
          }
        }

        await placeBodyAt(scene.vantage, scene.center, radius);
        const [loadedOk, loadedObservation] = await waitBrowserReady(control, args.name, SCENE_LOADED_TIMEOUT, {
          signal,
        });
        sceneResult["loaded"] = { passed: loadedOk, observation: loadedObservation };
        await sleep(SCENE_SETTLE_SECONDS * 1000, signal);

        if (!staged) {
          sceneResult["staging_all_succeeded"] = await stageEntities(
            apiCfg,
            scene,
            sceneResult["staging"] as AnyRecord[],
          );
          await sleep(2000, signal);
        } else {
          sceneResult["staging_all_succeeded"] = Boolean(
            isPlainObject(sceneResult["vm54"]) && (sceneResult["vm54"] as AnyRecord)["staging_all_succeeded"],
          );
        }

        const [, evaluation, pollInfo] = await pollMobs(control, scene, 5, 2, signal);
        sceneResult["mobs_poll"] = pollInfo;
        if (evaluation !== null) {
          sceneResult["entity_match"] = evaluation;
          sceneResult["entity_visibility_passed"] = Boolean(evaluation.passed);
        } else {
          sceneResult["entity_match"] = { passed: false, missing_kinds: expected };
        }

        if (index === 0 && isPlainObject(sceneResult["vm54"])) {
          const vm54 = sceneResult["vm54"] as AnyRecord;
          const nearPresent = (sceneResult["entity_match"] as AnyRecord)?.["present_kinds"] ?? [];
          vm54["near_present_kinds"] = nearPresent;
          if (vm54["status"] === "DONE") {
            const farLoaded = isPlainObject(vm54["far_loaded"]) ? (vm54["far_loaded"] as AnyRecord) : {};
            const verdict = evaluateVm54(vm54["far_entity_match"] ?? {}, {
              nearEvaluation: sceneResult["entity_match"],
              farReady: Boolean(farLoaded["passed"]),
              nearPassed: Boolean(sceneResult["entity_visibility_passed"]),
            });
            vm54["status"] = verdict.status;
            vm54["comparison"] = verdict.comparison;
            if (verdict.reason) vm54["reason"] = verdict.reason;
          }
        }

        const screenshotPath = path.join(outDir, `${scene.id}.png`);
        try {
          await page.screenshot({ path: screenshotPath });
          sceneResult["screenshot"] = analyzeScreenshot(screenshotPath);
        } catch (error) {
          if (error instanceof InterruptError) throw error;
          sceneResult["screenshot"] = {
            path: screenshotPath,
            bytes: 0,
            error: scrub(error),
            image_analysis: "unavailable",
            classification: "capture_failed",
            suspicious: true,
          };
        }

        if (designatedTimelapse) {
          if (args.skipRecording) {
            sceneResult["timelapse"] = {
              status: "SKIPPED",
              passed: true,
              reason: "--skip-recording",
            };
          } else {
            sceneResult["timelapse"] = await runTimelapseProbe(scene, sceneResult);
          }
        } else {
          sceneResult["path"] = await runCameraPathProbe(scene, sceneResult);
        }
      };

      // Cleanup runs even on interrupts after staging (via runWithCleanup),
      // so persistent summoned entities are never left behind just because
      // the operator interrupted the probe. The interrupt still propagates.
      await runWithCleanup(sceneBody, () => cleanupScene(scene, sceneResult), {
        onError: (error) => (sceneResult["errors"] as string[]).push(scrub(error)),
        onCleanupError: (error) => (sceneResult["cleanup_errors"] as string[]).push(scrub(error)),
      });

      const reasons = sceneFailureReasons(sceneResult, {
        expectedKinds: expected,
        designatedTimelapse,
        skipRecording: Boolean(args.skipRecording),
      });
      // A suspicious screenshot alone is evidence, not a failure.
      sceneResult["failure_reasons"] = reasons;
      sceneResult["passed"] = reasons.length === 0;
      sceneResult["verdict"] = reasons.length === 0 ? "PASS" : "FAIL";
      sceneResult["duration_s"] = roundTo((Date.now() - startedMs) / 1000, 1);
      return sceneResult;
    };

    for (let index = 0; index < scenes.length; index += 1) {
      await probeScene(scenes[index] as Scene, index);
    }

    // Final reset state + metrics after, before the browser closes.
    const finalSink: string[] = [];
    await softMod("POST", "/v1/camera/chunk-area", { player: args.name, off: true }, finalSink, "final chunk-area off");
    await softMod("POST", "/v1/camera/view-center", { player: args.name, off: true }, finalSink, "final view-center off");
    const [, statusPayload] = await modCallSoft(args.modBase, args.modToken, "GET", "/v1/status");
    let finalSnapshot: AnyRecord = isPlainObject(statusPayload) ? statusSnapshot(statusPayload, args.name) : {};
    if (finalSnapshot["current_tick_rate"] !== null && finalSnapshot["current_tick_rate"] !== undefined && finalSnapshot["current_tick_rate"] !== 20) {
      await softMod("POST", "/v1/timelapse/stop", { player: args.name }, finalSink, "final timelapse/stop");
      const [, retryPayload] = await modCallSoft(args.modBase, args.modToken, "GET", "/v1/status");
      finalSnapshot = isPlainObject(retryPayload) ? statusSnapshot(retryPayload, args.name) : {};
    }
    summary["cleanup"] = {
      errors: finalSink,
      final_status: finalSnapshot,
      tick_rate: finalSnapshot["current_tick_rate"] ?? null,
      active_path: finalSnapshot["active_path"] ?? null,
    };
    summary["metrics_after"] = await collectServerMetrics(apiCfg);
  } finally {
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

  const allPassed =
    scenes.length > 0 &&
    (summary["scenes"] as AnyRecord[]).every((s) => pyTruthy(s["passed"])) &&
    Boolean(health.passed);
  summary["overall"] = allPassed ? "PASS" : "FAIL";
  summary["exit_code"] = allPassed ? 0 : 1;
}

export async function run(args: CinematicArgs, signal?: AbortSignal): Promise<AnyRecord> {
  const outDir = args.outDir;
  const summary: AnyRecord = {
    generated_at: new Date().toISOString(),
    out_dir: outDir,
    summary_path: path.join(outDir, "summary.json"),
    scenes: [],
    errors: [],
    overall: "FAIL",
    exit_code: 1,
  };
  rememberSecret(args.modToken);
  try {
    await mkdir(outDir, { recursive: true });
  } catch (error) {
    throw new HarnessError(`could not create out-dir ${outDir}: ${scrub(error)}`);
  }
  try {
    await runProbe(args, summary, outDir, signal);
  } catch (error) {
    if (error instanceof InterruptError) {
      // The finally below still writes summary.json; the interrupt then
      // propagates to main(), mirroring KeyboardInterrupt handling.
      throw error;
    }
    if (error instanceof HarnessError) {
      (summary["errors"] as string[]).push(scrub(error));
    } else {
      (summary["errors"] as string[]).push(`${(error as Error).name}: ${scrub(error)}`);
    }
    if (summary["overall"] !== "PASS") {
      summary["overall"] = "CORE_FAILED";
      summary["exit_code"] = 1;
    }
  } finally {
    summary["finished_at"] = new Date().toISOString();
    if (summary["exit_code"] === null || summary["exit_code"] === undefined) {
      summary["exit_code"] = summary["overall"] === "PASS" ? 0 : 1;
    }
    try {
      await writeFile(path.join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf-8");
    } catch (error) {
      console.error(`error: could not write summary.json: ${scrub(error)}`);
    }
  }
  return summary;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let args: CinematicArgs;
  try {
    const parsed = parseArgv(argv, ["keep-staged-entities", "skip-recording"]);
    if (parsed.help) {
      console.log(CINEMATIC_USAGE);
      return 0;
    }
    args = parseCinematicArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${scrub(error)}\n${CINEMATIC_USAGE}`);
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
    const result = await run(args, controller.signal);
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
