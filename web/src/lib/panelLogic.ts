/**
 * Pure helpers for the livecam scouting cockpit (ported from the former
 * vanilla `src/control_panel_logic.js`). No DOM / Vue imports here, so Bun
 * tests exercise exactly the logic the browser app runs.
 *
 * Security invariant: the bearer token lives ONLY in the page's token
 * input / in-memory fetch headers for this session. Nothing here ever
 * writes the token to localStorage, cookies, or the scout export.
 * localStorage is used only for non-secret bookmarks, keyframes, and
 * the external viewer URL, under the keys exported below.
 */

export const BOOKMARKS_KEY = "livecam.bookmarks.v1";
export const KEYFRAMES_KEY = "livecam.keyframes.v1";
export const VIEWER_URL_KEY = "livecam.viewerUrl.v1";
export const MAX_PATH_POINTS = 1024;
export const MAX_DURATION_MS = 86400000;
export const MAX_TICK_RATE = 10000;
export const MAX_COORD_XZ = 100000000;
export const MAX_COORD_Y = 100000;
export const VIEWER_OPEN_FEATURES = "noopener,noreferrer";
export const FEEDBACK_SUMMARY_MAX_LENGTH = 160;

export interface PoseInput {
  x?: unknown;
  y?: unknown;
  z?: unknown;
  yaw?: unknown;
  pitch?: unknown;
  name?: unknown;
}

export interface ValidatedPose {
  x: number;
  y: number;
  z: number;
  yaw: number | undefined;
  pitch: number | undefined;
}

export interface Bookmark {
  name: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

export interface Keyframe {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  name?: string;
}

export interface PlayerSnapshot {
  name?: unknown;
  position?: unknown;
  rotation?: unknown;
  spectator?: unknown;
  game_mode?: unknown;
  [key: string]: unknown;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ScoutExport {
  kind: "livecam-scouting-data";
  version: 1;
  exported_at: string;
  note: string;
  player?: string;
  duration_ms: number | null;
  viewer_url?: string;
  bookmarks: Bookmark[];
  keyframes: Keyframe[];
  points: [number, number, number, number, number][];
}

export interface ScoutExportImport {
  bookmarks: Bookmark[];
  keyframes: Keyframe[];
  durationMs: string | undefined;
  player: string | undefined;
  viewerUrl: string | undefined;
}

function fail(message: string): never {
  throw new Error(message);
}

/* ---------------- pure validation / body building ---------------- */

export function isBlank(raw: unknown): boolean {
  return raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "");
}

export function toFiniteNumber(raw: unknown, label: string): number {
  if (isBlank(raw)) fail(label + " is required: enter a number (blank is not zero)");
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n)) fail(label + " must be a finite number");
  return n;
}

export function parseCoordinate(raw: unknown, label: string, limit: number): number {
  const n = toFiniteNumber(raw, label);
  if (Math.abs(n) > limit) fail(label + " out of range (max " + limit + ")");
  return n;
}

export function parseOptionalNumber(raw: unknown, label: string): number | undefined {
  if (isBlank(raw)) return undefined;
  return toFiniteNumber(raw, label);
}

export function parsePitch(raw: unknown): number | undefined {
  const n = parseOptionalNumber(raw, "pitch");
  if (n !== undefined && (n < -90 || n > 90)) fail("pitch must be within -90..=90");
  return n;
}

export function parseYaw(raw: unknown): number | undefined {
  const n = parseOptionalNumber(raw, "yaw");
  if (n !== undefined && Math.abs(n) > 1e9) fail("yaw out of range");
  return n;
}

export function parseIntegerInRange(
  raw: unknown,
  label: string,
  min: number,
  max: number,
): number {
  const n = toFiniteNumber(raw, label);
  if (!Number.isInteger(n)) fail(label + " must be an integer");
  if (n < min || n > max) fail(label + " must be within " + min + "..=" + max);
  return n;
}

export function parseDurationMs(raw: unknown): number {
  return parseIntegerInRange(raw, "duration_ms", 1, MAX_DURATION_MS);
}

export function parseTickRate(raw: unknown): number {
  return parseIntegerInRange(raw, "tick rate", 1, MAX_TICK_RATE);
}

export function parseChunkRadius(raw: unknown): number {
  return parseIntegerInRange(raw, "radius", 0, 32);
}

export function parseRefreshIntervalSeconds(raw: unknown): number {
  if (isBlank(raw)) return 2;
  return parseIntegerInRange(raw, "auto-refresh interval (seconds)", 1, 60);
}

/* Validate a pose from raw input values (strings from form fields or
 * numbers). yaw/pitch stay undefined when blank so teleport callers
 * can omit them (server keeps the current rotation component). */
export function validatePose(input: PoseInput | null | undefined): ValidatedPose {
  if (!input || typeof input !== "object") fail("pose must be an object with x, y, z");
  return {
    x: parseCoordinate(input.x, "x", MAX_COORD_XZ),
    y: parseCoordinate(input.y, "y", MAX_COORD_Y),
    z: parseCoordinate(input.z, "z", MAX_COORD_XZ),
    yaw: parseYaw(input.yaw),
    pitch: parsePitch(input.pitch),
  };
}

function withPlayer<T extends Record<string, unknown>>(body: T, player: unknown): T {
  const name = isBlank(player) ? "" : String(player).trim();
  if (name) (body as Record<string, unknown>).player = name;
  return body;
}

export type TeleportBody = {
  player?: string;
  x: number;
  y: number;
  z: number;
  yaw?: number;
  pitch?: number;
};

export function buildTeleportBody(pose: PoseInput, player: unknown): TeleportBody {
  const p = validatePose(pose);
  const body: TeleportBody = withPlayer(
    {} as TeleportBody,
    player,
  ) as TeleportBody;
  body.x = p.x;
  body.y = p.y;
  body.z = p.z;
  if (p.yaw !== undefined) body.yaw = p.yaw;
  if (p.pitch !== undefined) body.pitch = p.pitch;
  return body;
}

export function buildTimelapseStartBody(
  pose: PoseInput,
  tickRate: unknown,
  player: unknown,
): TeleportBody & { tick_rate: number } {
  const body = buildTeleportBody(pose, player) as TeleportBody & { tick_rate: number };
  body.tick_rate = parseTickRate(tickRate);
  return body;
}

/* A path point needs concrete numbers; blank yaw/pitch default to 0. */
export function poseToPathPoint(pose: PoseInput): [number, number, number, number, number] {
  const p = validatePose(pose);
  return [p.x, p.y, p.z, p.yaw === undefined ? 0 : p.yaw, p.pitch === undefined ? 0 : p.pitch];
}

export function validateKeyframe(keyframe: unknown): Keyframe {
  let source: PoseInput;
  if (Array.isArray(keyframe)) {
    if (keyframe.length !== 5) fail("keyframe point must have exactly 5 numbers [x,y,z,yaw,pitch]");
    source = { x: keyframe[0], y: keyframe[1], z: keyframe[2], yaw: keyframe[3], pitch: keyframe[4] };
  } else if (keyframe && typeof keyframe === "object") {
    source = keyframe as PoseInput;
  } else {
    fail("keyframe must be an object or [x,y,z,yaw,pitch] array");
  }
  const point = poseToPathPoint(source);
  const out: Keyframe = { x: point[0], y: point[1], z: point[2], yaw: point[3], pitch: point[4] };
  if (typeof source.name === "string" && source.name.trim()) out.name = source.name.trim();
  return out;
}

export type PathBody = {
  player?: string;
  duration_ms: number;
  points: [number, number, number, number, number][];
};

export function buildPathBody(
  keyframes: unknown[],
  durationMs: unknown,
  player?: unknown,
): PathBody {
  if (!Array.isArray(keyframes)) fail("keyframes must be an array");
  if (keyframes.length < 2) fail("path needs at least 2 keyframes");
  if (keyframes.length > MAX_PATH_POINTS) fail("path exceeds maximum of " + MAX_PATH_POINTS + " points");
  const body: PathBody = withPlayer({} as PathBody, player) as PathBody;
  body.duration_ms = parseDurationMs(durationMs);
  body.points = keyframes.map((kf) => {
    const v = validateKeyframe(kf);
    return [v.x, v.y, v.z, v.yaw, v.pitch] as [number, number, number, number, number];
  });
  return body;
}

/* Server player snapshot -> pose, or null when no usable position. */
export function playerPose(player: unknown): ValidatedPose & { yaw: number; pitch: number } | null {
  if (!player || typeof player !== "object") return null;
  const snapshot = player as PlayerSnapshot;
  if (!Array.isArray(snapshot.position) || snapshot.position.length !== 3) return null;
  const rotation: unknown[] =
    Array.isArray(snapshot.rotation) && snapshot.rotation.length === 2 ? snapshot.rotation : [0, 0];
  try {
    const p = validatePose({
      x: snapshot.position[0],
      y: snapshot.position[1],
      z: snapshot.position[2],
      yaw: rotation[0],
      pitch: rotation[1],
    });
    return {
      x: p.x,
      y: p.y,
      z: p.z,
      yaw: p.yaw === undefined ? 0 : p.yaw,
      pitch: p.pitch === undefined ? 0 : p.pitch,
    };
  } catch {
    return null;
  }
}

export function normalizeBookmark(input: unknown): Bookmark {
  if (!input || typeof input !== "object") fail("bookmark must be an object");
  const source = input as PoseInput & { name?: unknown };
  const name = typeof source.name === "string" ? source.name.trim() : "";
  if (!name) fail("bookmark name is required");
  if (name.length > 80) fail("bookmark name must be at most 80 characters");
  const p = validatePose(source);
  return {
    name,
    x: p.x,
    y: p.y,
    z: p.z,
    yaw: p.yaw === undefined ? 0 : p.yaw,
    pitch: p.pitch === undefined ? 0 : p.pitch,
  };
}

export function upsertBookmark(list: unknown, bookmark: unknown): Bookmark[] {
  const normalized = normalizeBookmark(bookmark);
  const out: Bookmark[] = Array.isArray(list) ? (list.slice() as Bookmark[]) : [];
  for (let i = 0; i < out.length; i++) {
    if (out[i] && out[i].name === normalized.name) {
      out[i] = normalized;
      return out;
    }
  }
  out.push(normalized);
  return out;
}

export function deleteBookmark(list: unknown, name: string): Bookmark[] {
  return (Array.isArray(list) ? (list as Bookmark[]) : []).filter((b) => !b || b.name !== name);
}

export function moveItem<T>(list: readonly T[], index: number, delta: number): T[] {
  const out: T[] = Array.isArray(list) ? list.slice() : [];
  const target = index + delta;
  if (index < 0 || index >= out.length || target < 0 || target >= out.length) return out;
  const item = out.splice(index, 1)[0] as T;
  out.splice(target, 0, item);
  return out;
}

export function removeItemAt<T>(list: readonly T[], index: number): T[] {
  const out: T[] = Array.isArray(list) ? list.slice() : [];
  if (index >= 0 && index < out.length) out.splice(index, 1);
  return out;
}

export function formatNumber(n: unknown): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "-";
  return String(parseFloat(n.toFixed(2)));
}

export function formatPose(pose: {
  x?: unknown;
  y?: unknown;
  z?: unknown;
  yaw?: unknown;
  pitch?: unknown;
} | null | undefined): string {
  if (!pose) return "-";
  const yaw = pose.yaw === undefined ? 0 : pose.yaw;
  const pitch = pose.pitch === undefined ? 0 : pose.pitch;
  return (
    "x=" + formatNumber(pose.x) + ", y=" + formatNumber(pose.y) + ", z=" + formatNumber(pose.z) +
    ", yaw=" + formatNumber(yaw) + ", pitch=" + formatNumber(pitch)
  );
}

export function playerModeLabel(player: PlayerSnapshot): string {
  const mode = typeof player.game_mode === "string" ? player.game_mode : "";
  if (player.spectator) return mode ? mode + " (spectator)" : "spectator";
  return mode || "-";
}

/** One-line summary of a `/v1/status` payload (mirrors the former panel). */
export function formatStatusSummary(data: unknown): string {
  if (!data || typeof data !== "object") return "No status received yet.";
  const status = data as Record<string, unknown>;
  let pathText = "none";
  const activePath = status.active_path as Record<string, unknown> | null | undefined;
  if (activePath && typeof activePath === "object") {
    const pct =
      typeof activePath.progress === "number" ? Math.round(activePath.progress * 100) + "%" : "?";
    pathText =
      (typeof activePath.player === "string" ? activePath.player : "?") + " " + pct +
      " (" + (activePath.elapsed_ticks ?? 0) + "/" + (activePath.duration_ticks ?? 0) + " ticks)";
  }
  const listenerRaw = status.listener as Record<string, unknown> | null | undefined;
  const listener =
    listenerRaw && typeof listenerRaw === "object"
      ? String(listenerRaw.bind ?? "?") + " enabled=" + !!listenerRaw.enabled
      : "?";
  return (
    "tick=" + (status.tick !== undefined ? status.tick : "?") +
    " | server_active=" + !!status.server_active +
    " | tick_rate=" + (status.current_tick_rate !== undefined ? status.current_tick_rate : "?") +
    " | camera_player=" + (status.camera_player || "-") +
    " | active_path=" + pathText +
    " | listener=" + listener +
    " | last_error=" + (status.last_error || "none")
  );
}

/**
 * Tick-rate input value (string form) from a `/v1/status` payload, or
 * null when `current_tick_rate` is missing/invalid/out of range. Used
 * only for a targeted post-action sync (after an explicit set-rate or a
 * timelapse stop restores the server rate), never on periodic
 * auto-refresh, so an unsent tick-rate edit is not clobbered — the
 * `/v1/status` payload is the source of truth for the server's rate.
 */
export function tickRateInputFromStatus(status: unknown): string | null {
  if (!status || typeof status !== "object") return null;
  try {
    return String(parseTickRate((status as Record<string, unknown>).current_tick_rate));
  } catch {
    return null;
  }
}

/* ---------------- editor timeline helpers ---------------- */

/** Compact one-line pose for timeline/library cards (not the full form). */
export function formatCompactPose(pose: {
  x?: unknown;
  y?: unknown;
  z?: unknown;
} | null | undefined): string {
  if (!pose) return "-";
  return (
    "X " + formatNumber(pose.x) + " · Y " + formatNumber(pose.y) + " · Z " + formatNumber(pose.z)
  );
}

/** Display title for a timeline keyframe card: its name, else "Key N". */
export function keyframeLabel(keyframe: Keyframe | null | undefined, index: number): string {
  const name = typeof keyframe?.name === "string" ? keyframe.name.trim() : "";
  if (name) return name;
  const n = Number.isFinite(index) ? Math.floor(index) + 1 : 1;
  return "Key " + n;
}

/**
 * Clamp a selected-keyframe index to the current list. An empty list
 * has no selection (-1); any stale/out-of-range index falls back to
 * the nearest valid card instead of pointing past the end.
 */
export function clampKeyframeSelection(length: unknown, selected: unknown): number {
  const len = typeof length === "number" && Number.isFinite(length) ? Math.floor(length) : 0;
  if (len <= 0) return -1;
  const sel =
    typeof selected === "number" && Number.isFinite(selected) ? Math.floor(selected) : 0;
  return Math.min(Math.max(sel, 0), len - 1);
}

/** A camera path can be sent once it has at least two keyframes. */
export function canPlayPath(keyframes: unknown): boolean {
  return Array.isArray(keyframes) && keyframes.length >= 2 && keyframes.length <= MAX_PATH_POINTS;
}

function keyCountOf(input: unknown): number {
  if (Array.isArray(input)) return input.length;
  const n = typeof input === "number" ? input : Number(input);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * How many more keys are needed before a path can play (0 when the
 * 2-key minimum is already met). Accepts a key count or the keyframe
 * list itself. This is the single source for the transport summary
 * and the play-button tooltips, so they can never disagree (e.g.
 * claiming "add 1 more key" when the timeline is empty).
 */
export function keysNeededToPlay(input: unknown): number {
  const count = keyCountOf(input);
  return count >= 2 ? 0 : 2 - count;
}

/**
 * Pluralized visible key count: "0 keys", "1 key", "2 keys". Accepts a
 * key count or the keyframe list itself (like `keysNeededToPlay`). This
 * is the single source for every visible key-count chip/label so the
 * UI never renders "1 keys".
 */
export function keyCountLabel(input: unknown): string {
  const count = keyCountOf(input);
  return count === 1 ? "1 key" : `${count} keys`;
}

/**
 * Why a path cannot play yet, as a short accurately pluralized clause,
 * or null when it can play (2..MAX_PATH_POINTS keys):
 * - under the minimum: "add 1 more key" / "add 2 more keys"
 * - over the maximum: "remove 1 excess key (max 1024)" /
 *   "remove 2 excess keys (max 1024)"
 *
 * Play-button tooltips must use this instead of deriving text from
 * `keysNeededToPlay` alone: that helper returns 0 both for a playable
 * count and for an over-max count, which previously produced the
 * nonsensical "add 0 more keys" tooltip above MAX_PATH_POINTS.
 */
export function pathPlayBlockerLabel(input: unknown): string | null {
  const count = keyCountOf(input);
  if (count > MAX_PATH_POINTS) {
    const excess = count - MAX_PATH_POINTS;
    return excess === 1
      ? `remove 1 excess key (max ${MAX_PATH_POINTS})`
      : `remove ${excess} excess keys (max ${MAX_PATH_POINTS})`;
  }
  const needed = keysNeededToPlay(count);
  if (needed === 0) return null;
  return needed === 1 ? "add 1 more key" : `add ${needed} more keys`;
}

/**
 * Short status label for the transport bar: "ready to play" once the
 * 2-key minimum is met, otherwise the accurately pluralized number
 * of keys still needed ("add 1 more key to play" /
 * "add 2 more keys to play"), or "too many keys to play" over the max.
 */
export function pathPlayStatusLabel(input: unknown): string {
  const count = keyCountOf(input);
  if (count > MAX_PATH_POINTS) return "too many keys to play";
  const blocker = pathPlayBlockerLabel(count);
  if (blocker === null) return "ready to play";
  return `${blocker} to play`;
}

/** Human duration for the timeline rail: "800ms", "8s", "1.5m". */
export function formatDurationLabel(raw: unknown): string {
  try {
    const ms = parseDurationMs(raw);
    if (ms < 1000) return ms + "ms";
    if (ms < 60000) return formatNumber(ms / 1000) + "s";
    return formatNumber(ms / 60000) + "m";
  } catch {
    return isBlank(raw) ? "-" : String(raw).trim();
  }
}

/* ---------------- storage (non-secret data only) ---------------- */

export function memoryStorage(): StorageLike {
  const data: Record<string, string> = {};
  return {
    getItem: (key) => (Object.prototype.hasOwnProperty.call(data, key) ? (data[key] as string) : null),
    setItem: (key, value) => {
      data[key] = String(value);
    },
    removeItem: (key) => {
      delete data[key];
    },
  };
}

export function safeStorage(): StorageLike {
  try {
    const store = globalThis.localStorage as StorageLike | undefined;
    if (!store) return memoryStorage();
    const probe = "__livecam_panel_probe__";
    store.setItem(probe, "1");
    store.removeItem(probe);
    return store;
  } catch {
    return memoryStorage();
  }
}

function loadList<T>(storage: StorageLike, key: string, normalize: (item: unknown) => T): T[] {
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: T[] = [];
    parsed.forEach((item) => {
      try {
        out.push(normalize(item));
      } catch {
        /* skip malformed entries */
      }
    });
    return out;
  } catch {
    return [];
  }
}

function saveList(storage: StorageLike, key: string, list: unknown[]): boolean {
  try {
    storage.setItem(key, JSON.stringify(list));
    return true;
  } catch {
    return false;
  }
}

export function loadBookmarks(storage: StorageLike, key: string = BOOKMARKS_KEY): Bookmark[] {
  return loadList(storage, key, normalizeBookmark);
}

export function saveBookmarks(storage: StorageLike, key: string, list: Bookmark[]): boolean {
  return saveList(storage, key, Array.isArray(list) ? list : []);
}

export function loadKeyframes(storage: StorageLike, key: string = KEYFRAMES_KEY): Keyframe[] {
  return loadList(storage, key, validateKeyframe);
}

export function saveKeyframes(storage: StorageLike, key: string, list: Keyframe[]): boolean {
  return saveList(storage, key, Array.isArray(list) ? list : []);
}

/* ---------------- external viewer URL ---------------- */

export function normalizeViewerUrl(raw: unknown): string {
  if (isBlank(raw)) return "";
  let u: URL;
  try {
    u = new URL(String(raw).trim());
  } catch {
    fail("viewer URL must be a valid http(s) URL or blank");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    fail("viewer URL must be a valid http(s) URL or blank");
  }
  return u.href;
}

export function loadViewerUrl(storage: StorageLike, key: string = VIEWER_URL_KEY): string {
  try {
    return normalizeViewerUrl(storage.getItem(key) || "");
  } catch {
    return "";
  }
}

export function saveViewerUrl(storage: StorageLike, key: string, raw: unknown): string {
  const url = normalizeViewerUrl(raw);
  try {
    storage.setItem(key, url);
  } catch {
    /* memory fallback still holds it via caller */
  }
  return url;
}

/* Opening the external viewer in a new tab must keep `noopener` (and
 * `noreferrer`) so the opened page gets no `window.opener` handle to
 * navigate this cockpit tab (reverse tabnabbing). The catch: when a
 * severing feature is requested, browsers sever the handle and
 * `window.open` returns null even on success, so a null return cannot
 * distinguish "tab opened" from "popup blocked". Classify honestly
 * instead of reporting every successful open as blocked. */
export function hasOpenerSeveringFeature(features: unknown): boolean {
  return String(features || "").split(",").some((raw) => {
    const token = raw.trim().toLowerCase();
    return token === "noopener" || token === "noreferrer";
  });
}

export interface ViewerOpenOutcome {
  status: "opened" | "requested" | "blocked" | "error";
  message: string;
}

export function viewerOpenOutcome(opened: unknown, features: unknown): ViewerOpenOutcome {
  if (opened) {
    return {
      status: "opened",
      message: "Opened the external viewer in a new tab. This mod page is only the control/scouting cockpit.",
    };
  }
  if (hasOpenerSeveringFeature(features)) {
    return {
      status: "requested",
      message: "Requested the external viewer in a new tab with noopener,noreferrer, so the browser severs the " +
        "handle and window.open returns null even when the tab opened — this page cannot confirm success from " +
        "that null return. If no new tab appeared, allow popups for this page and try again, or use “Show viewer iframe”.",
    };
  }
  return {
    status: "blocked",
    message: "The browser blocked the new tab/window — allow popups for this page, or use “Show viewer iframe”.",
  };
}

type WindowOpenFn = (url: string, target: string, features: string) => unknown;

export function openViewerInNewTab(url: string, opener?: WindowOpenFn): ViewerOpenOutcome {
  const openFn: WindowOpenFn =
    typeof opener === "function"
      ? opener
      : (u, target, features) => window.open(u, target, features);
  let opened: unknown;
  try {
    opened = openFn(url, "_blank", VIEWER_OPEN_FEATURES);
  } catch (e) {
    return {
      status: "error",
      message: "error: " + (e instanceof Error ? e.message : String(e)),
    };
  }
  return viewerOpenOutcome(opened, VIEWER_OPEN_FEATURES);
}

/* One-line, length-bounded text for the sticky feedback bar. The full
 * message still goes to the output <pre> at the bottom; the sticky
 * bar only mirrors a summary so long API responses cannot push the
 * controls around. Auto-refresh never calls it (it passes showOut
 * false), so it causes neither scroll-jumping nor live-region chatter. */
export function feedbackSummary(text: unknown, maxLength?: number): string {
  let limit = FEEDBACK_SUMMARY_MAX_LENGTH;
  if (typeof maxLength === "number" && Number.isFinite(maxLength) && maxLength >= 2) {
    limit = Math.floor(maxLength);
  }
  const raw = text === null || text === undefined ? "" : String(text);
  const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine.length <= limit) return firstLine;
  return firstLine.slice(0, limit - 1) + "…";
}

/* ---------------- scout export / import ---------------- */

export interface ScoutExportOptions {
  bookmarks?: unknown[];
  keyframes?: unknown[];
  durationMs?: unknown;
  player?: unknown;
  viewerUrl?: unknown;
  exportedAt?: string;
  // Deliberately no token field: any stray `token` property on the
  // runtime object is ignored because the export is built field by field.
}

export function buildScoutExport(options: ScoutExportOptions = {}): ScoutExport {
  const bookmarks = (Array.isArray(options.bookmarks) ? options.bookmarks : []).map(normalizeBookmark);
  const keyframes = (Array.isArray(options.keyframes) ? options.keyframes : []).map(validateKeyframe);
  const data: ScoutExport = {
    kind: "livecam-scouting-data",
    version: 1,
    exported_at: options.exportedAt || new Date().toISOString(),
    note: "Scouting data for planning cinematic shots (bookmarks/keyframes/path points). " +
      "This is not a shot-config file and contains no token. The livecam mod server does not " +
      "render video; rendering happens in the external Horizon Web/native viewer.",
    duration_ms: isBlank(options.durationMs) ? null : parseDurationMs(options.durationMs),
    bookmarks,
    keyframes,
    points: keyframes.map(
      (kf) => [kf.x, kf.y, kf.z, kf.yaw, kf.pitch] as [number, number, number, number, number],
    ),
  };
  if (!isBlank(options.player)) data.player = String(options.player).trim();
  if (!isBlank(options.viewerUrl)) data.viewer_url = normalizeViewerUrl(options.viewerUrl);
  return data;
}

/**
 * Parse a scout export JSON payload for import. Only non-secret scouting
 * fields are read; a stray token field is ignored (never imported).
 * Malformed bookmarks/keyframes fail loudly rather than being dropped.
 */
export function parseScoutExportImport(rawText: string): ScoutExportImport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    fail("import JSON is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("import JSON must be a scouting-data object");
  }
  const data = parsed as Record<string, unknown>;
  if (data.kind !== undefined && data.kind !== "livecam-scouting-data") {
    fail("import JSON kind must be livecam-scouting-data");
  }
  const rawBookmarks = data.bookmarks === undefined ? [] : data.bookmarks;
  if (!Array.isArray(rawBookmarks)) fail("import bookmarks must be an array");
  const rawKeyframes = data.keyframes === undefined ? [] : data.keyframes;
  if (!Array.isArray(rawKeyframes)) fail("import keyframes must be an array");
  const bookmarks = rawBookmarks.map(normalizeBookmark);
  const keyframes = rawKeyframes.map(validateKeyframe);
  return {
    bookmarks,
    keyframes,
    durationMs:
      data.duration_ms === null || data.duration_ms === undefined
        ? undefined
        : String(parseDurationMs(data.duration_ms)),
    player:
      typeof data.player === "string" && data.player.trim() ? data.player.trim() : undefined,
    viewerUrl: isBlank(data.viewer_url) ? undefined : normalizeViewerUrl(data.viewer_url),
  };
}
